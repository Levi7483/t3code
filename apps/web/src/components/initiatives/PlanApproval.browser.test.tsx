import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import {
  type InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { useComposerDraftStore } from "~/composerDraftStore";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { initiativeTaskRowsAtom } from "~/state/initiativeTasks";
import {
  addThread,
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  signInWith,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { asking, pullRequest, running, workedBy } from "../../../test/initiativeFixtures";
import {
  CHANGED_MESSAGE,
  HAS_WORKER_MESSAGE,
  holdLists,
  onHold,
  plannedTask,
  proposed,
  queued,
  refusedChange,
  servePlan,
  type ServePlanOptions,
  taskId,
} from "../../../test/initiativePlanFixtures";
import { openApp } from "../../../test/openApp";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer, and openApp needs it mocked from the test file
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const CSV = "Add CSV export";
const SETTINGS = "Export settings page";
const SPEED = "Speed up search";
const NOTES = "Write release notes";
const SIGNED_OUT = "Codex is signed out.";

/** Opens the chat of an initiative of its own, with its panel on Threads or on Tasks. */
async function openPlan(
  id: string,
  tab: "Threads" | "Tasks",
  options: ServePlanOptions,
  beforeRender?: () => void,
) {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(servePlan(id, options));
  await page.viewport(1400, 900);
  const app = stack.use(await openApp("/initiatives", beforeRender));
  await page.getByRole("main").getByText(server.initiative.name, { exact: true }).click();
  const panel = await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${id}`);
    const content = document.querySelector("[data-right-panel-surface-content]");
    if (!(content instanceof HTMLElement)) throw new Error("The right panel is closed");
    return page.elementLocator(content);
  });
  const show = (name: string) => panel.getByRole("button", { name, exact: true }).click();
  await show(tab);
  const opened = stack.move();
  return {
    panel,
    router: app.router,
    show,
    server,
    act: async (task: string, action: string) => {
      await panel.getByRole("button", { name: `Actions for ${task}`, exact: true }).click();
      await page.getByRole("menuitem", { name: action, exact: true }).click();
    },
    [Symbol.asyncDispose]: () => opened.disposeAsync(),
  };
}

/**
 * The two places that show what waits for approval. On Threads the panel shows none of it, so
 * everything on the page is the card's.
 */
const PLACES = [
  { place: "the Tasks tab", tab: "Tasks" },
  { place: "the card above the message box", tab: "Threads" },
] as const;
const scopeOf = (tab: "Threads" | "Tasks", panel: Locator) => (tab === "Tasks" ? panel : page);
type Scope = ReturnType<typeof scopeOf>;

/** A task's row, wherever it is. Its title comes first, and others may be named behind it. */
const rowOf = (scope: Scope, title: string) =>
  scope.getByRole("listitem").filter({ hasText: new RegExp(`^\\s*${title}`) });
const approveOf = (scope: Scope, title: string) =>
  rowOf(scope, title).getByRole("button", { name: /^Approve/ });
const approveAll = (scope: Scope) => scope.getByRole("button", { name: "Approve all" });
const withdrawOf = (scope: Scope, title: string) =>
  rowOf(scope, title).getByRole("button", { name: /^Withdraw/ });
const heading = (scope: Scope, name: string, count: number) =>
  scope.getByRole("heading", { name: new RegExp(`^${name}\\s*\\(?${count}\\)?$`) });
const waitingFor = (scope: Scope, count: number) =>
  heading(scope, "Waiting for your approval", count);

/** Shows or hides a row's description. */
async function toggleDescription(row: Locator) {
  await expect.element(row).toBeVisible();
  const toggle = row.element().querySelector("[aria-expanded]:not([aria-haspopup])");
  if (toggle === null) throw new Error("The row has nothing that shows its description");
  await page.elementLocator(toggle).click();
}

const failures = () =>
  page
    .getByRole("dialog")
    .elements()
    .map((dialog) => dialog.textContent);
const failurePopUp = (title: string) => page.getByRole("dialog").filter({ hasText: title });

/** Whether a click in the middle of `target` would reach it. */
function takesClicks(target: Locator) {
  const element = target.element();
  const { x, y, width, height } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}

/** Clicks everything that matches at once, without waiting until it takes clicks. */
function clickNow(target: Locator) {
  for (const element of target.elements()) if (element instanceof HTMLElement) element.click();
}

/** Clicks once the app has what `update` sends, but has not drawn it. Returns the text on screen. */
async function clickBeforeDrawn(id: ThreadId, update: () => void, click: () => void) {
  const rows = initiativeTaskRowsAtom(threadKey({ environmentId: ENVIRONMENT_ID, threadId: id }));
  const drawn: Array<string> = [];
  const stop = appAtomRegistry.subscribe(rows, () => {
    if (drawn.length > 0) return;
    drawn.push(document.body.textContent ?? "");
    click();
  });
  try {
    update();
    await vi.waitFor(() => expect(drawn).toHaveLength(1));
  } finally {
    stop();
  }
  return drawn[0]!;
}

/**
 * Changes something, then looks once that has given the element another size. That is before the
 * browser draws it, but after the app has answered the resize, which its older observer hears first.
 */
const onceResized = <T,>(target: Locator, change: () => void, look: () => T) =>
  new Promise<T>((resolve, reject) => {
    let isChanged = false;
    const observer = new ResizeObserver(() => {
      // The first call reports the size it already had.
      if (!isChanged) {
        isChanged = true;
        change();
        return;
      }
      observer.disconnect();
      try {
        resolve(look());
      } catch (error) {
        reject(error);
      }
    });
    observer.observe(target.element());
  });

/** Makes the right panel this wide, as dragging its edge does. That can itself move what it shows. */
async function setPanelWidth(panel: Locator, pixels: number) {
  const host = panel.element().closest<HTMLElement>("[data-preview-panel-mode]");
  if (host === null) throw new Error("The right panel is closed");
  host.style.setProperty("--resizable-width", `${pixels}px`);
  await panel.hover();
}

const looseWorker = (root: ThreadId, name: string, title: string): FakeThread => ({
  ...threadWithHistory(`${root}-${name}`, 1),
  title,
  workerOf: root,
});

const approval = (...tasks: ReadonlyArray<readonly [id: string, fingerprint: string]>) => ({
  method: "initiativePlan.approve",
  input: { tasks: tasks.map(([id, fingerprint]) => ({ id, fingerprint })) },
});

it.each(PLACES)("$place shows what waits for approval", async ({ tab }) => {
  await using opened = await openPlan(`showing-${tab}`, tab, {
    tasks: [
      plannedTask("csv", CSV, { ...proposed, expectedFiles: ["src/export/csv.ts"] }),
      plannedTask("settings", SETTINGS, {
        ...proposed,
        waitsFor: [taskId("csv")],
        expectedFiles: ["src/export", "src/ui"],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      }),
      plannedTask("speed", SPEED, { ...proposed, expectedFiles: ["src/ui/search.tsx"] }),
    ],
    descriptions: { csv: "One row for each todo" },
  });
  const scope = scopeOf(tab, opened.panel);
  await expect.element(waitingFor(scope, 3)).toBeVisible();
  const [csv, settings, speed] = [CSV, SETTINGS, SPEED].map((title) => rowOf(scope, title));
  await expect.element(csv!).toMatchTextContent("src/export/csv.ts");
  await expect.element(csv!).toMatchTextContent("GPT-5.4");
  for (const text of ["src/export", "src/ui", "GPT-5.5", `After ${CSV}`, SPEED]) {
    await expect.element(settings!).toMatchTextContent(text);
  }
  await expect.element(speed!).toMatchTextContent(SETTINGS);
  // Settings waits for it, so the folder they share is no problem.
  await expect.element(csv!).not.toMatchTextContent(SETTINGS);
  const description = scope.getByText("One row for each todo");
  await expect.element(description).not.toBeInTheDocument();
  await toggleDescription(csv!);
  await expect.element(description).toBeVisible();
  await toggleDescription(csv!);
  await expect.element(description).not.toBeInTheDocument();
  expect(opened.server.calls).toEqual([]);
});

it.each(PLACES)(
  "$place approves all as drawn in one request, and shows what was refused",
  async ({ tab }) => {
    const answered = Deferred.makeUnsafe<void>();
    await using opened = await openPlan(`approving-${tab}`, tab, {
      tasks: [
        plannedTask("csv", CSV, proposed),
        plannedTask("speed", SPEED, proposed),
        plannedTask("notes", NOTES, proposed),
      ],
      reply: (save) => Deferred.await(answered).pipe(Effect.andThen(save)),
    });
    const { panel, server } = opened;
    const scope = scopeOf(tab, panel);
    const all = approveAll(scope);
    await vi.waitFor(() => expect(takesClicks(all)).toBe(true));
    const newTitle = "Speed up sorting too";
    const drawn = await clickBeforeDrawn(
      server.initiative.id,
      () => server.change("speed", { fingerprint: "speed-2" }, { title: newTitle }),
      () => {
        clickNow(all);
        clickNow(all);
      },
    );
    expect(drawn).toContain(SPEED);
    expect(drawn).not.toContain(newTitle);
    await expect.element(rowOf(scope, newTitle)).toBeVisible();
    clickNow(scope.getByRole("button", { name: /^Approve/ }));
    const first = approval(["csv", "csv-1"], ["speed", "speed-1"], ["notes", "notes-1"]);
    await vi.waitFor(() => expect(server.calls).toEqual([first]));

    Deferred.doneUnsafe(answered, Effect.void);
    await expect.element(waitingFor(scope, 1)).toBeVisible();
    await expect
      .element(rowOf(scope, newTitle).getByRole("alert"))
      .toMatchTextContent(CHANGED_MESSAGE);
    expect(server.calls).toEqual([first]);
    await approveOf(scope, newTitle).click();
    await vi.waitFor(() => expect(server.calls).toEqual([first, approval(["speed", "speed-2"])]));
    await expect.element(waitingFor(scope, 1)).not.toBeInTheDocument();
    if (tab === "Tasks") {
      await expect.element(heading(panel, "Queued", 3)).toBeVisible();
      await expect.element(withdrawOf(panel, CSV)).toBeVisible();
    }
  },
);

it.each(PLACES)(
  "$place approves again what was refused at once, and what was accepted only from a newer list",
  async ({ tab }) => {
    const newerList = Deferred.makeUnsafe<void>();
    let isHeldBack = false;
    const accepted = { id: "csv", refused: null };
    const refused = { id: "speed", refused: { reason: "failed", message: SIGNED_OUT } };
    await using opened = await openPlan(`again-${tab}`, tab, {
      tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
      reply: (save, index) =>
        index === 0 ? Effect.succeed({ results: [accepted, refused] }) : save,
      readTasks: (live) =>
        isHeldBack ? Stream.unwrap(Deferred.await(newerList).pipe(Effect.as(live))) : live,
    });
    const { panel, server } = opened;
    const scope = scopeOf(tab, panel);
    await expect.element(waitingFor(scope, 2)).toBeVisible();
    isHeldBack = true;
    await approveAll(scope).click();
    // Shown once the reply is in.
    await expect.element(rowOf(scope, SPEED).getByRole("alert")).toMatchTextContent(SIGNED_OUT);
    await vi.waitFor(() => expect(takesClicks(approveOf(scope, SPEED))).toBe(true));
    clickNow(approveOf(scope, CSV));
    clickNow(approveOf(scope, SPEED));
    const sent = [approval(["csv", "csv-1"], ["speed", "speed-1"]), approval(["speed", "speed-1"])];
    await vi.waitFor(() => expect(server.calls.slice(1)).not.toEqual([]));
    expect(server.calls).toEqual(sent);

    server.change("csv", { fingerprint: "csv-2" });
    Deferred.doneUnsafe(newerList, Effect.void);
    await expect.element(waitingFor(scope, 1)).toBeVisible();
    await approveOf(scope, CSV).click();
    await vi.waitFor(() => expect(server.calls).toEqual([...sent, approval(["csv", "csv-2"])]));
  },
);

it.each(PLACES)(
  "$place says once why a task that got a worker was refused, also before the list has that",
  async ({ tab }) => {
    const lists = holdLists();
    await using opened = await openPlan(`why-${tab}`, tab, {
      tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
      readTasks: lists.readTasks,
    });
    const { panel, server } = opened;
    const scope = scopeOf(tab, panel);
    await expect.element(waitingFor(scope, 2)).toBeVisible();
    lists.hold();
    server.change("csv", { fingerprint: null }, workedBy(server.initiative.id));
    await approveOf(scope, CSV).click();
    await expect
      .element(rowOf(scope, CSV).getByRole("alert"))
      .toMatchTextContent(HAS_WORKER_MESSAGE);
    lists.release();
    await expect.element(waitingFor(scope, 1)).toBeVisible();
    const once = [expect.stringContaining(HAS_WORKER_MESSAGE)];
    await vi.waitFor(() => expect(failures()).toEqual(once));
    expect(scope.getByRole("alert").elements()).toEqual([]);
  },
);

it("a reason goes along from the Tasks tab to the board, and is a message once both are closed", async () => {
  const lists = holdLists();
  await using opened = await openPlan("following", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed)],
    readTasks: lists.readTasks,
  });
  const { panel, server, router } = opened;
  const { id } = server.initiative;
  const onBoard = page.getByRole("region", { name: "To do", exact: true });
  const openBoard = () =>
    router.navigate({
      to: "/initiatives/$environmentId/$initiativeId",
      params: { environmentId: ENVIRONMENT_ID, initiativeId: id },
    });
  await expect.element(waitingFor(panel, 1)).toBeVisible();
  lists.hold();
  server.change("csv", { fingerprint: "csv-2" });
  await approveOf(panel, CSV).click();
  await expect.element(rowOf(panel, CSV).getByRole("alert")).toMatchTextContent(CHANGED_MESSAGE);
  await openBoard();
  await vi.waitFor(() => expect(onBoard.getByRole("alert").elements()).toHaveLength(1));
  expect(failures()).toEqual([]);
  await router.navigate({ to: "/initiatives" });
  const once = [expect.stringContaining(CHANGED_MESSAGE)];
  await vi.waitFor(() => expect(failures()).toEqual(once));
  lists.release();
  await openBoard();
  await expect.element(onBoard.getByRole("button", { name: CSV, exact: true })).toBeVisible();
  expect(onBoard.getByRole("alert").elements()).toEqual([]);
  expect(failures()).toEqual(once);
});

it.each([
  { what: "an approval", first: "reply", plan: proposed, press: "Approve" },
  { what: "an approval", first: "list", plan: proposed, press: "Approve" },
  { what: "a withdrawal", first: "reply", plan: queued, press: "Withdraw" },
  { what: "a send back", first: "reply", plan: proposed, press: "Send back" },
])(
  "the Tasks tab sends nothing after $what until the list was read again, $first first",
  async (given) => {
    const answered = Deferred.makeUnsafe<void>();
    const lists = holdLists();
    await using opened = await openPlan(`locked-${given.press}-${given.first}`, "Tasks", {
      tasks: [plannedTask("csv", CSV, given.plan)],
      reply: (save) => Effect.tap(save, () => Deferred.await(answered)),
      readTasks: lists.readTasks,
    });
    const { panel, server } = opened;
    /** What a click would do to the task, from its row, its menu, its page or for the whole plan. */
    const usable = () =>
      panel
        .getByRole("button", {
          name: /^(Approve|Send back|Put on hold|Ask for changes|Withdraw|Actions for|Mark done|Cancel task)/,
        })
        .elements()
        .filter((element) => !element.matches(":disabled"))
        .map((element) => element.getAttribute("aria-label") ?? element.textContent);
    await vi.waitFor(() => expect(usable()).toContain(`Actions for ${CSV}`));
    if (given.first === "reply") lists.hold();
    await panel
      .getByRole("button", { name: new RegExp(`^${given.press}`) })
      .first()
      .click();
    if (given.press === "Send back") {
      await panel.getByRole("button", { name: "Ask for changes (1)", exact: true }).click();
    }
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    if (given.first === "list") {
      await expect.element(heading(panel, "Queued", 1)).toBeVisible();
      lists.hold();
    }
    Deferred.doneUnsafe(answered, Effect.void);
    // Sent after the reply, so once it shows, the reply has arrived too.
    server.setStatus("paused");
    await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await vi.waitFor(() => expect(usable()).toEqual([]));
    await panel.getByRole("button", { name: CSV, exact: true }).click();
    await expect.element(panel.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();
    await vi.waitFor(() => expect(usable()).toEqual([]));
    lists.release();
    await vi.waitFor(() => expect(usable()).toContain("Mark done"));
    expect(server.calls).toHaveLength(1);
  },
);

it("no place decides about a task that is being finished, until the list has that", async () => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openPlan("finishing", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, queued),
      plannedTask("speed", SPEED, { ...queued, problem: SIGNED_OUT }),
      plannedTask("notes", NOTES, proposed),
      plannedTask("settings", SETTINGS, proposed),
    ],
    reply: (save, index) =>
      index === 1 ? save : Deferred.await(answered).pipe(Effect.andThen(save)),
    readTasks: lists.readTasks,
  });
  const { panel, router, server, act } = opened;
  /** In the panel and the card above the message box, or on the board. */
  const usable = () =>
    page
      .getByRole("button", {
        name: /^(Approve|Send back|Put on hold|Take off hold|Withdraw|Try again|Actions for|Reorder|Mark done|Cancel task)/,
        // Also behind an open menu.
        includeHidden: true,
      })
      .elements()
      .filter((element) => !element.matches(":disabled"))
      .map((element) => element.getAttribute("aria-label") ?? element.textContent)
      .filter((name) => !name.endsWith(SETTINGS));
  await expect.element(waitingFor(panel, 2)).toBeVisible();
  await act(CSV, "Mark done");
  await act(SPEED, "Cancel task");
  await act(NOTES, "Cancel task");
  const ofOneTask = () => usable().filter((name) => !/^(Approve all|Send back)$/.test(name));
  await vi.waitFor(() => expect(ofOneTask()).toEqual([]));
  const all = approveAll(panel);
  await vi.waitFor(() => expect(all.element()).toHaveProperty("disabled", false));
  await all.click();
  const finish = (id: string, resolution: "done" | "canceled") => ({
    method: WS_METHODS.initiativeTasksUpdate,
    input: { id, resolution },
  });
  const sent = [finish("csv", "done"), approval(["settings", "settings-1"])];
  await expect.element(heading(panel, "Queued", 2)).toBeVisible();
  expect(server.calls).toEqual(sent);
  await vi.waitFor(() => expect(usable()).toEqual([]));

  lists.hold();
  Deferred.doneUnsafe(answered, Effect.void);
  sent.push(finish("speed", "canceled"), finish("notes", "canceled"));
  await vi.waitFor(() => expect(server.calls).toEqual(sent));
  // Sent after the replies, so once it shows, they have arrived too.
  server.setStatus("paused");
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  expect(usable()).toEqual([]);
  await panel.getByRole("button", { name: NOTES, exact: true }).click();
  await expect.element(panel.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();
  expect(usable()).toEqual([]);
  await router.navigate({
    to: "/initiatives/$environmentId/$initiativeId",
    params: { environmentId: ENVIRONMENT_ID, initiativeId: server.initiative.id },
  });
  const inQueue = page.getByRole("region", { name: "Queued", exact: true });
  await expect.element(inQueue.getByRole("button", { name: CSV, exact: true })).toBeVisible();
  expect(usable()).toEqual([]);
  lists.release();
  await vi.waitFor(() => expect(usable()).toEqual([`Actions for ${CSV}`]));
  expect(server.calls).toEqual(sent);
  expect(failures()).toEqual([]);
});

it.each(
  [
    { where: "New task", next: "the tab closes", messages: 1 },
    { where: "New task", next: "the task leaves", messages: 1 },
    { where: "New task", next: "the user goes back to it", messages: 0 },
    { where: SPEED, next: "the task leaves", messages: 1 },
    // These two show it.
    { where: NOTES, next: "the task leaves", messages: 0 },
    { where: "New task", next: "the task leaves", messages: 0, card: "open" },
  ].map((given) => ({ card: "hidden", ...given })),
)("a refusal while the Tasks tab is on $where and the card is $card, when $next", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  const { where, next, messages, card } = given;
  await using opened = await openPlan(
    `unseen-${where}-${next}-${messages}-${card}`.replaceAll(" ", "-"),
    "Tasks",
    {
      tasks: [plannedTask("notes", NOTES, proposed), plannedTask("speed", SPEED, proposed)],
      reply: () => {
        const refused = { reason: "failed", message: SIGNED_OUT };
        return Effect.as(Deferred.await(answered), { results: [{ id: "notes", refused }] });
      },
      readTasks: lists.readTasks,
    },
  );
  const { panel, server, show } = opened;
  await expect.element(waitingFor(panel, 2)).toBeVisible();
  if (card === "hidden") {
    await page.getByRole("button", { name: "Collapse tasks to approve", exact: true }).click();
  }
  await approveOf(panel, NOTES).click();
  await panel.getByRole("button", { name: where, exact: true }).click();
  await expect.element(panel.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();
  const { read } = lists.count;
  Deferred.doneUnsafe(answered, Effect.void);
  // Read again, so the list after the refusal is in.
  await vi.waitFor(() => expect(lists.count.read).toBe(read + 1));
  server.setStatus("paused");
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await expect.element(resume).toBeVisible();
  expect(failures()).toEqual([]);

  if (next === "the user goes back to it") {
    await panel.getByRole("button", { name: "Back to tasks", exact: true }).click();
    await expect.element(rowOf(panel, NOTES).getByRole("alert")).toMatchTextContent(SIGNED_OUT);
  }
  if (next === "the tab closes") await show("Threads");
  else server.change("notes", queued);
  server.setStatus("active");
  await vi.waitFor(() => expect(resume.elements()).toEqual([]));
  const told = Array.from({ length: messages }, () => expect.stringContaining(SIGNED_OUT));
  await vi.waitFor(() => expect(failures()).toEqual(told));
});

it("a withdrawn task gets its handle back with the newer list, and others can be moved meanwhile", async () => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openPlan("locked-handle", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, queued),
      plannedTask("speed", SPEED),
      plannedTask("notes", NOTES),
    ],
    reply: (save, index) => (index === 0 ? Effect.tap(save, () => Deferred.await(answered)) : save),
    readTasks: lists.readTasks,
  });
  const { panel, server } = opened;
  const usableHandles = () =>
    panel
      .getByRole("button", { name: /^Reorder/ })
      .elements()
      .filter((element) => !element.matches(":disabled, [aria-disabled=true]"))
      .map((element) => element.getAttribute("aria-label"));
  const moveOver = async (title: string, key: "{ArrowUp}" | "{ArrowDown}", over: string) => {
    await panel.getByRole("button", { name: `Reorder ${title}`, exact: true }).click();
    await userEvent.keyboard(" ");
    const said = (text: string | RegExp) => page.getByText(text, { exact: true }).first();
    await expect
      .element(said(new RegExp(`^(Picked up ${title}\\.|${title} is back in its place\\.)$`)))
      .toBeInTheDocument();
    await userEvent.keyboard(key);
    await expect.element(said(`${title} is over ${over}.`)).toBeInTheDocument();
    await userEvent.keyboard(" ");
  };
  const moved = (id: string, after: string | null) => ({
    method: WS_METHODS.initiativeTasksUpdate,
    input: { id, after },
  });
  await withdrawOf(panel, CSV).click();
  const open = panel.getByRole("list", { name: "Open tasks" });
  await expect.element(rowOf(open, CSV)).toBeVisible();
  lists.hold();
  Deferred.doneUnsafe(answered, Effect.void);
  // Sent after the reply, so once it shows, the reply has arrived too.
  server.setStatus("paused");
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await vi.waitFor(() => expect(usableHandles()).toEqual([`Reorder ${SPEED}`, `Reorder ${NOTES}`]));
  await moveOver(SPEED, "{ArrowUp}", CSV);
  const sent = [
    { method: WS_METHODS.initiativePlanWithdraw, input: { id: "csv" } },
    moved("speed", null),
  ];
  await vi.waitFor(() => expect(server.calls).toEqual(sent));
  lists.release();
  await vi.waitFor(() =>
    expect(usableHandles()).toEqual([`Reorder ${SPEED}`, `Reorder ${CSV}`, `Reorder ${NOTES}`]),
  );
  await moveOver(CSV, "{ArrowDown}", NOTES);
  await vi.waitFor(() => expect(server.calls).toEqual([...sent, moved("csv", "notes")]));
});

it("an approval stays locked until a list newer than its reply, not than its click", async () => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openPlan("overlapping", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
    reply: (save, index) =>
      index === 0 ? save : Deferred.await(answered).pipe(Effect.andThen(save)),
    readTasks: lists.readTasks,
  });
  const { panel, server } = opened;
  await expect.element(waitingFor(panel, 2)).toBeVisible();
  const before = lists.count.read;
  lists.hold();
  await approveOf(panel, CSV).click();
  // Read again, so the first reply has arrived.
  await vi.waitFor(() => expect(lists.count.read).toBe(before + 1));
  await approveOf(panel, SPEED).click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  lists.release();
  await expect.element(heading(panel, "Queued", 1)).toBeVisible();
  lists.hold();
  Deferred.doneUnsafe(answered, Effect.void);
  await vi.waitFor(() => expect(lists.count.read).toBe(before + 2));
  server.setStatus("paused");
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  expect(approveOf(panel, SPEED).element()).toHaveProperty("disabled", true);
  lists.release();
  await expect.element(heading(panel, "Queued", 2)).toBeVisible();
});

it("a task that was approved on its page meanwhile is not sent back with the others", async () => {
  const lists = holdLists();
  await using opened = await openPlan("chosen-before", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
    readTasks: lists.readTasks,
  });
  const { panel, server } = opened;
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  await expect.element(panel.getByRole("button", { name: "Ask for changes (2)" })).toBeVisible();
  lists.hold();
  await panel.getByRole("button", { name: CSV, exact: true }).click();
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await vi.waitFor(() => expect(server.calls).toEqual([approval(["csv", "csv-1"])]));
  server.setStatus("paused");
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Back to tasks", exact: true }).click();
  await panel.getByRole("button", { name: /^Ask for changes/ }).click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  expect(server.calls[1]).toEqual({
    method: "initiativePlan.sendBack",
    input: { ids: ["speed"] },
  });
});

it.each(PLACES)("$place approves a task with any id, and shows its refusal", async ({ tab }) => {
  const message = "Its Linear issue could not be read.";
  const refused = { reason: "failed", message };
  await using opened = await openPlan(`any-id-${tab}`, tab, {
    // An id that every plain object already has a value for.
    tasks: [plannedTask("constructor", CSV, proposed)],
    reply: () => Effect.succeed({ results: [{ id: "constructor", refused }] }),
  });
  const scope = scopeOf(tab, opened.panel);
  const row = rowOf(scope, CSV);
  await expect.element(row).toBeVisible();
  await expect.element(row).not.toMatchTextContent(/unsaved/i);
  expect(row.getByRole("alert").elements()).toEqual([]);
  await vi.waitFor(() => expect(approveOf(scope, CSV).element()).toHaveProperty("disabled", false));
  await approveOf(scope, CSV).click();
  await expect.element(row.getByRole("alert")).toMatchTextContent(message);
  expect(opened.server.calls).toEqual([approval(["constructor", "constructor-1"])]);
});

it.each(PLACES)("$place does not approve a row that lands under the pointer", async ({ tab }) => {
  await using opened = await openPlan(`landing-${tab}`, tab, {
    tasks: [plannedTask("csv", CSV, proposed)],
  });
  const { panel, server } = opened;
  const scope = scopeOf(tab, panel);
  await vi.waitFor(() => expect(takesClicks(approveOf(scope, CSV))).toBe(true));
  server.setTasks((tasks) => [plannedTask("notes", NOTES, proposed), ...tasks]);
  await vi.waitFor(() => {
    expect(rowOf(scope, NOTES).elements()).toHaveLength(1);
    expect(takesClicks(approveOf(scope, NOTES))).toBe(false);
    clickNow(scope.getByRole("button", { name: /^Approve/ }));
  });
  // Playwright waits until the button takes clicks.
  await approveOf(scope, CSV).click();
  const sent = [approval(["csv", "csv-1"])];
  await vi.waitFor(() => expect(server.calls).toEqual(sent));

  // Another expected file is no new version, but can take another line.
  await expect.element(waitingFor(scope, 1)).toBeVisible();
  await vi.waitFor(() => expect(takesClicks(approveOf(scope, NOTES))).toBe(true));
  server.change("notes", { expectedFiles: ["docs/releases"] });
  await vi.waitFor(() => {
    expect(rowOf(scope, NOTES).element().textContent).toContain("docs/releases");
    expect(takesClicks(approveOf(scope, NOTES))).toBe(false);
    clickNow(approveOf(scope, NOTES));
  });
  expect(server.calls).toEqual(sent);
});

it("the card ignores clicks for a moment when something below it moves it", async () => {
  const title = "Export worker";
  await using opened = await openPlan("moved-card", "Threads", {
    tasks: [plannedTask("csv", CSV, proposed)],
    threads: (root) => [looseWorker(root, "asking", title)],
  });
  const { id } = opened.server.initiative;
  const approve = approveOf(page, CSV);
  const movedBy = async (change: () => void) => {
    await vi.waitFor(() => expect(takesClicks(approve)).toBe(true));
    const { top } = approve.element().getBoundingClientRect();
    change();
    await vi.waitFor(() => {
      expect(approve.element().getBoundingClientRect().top).not.toBe(top);
      expect(takesClicks(approve)).toBe(false);
      clickNow(approve);
    });
  };
  await movedBy(() => addThread(asking(looseWorker(id, "asking", title), null, 0)));
  // The worker's own approval stays next to the message box.
  const bounds = (target: Locator) => target.element().getBoundingClientRect();
  // Above the message box and in the panel.
  const workerApproval = page
    .getByRole("main")
    .getByRole("region", { name: new RegExp(title) })
    .first();
  expect(bounds(workerApproval).top).toBeGreaterThanOrEqual(bounds(rowOf(page, CSV)).bottom);
  await movedBy(() => addThread(looseWorker(id, "asking", title)));
  await movedBy(() =>
    useComposerDraftStore
      .getState()
      .setPrompt({ environmentId: ENVIRONMENT_ID, threadId: id }, "One\nTwo\nThree\nFour"),
  );
  await approve.click();
  await vi.waitFor(() => expect(opened.server.calls).toEqual([approval(["csv", "csv-1"])]));
});

it("a hidden approval banner stays hidden after a reload, until the Tasks tab shows it again", async () => {
  onTestFinished(() => localStorage.clear());
  const [approver, asker] = ["Export worker", "Search worker"];
  const csv = plannedTask("csv", CSV, proposed);
  const options: ServePlanOptions = {
    tasks: [csv],
    threads: (root) => [
      asking(looseWorker(root, "approver", approver), null, 0),
      asking(looseWorker(root, "asker", asker), "Which search index should I use?", 1),
    ],
  };
  const banner = page.getByText(/tasks? waits? for your approval$/);
  const hide = page.getByRole("button", { name: "Hide approval banner", exact: true });
  const workerApproval = page
    .getByRole("main")
    .getByRole("region", { name: `Approval from ${approver}`, exact: true });
  {
    await using opened = await openPlan("hidden-banner", "Threads", options);
    await expect.element(banner).toBeVisible();
    await vi.waitFor(() => expect(takesClicks(hide)).toBe(true));
    const button = hide.element();
    if (button instanceof HTMLElement) button.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(banner).not.toBeInTheDocument();
    await vi.waitFor(() => expect(workerApproval.elements()).toHaveLength(2));
    expect(opened.server.calls).toEqual([]);
  }

  // As after a reload, the settings are read from storage again.
  await using opened = await openPlan(
    "hidden-banner",
    "Threads",
    options,
    __resetClientSettingsPersistenceForTests,
  );
  const { panel, router, server, show } = opened;
  await vi.waitFor(() => expect(workerApproval.elements()).toHaveLength(2));
  await expect.element(panel.getByText(asker).first()).toBeVisible();
  await expect.element(panel.getByText(approver).first()).toBeVisible();
  server.setTasks(() => [csv, plannedTask("speed", SPEED, proposed)]);
  await show("Tasks");
  await expect.element(waitingFor(panel, 2)).toBeVisible();
  await expect.element(approveOf(panel, SPEED)).toBeVisible();
  expect(banner.elements()).toEqual([]);

  const board = {
    to: "/initiatives/$environmentId/$initiativeId",
    params: { environmentId: ENVIRONMENT_ID, initiativeId: server.initiative.id },
  } as const;
  await router.navigate(board);
  const needsYou = page.getByRole("region", { name: "Needs you", exact: true });
  await expect.element(needsYou.getByText(asker).first()).toBeVisible();
  await needsYou.getByRole("button", { name: /^Review/ }).click();
  await expect.element(approveOf(needsYou, CSV)).toBeVisible();
  await expect.element(approveOf(needsYou, SPEED)).toBeVisible();
  router.history.back();
  await show("Tasks");
  await panel.getByRole("button", { name: "Show approval banner", exact: true }).click();
  await expect.element(banner).toMatchTextContent("2 tasks wait for your approval");
  await expect
    .element(panel.getByRole("button", { name: "Show approval banner", exact: true }))
    .not.toBeInTheDocument();
  expect(server.calls).toEqual([]);
});

const PRESSES = [
  { name: "Approve on a task's page", plan: proposed, onPage: true, button: /^Approve/ },
  {
    name: "Try again on a task's page",
    plan: { ...queued, problem: SIGNED_OUT },
    onPage: true,
    button: /^Try again/,
  },
  { name: "Approve on a row", plan: proposed, onPage: false, button: /^Approve(?! all)/ },
  { name: "Approve all", plan: proposed, onPage: false, button: /^Approve all/ },
  {
    name: "Try again on a row",
    plan: { ...queued, problem: SIGNED_OUT },
    onPage: false,
    button: /^Try again/,
  },
];

it.each(PRESSES)(
  "$name never approves a version that arrived during the press",
  async ({ name, plan, onPage, button: label }) => {
    await using opened = await openPlan(`pressing ${name}`.replaceAll(/\W+/g, "-"), "Tasks", {
      tasks: [plannedTask("csv", CSV, plan)],
    });
    const { panel, server } = opened;
    if (onPage) await panel.getByRole("button", { name: CSV, exact: true }).click();
    const button = panel.getByRole("button", { name: label });
    const isReady = () => {
      expect(button.element()).toHaveProperty("disabled", false);
      expect(takesClicks(button)).toBe(true);
    };
    await vi.waitFor(isReady);
    // Not Playwright's click, which has no time between down and up.
    const pressed = button.element();
    const send = (Event: typeof MouseEvent, type: string) =>
      pressed.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, button: 0 }));
    send(PointerEvent, "pointerdown");
    send(MouseEvent, "mousedown");
    const newTitle = `${CSV} and import`;
    server.change("csv", { fingerprint: "csv-2" }, { title: newTitle });
    server.setDetails("csv", { description: "", fingerprint: "csv-2" });
    // A press can last longer than clicks are ignored after a change.
    await vi.waitFor(() => {
      expect(panel.element().innerHTML).toContain(newTitle);
      isReady();
    });
    send(PointerEvent, "pointerup");
    send(MouseEvent, "mouseup");
    send(MouseEvent, "click");
    await panel.hover();
    const newer = approval(["csv", "csv-2"]);
    expect(server.calls).not.toContainEqual(newer);
    await button.click();
    await vi.waitFor(() => expect(server.calls).toContainEqual(newer));
  },
);

it.each([
  ...PRESSES.filter(({ onPage }) => onPage).map((press) => ({ ...press, ...PLACES[0] })),
  ...PLACES.map((place) => ({ ...PRESSES[2]!, ...place })),
])(
  "$name ignores a click on a version that has only just appeared, in $place",
  async ({ name, tab, plan, onPage, button: label }) => {
    const id = `appearing ${name} ${tab}`.replaceAll(/\W+/g, "-");
    await using opened = await openPlan(id, tab, {
      tasks: [plannedTask("csv", CSV, plan)],
    });
    const { panel, server } = opened;
    if (onPage) await panel.getByRole("button", { name: CSV, exact: true }).click();
    const scope = scopeOf(tab, panel);
    const place = tab === "Tasks" ? panel.element() : document.body;
    const button = scope.getByRole("button", { name: label });
    await expect.element(button).toBeEnabled();
    await vi.waitFor(() => expect(takesClicks(button)).toBe(true));
    const newTitle = `${CSV} and import`;
    server.setDetails("csv", { description: "As TSV", fingerprint: "csv-2" });
    server.change("csv", { fingerprint: "csv-2" }, { title: newTitle });
    await vi.waitFor(() => {
      expect(place.innerHTML).toContain(newTitle);
      expect(button.element()).toHaveProperty("disabled", false);
      expect(takesClicks(button)).toBe(false);
      clickNow(button);
    });
    await panel.hover();
    expect(server.calls).toEqual([]);
    // Playwright waits until the button takes clicks.
    await button.click();
    await vi.waitFor(() => expect(server.calls).toEqual([approval(["csv", "csv-2"])]));
  },
);

it("a worker whose workspace could not be set up says why, in the list and on the page", async () => {
  const id = "failed-setup-reason";
  const reason = "Could not create the branch t3/export: it already exists.";
  const csv = {
    ...threadWithHistory(`${id}-csv`, 1),
    title: "Export worker",
    workerOf: ThreadId.make(id),
  };
  await using opened = await openPlan(id, "Tasks", {
    tasks: [plannedTask("csv", CSV, {}, workedBy(csv.id))],
    threads: () => [
      {
        ...csv,
        shell: {
          status: "failed",
          lastError: reason,
          lastErrorCode: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
          latestRunId: RunId.make("setup-run"),
        },
      },
    ],
  });
  const { panel } = opened;
  const retry = panel.getByRole("button", { name: `Try again: ${CSV}`, exact: true });
  await expect.element(panel.getByText(reason)).toBeVisible();
  await expect.element(retry).toBeVisible();
  await panel.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(panel.getByRole("button", { name: "Back to tasks" })).toBeVisible();
  await expect.element(panel.getByText(reason)).toBeVisible();
  await expect.element(retry).toBeVisible();
});

it("Withdraw and Try again ignore clicks for a moment once their rows moved", async () => {
  await using opened = await openPlan("moved-queue", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, { ...queued, problem: SIGNED_OUT }),
      plannedTask("speed", SPEED, queued),
      plannedTask("config", "Rename the config file", queued),
    ],
  });
  const { panel, server } = opened;
  const buttons = panel.getByRole("button", { name: /^(Withdraw|Try again)/ });
  await vi.waitFor(() => expect(takesClicks(withdrawOf(panel, SPEED))).toBe(true));
  for (const added of [
    plannedTask("notes", NOTES, { ...queued, problem: SIGNED_OUT }),
    plannedTask("settings", SETTINGS, queued),
  ]) {
    server.setTasks((tasks) => [added, ...tasks]);
    await vi.waitFor(() => {
      expect(rowOf(panel, added.title).elements()).toHaveLength(1);
      expect(takesClicks(withdrawOf(panel, SPEED))).toBe(false);
      clickNow(buttons);
    });
    await vi.waitFor(() => expect(takesClicks(withdrawOf(panel, SPEED))).toBe(true));
  }
  // It could not start, so it goes from below the others to above them.
  const { top } = withdrawOf(panel, SPEED).element().getBoundingClientRect();
  server.change("config", { problem: SIGNED_OUT });
  await vi.waitFor(() => {
    expect(withdrawOf(panel, SPEED).element().getBoundingClientRect().top).toBeGreaterThan(top);
    expect(takesClicks(withdrawOf(panel, SPEED))).toBe(false);
    clickNow(buttons);
  });
  await panel.hover();
  expect(server.calls).toEqual([]);
});

it.each([
  { name: "gets longer", before: "One", after: "One\nTwo\nThree", sent: [] },
  { name: "has loaded", before: null, after: "One\nTwo\nThree\nFour\nFive\nSix", sent: [] },
  { name: "gets a refusal", before: "One", after: null, sent: [approval(["csv", "csv-1"])] },
])(
  "Withdraw and Try again ignore clicks for a moment when a description above them $name",
  async ({ name, before, after, sent }) => {
    const refused = { reason: "failed", message: "Its Linear issue could not be read." };
    await using opened = await openPlan(`above ${name}`.replaceAll(" ", "-"), "Tasks", {
      tasks: [
        plannedTask("csv", CSV, proposed),
        plannedTask("notes", NOTES, { ...queued, problem: SIGNED_OUT }),
        plannedTask("speed", SPEED, queued),
      ],
      descriptions: { csv: before },
      reply: () => Effect.succeed({ results: [{ id: "csv", refused }] }),
    });
    const { panel, server } = opened;
    const below = panel.getByRole("button", { name: /^(Withdraw|Try again)/ });
    const withdraw = withdrawOf(panel, SPEED);
    await toggleDescription(rowOf(panel, CSV));
    if (before === null) await expect.element(approveOf(panel, CSV)).toBeDisabled();
    else {
      await expect.element(panel.getByText(before)).toBeVisible();
      await vi.waitFor(() => expect(takesClicks(approveOf(panel, CSV))).toBe(true));
    }
    await vi.waitFor(() => expect(takesClicks(withdraw)).toBe(true));
    const { top } = withdraw.element().getBoundingClientRect();
    if (after === null) clickNow(approveOf(panel, CSV));
    else server.setDetails("csv", { description: after, fingerprint: "csv-1" });
    await vi.waitFor(() => {
      expect(withdraw.element().getBoundingClientRect().top).toBeGreaterThan(top);
      expect(takesClicks(withdraw)).toBe(false);
      clickNow(below);
    });
    await panel.hover();
    expect(server.calls).toEqual(sent);
  },
);

it.each<{
  what: string;
  place: string;
  tab: "Tasks" | "Threads";
  plan: Partial<InitiativeTaskPlan>;
}>([
  {
    what: "Try again",
    place: "the Tasks tab",
    tab: "Tasks",
    plan: { ...queued, problem: SIGNED_OUT },
  },
  { what: "Withdraw", place: "the Tasks tab", tab: "Tasks", plan: queued },
  ...PLACES.map((entry) => ({ what: "Approve", plan: proposed, ...entry })),
])(
  "$what in $place ignores clicks for a moment when rows move and their total height stays",
  async ({ what, tab, plan }) => {
    const long =
      "Update the tests of the import wizard so that they keep all user settings, and check that no exported field changes on Windows or macOS";
    await using opened = await openPlan(`same total ${what} ${tab}`.replaceAll(" ", "-"), tab, {
      tasks: [
        plannedTask("csv", CSV, { ...plan, expectedFiles: ["docs"] }),
        plannedTask("notes", NOTES, plan),
        plannedTask("speed", SPEED, { ...plan, expectedFiles: ["src"] }),
        plannedTask("long", long, { ...proposed, expectedFiles: ["docs"] }),
      ],
    });
    const { panel, server } = opened;
    await page.viewport(1400, 1200);
    await setPanelWidth(panel, 370);
    const scope = scopeOf(tab, panel);
    const buttons = [CSV, NOTES, SPEED].map((title) =>
      rowOf(scope, title).getByRole("button", { name: new RegExp(`^${what}`) }),
    );
    const below =
      tab === "Tasks" ? panel.getByRole("button", { name: "New task" }) : rowOf(scope, long);
    const bottom = () => below.element().getBoundingClientRect().bottom;
    const places = () => buttons.map((button) => button.element().getBoundingClientRect());
    await vi.waitFor(() => expect(buttons.map(takesClicks)).toEqual([true, true, true]));
    const before = { bottom: bottom(), places: places() };
    // The line that names it goes from the first row to the third.
    const ready = await onceResized(
      rowOf(scope, CSV),
      () => server.change("long", { expectedFiles: ["src"], fingerprint: "long-2" }),
      () => {
        const now = places();
        const moved = before.places.flatMap(({ top }, index) =>
          now[index]!.top < top ? [index] : [],
        );
        expect(moved).toContain(1);
        expect(bottom()).toBe(before.bottom);
        const takingClicks = moved.filter((index) => takesClicks(buttons[index]!));
        for (const index of moved) {
          const { x, y, width, height } = before.places[index]!;
          const hit = document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
          hit?.click();
        }
        return takingClicks;
      },
    );
    await panel.hover();
    expect(server.calls).toEqual([]);
    expect(ready).toEqual([]);
  },
);

it("the Tasks tab ignores clicks for a moment when waiting suggestions wrap the tabs above it", async () => {
  await using opened = await openPlan("suggestions-wrap", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("notes", NOTES, proposed)],
    suggestions: true,
  });
  const { panel, server } = opened;
  const buttons = [
    approveOf(panel, CSV),
    approveOf(panel, NOTES),
    panel.getByRole("button", { name: "More workers at once" }),
  ];
  const top = () => buttons[0]!.element().getBoundingClientRect().top;
  const linear = panel.getByRole("button", { name: /^Linear/ });
  const suggest = async (count: number) => {
    server.setWaitingSuggestions(count);
    const shown = count === 0 ? "" : `${count}`;
    await vi.waitFor(
      () => expect(linear.element().textContent?.replaceAll(/\D/g, "")).toBe(shown),
      { interval: 1 },
    );
  };
  // Where the number wraps the tabs depends on the font.
  const wrapsAt = async (width: number) => {
    await setPanelWidth(panel, width);
    await suggest(0);
    const before = top();
    await suggest(12);
    return top() !== before;
  };
  let width = 380;
  while (!(await wrapsAt(width))) {
    width -= 6;
    expect(width).toBeGreaterThan(280);
  }
  await suggest(0);
  for (const [count, places] of [
    [12, "lower"],
    [0, "higher"],
  ] as const) {
    await vi.waitFor(() => expect(buttons.map(takesClicks)).toEqual([true, true, true]));
    const before = top();
    await suggest(count);
    expect(buttons.map(takesClicks)).toEqual([false, false, false]);
    expect(top() > before ? "lower" : "higher").toBe(places);
  }
});

it("the worker limit takes clicks unless it moved itself", async () => {
  await using opened = await openPlan("limit-clicks", "Tasks", {
    tasks: [plannedTask("notes", NOTES, queued), plannedTask("speed", SPEED, queued)],
    queue: { limit: 1, running: 1 },
  });
  const { panel, server } = opened;
  await setPanelWidth(panel, 370);
  const button = (name: string) => panel.getByRole("button", { name });
  const [fewer, more] = [button("Fewer workers at once"), button("More workers at once")];
  const withdraw = withdrawOf(panel, SPEED);
  const topOf = (target: Locator) => target.element().getBoundingClientRect().top;
  const allTakeClicks = () =>
    vi.waitFor(() => expect([fewer, more, withdraw].map(takesClicks)).toEqual([true, true, true]));
  await allTakeClicks();
  const before = { limit: topOf(more), row: topOf(withdraw) };
  await fewer.click();
  await expect.element(panel.getByText("Nothing new starts")).toBeVisible();
  // Its line does not fit beside the field, and moves nothing all the same.
  expect({ limit: topOf(more), row: topOf(withdraw) }).toEqual(before);
  expect([more, withdraw].map(takesClicks)).toEqual([true, true]);
  clickNow(more);
  const saved = [0, 1].map((limit) => ({
    method: "initiativePlan.setWorkerLimit",
    input: { limit },
  }));
  await vi.waitFor(() => expect(server.calls).toEqual(saved));

  // Rows below move, and the field does not.
  server.setTasks((tasks) => tasks.slice(1));
  await vi.waitFor(() => {
    expect(topOf(withdraw)).toBeLessThan(before.row);
    expect(takesClicks(withdraw)).toBe(false);
    clickNow(withdraw);
  });
  expect(takesClicks(more)).toBe(true);

  using _pause = answerRpc(WS_METHODS.initiativesChangeStatus, () =>
    Effect.fail(new InitiativeError({ reason: "failed", message: "It could not be paused." })),
  );
  const movedBy = async (name: string) => {
    await allTakeClicks();
    const top = topOf(more);
    await button(name).click();
    await vi.waitFor(() => {
      expect(topOf(more)).not.toBe(top);
      expect(takesClicks(more)).toBe(false);
      clickNow(more);
    });
  };
  await movedBy("Pause");
  await movedBy("Dismiss");
  await panel.hover();
  expect(server.calls).toEqual(saved);
});

it("the worker limit ignores clicks when a shorter list scrolls it under the pointer", async () => {
  const more = Array.from({ length: 26 }, (_, index) =>
    plannedTask(`more-${index}`, `Follow-up ${index}`, queued),
  );
  await using opened = await openPlan("limit-scroll", "Tasks", {
    tasks: [plannedTask("speed", SPEED, queued), ...more],
    queue: { limit: 0 },
  });
  const { panel, server } = opened;
  const raise = panel.getByRole("button", { name: "More workers at once" });
  const topOf = (target: Locator) => target.element().getBoundingClientRect().top;
  await vi.waitFor(() => expect(takesClicks(raise)).toBe(true));
  const view = panel.element().querySelector("[data-tasks-view]")!;
  const place = topOf(raise);
  view.scrollTop = topOf(withdrawOf(panel, SPEED)) - place;
  await panel.hover();
  expect(topOf(raise)).toBeLessThan(place);
  server.setTasks((tasks) => tasks.slice(0, 1));
  await vi.waitFor(() => {
    expect(topOf(raise)).toBe(place);
    expect(takesClicks(raise)).toBe(false);
    clickNow(raise);
  });
  await panel.hover();
  expect(server.calls).toEqual([]);
  await vi.waitFor(() => expect(takesClicks(raise)).toBe(true));
});

it("the worker limit goes back to 0 at once in a narrow panel that is scrolled a little", async () => {
  await using opened = await openPlan("limit-back", "Tasks", {
    tasks: Array.from({ length: 26 }, (_, index) =>
      plannedTask(`more-${index}`, `Follow-up ${index}`, queued),
    ),
    queue: { limit: 0 },
  });
  const { panel, server } = opened;
  await setPanelWidth(panel, 370);
  const view = panel.element().querySelector("[data-tasks-view]")!;
  const [fewer, more] = ["Fewer workers at once", "More workers at once"].map((name) =>
    panel.getByRole("button", { name }),
  );
  await page.viewport(1400, window.innerHeight + view.scrollHeight - view.clientHeight - 8);
  view.scrollTop = 8;
  await vi.waitFor(() => expect(takesClicks(more!)).toBe(true));
  expect(view.scrollTop).toBe(8);
  await more!.click();
  expect(takesClicks(fewer!)).toBe(true);
  clickNow(fewer!);
  await vi.waitFor(() =>
    expect(server.calls.map(({ input }) => input)).toEqual([{ limit: 1 }, { limit: 0 }]),
  );
});

it("Save takes clicks right after a shorter description moved the view", async () => {
  await using opened = await openPlan("short-text", "Tasks", { tasks: [] });
  const { panel } = opened;
  await page.viewport(1400, 420);
  await panel.getByRole("button", { name: "New task" }).click();
  const view = panel.element().querySelector("[data-tasks-view]")!;
  await userEvent.fill(panel.getByRole("textbox", { name: "Title" }), SPEED);
  const description = panel.getByRole("textbox", { name: "Description" });
  await userEvent.fill(description, "line\n".repeat(11));
  const save = panel.getByRole("button", { name: "Save", exact: true });
  const blocks = () => getComputedStyle(save.element()).pointerEvents === "none";
  // Opening the page blocks clicks for a moment too.
  await vi.waitFor(() => expect(blocks()).toBe(false));
  view.scrollTop = view.scrollHeight;
  await panel.hover();
  await vi.waitFor(() => expect(blocks()).toBe(false));
  const scrolled = view.scrollTop;
  expect(scrolled).toBeGreaterThan(0);
  // Not `fill`, which scrolls to the field first.
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}x");
  await vi.waitFor(() => expect(view.scrollTop).toBeLessThan(scrolled));
  expect(blocks()).toBe(false);
});

it("a task that its closed Linear issue finished reopens, also with a deleted worker", async () => {
  const { id: workerId } = threadWithHistory("reopen-worker", 1);
  const closed = (outcome: "done" | "canceled", lastTurnFailed?: true) => ({
    ...workedBy(workerId, { gone: "deleted", ...(lastTurnFailed && { lastTurnFailed }) }),
    linear: { state: { name: "Closed", type: "completed" }, mark: null, outcome },
  });
  await using opened = await openPlan("reopen", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, {}, closed("done")),
      plannedTask("notes", NOTES, {}, closed("canceled")),
      plannedTask("speed", SPEED, {}, closed("done", true)),
    ],
  });
  const { panel } = opened;
  await panel.getByRole("button", { name: /^Finished/ }).click();
  // Only the failed worker's task holds others back until it is marked done.
  for (const [title, markDone] of [
    [CSV, 0],
    [NOTES, 0],
    [SPEED, 1],
  ] as const) {
    await panel.getByRole("button", { name: `Actions for ${title}` }).click();
    await expect.element(page.getByRole("menuitem", { name: "Reopen" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Mark done" }).elements()).toHaveLength(markDone);
    await userEvent.keyboard("{Escape}");
    await panel.getByRole("button", { name: title, exact: true }).click();
    await expect.element(panel.getByRole("button", { name: "Reopen" })).toBeVisible();
    expect(panel.getByRole("button", { name: "Mark done" }).elements()).toHaveLength(markDone);
    await panel.getByRole("button", { name: "Back to tasks" }).click();
  }
});

it("reads pull requests for overlaps only where tasks may change the same files", async () => {
  const read: Array<number> = [];
  using _summaries = answerRpc(WS_METHODS.pullRequestsSummary, ({ number }: { number: number }) => {
    read.push(number);
    return Effect.succeed({
      ...pullRequest(number, "open"),
      provider: "github",
      title: "Old change",
      headBranch: "old",
      baseBranch: "main",
      updatedAt: "2026-03-17T19:12:28.000Z",
    });
  });
  const old = [470, 471, 472, 473].map((number) =>
    plannedTask(
      `old-${number}`,
      `Old draft ${number}`,
      { fingerprint: null },
      workedBy(threadWithHistory(`old-worker-${number}`, 1).id, {
        gone: "archived",
        pullRequests: [pullRequest(number, "open")],
      }),
    ),
  );
  await using opened = await openPlan("no-reads", "Threads", {
    tasks: [...old, plannedTask("csv", CSV, proposed)],
  });
  const { panel, server } = opened;
  await vi.waitFor(() => expect(takesClicks(approveOf(page, CSV))).toBe(true));
  await panel.hover();
  expect(read).toEqual([]);
  server.change("old-470", { expectedFiles: ["src"] });
  server.change("csv", { expectedFiles: ["src/csv.ts"] });
  await expect.element(rowOf(page, CSV)).toMatchTextContent("Old draft 470");
  await panel.hover();
  expect(new Set(read)).toEqual(new Set([470]));
});

it("no place approves a task while its text has unsaved changes here", async () => {
  await using opened = await openPlan("unsaved", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, proposed),
      plannedTask("notes", NOTES, proposed),
      plannedTask("settings", SETTINGS, { ...queued, problem: SIGNED_OUT }),
      plannedTask("speed", SPEED),
    ],
  });
  const { panel, server, show } = opened;
  const edit = async (task: string, field: "Title" | "Description", text: string) => {
    await rowOf(panel, task).getByRole("button", { name: task, exact: true }).click();
    await userEvent.fill(panel.getByRole("textbox", { name: field, exact: true }), text);
    await panel.getByRole("button", { name: "Back to tasks" }).click();
  };
  const menuApprove = page.getByRole("menuitem", { name: "Approve", exact: true });
  const openMenu = () => panel.getByRole("button", { name: `Actions for ${SPEED}` }).click();
  await edit(CSV, "Title", "Mine");
  await edit(SETTINGS, "Title", "Mine as well");
  await edit(SPEED, "Description", "My text");
  const blocked = async (scope: Scope) => {
    await expect.element(approveOf(scope, CSV)).toBeDisabled();
    await expect.element(rowOf(scope, CSV)).toMatchTextContent(/unsaved/i);
    await expect.element(approveAll(scope)).toBeDisabled();
    await expect.element(approveOf(scope, NOTES)).toBeEnabled();
    await expect.element(rowOf(scope, NOTES)).not.toMatchTextContent(/unsaved/i);
  };
  await blocked(panel);
  await expect.element(rowOf(panel, SETTINGS)).toMatchTextContent(/unsaved/i);
  await expect
    .element(rowOf(panel, SETTINGS).getByRole("button", { name: /^Try again/ }))
    .toBeDisabled();
  await expect.element(rowOf(panel, SPEED)).toMatchTextContent(/unsaved/i);
  await openMenu();
  await expect.element(menuApprove).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await show("Threads");
  await blocked(page);
  await show("Tasks");

  // Saved elsewhere just as it was typed here, so nothing is unsaved.
  server.change("csv", { fingerprint: "csv-2" }, { title: "Mine" });
  server.setDetails("csv", { description: "", fingerprint: "csv-2" });
  server.setDetails("speed", { description: "My text", fingerprint: "speed-2" });
  server.change("speed", { fingerprint: "speed-2" });
  await expect.element(approveOf(panel, "Mine")).toBeEnabled();
  await expect.element(rowOf(panel, SPEED)).not.toMatchTextContent(/unsaved/i);
  await openMenu();
  await menuApprove.click();
  await approveAll(panel).click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      approval(["speed", "speed-2"]),
      approval(["csv", "csv-2"], ["notes", "notes-1"]),
    ]),
  );
});

it("an overlap is named on the other task too, wherever that one is", async () => {
  const working = "Rename the config file";
  const merged = "Shorten the help text";
  const keptActive = "Move the docs";
  await using opened = await openPlan("overlapping", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, { ...proposed, expectedFiles: ["src"] }),
      plannedTask("speed", SPEED, { ...queued, expectedFiles: ["src/search"] }),
      plannedTask("notes", NOTES, {
        ...queued,
        problem: SIGNED_OUT,
        expectedFiles: ["src/notes"],
      }),
      plannedTask(
        "config",
        working,
        { fingerprint: null, expectedFiles: ["src/config"] },
        workedBy(threadWithHistory("overlapping-config", 1).id),
      ),
      // Their pull requests are merged, but the threads go on.
      ...[
        { id: "help", title: merged, file: "src/help" },
        { id: "docs", title: keptActive, file: "src/docs" },
      ].map(({ id, title, file }, index) =>
        plannedTask(
          id,
          title,
          { fingerprint: null, expectedFiles: [file] },
          workedBy(threadWithHistory(`overlapping-${id}`, 1).id, {
            pullRequests: [pullRequest(index + 1, "merged")],
          }),
        ),
      ),
    ],
    threads: (root) => [
      looseWorker(root, "config", "Config worker"),
      running(looseWorker(root, "help", "Help worker")),
      {
        ...looseWorker(root, "docs", "Docs worker"),
        shell: { settledOverride: "active", settledAt: null },
      },
    ],
  });
  const { panel } = opened;
  await expect.element(rowOf(panel, CSV)).toMatchTextContent(SPEED);
  await expect.element(rowOf(panel, merged)).toMatchTextContent("Working");
  await expect.element(rowOf(panel, keptActive)).toMatchTextContent("In review");
  await vi.waitFor(() =>
    expect(
      [SPEED, NOTES, working, merged, keptActive].filter(
        (title) => rowOf(panel, title).element().textContent?.includes(CSV) !== true,
      ),
    ).toEqual([]),
  );
  await rowOf(panel, working).getByRole("button", { name: working, exact: true }).click();
  await expect.element(panel.getByRole("button", { name: "Mark done" })).toBeVisible();
  await expect.element(panel).toMatchTextContent(CSV);
});

it("with its description open, a task is approved only as the title and the description agree", async () => {
  await using opened = await openPlan("agreeing", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("notes", NOTES, proposed)],
    descriptions: { csv: null },
  });
  const { panel, server } = opened;
  const approve = approveOf(panel, CSV);
  const blocked = async () => {
    await expect.element(approve).toBeDisabled();
    await expect.element(approveAll(panel)).toBeDisabled();
    await expect.element(approveOf(panel, NOTES)).toBeEnabled();
  };
  const allowed = async () => {
    await expect.element(approve).toBeEnabled();
    await expect.element(approveAll(panel)).toBeEnabled();
  };
  await expect.element(approve).toBeEnabled();
  await toggleDescription(rowOf(panel, CSV));
  await blocked();
  server.setDetails("csv", { description: "As CSV", fingerprint: "csv-1" });
  await expect.element(panel.getByText("As CSV")).toBeVisible();
  await allowed();
  server.change("csv", { fingerprint: "csv-2" }, { title: `${CSV} and import` });
  await expect.element(rowOf(panel, `${CSV} and import`)).toBeVisible();
  await blocked();
  server.setDetails("csv", { description: "As TSV", fingerprint: "csv-2" });
  await expect.element(panel.getByText("As TSV")).toBeVisible();
  await allowed();
  // The description can also be the first to change.
  server.setDetails("csv", { description: "As JSON", fingerprint: "csv-3" });
  await expect.element(panel.getByText("As JSON")).toBeVisible();
  await blocked();
  server.change("csv", { fingerprint: "csv-3" });
  await allowed();
  await vi.waitFor(() => expect(takesClicks(approve)).toBe(true));
  await clickBeforeDrawn(
    server.initiative.id,
    () => server.change("csv", { fingerprint: "csv-4" }),
    () => clickNow(approve),
  );
  await vi.waitFor(() => expect(server.calls).toEqual([approval(["csv", "csv-3"])]));
});

it("with its description open, a task is started without a dependency only as the two agree", async () => {
  await using opened = await openPlan("agreeing-without", "Tasks", {
    tasks: [
      plannedTask("notes", NOTES),
      plannedTask("csv", CSV, {
        ...proposed,
        approval: "changed",
        waitsFor: [InitiativeTaskId.make("notes")],
        openWaits: [InitiativeTaskId.make("notes")],
      }),
    ],
    descriptions: { csv: null },
  });
  const { panel, server } = opened;
  await toggleDescription(rowOf(panel, CSV));
  server.setDetails("csv", { description: "As CSV", fingerprint: "csv-1" });
  await expect.element(panel.getByText("As CSV")).toBeVisible();
  server.change("csv", { fingerprint: "csv-2" }, { title: `${CSV} and import` });
  const menu = panel.getByRole("button", { name: `Actions for ${CSV} and import` });
  const start = page.getByRole("menuitem", { name: `Start without waiting for ${NOTES}` });
  await menu.click();
  await expect.element(start).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  server.setDetails("csv", { description: "As TSV", fingerprint: "csv-2" });
  await expect.element(panel.getByText("As TSV")).toBeVisible();
  await menu.click();
  await start.click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      {
        method: "initiativePlan.approve",
        input: { tasks: [{ id: "csv", fingerprint: "csv-2", withoutWaitingFor: "notes" }] },
      },
    ]),
  );
});

it("tasks nobody proposed are approved from their menu and page, and withdrawn until they start", async () => {
  await using opened = await openPlan("by-hand", "Tasks", {
    tasks: [
      plannedTask("csv", CSV),
      plannedTask("speed", SPEED),
      plannedTask("notes", NOTES, { ...queued, starting: true }),
    ],
    reply: (save, index) => (index === 2 ? refusedChange("Its worker is being started.") : save),
  });
  const { panel, server, act } = opened;
  const open = panel.getByRole("list", { name: "Open tasks" });
  await expect.element(rowOf(panel, NOTES)).toMatchTextContent("Starting");
  await expect.element(withdrawOf(panel, NOTES)).not.toBeInTheDocument();
  await panel.getByRole("button", { name: `Actions for ${CSV}` }).click();
  await expect.element(page.getByRole("menuitem", { name: "Approve" })).toBeVisible();
  // Another person changes the description while the menu is open. The marker shows it arrived.
  server.setDetails("csv", { description: "As TSV", fingerprint: "csv-2" });
  server.change("csv", { fingerprint: "csv-2" });
  server.change("notes", {}, { title: `${NOTES} again` });
  await vi.waitFor(() => expect(panel.element().textContent).toContain(`${NOTES} again`));
  await page.getByRole("menuitem", { name: "Approve" }).click();
  await vi.waitFor(() => expect(server.calls).toEqual([approval(["csv", "csv-1"])]));
  await expect.element(failurePopUp("Could not approve").getByText(CHANGED_MESSAGE)).toBeVisible();
  await act(CSV, "Approve");
  await expect.element(rowOf(open, CSV)).not.toBeInTheDocument();
  await withdrawOf(panel, CSV).click();
  await expect
    .element(
      failurePopUp("Could not take it out of the queue").getByText("Its worker is being started."),
    )
    .toBeVisible();
  await withdrawOf(panel, CSV).click();
  await expect.element(rowOf(open, CSV)).toMatchTextContent("To do");

  await rowOf(open, SPEED).getByRole("button", { name: SPEED, exact: true }).click();
  const approve = panel.getByRole("button", { name: "Approve", exact: true });
  const title = panel.getByRole("textbox", { name: "Title", exact: true });
  await expect.element(approve).toBeEnabled();
  await userEvent.fill(title, "Mine");
  await expect.element(approve).toBeDisabled();
  await userEvent.fill(title, SPEED);
  await expect.element(approve).toBeEnabled();
  const description = panel.getByRole("textbox", { name: "Description", exact: true });
  await userEvent.fill(description, "Mine");
  await expect.element(approve).toBeDisabled();
  await userEvent.fill(description, "");
  await expect.element(approve).toBeEnabled();
  server.setDetails("speed", { description: "Faster", fingerprint: "speed-2" });
  await expect.element(approve).toBeDisabled();
  server.change("speed", { fingerprint: "speed-2" });
  await approve.click();
  await panel.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect.element(approve).toBeVisible();
  const withdrawal = (id: string) => ({ method: "initiativePlan.withdraw", input: { id } });
  expect(server.calls).toEqual([
    approval(["csv", "csv-1"]),
    approval(["csv", "csv-2"]),
    withdrawal("csv"),
    withdrawal("csv"),
    approval(["speed", "speed-2"]),
    withdrawal("speed"),
  ]);
});

it.each([
  { press: "Ask for changes", other: "Put on hold", failure: "Could not send back", hold: {} },
  {
    press: "Put on hold",
    other: "Ask for changes",
    failure: "Could not put on hold",
    hold: { hold: true },
  },
])(
  "$press takes the chosen proposals together, and the note stays when that fails",
  async (way) => {
    await using opened = await openPlan(`sending-${way.press.replaceAll(" ", "-")}`, "Tasks", {
      tasks: [
        plannedTask("csv", CSV, proposed),
        plannedTask("speed", SPEED, proposed),
        plannedTask("notes", NOTES, proposed),
      ],
      reply: (save, index) => (index === 0 ? refusedChange("Nothing was changed.") : save),
    });
    const { panel, show, server } = opened;
    const chosen = (title: string) => rowOf(panel, title).getByRole("checkbox");
    const note = panel.getByRole("textbox", { name: "Note (optional)", exact: true });
    const send = panel.getByRole("button", { name: `${way.press} (2)`, exact: true });
    const otherWay = panel.getByRole("button", { name: `${way.other} (2)`, exact: true });
    await panel.getByRole("button", { name: "Send back", exact: true }).click();
    for (const title of [CSV, SPEED, NOTES]) await expect.element(chosen(title)).toBeChecked();
    await expect.element(panel.getByRole("button", { name: /^Approve/ })).not.toBeInTheDocument();
    await chosen(SPEED).click();
    // Proposed after the choice was made.
    server.setTasks((tasks) => [...tasks, plannedTask("settings", SETTINGS, proposed)]);
    await expect.element(chosen(SETTINGS)).not.toBeChecked();
    await userEvent.fill(note, "x".repeat(2_001));
    await expect.element(send).toBeDisabled();
    await expect.element(otherWay).toBeDisabled();
    await userEvent.fill(note, "x".repeat(2_000));
    await expect.element(send).toBeEnabled();
    const text = "Split the export by format";
    await userEvent.fill(note, text);
    await send.click();
    await expect.element(failurePopUp(way.failure).getByText("Nothing was changed.")).toBeVisible();
    await show("Threads");
    await show("Tasks");
    await expect.element(note).toHaveValue(text);
    await expect.element(chosen(CSV)).toBeChecked();
    await expect.element(chosen(SPEED)).not.toBeChecked();
    await send.click();
    await expect.element(waitingFor(panel, 2)).toBeVisible();
    await expect.element(note).not.toBeInTheDocument();
    await expect.element(approveOf(panel, SPEED)).toBeVisible();
    const sent = {
      method: "initiativePlan.sendBack",
      input: { ids: ["csv", "notes"], note: text, ...way.hold },
    };
    expect(server.calls).toEqual([sent, sent]);
  },
);

/** What is sent when the chosen tasks are put on hold or changes are asked for. */
const sentBack = (ids: ReadonlyArray<string>, more: object) => ({
  method: "initiativePlan.sendBack",
  input: { ids, ...more },
});
const putOnHold = (within: Locator, count: number) =>
  within.getByRole("button", { name: `Put on hold (${count})`, exact: true });
const notWaiting = (title: string) =>
  failurePopUp("Could not put on hold").getByText(`"${title}" isn't waiting for your approval.`);

const hasLeft = (title: string) =>
  failurePopUp("Could not put on hold").getByText(
    `Nothing was put on hold. No longer waiting for your approval: ${title}. You can now put the rest on hold.`,
  );

it("a hold stops once for a chosen task that was decided elsewhere, then takes the others", async () => {
  await using opened = await openPlan("decided-elsewhere", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, proposed),
      plannedTask("speed", SPEED, proposed),
      plannedTask("notes", NOTES, proposed),
    ],
    reply: (save, index) => (index === 0 ? refusedChange("Nothing was changed.") : save),
  });
  const { panel, server } = opened;
  const chosen = (title: string) => rowOf(panel, title).getByRole("checkbox");
  const note = panel.getByRole("textbox", { name: "Note (optional)", exact: true });
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  await chosen(NOTES).click();
  await userEvent.fill(note, "Not yet");
  server.change("speed", queued);
  await expect.element(heading(panel, "Queued", 1)).toBeVisible();
  await putOnHold(panel, 1).click();
  await expect.element(hasLeft(SPEED)).toBeVisible();
  expect(server.calls).toEqual([]);
  await expect.element(note).toHaveValue("Not yet");
  await expect.element(chosen(CSV)).toBeChecked();
  await expect.element(chosen(NOTES)).not.toBeChecked();
  await putOnHold(panel, 1).click();
  await expect
    .element(failurePopUp("Could not put on hold").getByText("Nothing was changed."))
    .toBeVisible();
  await putOnHold(panel, 1).click();
  await expect.element(heading(panel, "On hold", 1)).toBeVisible();
  const held = sentBack(["csv"], { note: "Not yet", hold: true });
  expect(server.calls).toEqual([held, held]);
});

it("a hold never takes a chosen task that left the list, also once it waits again in another window", async () => {
  const lists = holdLists();
  await using opened = await openPlan("two-windows", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
    readTasks: lists.readTasks,
  });
  const { panel, server } = opened;
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  await expect.element(putOnHold(panel, 2)).toBeVisible();
  server.change("speed", queued);
  await expect.element(putOnHold(panel, 1)).toBeVisible();
  lists.hold();
  server.change("speed", proposed);
  await putOnHold(panel, 1).click();
  await expect.element(hasLeft(SPEED)).toBeVisible();
  lists.release();
  await expect.element(rowOf(panel, SPEED).getByRole("checkbox")).not.toBeChecked();
  await putOnHold(panel, 1).click();
  await expect.element(heading(panel, "On hold", 1)).toBeVisible();
  expect(server.calls).toEqual([sentBack(["csv"], { hold: true })]);
});

it("the server refuses a hold for a task that leaves the list later, and asking for changes needs no refusal", async () => {
  const lists = holdLists();
  await using opened = await openPlan("leaving-later", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
    readTasks: lists.readTasks,
  });
  const { panel, server } = opened;
  const sendBack = panel.getByRole("button", { name: "Send back", exact: true });
  await sendBack.click();
  await expect.element(putOnHold(panel, 2)).toBeVisible();
  lists.hold();
  server.change("speed", queued);
  await putOnHold(panel, 2).click();
  await expect.element(notWaiting(SPEED)).toBeVisible();
  lists.release();
  await putOnHold(panel, 1).click();
  await expect.element(hasLeft(SPEED)).toBeVisible();
  await putOnHold(panel, 1).click();
  await expect.element(heading(panel, "On hold", 1)).toBeVisible();

  server.setTasks((tasks) => [
    ...tasks,
    plannedTask("notes", NOTES, proposed),
    plannedTask("settings", SETTINGS, proposed),
  ]);
  await sendBack.click();
  server.change("settings", queued);
  await panel.getByRole("button", { name: "Ask for changes (1)", exact: true }).click();
  await expect.element(waitingFor(panel, 1)).not.toBeInTheDocument();
  expect(server.calls).toEqual([
    sentBack(["csv", "speed"], { hold: true }),
    sentBack(["csv"], { hold: true }),
    sentBack(["notes"], {}),
  ]);
});

it("a hold leaves out a chosen task that the user is deciding about elsewhere in the app", async () => {
  const answered = Deferred.makeUnsafe<void>();
  await using opened = await openPlan("deciding", "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)],
    reply: (save, index) =>
      index === 0 ? Deferred.await(answered).pipe(Effect.andThen(save)) : save,
  });
  const { panel, server, act } = opened;
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  await expect.element(putOnHold(panel, 2)).toBeVisible();
  await act(SPEED, "Mark done");
  await expect.element(rowOf(panel, SPEED).getByRole("checkbox")).not.toBeChecked();
  await putOnHold(panel, 1).click();
  await expect.element(heading(panel, "On hold", 1)).toBeVisible();
  Deferred.doneUnsafe(answered, Effect.void);
  expect(server.calls.at(-1)).toEqual(sentBack(["csv"], { hold: true }));
});

it("a task on hold shows its note, and is taken off hold or approved from its row and its page", async () => {
  const NOTE = "After the launch";
  await using opened = await openPlan("on-hold", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, onHold(NOTE)),
      plannedTask("speed", SPEED, onHold("")),
      plannedTask("notes", NOTES, onHold(NOTE)),
      plannedTask("settings", SETTINGS, onHold(NOTE)),
    ],
    reply: (save, index) => (index === 0 ? refusedChange("Nothing was changed.") : save),
  });
  const { panel, server, act } = opened;
  await expect.element(heading(panel, "On hold", 4)).toBeVisible();
  await expect.element(rowOf(panel, CSV)).toMatchTextContent(NOTE);
  await expect.element(waitingFor(panel, 1)).not.toBeInTheDocument();
  // In no other list too.
  const openTasks = panel.getByRole("list", { name: "Open tasks" });
  await expect.element(openTasks.getByRole("listitem")).not.toBeInTheDocument();
  const takeOff = rowOf(panel, CSV).getByRole("button", { name: `Take off hold: ${CSV}` });
  await takeOff.click();
  await expect
    .element(failurePopUp("Could not take off hold").getByText("Nothing was changed."))
    .toBeVisible();
  await takeOff.click();
  await expect.element(waitingFor(panel, 1)).toBeVisible();
  await expect.element(approveOf(panel, CSV)).toBeVisible();
  await expect.element(rowOf(panel, CSV)).not.toMatchTextContent(NOTE);

  await act(SPEED, "Approve");
  await expect.element(heading(panel, "Queued", 1)).toBeVisible();

  await panel.getByRole("button", { name: NOTES, exact: true }).click();
  await expect.element(panel.getByText(NOTE)).toBeVisible();
  await expect.element(panel.getByText("On hold", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await panel.getByRole("button", { name: "Withdraw", exact: true }).click();
  await panel.getByRole("button", { name: "Back to tasks" }).click();

  await panel.getByRole("button", { name: SETTINGS, exact: true }).click();
  await panel.getByRole("button", { name: "Take off hold", exact: true }).click();
  await expect.element(panel.getByText("Waiting for your approval")).toBeVisible();
  await expect.element(panel.getByText(NOTE)).not.toBeInTheDocument();
  const takenOff = (id: string) => ({ method: "initiativePlan.takeOffHold", input: { id } });
  expect(server.calls).toEqual([
    takenOff("csv"),
    takenOff("csv"),
    approval(["speed", "speed-1"]),
    approval(["notes", "notes-1"]),
    { method: "initiativePlan.withdraw", input: { id: "notes" } },
    takenOff("settings"),
  ]);
});

it("nothing can be put on hold on a server that would tell the coordinator", async () => {
  await using opened = await openPlan("no-holds", "Tasks", {
    holdsTasks: false,
    tasks: [plannedTask("csv", CSV, proposed)],
  });
  const { panel, server } = opened;
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  const ask = panel.getByRole("button", { name: "Ask for changes (1)", exact: true });
  await expect.element(ask).toBeVisible();
  await expect.element(panel.getByRole("button", { name: /^Put on hold/ })).not.toBeInTheDocument();
  await ask.click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([{ method: "initiativePlan.sendBack", input: { ids: ["csv"] } }]),
  );
});

it("the card forgets what was chosen to send back once nothing waits, not while it reads again", async () => {
  const stopped = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const readAgain = Deferred.makeUnsafe<void>();
  let reads = 0;
  await using opened = await openPlan("forgetting", "Threads", {
    tasks: [plannedTask("csv", CSV, proposed)],
    readTasks: (live) => {
      reads += 1;
      return reads === 1
        ? Stream.merge(live, Stream.fromEffect(Deferred.await(stopped)))
        : Stream.unwrap(Deferred.await(readAgain).pipe(Effect.as(live)));
    },
  });
  const { server } = opened;
  const note = page.getByRole("textbox", { name: /note/i });
  await page.getByRole("button", { name: "Send back", exact: true }).click();
  await userEvent.fill(note, "Split it");
  Deferred.doneUnsafe(stopped, refusedChange(LIST_FAILED));
  await retry(page).click();
  await vi.waitFor(() => expect(reads).toBe(2));
  await expect.element(note).toHaveValue("Split it");
  Deferred.doneUnsafe(readAgain, Effect.void);
  await expect.element(retry(page)).not.toBeInTheDocument();
  await expect.element(note).toHaveValue("Split it");

  server.setTasks(() => []);
  await expect.element(rowOf(page, CSV)).not.toBeInTheDocument();
  server.setTasks(() => [plannedTask("notes", NOTES, proposed)]);
  await expect.element(rowOf(page, NOTES)).toBeVisible();
  await vi.waitFor(() => {
    expect(note.elements()).toHaveLength(0);
    expect(approveOf(page, NOTES).elements()).toHaveLength(1);
  });
  expect(server.calls).toEqual([]);
});

it("the worker limit saves the last number, and shows the server's again when that fails", async () => {
  const replies = Array.from({ length: 3 }, () => Deferred.makeUnsafe<void>());
  await using opened = await openPlan("limiting", "Tasks", {
    tasks: [],
    queue: { limit: 3, running: 2 },
    reply: (save, index) =>
      Deferred.await(replies[index]!).pipe(
        Effect.andThen(index === 2 ? refusedChange("The disk is full.") : save),
      ),
  });
  const { panel, server } = opened;
  const limit = panel.getByRole("textbox", { name: "Workers at once" });
  const set = async (value: string) => {
    await userEvent.fill(limit, value);
    await userEvent.tab();
    await expect.element(limit).toHaveValue(value);
  };
  const sent = (...limits: ReadonlyArray<number>) =>
    vi.waitFor(() =>
      expect(server.calls).toEqual(
        limits.map((value) => ({
          method: "initiativePlan.setWorkerLimit",
          input: { limit: value },
        })),
      ),
    );
  await expect.element(limit).toHaveValue("3");
  await expect.element(panel.getByText("2 running")).toBeVisible();
  await set("10");
  await set("7");
  await set("0");
  await sent(10);
  Deferred.doneUnsafe(replies[0]!, Effect.void);
  await sent(10, 0);
  await panel.hover();
  await expect.element(limit).toHaveValue("0");
  Deferred.doneUnsafe(replies[1]!, Effect.void);
  await expect.element(panel.getByText("Nothing new starts")).toBeVisible();
  await set("5");
  await sent(10, 0, 5);
  Deferred.doneUnsafe(replies[2]!, Effect.void);
  await expect
    .element(failurePopUp("Could not save the limit").getByText("The disk is full."))
    .toBeVisible();
  await expect.element(limit).toHaveValue("0");
});

const LIST_FAILED = "Could not read the tasks.";
const retry = (scope: Scope) => scope.getByRole("button", { name: /^(Retry|Try again)$/ });

/**
 * Opens an initiative whose list says a limit of 3. The test does what the server would: it answers
 * each save with `reply`, and says with `list` what every list has from then on.
 */
async function openLimit(id: string, first = 3) {
  const refusals = Array.from({ length: 3 }, () =>
    Deferred.makeUnsafe<void, InitiativeTaskError>(),
  );
  const stopped = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const held = Deferred.makeUnsafe<void>();
  let reads = 0;
  let later: "answered" | "held" | "failed" = "answered";
  const opened = await openPlan(`limit-${id}`, "Tasks", {
    tasks: [plannedTask("csv", CSV, proposed)],
    queue: { limit: first },
    reply: (_save, index) => Deferred.await(refusals[index]!).pipe(Effect.as({})),
    readTasks: (live) => {
      reads += 1;
      if (reads === 1) return Stream.merge(live, Stream.fromEffect(Deferred.await(stopped)));
      if (later === "failed") return Stream.fromEffect(refusedChange(LIST_FAILED));
      return later === "held" ? Stream.unwrap(Deferred.await(held).pipe(Effect.as(live))) : live;
    },
  });
  const { panel, server } = opened;
  const field = panel.getByRole("textbox", { name: "Workers at once" });
  const saves: Array<number> = [];
  /** The next save the user makes has this number. */
  const saving = async (value: number) => {
    saves.push(value);
    await vi.waitFor(() =>
      expect(server.calls).toEqual(
        saves.map((limit) => ({ method: "initiativePlan.setWorkerLimit", input: { limit } })),
      ),
    );
  };
  const shows = async (value: number) => {
    await vi.waitFor(() => expect(field.element()).toHaveProperty("value", `${value}`));
    const isZero = panel.getByText("Nothing new starts");
    expect(isZero.elements()).toHaveLength(value === 0 ? 1 : 0);
  };
  await shows(first);
  return {
    ...opened,
    shows,
    saving,
    save: async (value: number) => {
      await userEvent.fill(field, `${value}`);
      await userEvent.tab();
      await saving(value);
    },
    reply: (index: number, answer: Effect.Effect<void, InitiativeTaskError> = Effect.void) =>
      void Deferred.doneUnsafe(refusals[index]!, answer),
    list: (limit: number) => server.setQueue({ limit }),
    /** What the reads after the first one do. */
    laterReads: (next: typeof later) => void (later = next),
    release: () => void Deferred.doneUnsafe(held, Effect.void),
    readsAre: (count: number) => vi.waitFor(() => expect(reads).toBe(count)),
    stopUpdates: async () => {
      Deferred.doneUnsafe(stopped, refusedChange(LIST_FAILED));
      await expect.element(retry(panel)).toBeVisible();
    },
    reopen: async () => {
      await opened.show("Threads");
      await opened.show("Tasks");
    },
    [Symbol.asyncDispose]: () => opened[Symbol.asyncDispose](),
  };
}

it.each<{
  when: string;
  first?: number;
  run: (limit: Awaited<ReturnType<typeof openLimit>>) => Promise<unknown>;
}>([
  {
    when: "the list shows it before the reply",
    run: async ({ save, list, shows, reply, panel }) => {
      await save(5);
      list(5);
      await shows(5);
      reply(0);
      await panel.hover();
      await shows(5);
      list(4);
      await shows(4);
    },
  },
  {
    when: "the reply comes before the list, and another device changes it later",
    run: async ({ save, list, shows, reply, laterReads, release, panel, reopen }) => {
      laterReads("held");
      await save(5);
      reply(0);
      await panel.hover();
      await shows(5);
      list(5);
      release();
      await panel.hover();
      await shows(5);
      list(3);
      await shows(3);
      await reopen();
      await shows(3);
    },
  },
  {
    when: "updates had stopped",
    run: async ({ stopUpdates, save, list, shows, reply, laterReads, release }) => {
      laterReads("held");
      await stopUpdates();
      await save(0);
      reply(0);
      await shows(0);
      list(4);
      release();
      await shows(4);
    },
  },
  {
    when: "another device sets the old number again before the reply",
    run: async ({ save, list, shows, reply, server, panel, reopen }) => {
      await save(5);
      list(5);
      list(3);
      server.setQueue({ running: 2 });
      await expect.element(panel.getByText("2 running")).toBeVisible();
      await shows(5);
      reply(0);
      await shows(3);
      await reopen();
      await shows(3);
    },
  },
  {
    when: "the list says the old number and was read again before the reply",
    run: async ({ stopUpdates, save, shows, reply, server, panel, reopen }) => {
      await stopUpdates();
      await save(0);
      server.setQueue({ running: 2 });
      await retry(panel).click();
      await expect.element(panel.getByText("2 running")).toBeVisible();
      await shows(0);
      reply(0);
      await shows(3);
      await reopen();
      await shows(3);
    },
  },
  ...(["answered", "failed"] as const).map((second) => ({
    when: `a second save is refused after updates had stopped, and the list read then is ${second}`,
    first: 0,
    run: async (limit: Awaited<ReturnType<typeof openLimit>>) => {
      const { stopUpdates, save, list, shows, reply, laterReads, panel } = limit;
      laterReads("failed");
      await stopUpdates();
      await save(3);
      reply(0);
      await panel.hover();
      await shows(3);
      await save(0);
      if (second === "answered") list(3);
      laterReads(second);
      reply(1, refusedChange("The disk is full."));
      await expect
        .element(failurePopUp("Could not save the limit").getByText("The disk is full."))
        .toBeVisible();
      await shows(3);
      const stillStopped = second === "failed" ? 1 : 0;
      await vi.waitFor(() => expect(retry(panel).elements()).toHaveLength(stillStopped));
      await shows(3);
    },
  })),
  {
    when: "the connection drops after the reply",
    run: async ({ save, shows, reply, laterReads, release, panel }) => {
      laterReads("held");
      await save(0);
      reply(0);
      await panel.hover();
      await shows(0);
      const { reconnect } = dropConnection();
      release();
      await reconnect();
      await shows(3);
    },
  },
  {
    when: "the tab is closed while it is saved",
    run: async ({ save, list, shows, reply, show, server, panel }) => {
      await save(5);
      await show("Threads");
      reply(0);
      server.setQueue({ running: 2 });
      await show("Tasks");
      await expect.element(panel.getByText("2 running")).toBeVisible();
      await shows(3);
      list(4);
      await shows(4);
    },
  },
  {
    when: "the user changes it again while the list is read again",
    run: async ({ save, saving, list, shows, reply, laterReads, readsAre, release, panel }) => {
      laterReads("held");
      await save(0);
      reply(0);
      await readsAre(2);
      await panel.getByRole("button", { name: "More workers at once" }).click();
      await saving(1);
      await shows(1);
      list(1);
      reply(1);
      release();
      await panel.hover();
      await shows(1);
    },
  },
])("the worker limit shows the server's number when $when", async ({ when, first, run }) => {
  await using limit = await openLimit(when.replaceAll(/\W+/g, "-"), first);
  await run(limit);
});

it("the list stays as it is while it is read again after a save", async () => {
  await using limit = await openLimit("reading");
  const { panel, server, laterReads, reply, readsAre, release } = limit;
  server.setTasks((tasks) => [
    ...tasks,
    ...Array.from({ length: 40 }, (_, index) => plannedTask(`more-${index}`, `Task ${index}`)),
  ]);
  await expect.element(rowOf(panel, "Task 9")).toBeInTheDocument();
  await panel.getByRole("button", { name: "Send back", exact: true }).click();
  const note = panel.getByRole("textbox", { name: /note/i });
  await userEvent.fill(note, "Split it");
  laterReads("held");
  await limit.save(5);
  const view = panel.element().querySelector("[data-tasks-view]")!;
  view.scrollTop = 40;
  const rows = panel.getByRole("listitem").elements();
  const isKept = async () => {
    await expect.element(note).toHaveValue("Split it");
    expect(view.isConnected).toBe(true);
    expect(view.scrollTop).toBe(40);
    // The same elements, so nothing else took their place in between.
    expect(panel.getByRole("listitem").elements()).toEqual(rows);
  };
  reply(0);
  await readsAre(2);
  await panel.hover();
  await isKept();
  server.setQueue({ limit: 5, running: 2 });
  release();
  await expect.element(panel.getByText("2 running")).toBeInTheDocument();
  await isKept();
});

it("the card says that the tasks could not be read, or are no longer updated", async () => {
  const stopped = Deferred.makeUnsafe<never, InitiativeTaskError>();
  let reads = 0;
  await using _opened = await openPlan("unread", "Threads", {
    tasks: [plannedTask("csv", CSV, proposed)],
    readTasks: (live) => {
      reads += 1;
      if (reads === 1) return Stream.fromEffect(refusedChange(LIST_FAILED));
      return reads === 2 ? Stream.merge(live, Stream.fromEffect(Deferred.await(stopped))) : live;
    },
  });
  const reason = page.getByText(/could not|couldn't|no longer|stopped/i);
  await vi.waitFor(() => expect(retry(page).elements()).toHaveLength(1));
  await expect.element(reason.first()).toBeVisible();
  await expect.element(rowOf(page, CSV)).not.toBeInTheDocument();
  await retry(page).click();
  await expect.element(rowOf(page, CSV)).toBeVisible();
  await expect.element(retry(page)).not.toBeInTheDocument();
  Deferred.doneUnsafe(stopped, refusedChange(LIST_FAILED));
  await expect.element(retry(page)).toBeVisible();
  await expect.element(reason.first()).toBeVisible();
  await expect.element(rowOf(page, CSV)).toBeVisible();
  await retry(page).click();
  await expect.element(retry(page)).not.toBeInTheDocument();
  await expect.element(rowOf(page, CSV)).toBeVisible();
});

it.each([
  { when: "no task waits for approval", announced: true, plan: {} },
  { when: "the server does not announce approval", announced: false, plan: proposed },
])("the chat says nothing of a stopped list when $when", async ({ announced, plan }) => {
  await using opened = await openPlan(`quiet-${announced}`, "Tasks", {
    announced,
    tasks: [plannedTask("csv", CSV, plan)],
    readTasks: (live) => Stream.merge(live, Stream.fromEffect(refusedChange(LIST_FAILED))),
  });
  await expect.element(rowOf(opened.panel, CSV)).toBeVisible();
  await expect.element(retry(opened.panel)).toBeVisible();
  // The one in the panel.
  expect(retry(page).elements()).toHaveLength(1);
});

type Wait = NonNullable<InitiativeTaskPlan["waiting"]>;
const [csvId, speedId] = [taskId("csv"), taskId("speed")];

it("every queued task says what it waits for", async () => {
  const rows: ReadonlyArray<readonly [title: string, wait: Wait | undefined, says: RegExp]> = [
    ["One task", { kind: "tasks", taskIds: [csvId] }, /Waits for Add CSV export/],
    [
      "Two tasks",
      { kind: "tasks", taskIds: [csvId, speedId] },
      /Waits for Add CSV export and 1 more/,
    ],
    [
      "Known and missing task",
      { kind: "tasks", taskIds: [taskId("gone"), csvId] },
      /no longer in this initiative. It waits for 1 more/,
    ],
    ["Missing task", { kind: "tasks", taskIds: [taskId("gone")] }, /gone|no longer|deleted/i],
    [
      "Canceled task",
      { kind: "canceled-task", taskId: speedId },
      /Waits for Speed up search.*It was canceled/,
    ],
    ["Moved issue", { kind: "issue", mark: "moved" }, /Its Linear issue is in another project now/],
    ["Archived issue", { kind: "issue", mark: "archived" }, /Its Linear issue was archived/],
    ["Deleted issue", { kind: "issue", mark: "deleted" }, /Its Linear issue was deleted/],
    ["Hidden issue", { kind: "issue", mark: "not-visible" }, /Its Linear issue can't be found/],
    [
      "Later retry",
      { kind: "retry", at: "2099-01-01T00:00:00.000Z", message: "Could not fetch." },
      /Could not fetch\..*Tries again at/,
    ],
    [
      "Past retry",
      { kind: "retry", at: "2026-01-01T00:00:00.000Z", message: "Could not fetch." },
      /Could not fetch\..*Trying again soon/,
    ],
    ["Initiative paused", { kind: "paused" }, /Starts after you resume the initiative/],
    ["Initiative archived", { kind: "archived" }, /unarchive/i],
    ["Stopped queue", { kind: "queue-stopped" }, /The queue stopped/],
    ["Free worker", { kind: "slot" }, /Waits for a free worker/],
    // What this app gets of a reason it does not know.
    ["Unknown reason", undefined, /Waiting to start/],
  ];
  await using opened = await openPlan("waiting", "Tasks", {
    tasks: [
      plannedTask("csv", CSV),
      plannedTask(
        "speed",
        SPEED,
        {},
        {
          resolution: { outcome: "canceled", at: "2026-03-17T19:12:28.000Z" },
        },
      ),
      ...rows.map(([title, waiting], index) =>
        plannedTask(`waiting-${index}`, title, {
          ...queued,
          ...(waiting === undefined ? {} : { waiting }),
        }),
      ),
    ],
  });
  const { panel } = opened;
  // Those for a worker and without a known reason. Something else holds each of the others.
  await expect.element(heading(panel, "Queued", 2)).toBeVisible();
  await expect.element(heading(panel, "Blocked", rows.length - 2)).toBeVisible();
  for (const [title, , says] of rows) {
    await expect.element(rowOf(panel, title)).toMatchTextContent(says);
  }
  await rowOf(panel, "One task").getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(panel.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(CSV);
});

it("a changed task waits for approval again, and one that could not start can be tried again", async () => {
  await using opened = await openPlan("problems", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, queued),
      plannedTask("speed", SPEED, { ...queued, problem: SIGNED_OUT }),
    ],
    queue: { stopped: { reason: "Two workers in a row failed.", at: "2026-03-17T19:12:28.000Z" } },
  });
  const { panel, server } = opened;
  await expect.element(panel.getByText("Two workers in a row failed.")).toBeVisible();
  await expect.element(heading(panel, "Queued", 1)).toBeVisible();
  await expect.element(rowOf(panel, SPEED)).toMatchTextContent("Needs you");
  await expect.element(rowOf(panel, SPEED)).toMatchTextContent(SIGNED_OUT);
  await rowOf(panel, SPEED)
    .getByRole("button", { name: /^Try again/ })
    .click();
  await expect.element(heading(panel, "Queued", 2)).toBeVisible();
  await expect.element(panel.getByText(SIGNED_OUT)).not.toBeInTheDocument();
  server.change("csv", { approval: "changed", queued: false, fingerprint: "csv-2" });
  await expect.element(waitingFor(panel, 1)).toBeVisible();
  await expect.element(rowOf(panel, CSV)).toMatchTextContent("Changed since you approved it");
  await approveOf(panel, CSV).click();
  await expect.element(heading(panel, "Queued", 2)).toBeVisible();
  expect(server.calls).toEqual([approval(["speed", "speed-1"]), approval(["csv", "csv-2"])]);
});

it("a task says that its worker started without commits that aren't pushed", async () => {
  const root = ThreadId.make("left-out");
  const worker = looseWorker(root, "csv", "Export worker");
  await using opened = await openPlan(root, "Tasks", {
    tasks: [plannedTask("csv", CSV, { commitsLeftOut: 2 }, workedBy(worker.id))],
    threads: () => [worker],
  });
  await expect
    .element(rowOf(opened.panel, CSV))
    .toMatchTextContent("Started without 2 commits that aren't pushed");
});

it("a queue that stopped again shows the new reason before it is continued", async () => {
  const [first, second] = ["2026-03-17T19:12:28.000Z", "2026-03-17T19:20:00.000Z"] as const;
  const message = "The queue stopped again since you last looked.";
  const newer = Promise.withResolvers<() => void>();
  await using opened = await openPlan("stopped-again", "Tasks", {
    tasks: [plannedTask("csv", CSV, queued)],
    queue: { stopped: { reason: "Two workers in a row failed.", at: first } },
    reply: (save, index) =>
      index > 0
        ? save
        : Effect.promise(() => newer.promise).pipe(
            Effect.tap((stop) => Effect.sync(stop)),
            Effect.andThen(refusedChange(message)),
          ),
  });
  const { panel, server } = opened;
  const goOn = panel.getByRole("button", { name: "Continue", exact: true });
  await goOn.click();
  await expect.element(goOn).toBeDisabled();
  newer.resolve(() => server.setQueue({ stopped: { reason: "Codex is signed out.", at: second } }));
  await vi.waitFor(() => {
    expect(panel.getByText("Codex is signed out.").elements()).toHaveLength(1);
    expect(takesClicks(goOn)).toBe(false);
    clickNow(goOn);
  });
  await expect
    .element(failurePopUp("Could not continue the queue").getByText(message))
    .toBeVisible();
  await goOn.click();
  await expect.element(goOn).not.toBeInTheDocument();
  expect(server.calls).toEqual(
    [first, second].map((stoppedAt) => ({
      method: "initiativePlan.continue",
      input: { stoppedAt },
    })),
  );
});

it("approvals can be given while paused, and only read while archived or without permission", async () => {
  await using opened = await openPlan("permitted", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, proposed),
      plannedTask("speed", SPEED, { ...queued, waiting: { kind: "slot" } }),
      plannedTask("notes", NOTES, { ...queued, problem: SIGNED_OUT }),
      plannedTask("settings", SETTINGS, onHold("After the launch")),
    ],
    descriptions: { csv: "One row for each todo" },
  });
  const { panel, server } = opened;
  const isUsable = (element: Element) =>
    !element.matches(":disabled, [readonly], [aria-disabled=true], [data-disabled]");
  const usable = (scope: Scope) => [
    ...scope
      .getByRole("button", { name: /^(Approve|Send back|Take off hold|Withdraw|Try again)/ })
      .elements()
      .filter(isUsable)
      .map((button) => /^(Approve all|\w+)/.exec(button.textContent ?? "")?.[0]),
    ...scope
      .getByRole("textbox", { name: "Workers at once" })
      .elements()
      .filter(isUsable)
      .map(() => "limit"),
  ];
  const all = ["Approve", "Approve all", "Send", "Take", "Try", "Withdraw", "Withdraw", "limit"];
  const canChange = () => vi.waitFor(() => expect(usable(panel).toSorted()).toEqual(all));
  const canOnlyRead = async () => {
    // The card's too.
    await vi.waitFor(() => expect(usable(page)).toEqual([]));
    await expect.element(panel.getByText("Workers at once")).toBeVisible();
    await expect.element(waitingFor(panel, 1)).toBeVisible();
    await expect.element(rowOf(panel, SPEED)).toMatchTextContent("Waits for a free worker");
    await expect.element(rowOf(panel, NOTES)).toMatchTextContent(SIGNED_OUT);
    await expect.element(rowOf(panel, SETTINGS)).toMatchTextContent("After the launch");
    await toggleDescription(rowOf(panel, CSV));
    await expect.element(panel.getByText("One row for each todo")).toBeVisible();
    await toggleDescription(rowOf(panel, CSV));
  };
  await canChange();
  server.setStatus("archived");
  await canOnlyRead();
  server.setStatus("active");
  await canChange();
  {
    await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
    await canOnlyRead();
  }
  await canChange();
  server.setStatus("paused");
  await canChange();
  await approveOf(panel, CSV).click();
  await vi.waitFor(() => expect(server.calls).toEqual([approval(["csv", "csv-1"])]));
});

it("a server that does not announce plan approval shows none of it, whatever it sends", async () => {
  await using opened = await openPlan("unannounced", "Tasks", {
    announced: false,
    tasks: [
      plannedTask("csv", CSV, proposed),
      plannedTask("speed", SPEED, { ...queued, waiting: { kind: "slot" } }),
      plannedTask("notes", NOTES, { ...queued, problem: SIGNED_OUT }),
    ],
    queue: { stopped: { reason: "Two workers failed.", at: "2026-03-17T19:12:28.000Z" } },
    threads: (root) => [looseWorker(root, "loose", "Loose worker")],
  });
  const { panel, server, show } = opened;
  const open = panel.getByRole("list", { name: "Open tasks" });
  for (const title of [CSV, SPEED, NOTES]) {
    await expect.element(rowOf(open, title)).toMatchTextContent(new RegExp(`^${title}\\s*To do$`));
  }
  const nothingShows = () =>
    expect(document.body.textContent).not.toMatch(
      /approv|Queued|Needs you|Withdraw|Workers at once|Could not start|Two workers failed|Not in the plan/i,
    );
  nothingShows();
  await panel.getByRole("button", { name: `Actions for ${CSV}` }).click();
  await expect.element(page.getByRole("menuitem", { name: "Mark done" })).toBeVisible();
  nothingShows();
  await userEvent.keyboard("{Escape}");
  await rowOf(open, CSV).getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(panel.getByRole("button", { name: "Mark done" })).toBeVisible();
  nothingShows();
  // Its unsaved text blocks nothing here, so nothing of the task is read once its page is closed.
  await vi.waitFor(() => expect(server.openDetails).toEqual(["csv"]));
  await userEvent.fill(panel.getByRole("textbox", { name: "Description", exact: true }), "Mine");
  await panel.getByRole("button", { name: "Back to tasks" }).click();
  await expect.element(rowOf(open, CSV)).toBeVisible();
  await vi.waitFor(() => expect(server.openDetails).toEqual([]));
  await show("Threads");
  await expect.element(panel.getByText("Loose worker")).toBeVisible();
  nothingShows();
});

it("a worker of no task is marked as not in the plan, unless it is settled", async () => {
  await using opened = await openPlan("loose", "Threads", {
    tasks: [plannedTask("csv", CSV, {}, workedBy(threadWithHistory("loose-linked", 1).id))],
    threads: (root) => [
      looseWorker(root, "linked", "Linked worker"),
      looseWorker(root, "loose", "Loose worker"),
      {
        ...looseWorker(root, "settled", "Settled worker"),
        shell: {
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        },
      },
    ],
  });
  const { panel } = opened;
  await panel.getByRole("button", { name: /^Settled/ }).click();
  await vi.waitFor(() => {
    const rows = [...panel.element().querySelectorAll("[data-worker-row]")].map((row) => [
      /(Linked|Loose|Settled) worker/.exec(row.textContent ?? "")?.[1],
      row.textContent?.includes("Not in the plan"),
    ]);
    expect(Object.fromEntries(rows)).toEqual({ Linked: false, Loose: true, Settled: false });
  });
});

it("a move goes past the next task on screen, also when tasks of other groups lie between", async () => {
  await using opened = await openPlan("moving-groups", "Tasks", {
    tasks: [
      plannedTask("csv", CSV, { ...queued, waiting: { kind: "shared-folder" } }),
      plannedTask("speed", SPEED),
      // Higher than the row it moves past.
      plannedTask("notes", NOTES, {
        ...queued,
        waiting: {
          kind: "retry",
          at: "2099-01-01T00:00:00.000Z",
          message: "No network. ".repeat(20),
        },
      }),
      plannedTask("settings", SETTINGS),
    ],
  });
  const { panel, server, act } = opened;
  const shows = (...titles: ReadonlyArray<string>) =>
    vi.waitFor(() =>
      expect(
        panel
          .getByRole("listitem")
          .elements()
          .map((row) => titles.find((title) => row.textContent?.trim().startsWith(title))),
      ).toEqual(titles),
    );
  await shows(CSV, NOTES, SPEED, SETTINGS);
  await act(SPEED, "Move down");
  await shows(CSV, NOTES, SETTINGS, SPEED);
  await act(NOTES, "Move up");
  await shows(NOTES, CSV, SETTINGS, SPEED);
  // The user moved the rows, so they take clicks at once.
  expect([NOTES, CSV].map((title) => takesClicks(withdrawOf(panel, title)))).toEqual([true, true]);
  await vi.waitFor(() =>
    expect(server.calls.map(({ method }) => method)).toEqual([
      "initiativeTasks.update",
      "initiativeTasks.update",
    ]),
  );
});
