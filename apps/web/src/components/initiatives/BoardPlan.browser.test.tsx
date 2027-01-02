import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeQueue, InitiativeTask } from "@t3tools/contracts/initiativeTask";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts/orchestrationV2";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { commands, type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  addThread,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  signInWith,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import {
  asking,
  marked,
  pullRequest,
  running,
  sentAnswers,
  settled,
  workedBy,
} from "../../../test/initiativeFixtures";
import {
  CHANGED_MESSAGE,
  HAS_WORKER_MESSAGE,
  holdLists,
  onHold,
  plannedTask,
  proposed,
  queued,
  queuedAfter,
  refusedChange,
  servePlan,
  type ServePlanOptions,
  STARTING_MESSAGE,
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
const SPEED = "Speed up search";
const NOTES = "Write release notes";
const DOCS = "Write the docs";
const CONFIG = "Rename the config file";
const NODE = "Drop Node 18";
const COLUMNS = ["To do", "Queued", "Working", "Needs you", "In review", "Done"];
const QUEUE_CHANGED =
  "The queue changed while you were dragging, so nothing is approved. Drag the task again.";
const EARLIER_FAILED =
  "An earlier change failed, so this one wasn't sent. Nothing was approved. Try again.";
const APPROVED_ELSEWHERE = "It was approved somewhere else in the meantime, so nothing was sent.";
const NOT_APPROVED = "Could not approve";
const NOT_MOVED = "Could not move the task";
const FULL_DISK = "The disk is full.";
const SIGNED_OUT = "Codex is signed out.";

/** A busy machine can need most of a test's 15 seconds, and less keeps the assertion's own message. */
const eventually = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 14_000 });

const main = () => page.getByRole("main");
const button = (name: string | RegExp) => main().getByRole("button", { name, exact: true });
const column = (name: string) => main().getByRole("region", { name, exact: true });
const list = (name: string) => column(name).getByRole("list", { name, exact: true });
const card = (name: string, title: string) =>
  list(name).getByRole("listitem").filter({ hasText: title });
const header = (name: string) => column(name).getByRole("heading").first();
const says = (text: string | RegExp) =>
  expect.element(page.getByText(text, { exact: true }).first()).toBeInTheDocument();
const hint = (text: string) => column("Queued").getByRole("status").filter({ hasText: text });
const popUp = (title: string, message: string) =>
  expect
    .element(page.getByRole("dialog").filter({ hasText: title }).getByText(message))
    .toBeVisible();

/** The first words of each card. */
const titles = (name: string) =>
  list(name)
    .elements()
    .flatMap((element) => [...element.children])
    .map((item) => {
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      return walker.nextNode()?.textContent ?? "";
    });
const shows = (columns: Readonly<Record<string, ReadonlyArray<string>>>) =>
  eventually(() =>
    expect(Object.fromEntries(Object.keys(columns).map((name) => [name, titles(name)]))).toEqual(
      columns,
    ),
  );

/** Opens the board wide enough for all six columns. */
async function openBoard(id: string, options: ServePlanOptions, search = "") {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(servePlan(id, options));
  await page.viewport(2_200, 900);
  const path = `/initiatives/${ENVIRONMENT_ID}/${id}${search}`;
  const { router } = stack.use(await openApp(path));
  const opened = stack.move();
  return {
    server,
    /** Leaves for a page that shows none of the tasks. */
    close: async () => {
      await router.navigate({ to: "/initiatives" });
      await eventually(() => expect(column("To do").elements()).toEqual([]));
    },
    [Symbol.asyncDispose]: () => opened.disposeAsync(),
  };
}

async function act(task: string, action: string) {
  await button(`Actions for ${task}`).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

/** For a moment after a drag, dnd-kit swallows every click. */
const takesClicksAgain = () =>
  eventually(() => {
    let arrived = false;
    const listen = () => void (arrived = true);
    document.body.addEventListener("click", listen, { once: true });
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document.body.removeEventListener("click", listen);
    expect(arrived).toBe(true);
  });

/** The board goes by where sliding cards end up, so a place is only read once they are there. */
const cardsStopped = () =>
  eventually(() =>
    expect(
      [...document.querySelectorAll("[data-board-card]")]
        .flatMap((element) => element.getAnimations())
        .filter((animation) => animation instanceof CSSTransition),
    ).toEqual([]),
  );

/** Drags a card with the pointer. It is let go at the end of the block at the latest. */
async function hold(title: string) {
  await userEvent.hover(button(`Reorder ${title}`));
  await commands.pointerDown();
  let isDown = true;
  const drop = async () => {
    if (!isDown) return;
    isDown = false;
    await commands.pointerUp();
    await takesClicksAgain();
  };
  return {
    /** Forced, since the dragged card is under the pointer. The first move only starts the drag. */
    over: async (place: Locator, edge?: "top" | "bottom") => {
      await userEvent.hover(column("Working"), { force: true });
      await cardsStopped();
      const { height } = place.element().getBoundingClientRect();
      await userEvent.hover(place, {
        force: true,
        ...(edge && { position: { x: 40, y: edge === "top" ? 3 : height - 3 } }),
      });
    },
    drop,
    [Symbol.asyncDispose]: drop,
  };
}
async function drag(title: string, place: Locator, edge?: "top" | "bottom") {
  await using held = await hold(title);
  await held.over(place, edge);
}

const approve = (id: string, after?: string | null) => ({
  method: "initiativePlan.approve",
  input: { tasks: [{ id, fingerprint: `${id}-1`, ...(after === undefined ? {} : { after }) }] },
});
const withdraw = (id: string) => ({ method: "initiativePlan.withdraw", input: { id } });
const move = (id: string, after: string | null) => ({
  method: "initiativeTasks.update",
  input: { id, after },
});

const worker = (root: ThreadId, name: string, title: string): FakeThread => ({
  ...threadWithHistory(`${root}-${name}`, 1),
  title,
  workerOf: root,
});

const HINTS = [
  "Starts as soon as it can",
  "Waits for a free worker",
  "Starts now",
  "The queue stopped",
  "Starts after you resume the initiative",
  QUEUE_CHANGED,
];
/** The one thing that Queued says of the held card. */
const showsHint = (text: string) =>
  eventually(() =>
    expect(HINTS.filter((other) => hint(other).elements().length > 0)).toEqual([text]),
  );

/** A spinner in place of all that could change the task. */
const isBusy = (target: Locator) =>
  eventually(() =>
    expect({
      spinner: target.getByRole("status", { name: "Loading" }).elements().length,
      controls: target.getByRole("button", { name: /^(Reorder|Actions for)/ }).elements().length,
    }).toEqual({ spinner: 1, controls: 0 }),
  );

/** Pauses and resumes. Sent after a reply, so once both have shown, the reply has arrived too. */
async function pauseBriefly(server: ReturnType<typeof servePlan>) {
  const paused = () => main().getByText("This initiative is paused.").elements().length;
  server.setStatus("paused");
  await eventually(() => expect(paused()).toBe(1));
  server.setStatus("active");
  await eventually(() => expect(paused()).toBe(0));
}

/** These failures show, and no other. */
const showsOnly = (messages: ReadonlyArray<readonly [title: string, message: string]>) =>
  eventually(() => {
    const shown = page
      .getByRole("dialog")
      .elements()
      .map((dialog) => dialog.textContent ?? "");
    const missing = messages.filter(
      (words) => !shown.some((text) => words.every((word) => text.includes(word))),
    );
    expect({ missing, count: shown.length }).toEqual({ missing: [], count: messages.length });
  });
/** How many failures show, and how many cards say why theirs was refused. */
const reasons = () => ({
  messages: page.getByRole("dialog").elements().length,
  onCards: main().getByRole("alert").elements().length,
});

/** Two queued tasks, then one that waits for approval and one that nobody suggested. */
const planTasks = () => [
  plannedTask("node", NODE, { fingerprint: null }, marked("done")),
  plannedTask("csv", CSV, queued),
  plannedTask("speed", SPEED, queued),
  plannedTask("notes", NOTES, proposed),
  plannedTask("docs", DOCS),
];
const QUEUED = [CSV, SPEED];
const TODO = [NOTES, DOCS];

it("a card dropped on Queued is approved once at that place, and dropped on To do it is withdrawn", async () => {
  await using opened = await openBoard("dropping-plan", { tasks: planTasks() });
  const { calls } = opened.server;
  await shows({ "To do": TODO, Queued: QUEUED });
  await drag(NOTES, card("Queued", SPEED), "top");
  await says(`Dropped ${NOTES} at Queued.`);
  await shows({ "To do": [DOCS], Queued: [CSV, NOTES, SPEED] });
  await eventually(() => expect(calls).toEqual([approve("notes", "csv")]));

  // Nobody suggested this one, and it is the only card left in To do.
  await drag(DOCS, card("Queued", CSV), "top");
  await shows({ "To do": [], Queued: [DOCS, CSV, NOTES, SPEED] });
  await eventually(() => expect(calls.slice(1)).toEqual([approve("docs", "node")]));

  await drag(NOTES, column("To do"));
  await shows({ "To do": [NOTES], Queued: [DOCS, CSV, SPEED] });
  await act(SPEED, "Withdraw");
  await shows({ "To do": [NOTES, SPEED], Queued: [DOCS, CSV] });
  expect(calls.slice(2)).toEqual([withdraw("notes"), withdraw("speed")]);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("a card dropped on an empty queue keeps its place, and one behind the queue goes last", async () => {
  await using opened = await openBoard("empty-queue", {
    tasks: [plannedTask("csv", CSV, proposed), plannedTask("notes", NOTES)],
  });
  await shows({ "To do": [CSV, NOTES], Queued: [] });
  await drag(NOTES, column("Queued"));
  await shows({ "To do": [CSV], Queued: [NOTES] });
  await drag(CSV, column("Queued"));
  await shows({ "To do": [], Queued: [NOTES, CSV] });
  expect(opened.server.calls).toEqual([approve("notes"), approve("csv", "notes")]);
});

it("Queued says what will happen before the card is let go", async () => {
  await using opened = await openBoard("hints", {
    knowsRepository: true,
    tasks: [
      ...planTasks(),
      plannedTask("config", CONFIG, { ...proposed, waitsFor: [taskId("csv")] }),
    ],
  });
  const { server } = opened;
  await shows({ "To do": [...TODO, CONFIG], Queued: QUEUED });
  {
    await using held = await hold(NOTES);
    await held.over(card("Queued", CSV), "top");
    await showsHint("Starts as soon as it can");
    server.setQueue({ running: 3 });
    await showsHint("Waits for a free worker");
    server.setQueue({ running: 2 });
    await showsHint("Starts now");
    // Behind two that can start first, it is not sure to get the one free worker.
    await held.over(column("Queued"));
    await showsHint("Starts as soon as it can");
    server.setQueue({ stopped: { reason: "Three failed.", at: "2026-03-17T19:12:28.000Z" } });
    await showsHint("The queue stopped");
    server.setStatus("paused");
    await showsHint("Starts after you resume the initiative");
    await held.over(column("In review"));
    await eventually(() => expect(column("Queued").getByRole("status").elements()).toEqual([]));
  }
  await using held = await hold(CONFIG);
  await held.over(card("Queued", CSV), "top");
  await expect.element(hint(`Waits for ${CSV}`)).toBeVisible();
  await held.over(column("Working"));
  await held.drop();
  expect(server.calls).toEqual([]);
});

it.each(["the task list", "the initiative", "the connection"])(
  "Queued promises no start once %s is lost",
  async (lost) => {
    const failed = Deferred.makeUnsafe<never, Effect.Error<ReturnType<typeof refusedChange>>>();
    const untilLost = (live: Stream.Stream<unknown>) =>
      Stream.merge(live, Stream.fromEffect(Deferred.await(failed)));
    await using opened = await openBoard(`lost-${lost.replace(" ", "-")}`, {
      knowsRepository: true,
      queue: { running: 0 },
      tasks: [plannedTask("notes", NOTES, proposed)],
      ...(lost === "the task list" && { readTasks: untilLost }),
      ...(lost === "the initiative" && { readInitiatives: untilLost }),
    });
    await shows({ "To do": [NOTES], Queued: [] });
    await using held = await hold(NOTES);
    await held.over(column("Queued"));
    await showsHint("Starts now");
    await using stack = new AsyncDisposableStack();
    if (lost === "the connection") stack.use(dropConnection());
    else Deferred.doneUnsafe(failed, refusedChange("Could not read it."));
    await showsHint("Starts as soon as it can");
    await held.over(column("Working"));
    await held.drop();
    expect(opened.server.calls).toEqual([]);
  },
);

it("Queued promises a start after a settled worker's task only once the workers are read", async () => {
  const id = "unread-workers";
  const root = ThreadId.make(id);
  const done = { ...worker(root, "done", "Export worker"), shell: settled };
  const read = Deferred.makeUnsafe<void>();
  using _family = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, (_input, usual) =>
    Effect.andThen(Deferred.await(read), Effect.suspend(usual as () => Effect.Effect<unknown>)),
  );
  await using _opened = await openBoard(id, {
    knowsRepository: true,
    queue: { running: 0 },
    tasks: [
      plannedTask("csv", CSV, {}, workedBy(done.id, { resolved: true })),
      plannedTask("notes", NOTES, { ...proposed, waitsFor: [taskId("csv")] }),
    ],
    // The app only reads the workers from a server that leaves some out of its thread list.
    threads: () => [done, { ...worker(root, "old", "Config worker"), olderSettled: true }],
  });
  await shows({ "To do": [NOTES], Queued: [], Done: [CSV] });
  await using held = await hold(NOTES);
  await held.over(column("Queued"));
  await showsHint("Starts as soon as it can");
  Deferred.doneUnsafe(read, Effect.void);
  await showsHint("Starts now");
  await held.over(column("Working"));
});

it("Queued promises no start while workers may have to share the project folder", async () => {
  await using _opened = await openBoard("unknown-repository", {
    queue: { running: 0 },
    tasks: [plannedTask("notes", NOTES, proposed)],
  });
  await shows({ "To do": [NOTES], Queued: [] });
  await using held = await hold(NOTES);
  await held.over(column("Queued"));
  // Another initiative's worker can have the folder, which this one can't see.
  await showsHint("Starts as soon as it can");
  await held.over(column("Working"));
});

it.each([
  {
    how: "dropped on Queued",
    approves: async () => {
      await using held = await hold(NOTES);
      await held.over(column("Queued"));
      await showsHint("Starts now");
    },
    // Above the task that is on its way.
    over: () => card("Queued", NOTES),
    listed: "Starts now",
  },
  {
    how: "approved from its card",
    approves: () => button(`Approve: ${NOTES}`).click(),
    over: () => column("Queued"),
    listed: QUEUE_CHANGED,
  },
])("Queued promises no start while a task $how can still take the worker", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openBoard(`promise-${given.listed.length}`, {
    knowsRepository: true,
    queue: { limit: 1, running: 0 },
    tasks: [plannedTask("notes", NOTES, proposed), plannedTask("docs", DOCS, proposed)],
    reply: (save) => Deferred.await(answered).pipe(Effect.andThen(save)),
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await shows({ "To do": [NOTES, DOCS], Queued: [] });
  await given.approves();
  await eventually(() => expect(server.calls).toEqual([approve("notes")]));
  await using held = await hold(DOCS);
  await held.over(given.over(), "top");
  await showsHint("Starts as soon as it can");
  server.setQueue({ running: 1 });
  await showsHint("Waits for a free worker");
  server.setQueue({ running: 0 });
  await showsHint("Starts as soon as it can");

  // Accepted, but the list does not have it yet.
  lists.hold();
  Deferred.doneUnsafe(answered, Effect.void);
  await pauseBriefly(server);
  await showsHint("Starts as soon as it can");
  lists.release();
  await showsHint(given.listed);
  await held.over(column("Working"));
});

it("a card dropped behind the 50 that show of a longer queue stays in sight", async () => {
  const answered = Deferred.makeUnsafe<void>();
  const names = Array.from({ length: 60 }, (_, index) => `Task ${index + 1}`);
  await using opened = await openBoard("long-drop", {
    tasks: [
      plannedTask("notes", NOTES, proposed),
      ...names.map((name, index) => plannedTask(`task-${index + 1}`, name, queued)),
    ],
    reply: (save) => Deferred.await(answered).pipe(Effect.andThen(save)),
  });
  const { calls } = opened.server;
  await shows({ "To do": [NOTES], Queued: names.slice(0, 50) });
  const last = card("Queued", "Task 50");
  last.element().scrollIntoView({ block: "center" });
  await drag(NOTES, last, "bottom");
  await eventually(() => expect(calls).toEqual([approve("notes", "task-50")]));
  const dropped = { "To do": [], Queued: [...names.slice(0, 50), NOTES] };
  await shows(dropped);
  await isBusy(card("Queued", NOTES));
  Deferred.doneUnsafe(answered, Effect.void);
  // Its menu is back once the list has it.
  await eventually(() =>
    expect({
      Queued: titles("Queued"),
      menus: button(`Actions for ${NOTES}`).elements().length,
    }).toEqual({ Queued: dropped.Queued, menus: 1 }),
  );
});

it("a drop is refused as soon as another task arrives in the queue, not when one leaves it", async () => {
  await using opened = await openBoard("arriving-plan", {
    tasks: [...planTasks(), plannedTask("config", CONFIG, queued)],
  });
  const { server } = opened;
  const withConfig = [...QUEUED, CONFIG];
  await shows({ "To do": TODO, Queued: withConfig });
  {
    await using held = await hold(NOTES);
    // Between the second and the third, once the first has left.
    await held.over(card("Queued", CONFIG), "top");
    const usual = hint("Starts as soon as it can");
    await expect.element(usual).toBeVisible();
    server.change("docs", queued);
    await expect.element(hint(QUEUE_CHANGED)).toBeVisible();
    await expect.element(usual).not.toBeInTheDocument();
    server.change("docs", { approval: "none", queued: false });
    await expect.element(usual).toBeVisible();
    await expect.element(hint(QUEUE_CHANGED)).not.toBeInTheDocument();
    server.change("docs", queued);
    await expect.element(hint(QUEUE_CHANGED)).toBeVisible();
  }
  await popUp(NOT_APPROVED, QUEUE_CHANGED);
  await says(`Put ${NOTES} back.`);
  await shows({ "To do": [NOTES], Queued: [CSV, SPEED, DOCS, CONFIG] });
  expect(server.calls).toEqual([]);

  server.change("docs", { approval: "none", queued: false });
  await shows({ "To do": TODO, Queued: withConfig });
  {
    await using held = await hold(NOTES);
    await held.over(card("Queued", CONFIG), "top");
    server.setTasks((tasks) => tasks.filter(({ id }) => id !== "csv"));
    server.change("docs", {}, { title: "Write all the docs" });
    await expect.element(card("To do", "Write all the docs")).toBeVisible();
    await held.over(card("Queued", CONFIG), "top");
  }
  await shows({ Queued: [SPEED, NOTES, CONFIG] });
  expect(server.calls).toEqual([approve("notes", "speed")]);
});

type Server = ReturnType<typeof servePlan>;
const remove = (id: string) => (server: Server) =>
  server.setTasks((tasks) => tasks.filter((task) => task.id !== id));
it.each<{
  readonly when: string;
  readonly message: string;
  /** While the card is held, or only pressed. */
  readonly meanwhile?: (server: Server) => void;
  readonly beforeDrag?: true;
  /** Once the approval has reached the server. */
  readonly onArrival?: (server: Server) => void;
  readonly fails?: Effect.Effect<never, never> | ReturnType<typeof refusedChange>;
  readonly title?: string;
  /** Where the reason is. */
  readonly onCard?: true;
}>([
  {
    when: "the task changed",
    message: CHANGED_MESSAGE,
    meanwhile: (server) => server.change("notes", { fingerprint: "notes-2" }),
    onCard: true,
  },
  {
    when: "the task changed between the press and the drag",
    message: CHANGED_MESSAGE,
    meanwhile: (server) => server.change("notes", { fingerprint: "notes-2" }),
    beforeDrag: true,
    onCard: true,
  },
  {
    when: "the task got a worker",
    message: HAS_WORKER_MESSAGE,
    meanwhile: (server) =>
      server.change("notes", { fingerprint: null }, workedBy(ThreadId.make("elsewhere"))),
  },
  {
    when: "the task was started, and then changed",
    message: STARTING_MESSAGE,
    meanwhile: (server) => server.change("notes", { approval: "changed", starting: true }),
  },
  {
    when: "the task was finished",
    message: "This task is already finished.",
    meanwhile: (server) => server.change("notes", { fingerprint: null }, marked("done")),
  },
  {
    when: "the task was removed while it was held",
    message: "This task no longer exists.",
    meanwhile: remove("notes"),
  },
  {
    when: "the task above the place was removed at that moment",
    message: "The task to place this one after no longer exists.",
    onArrival: remove("csv"),
    onCard: true,
  },
  { when: "it could not be saved", message: FULL_DISK, fails: refusedChange(FULL_DISK) },
  {
    when: "the initiative was archived",
    message: "Unarchive the initiative first.",
    meanwhile: (server) => server.setStatus("archived"),
    fails: refusedChange("Unarchive the initiative first."),
  },
  {
    when: "the reply was lost",
    title: "Connection lost",
    message:
      "The connection was lost before T3 Code knew the result. After reconnecting, check the task list.",
    fails: Effect.interrupt,
  },
])("nothing is approved and the board says why when $when", async (given) => {
  const { when, message, meanwhile, onArrival, fails, title = NOT_APPROVED, onCard } = given;
  const server: { current?: Server } = {};
  await using opened = await openBoard(`refused-${when.replaceAll(/\W+/g, "-")}`, {
    tasks: planTasks(),
    reply: (save) =>
      Effect.suspend(() => {
        if (server.current !== undefined) onArrival?.(server.current);
        return fails ?? save;
      }),
  });
  server.current = opened.server;
  await shows({ "To do": TODO, Queued: QUEUED });
  {
    await using held = await hold(NOTES);
    const place = () => held.over(card("Queued", SPEED), "top");
    if (!given.beforeDrag) await place();
    if (meanwhile !== undefined) {
      meanwhile(opened.server);
      // Comes after it, so once it shows, the change has arrived.
      opened.server.change("docs", {}, { title: "Write all the docs" });
      await expect.element(card("To do", "Write all the docs")).toBeVisible();
    }
    if (given.beforeDrag) await place();
  }
  // Before what is said of it, which another version would not get.
  await eventually(() => expect(opened.server.calls).toEqual([approve("notes", "csv")]));
  if (onCard) {
    const notes = card("To do", NOTES);
    await expect.element(notes.getByRole("alert")).toMatchTextContent(message);
    await expect.element(notes.getByText("Waiting for your approval")).toBeVisible();
  } else {
    await popUp(title, message);
  }
  await eventually(() => expect(titles("Queued")).not.toContain(NOTES));
  // What was drawn at the press, whatever came after it.
  expect(opened.server.calls).toEqual([approve("notes", "csv")]);
});

const ELSEWHERE = workedBy(ThreadId.make("elsewhere"));
const reverseQueue = (server: Server) =>
  server.setTasks((tasks) =>
    ["node", "speed", "csv", "notes", "docs"].flatMap(
      (id) => tasks.find((task) => task.id === id) ?? [],
    ),
  );
const withdrawn = { approval: "none", queued: false } as const;
const onDocs = () => card("To do", "docs");
it.each<{
  readonly when: string;
  readonly title: string;
  readonly meanwhile?: (server: Server) => void;
  /** Whether that comes between the press and the start of the drag. */
  readonly beforeDrag?: true;
  readonly over: () => Locator;
  readonly calls?: ReadonlyArray<object>;
  readonly refusal?: string;
  readonly message?: readonly [title: string, message: string];
}>([
  {
    when: "To do, and dropped there",
    title: NOTES,
    over: onDocs,
    calls: [move("notes", "docs")],
  },
  {
    when: "To do, approved before the drag, and dropped on To do",
    title: NOTES,
    meanwhile: (server) => server.change("notes", queued),
    beforeDrag: true,
    over: onDocs,
  },
  {
    when: "To do, approved during the drag, and dropped on To do",
    title: NOTES,
    meanwhile: (server) => server.change("notes", queued),
    over: onDocs,
  },
  {
    when: "To do, approved before the drag, and dropped on Queued",
    title: NOTES,
    meanwhile: (server) => server.change("notes", queued),
    beforeDrag: true,
    over: () => column("Queued"),
    message: ["Already approved", APPROVED_ELSEWHERE],
  },
  {
    when: "To do, started, and dropped on To do",
    title: NOTES,
    meanwhile: (server) => server.change("notes", { starting: true }),
    over: onDocs,
  },
  {
    when: "To do, approved while the queue changed",
    title: NOTES,
    meanwhile: (server) => {
      server.change("notes", queued);
      reverseQueue(server);
    },
    over: () => column("Queued"),
    message: ["Already approved", APPROVED_ELSEWHERE],
  },
  {
    when: "To do, given a worker while the queue changed",
    title: NOTES,
    meanwhile: (server) => {
      server.change("notes", { fingerprint: null }, ELSEWHERE);
      reverseQueue(server);
    },
    over: () => column("Queued"),
    calls: [approve("notes")],
    message: [NOT_APPROVED, HAS_WORKER_MESSAGE],
  },
  {
    when: "Queued, withdrawn before the drag, and dropped on Queued",
    title: CSV,
    meanwhile: (server) => server.change("csv", withdrawn),
    beforeDrag: true,
    over: () => column("Queued"),
  },
  {
    when: "Queued, withdrawn before the drag, and dropped on To do",
    title: CSV,
    meanwhile: (server) => server.change("csv", withdrawn),
    beforeDrag: true,
    over: onDocs,
  },
  {
    when: "Queued, withdrawn during the drag, and dropped on To do",
    title: CSV,
    meanwhile: (server) => server.change("csv", withdrawn),
    over: onDocs,
  },
  {
    when: "Queued, withdrawn during the drag, and dropped on Queued",
    title: CSV,
    meanwhile: (server) => server.change("csv", withdrawn),
    over: () => card("Queued", SPEED),
  },
  {
    when: "Queued, changed, and dropped on To do",
    title: CSV,
    meanwhile: (server) =>
      server.change("csv", { approval: "changed", queued: false, fingerprint: "csv-2" }),
    over: onDocs,
  },
  {
    when: "Queued, without a worker that could start, and dropped on To do",
    title: CSV,
    meanwhile: (server) => server.change("csv", { problem: SIGNED_OUT }),
    over: onDocs,
  },
  {
    when: "Queued, finished, and dropped on To do",
    title: CSV,
    meanwhile: (server) =>
      server.change("csv", { ...withdrawn, fingerprint: null }, marked("done")),
    over: onDocs,
  },
  {
    when: "Queued, given a worker, and dropped on To do",
    title: CSV,
    meanwhile: (server) => server.change("csv", { ...withdrawn, fingerprint: null }, ELSEWHERE),
    over: onDocs,
    calls: [withdraw("csv")],
    refusal: HAS_WORKER_MESSAGE,
    message: ["Could not take it out of the queue", HAS_WORKER_MESSAGE],
  },
  {
    when: "Queued, removed, and dropped on To do",
    title: CSV,
    meanwhile: remove("csv"),
    over: onDocs,
    calls: [withdraw("csv")],
    refusal: "Task not found.",
    message: ["Could not take it out of the queue", "Task not found."],
  },
])("a drop goes by where the card was pressed: $when", async (given) => {
  const { title, meanwhile, beforeDrag, calls = [], refusal, message } = given;
  await using opened = await openBoard(`pressed-${given.when.replaceAll(/\W+/g, "-")}`, {
    tasks: planTasks(),
    reply: (save, index) => (refusal !== undefined && index === 0 ? refusedChange(refusal) : save),
  });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  {
    await using held = await hold(title);
    if (!beforeDrag) await held.over(given.over());
    if (meanwhile !== undefined) {
      meanwhile(server);
      server.change("docs", {}, { title: "Write all the docs" });
      await expect.element(card("To do", "Write all the docs")).toBeVisible();
    }
    await held.over(given.over());
  }

  // Sent last, so once it is there, nothing else was sent.
  await act(SPEED, "Mark done");
  await eventually(() => expect(server.calls.at(-1)).toMatchObject({ input: { id: "speed" } }));
  expect(server.calls.slice(0, -1)).toEqual(calls);
  await showsOnly(message === undefined ? [] : [message]);
  await says(calls.length === 0 ? `Put ${title} back.` : /^Dropped /);
});

it("a card pressed before it changed column moves by keyboard in its new one", async () => {
  await using opened = await openBoard("pressed-earlier", { tasks: planTasks() });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  await button(`Reorder ${CSV}`).click();
  server.change("csv", withdrawn);
  await shows({ "To do": [CSV, ...TODO], Queued: [SPEED] });
  button(`Reorder ${CSV}`).element().focus();
  await userEvent.keyboard(" ");
  await says(new RegExp(`^(Picked up ${CSV}\\.|${CSV} is back in its place\\.)$`));
  await userEvent.keyboard("{ArrowDown}");
  await says(`${CSV} is over ${NOTES}.`);
  await userEvent.keyboard(" ");
  await shows({ "To do": [NOTES, CSV, DOCS], Queued: [SPEED] });
  await eventually(() => expect(server.calls).toEqual([move("csv", "notes")]));
});

const DOCS_FIRST = move("docs", "speed");
it.each<{
  readonly when: string;
  /** What another window does while the drop waits for the move before it. */
  readonly meanwhile?: (server: Server) => void;
  readonly closed?: true;
  readonly moveFails?: true;
  readonly sent?: object;
  readonly messages: ReadonlyArray<readonly [title: string, message: string]>;
  /** What can be done with the task at once. */
  readonly next?: readonly [action: string, call: object];
}>([
  {
    when: "the queue is reordered",
    meanwhile: reverseQueue,
    messages: [[NOT_APPROVED, QUEUE_CHANGED]],
    next: ["Approve", approve("notes")],
  },
  {
    when: "the queue is reordered and the board closed",
    meanwhile: reverseQueue,
    closed: true,
    messages: [[NOT_APPROVED, QUEUE_CHANGED]],
  },
  { when: "the board is closed", closed: true, sent: approve("notes", "speed"), messages: [] },
  {
    when: "the task above it is finished",
    meanwhile: (server) =>
      server.change("speed", { ...withdrawn, fingerprint: null }, marked("done")),
    sent: approve("notes", "csv"),
    messages: [],
  },
  {
    when: "it gets a worker and the queue is reordered",
    meanwhile: (server) => {
      server.change("notes", { fingerprint: null }, ELSEWHERE);
      reverseQueue(server);
    },
    sent: approve("notes"),
    messages: [[NOT_APPROVED, HAS_WORKER_MESSAGE]],
  },
  {
    when: "it is approved elsewhere and the queue is reordered",
    meanwhile: (server) => {
      server.change("notes", queued);
      reverseQueue(server);
    },
    messages: [["Already approved", APPROVED_ELSEWHERE]],
    next: ["Withdraw", withdraw("notes")],
  },
  {
    when: "that move fails",
    moveFails: true,
    messages: [
      [NOT_MOVED, FULL_DISK],
      [NOT_APPROVED, EARLIER_FAILED],
    ],
    next: ["Approve", approve("notes")],
  },
])("a drop that waits for a move is checked again when $when", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openBoard(`waiting-${given.when.replaceAll(" ", "-")}`, {
    tasks: planTasks(),
    reply: (save, index) =>
      index > 0
        ? save
        : Deferred.await(answered).pipe(
            Effect.andThen(given.moveFails ? refusedChange(FULL_DISK) : save),
          ),
    readTasks: lists.readTasks,
  });
  const { server, close } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  await act(DOCS, "Move to top");
  await shows({ "To do": [DOCS, NOTES] });
  await drag(NOTES, card("Queued", SPEED), "bottom");
  await shows({ "To do": [DOCS], Queued: [...QUEUED, NOTES] });
  given.meanwhile?.(server);
  server.change("docs", {}, { title: "Write all the docs" });
  await expect.element(card("To do", "Write all the docs")).toBeVisible();
  if (given.closed) await close();
  expect(server.calls).toEqual([DOCS_FIRST]);
  Deferred.doneUnsafe(answered, Effect.void);
  await showsOnly(given.messages);
  const calls = [DOCS_FIRST, ...(given.sent === undefined ? [] : [given.sent])];
  await eventually(() => expect(server.calls).toEqual(calls));
  if (given.closed) await eventually(() => expect(lists.count.open).toBe(0));
  if (given.next !== undefined) {
    await act(NOTES, given.next[0]);
    await eventually(() => expect(server.calls).toEqual([...calls, given.next?.[1]]));
  }
  await showsOnly(given.messages);
});

it("the user's own moves in Queued, before and after a drop that waits, do not refuse it", async () => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openBoard("own-moves", {
    tasks: planTasks(),
    reply: (save, index) =>
      index === 0 ? Deferred.await(answered).pipe(Effect.andThen(save)) : save,
    readTasks: lists.readTasks,
  });
  const { calls } = opened.server;
  await shows({ "To do": TODO, Queued: QUEUED });
  await act(SPEED, "Move to top");
  await shows({ Queued: [SPEED, CSV] });
  await drag(NOTES, card("Queued", CSV), "bottom");
  await act(CSV, "Move to top");
  const shown = { "To do": [DOCS], Queued: [CSV, SPEED, NOTES] };
  await shows(shown);
  lists.hold();
  Deferred.doneUnsafe(answered, Effect.void);
  const sent = [move("speed", "node"), approve("notes", "csv"), move("csv", "node")];
  await eventually(() => expect(calls).toEqual(sent));
  lists.release();
  await expect.element(button(`Reorder ${NOTES}`)).toBeVisible();
  await shows(shown);
  expect(reasons().messages).toBe(0);
});

it.each([
  {
    when: "the task above both was removed",
    before: remove("speed"),
    after: "csv",
    queue: [CSV, NOTES, CONFIG],
    sent: [approve("config", "notes")],
    messages: [],
  },
  {
    when: "the queue was reordered after the first was sent",
    meanwhile: (server: Server) =>
      server.setTasks((tasks) => {
        const csv = tasks.filter(({ id }) => id === "csv");
        return [...tasks.filter(({ id }) => id !== "csv"), ...csv];
      }),
    after: "speed",
    queue: [CSV, SPEED, NOTES, CONFIG],
    sent: [],
    messages: [[NOT_APPROVED, QUEUE_CHANGED] as const],
  },
])("a drop behind another one that waits, when $when", async (given) => {
  const moved = Deferred.makeUnsafe<void>();
  const approved = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openBoard(`behind-a-drop-${given.after}`, {
    tasks: [
      plannedTask("notes", NOTES, proposed),
      plannedTask("csv", CSV, queued),
      plannedTask("speed", SPEED, queued),
      plannedTask("config", CONFIG, proposed),
      plannedTask("docs", DOCS),
    ],
    reply: (save, index) => {
      const answered = [moved, approved][index];
      return answered === undefined ? save : Effect.andThen(Deferred.await(answered), save);
    },
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await shows({ "To do": [NOTES, CONFIG, DOCS], Queued: QUEUED });
  await act(DOCS, "Move to top");
  await shows({ "To do": [DOCS, NOTES, CONFIG] });
  await drag(NOTES, card("Queued", SPEED), "bottom");
  await shows({ Queued: [...QUEUED, NOTES] });
  await drag(CONFIG, card("Queued", NOTES), "bottom");
  await shows({ Queued: [...QUEUED, NOTES, CONFIG] });
  given.before?.(server);
  server.change("docs", {}, { title: "Write all the docs" });
  await expect.element(card("To do", "Write all the docs")).toBeVisible();
  const whileWaiting = titles("Queued");

  Deferred.doneUnsafe(moved, Effect.void);
  const calls = [move("docs", null), approve("notes", given.after)];
  await eventually(() => expect(server.calls).toEqual(calls));
  given.meanwhile?.(server);
  server.change("docs", {}, { title: DOCS });
  await expect.element(card("To do", DOCS)).toBeVisible();
  lists.hold();
  Deferred.doneUnsafe(approved, Effect.void);
  await pauseBriefly(server);
  await eventually(() => expect(server.calls).toEqual([...calls, ...given.sent]));
  await showsOnly(given.messages);
  if (given.sent.length > 0) await shows({ Queued: given.queue });
  lists.release();
  await expect.element(button(`Reorder ${NOTES}`)).toBeVisible();
  if (given.sent.length > 0) await shows({ Queued: given.queue });
  await showsOnly(given.messages);
  expect(whileWaiting).toEqual(given.queue);
});

it.each(
  [
    {
      when: "the task got a worker",
      message: HAS_WORKER_MESSAGE,
      meanwhile: (server: Server) => server.change("notes", { fingerprint: null }, ELSEWHERE),
      staysOnCard: false,
    },
    {
      when: "the task was finished",
      message: "This task is already finished.",
      meanwhile: (server: Server) => server.change("notes", { fingerprint: null }, marked("done")),
      staysOnCard: false,
    },
    {
      when: "the task was removed",
      message: "This task no longer exists.",
      meanwhile: remove("notes"),
      staysOnCard: false,
    },
    {
      when: "the task changed",
      message: CHANGED_MESSAGE,
      meanwhile: (server: Server) => server.change("notes", { fingerprint: "notes-2" }),
      staysOnCard: true,
    },
    {
      when: "the task above was removed",
      message: "The task to place this one after no longer exists.",
      meanwhile: remove("csv"),
      staysOnCard: true,
    },
  ].flatMap((reason) => [
    { ...reason, first: "reply" },
    { ...reason, first: "list" },
  ]),
)("the board says once why when $when and the $first comes first", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  await using opened = await openBoard(`why-${given.first}-${given.when.replaceAll(" ", "-")}`, {
    tasks: planTasks(),
    reply: (save) => Deferred.await(answered).pipe(Effect.andThen(save)),
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  await drag(NOTES, card("Queued", SPEED), "top");
  await eventually(() => expect(server.calls).toEqual([approve("notes", "csv")]));
  const isReplyFirst = given.first === "reply";
  if (isReplyFirst) lists.hold();
  given.meanwhile(server);
  server.change("docs", {}, { title: "Write all the docs" });
  if (!isReplyFirst) await expect.element(card("To do", "Write all the docs")).toBeVisible();
  Deferred.doneUnsafe(answered, Effect.void);
  if (isReplyFirst) {
    await eventually(() => expect(reasons()).toEqual({ messages: 0, onCards: 1 }));
    lists.release();
    await expect.element(card("To do", "Write all the docs")).toBeVisible();
  }
  const atRest = given.staysOnCard ? { messages: 0, onCards: 1 } : { messages: 1, onCards: 0 };
  await eventually(() => expect(reasons()).toEqual(atRest));
  await expect.element(page.getByText(given.message)).toBeVisible();
  await pauseBriefly(server);
  expect(reasons()).toEqual(atRest);
  if (!given.staysOnCard) return;
  server.change("notes", queued);
  await eventually(() => expect(titles("Queued")).toContain(NOTES));
  await pauseBriefly(server);
  expect(reasons()).toEqual({ messages: 0, onCards: 0 });
});

it.each([
  { how: "dropped", asks: () => drag(NOTES, column("Queued")) },
  { how: "approved from its card", asks: () => button(`Approve: ${NOTES}`).click() },
])("a task $how and refused after the board closed says why in a message", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(`closed-${given.how.replaceAll(" ", "-")}`, {
    tasks: planTasks(),
    reply: (save) => Deferred.await(answered).pipe(Effect.andThen(save)),
  });
  const { server, close } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  await given.asks();
  await eventually(() => expect(server.calls).toHaveLength(1));
  server.change("notes", { fingerprint: "notes-2" });
  await close();
  Deferred.doneUnsafe(answered, Effect.void);
  await showsOnly([[NOT_APPROVED, CHANGED_MESSAGE]]);
});

it.each([
  { what: "a drop", asks: () => drag(NOTES, column("Queued")), on: "Queued", endsIn: "Queued" },
  {
    what: "an approval from the card",
    asks: () => button(`Approve: ${NOTES}`).click(),
    on: "To do",
    endsIn: "Queued",
  },
  {
    what: "a withdrawal",
    title: CSV,
    asks: () => act(CSV, "Withdraw"),
    on: "Queued",
    endsIn: "To do",
  },
  {
    what: "a send back",
    asks: async () => {
      await button("Review: Plan").click();
      await button("Send back").click();
      await button("Ask for changes (1)").click();
    },
    on: "To do",
    endsIn: "To do",
  },
])("$what locks its task until the list was read again, once", async (given) => {
  const { title = NOTES } = given;
  const lists = holdLists();
  await using opened = await openBoard(`locked-${given.what.replaceAll(" ", "-")}`, {
    tasks: planTasks(),
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  const before = lists.count.read;
  lists.hold();
  await given.asks();
  await eventually(() => expect(server.calls).toHaveLength(1));
  await pauseBriefly(server);
  await isBusy(card(given.on, title));
  const usable = card(given.on, title)
    .getByRole("button", { name: /^Approve/ })
    .elements()
    .filter((element) => !element.matches(":disabled"));
  expect(usable).toEqual([]);
  expect(lists.count.read - before).toBe(1);
  await card(given.on, title).getByRole("button", { name: title, exact: true }).click();
  const task = main().getByRole("region", { name: "Task", exact: true });
  const decisions = () =>
    task
      .getByRole("button", { name: /^(Mark done|Cancel task)$/ })
      .elements()
      .map((element) => [element.textContent, element.matches(":disabled") ? "off" : "on"]);
  const all = (state: "on" | "off") => [
    ["Mark done", state],
    ["Cancel task", state],
  ];
  await eventually(() => expect(decisions()).toEqual(all("off")));
  lists.release();
  await eventually(() => expect(decisions()).toEqual(all("on")));
  await expect
    .element(card(given.endsIn, title).getByRole("button", { name: `Actions for ${title}` }))
    .toBeVisible();
  expect(server.calls).toHaveLength(1);
});

/** What a click could do to the task now, on the page or behind an open menu. */
const usable = (title: string) =>
  [...document.querySelectorAll("main button:not(:disabled)")]
    .map((element) => element.getAttribute("aria-label") ?? "")
    .filter((name) =>
      /^(Reorder|Actions for|Approve|Withdraw|Send back|Take off hold|Try again)\b/.test(name),
    )
    .filter((name) => name.endsWith(title));

it.each<{
  readonly action: "Mark done" | "Cancel task" | "Reopen";
  readonly title: string;
  readonly ends: string;
  readonly announced?: false;
}>([
  { action: "Cancel task", title: NOTES, ends: "the reply, then the list" },
  { action: "Cancel task", title: NOTES, ends: "the list, then the reply" },
  { action: "Mark done", title: NOTES, ends: "a refusal" },
  { action: "Mark done", title: CSV, ends: "the reply, then the list" },
  { action: "Cancel task", title: CSV, ends: "the reply, then a new connection" },
  { action: "Reopen", title: NODE, ends: "the reply, then the list" },
  {
    action: "Mark done",
    title: NOTES,
    ends: "the reply, then the list, without approval",
    announced: false,
  },
])("$action locks $title from the click until $ends", async (given) => {
  const { action, title, ends, announced = true } = given;
  const approvesOther = announced && title === NOTES;
  const first = [
    move("config", announced ? "speed" : "node"),
    ...(approvesOther ? [approve("config")] : []),
  ];
  const moved = Deferred.makeUnsafe<void>();
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  const id = `deciding-${[action, title, ends, announced].join("-").replaceAll(/\W+/g, "-")}`;
  await using opened = await openBoard(id, {
    announced,
    tasks: [...planTasks(), plannedTask("config", CONFIG, proposed)],
    reply: (save, index) => {
      if (index === 0) return Deferred.await(moved).pipe(Effect.andThen(save));
      if (index < first.length) return save;
      const reply = ends === "a refusal" ? refusedChange(FULL_DISK) : save;
      return ends.startsWith("the list")
        ? Effect.tap(reply, () => Deferred.await(answered))
        : reply;
    },
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await expect.element(button(`Actions for ${title}`)).toBeVisible();
  if (announced) await button("Review: Plan").click();
  const before = usable(title);
  await act(CONFIG, "Move to top");
  await act(title, action);
  await eventually(() => expect(usable(title)).toEqual([]));

  if (approvesOther) {
    // The move of the other one is still under way, which doesn't keep it from being approved.
    const all = button("Approve all");
    await eventually(() => expect(all.element()).toHaveProperty("disabled", false));
    await all.click();
  }
  await eventually(() => expect(server.calls).toEqual(first));

  if (ends.startsWith("the reply")) lists.hold();
  Deferred.doneUnsafe(moved, Effect.void);
  await eventually(() => expect(server.calls).toHaveLength(first.length + 1));
  if (ends === "a refusal") {
    await showsOnly([["Could not update the task", FULL_DISK]]);
    await eventually(() => expect(usable(title)).toEqual(before));
    return;
  }
  if (ends.startsWith("the list")) {
    await eventually(() => expect(titles("To do")).not.toContain(title));
    lists.hold();
    Deferred.doneUnsafe(answered, Effect.void);
  } else {
    await pauseBriefly(server);
    expect(usable(title)).toEqual([]);
    if (ends.endsWith("connection")) {
      const { read } = lists.count;
      await dropConnection().reconnect();
      await eventually(() => expect(lists.count.read).toBeGreaterThan(read));
      await pauseBriefly(server);
      expect(usable(title)).toEqual([]);
    }
    lists.release();
  }
  if (action === "Cancel task") await button(/^Canceled/).click();
  const free = `Actions for ${title}`;
  await eventually(() => expect(usable(title)).toContain(free));
  if (action !== "Reopen") expect(usable(title)).toEqual([free]);
  expect(server.calls).toHaveLength(first.length + 1);
});

const openInPlan = (title: string) => () =>
  column("Needs you").getByRole("button", { name: title, exact: true }).click();
const pick = (name: string) => async () => {
  await main().getByRole("combobox", { name: "Column", exact: true }).click();
  await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
};
const backToTasks = () => button("Back to tasks").click();
it.each(
  [
    { shown: "another task", leaves: openInPlan(DOCS), returns: backToTasks },
    { shown: "another column", leaves: pick("Done"), returns: pick("To do") },
  ].flatMap((view) => [
    { ...view, next: "the board closes", messages: 1 },
    { ...view, next: "the task leaves", messages: 1 },
    { ...view, next: "the user goes back to it", messages: 0 },
  ]),
)("a refusal behind $shown on a narrow board, when $next", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  const lists = holdLists();
  const id = `narrow-${given.shown}-${given.next}`.replaceAll(" ", "-");
  await using opened = await openBoard(id, {
    tasks: [plannedTask("notes", NOTES, proposed), plannedTask("docs", DOCS, proposed)],
    reply: () => {
      const refused = { reason: "failed", message: SIGNED_OUT };
      return Effect.as(Deferred.await(answered), { results: [{ id: "notes", refused }] });
    },
    readTasks: lists.readTasks,
  });
  const { server, close } = opened;
  await page.viewport(500, 900);
  await button("Review: Plan").click();
  await button(`Approve: ${NOTES}`).click();
  await eventually(() => expect(server.calls).toEqual([approve("notes")]));
  await given.leaves();
  await eventually(() => expect(button(`Approve: ${DOCS}`).elements()).toEqual([]));
  const { read } = lists.count;
  Deferred.doneUnsafe(answered, Effect.void);
  // Read again, so the list after the refusal is in.
  await eventually(() => expect(lists.count.read).toBe(read + 1));
  await pauseBriefly(server);
  expect(reasons()).toEqual({ messages: 0, onCards: 0 });

  if (given.messages === 0) {
    await given.returns();
    await expect.element(main().getByRole("alert").first()).toMatchTextContent(SIGNED_OUT);
  }
  if (given.next === "the board closes") await close();
  else {
    server.change("notes", queued);
    await pauseBriefly(server);
  }
  await showsOnly(given.messages === 0 ? [] : [[NOT_APPROVED, SIGNED_OUT]]);
  if (given.messages === 0) await close();
  await showsOnly(given.messages === 0 ? [] : [[NOT_APPROVED, SIGNED_OUT]]);
});

it("without a connection, a dropped card goes back and the board says so", async () => {
  await using opened = await openBoard("offline-plan", { tasks: planTasks() });
  await shows({ "To do": TODO, Queued: QUEUED });
  await using _lost = dropConnection();
  // An approval sent before the app has noticed would still arrive.
  await eventually(() =>
    expect(
      appAtomRegistry.get(environmentPresentations.presentationAtom(ENVIRONMENT_ID))?.connection
        .phase,
    ).not.toBe("connected"),
  );
  await drag(NOTES, card("Queued", SPEED), "top");
  await popUp(NOT_APPROVED, "Render scenarios is not connected.");
  await shows({ "To do": TODO, Queued: QUEUED });
  expect(opened.server.calls).toEqual([]);
});

it("a task whose text is not saved is not approved, and Queued says so", async () => {
  await using opened = await openBoard("unsaved-plan", { tasks: planTasks() }, "?task=notes");
  await shows({ "To do": TODO, Queued: QUEUED });
  const task = main().getByRole("region", { name: "Task", exact: true });
  await userEvent.fill(task.getByRole("textbox", { name: "Title", exact: true }), "My title");
  await task.getByRole("button", { name: "Back to tasks", exact: true }).click();
  const unsaved = "It has unsaved changes on its page in the Tasks tab.";
  await expect.element(card("To do", NOTES).getByText(unsaved)).toBeVisible();
  await expect.element(button(`Approve: ${NOTES}`)).toBeDisabled();
  {
    await using held = await hold(NOTES);
    await held.over(card("Queued", CSV), "top");
    await expect.element(hint(unsaved)).toBeVisible();
  }
  await says(`Put ${NOTES} back.`);
  await shows({ "To do": TODO, Queued: QUEUED });
  expect(opened.server.calls).toEqual([]);
});

it.each([
  { id: "waiting", where: "in the queue", plan: queued, stays: "Queued" },
  {
    id: "starting",
    where: "and is being started",
    plan: { ...queued, starting: true },
    stays: "Queued",
  },
  {
    id: "problem",
    where: "but could not start",
    plan: { ...queued, problem: "Codex is signed out." },
    stays: "Needs you",
  },
])("a held task that was approved elsewhere is not sent again: $where", async (given) => {
  await using opened = await openBoard(`elsewhere-${given.id}`, {
    tasks: planTasks(),
  });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  {
    await using held = await hold(NOTES);
    await held.over(card("Queued", CSV), "top");
    server.change("notes", given.plan);
    server.change("docs", {}, { title: "Write all the docs" });
    await expect.element(card("To do", "Write all the docs")).toBeVisible();
  }
  await popUp("Already approved", APPROVED_ELSEWHERE);
  await eventually(() => expect(titles(given.stays)).toContain(NOTES));
  expect(titles("Queued").slice(0, 2)).toEqual(QUEUED);
  expect(server.calls).toEqual([]);
});

const A = move("config", "speed");
const X = approve("notes", "csv");
const B = move("docs", "speed");
it.each<{
  readonly ends: string;
  /** The request that is refused, by its place. */
  readonly refused?: number;
  readonly elsewhere?: true;
  readonly calls: ReadonlyArray<object>;
  readonly messages: ReadonlyArray<readonly [title: string, message: string]>;
  readonly shown: Readonly<Record<"To do" | "Queued", ReadonlyArray<string>>>;
}>([
  {
    ends: "all are saved",
    calls: [A, X, B],
    messages: [],
    shown: { "To do": [DOCS, CONFIG], Queued: [CSV, NOTES, SPEED] },
  },
  {
    ends: "the first move fails",
    refused: 0,
    calls: [A],
    messages: [
      [NOT_MOVED, FULL_DISK],
      [NOT_APPROVED, EARLIER_FAILED],
    ],
    shown: { "To do": [DOCS, CONFIG, NOTES], Queued: QUEUED },
  },
  {
    ends: "the approval fails",
    refused: 1,
    calls: [A, X],
    messages: [[NOT_APPROVED, FULL_DISK]],
    shown: { "To do": [CONFIG, DOCS, NOTES], Queued: QUEUED },
  },
  {
    ends: "the task was approved elsewhere before its turn",
    elsewhere: true,
    calls: [A],
    messages: [["Already approved", APPROVED_ELSEWHERE]],
    shown: { "To do": [CONFIG, DOCS], Queued: [...QUEUED, NOTES] },
  },
  {
    ends: "the last move fails",
    refused: 2,
    calls: [A, X, B],
    messages: [[NOT_MOVED, FULL_DISK]],
    shown: { "To do": [CONFIG, DOCS], Queued: [CSV, NOTES, SPEED] },
  },
])("an approval between two moves, when $ends", async (given) => {
  const answered = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(`between-${given.ends.replaceAll(" ", "-")}`, {
    tasks: [
      plannedTask("csv", CSV, queued),
      plannedTask("speed", SPEED, queued),
      plannedTask("docs", DOCS),
      plannedTask("config", CONFIG),
      plannedTask("notes", NOTES, proposed),
    ],
    reply: (save, index) =>
      Deferred.await(answered).pipe(
        Effect.andThen(index === given.refused ? refusedChange(FULL_DISK) : save),
      ),
  });
  const { server } = opened;
  await shows({ "To do": [DOCS, CONFIG, NOTES], Queued: QUEUED });
  await act(CONFIG, "Move to top");
  await shows({ "To do": [CONFIG, DOCS, NOTES] });
  await drag(NOTES, card("Queued", SPEED), "top");
  await shows({ "To do": [CONFIG, DOCS], Queued: [CSV, NOTES, SPEED] });
  await act(DOCS, "Move to top");
  await shows({ "To do": [DOCS, CONFIG] });
  // One at a time, in the order they were made.
  expect(server.calls).toEqual([A]);
  if (given.elsewhere) {
    server.change("notes", queued);
    server.change("speed", {}, { title: "Speed up all search" });
    await expect.element(card("Queued", "Speed up all search")).toBeVisible();
    server.change("speed", {}, { title: SPEED });
  }
  Deferred.doneUnsafe(answered, Effect.void);
  for (const [title, message] of given.messages) await popUp(title, message);
  await eventually(() => expect(server.calls).toEqual(given.calls));
  await shows(given.shown);
  // Sent last, so once it is there, nothing else was sent.
  await act(CSV, "Mark done");
  await eventually(() => expect(server.calls).toHaveLength(given.calls.length + 1));
  expect(page.getByRole("dialog").elements()).toHaveLength(given.messages.length);
});

it.each([
  { moved: "in Queued", title: SPEED, sent: [], message: QUEUE_CHANGED },
  { moved: "in To do", title: DOCS, sent: [approve("notes", "speed")], message: null },
])("a move $moved that fails while a card is held", async ({ title, sent, message }) => {
  const refused = Deferred.makeUnsafe<never, Effect.Error<ReturnType<typeof refusedChange>>>();
  await using opened = await openBoard(`failing-${sent.length}`, {
    tasks: planTasks(),
    reply: (save, index) => (index === 0 ? Deferred.await(refused) : save),
  });
  const { calls } = opened.server;
  await shows({ "To do": TODO, Queued: QUEUED });
  await act(title, "Move to top");
  await eventually(() => expect(calls).toHaveLength(1));
  {
    await using held = await hold(NOTES);
    await held.over(column("Queued"));
    await expect.element(hint("Starts as soon as it can")).toBeVisible();
    Deferred.doneUnsafe(refused, refusedChange(FULL_DISK));
    await popUp(NOT_MOVED, FULL_DISK);
  }
  if (message !== null) await popUp(NOT_APPROVED, message);
  await eventually(() => expect(calls.slice(1)).toEqual(sent));
  await shows({ Queued: message === null ? [...QUEUED, NOTES] : QUEUED });
});

it("nothing else sends a task whose drop is not answered, and it stays put until the list is read again", async () => {
  const moved = Deferred.makeUnsafe<void>();
  const answered = Deferred.makeUnsafe<void>();
  const unreadable = "Could not read the tasks.";
  let isReadable = true;
  await using opened = await openBoard("reserved", {
    tasks: planTasks(),
    reply: (save, index) =>
      Deferred.await(index === 0 ? moved : answered).pipe(Effect.andThen(save)),
    readTasks: (live) => (isReadable ? live : Stream.fromEffect(refusedChange(unreadable))),
  });
  const { calls } = opened.server;
  await shows({ "To do": TODO, Queued: QUEUED });
  await act(DOCS, "Move to top");
  await shows({ "To do": [DOCS, NOTES] });
  await drag(NOTES, card("Queued", SPEED), "top");
  const notes = card("Queued", NOTES);
  const task = main().getByRole("region", { name: "Task", exact: true });
  const isOff = (target: Locator) =>
    eventually(() => expect(target.element().matches(":disabled")).toBe(true));
  const isReserved = async () => {
    await isBusy(notes);
    await button("Review: Plan").click();
    await isOff(button("Approve all"));
    await isOff(card("Needs you", "Plan").getByRole("button", { name: `Approve: ${NOTES}` }));
    await button("Hide: Plan").click();
    await notes.getByRole("button", { name: NOTES, exact: true }).click();
    await isOff(task.getByRole("button", { name: "Approve", exact: true }));
    await task.getByRole("button", { name: "Back to tasks", exact: true }).click();
  };
  const earlier = move("docs", "speed");
  await isReserved();
  // It still waits for the move that was made before it.
  expect(calls).toEqual([earlier]);
  Deferred.doneUnsafe(moved, Effect.void);
  await eventually(() => expect(calls).toEqual([earlier, approve("notes", "csv")]));
  await isReserved();
  expect(calls).toHaveLength(2);

  isReadable = false;
  Deferred.doneUnsafe(answered, Effect.void);
  await expect.element(main().getByText(unreadable)).toBeVisible();
  await shows({ "To do": [DOCS], Queued: [CSV, NOTES, SPEED] });
  await isBusy(notes);
  isReadable = true;
  await button("Try again").click();
  await expect.element(button(`Reorder ${NOTES}`)).toBeVisible();
  await shows({ "To do": [DOCS], Queued: [CSV, NOTES, SPEED] });
});

it("a withdrawn task can't be changed until the list shows it, and one that is refused can at once", async () => {
  const lists = holdLists();
  await using opened = await openBoard("withdrawing", {
    tasks: [...planTasks(), plannedTask("config", CONFIG, { ...queued, problem: SIGNED_OUT })],
    reply: (save, index) => (index === 0 ? refusedChange(FULL_DISK) : save),
    readTasks: lists.readTasks,
  });
  const { server } = opened;
  await shows({ "To do": TODO, Queued: QUEUED });
  const csv = (name: string) =>
    card(name, CSV)
      .getByRole("button", { name: /^(Reorder|Actions for)/ })
      .elements()
      .map((control) => control.getAttribute("aria-label"));
  const controls = [`Reorder ${CSV}`, `Actions for ${CSV}`];
  lists.hold();
  await act(CSV, "Withdraw");
  await popUp("Could not take it out of the queue", FULL_DISK);
  await eventually(() => expect(csv("Queued")).toEqual(controls));

  await act(CSV, "Withdraw");
  await eventually(() => expect(server.calls).toHaveLength(2));
  await pauseBriefly(server);
  await isBusy(card("Queued", CSV));
  await shows({ "To do": TODO, Queued: QUEUED });
  lists.release();
  await shows({ "To do": [CSV, ...TODO], Queued: [SPEED] });
  await eventually(() => expect(csv("To do")).toEqual(controls));

  // One that could not start is taken out from its menu too.
  await button(`Actions for ${CONFIG}`).click();
  const items = page.getByRole("menuitem");
  await eventually(() =>
    expect(items.elements().map((item) => item.textContent)).toContain("Withdraw"),
  );
  await items.filter({ hasText: "Withdraw" }).click();
  await shows({ "To do": [CSV, ...TODO, CONFIG] });
  expect(server.calls).toEqual([withdraw("csv"), withdraw("csv"), withdraw("config")]);
});

it("Queued is reordered by pointer, keyboard and menu, and only a new place is saved", async () => {
  const starts: { now?: () => void } = {};
  await using opened = await openBoard("reordering-plan", {
    tasks: [...planTasks(), plannedTask("config", CONFIG, queued)],
    reply: (save) => Effect.sync(() => starts.now?.()).pipe(Effect.andThen(save)),
  });
  const { server } = opened;
  const { calls } = server;
  await shows({ "To do": TODO, Queued: [CSV, SPEED, CONFIG] });
  await drag(CONFIG, card("Queued", CSV));
  await shows({ "To do": TODO, Queued: [CONFIG, CSV, SPEED] });
  await button(`Reorder ${CSV}`).click();
  await userEvent.keyboard(" ");
  await says(new RegExp(`^(Picked up ${CSV}\\.|${CSV} is back in its place\\.)$`));
  await userEvent.keyboard("{ArrowDown}");
  await says(`${CSV} is over ${SPEED}.`);
  await userEvent.keyboard(" ");
  await shows({ "To do": TODO, Queued: [CONFIG, SPEED, CSV] });
  await act(CSV, "Move to top");
  await shows({ "To do": TODO, Queued: [CSV, CONFIG, SPEED] });
  const moves = [move("config", "node"), move("csv", "speed"), move("csv", "node")];
  await eventually(() => expect(calls).toEqual(moves));

  await drag(CONFIG, card("Queued", CONFIG));
  await says(`Put ${CONFIG} back.`);
  {
    await using held = await hold(SPEED);
    await held.over(card("Queued", CSV));
    server.change("speed", { starting: true });
    await expect.element(card("Queued", SPEED).getByText("Starting…")).toBeVisible();
  }
  await expect.element(button(`Reorder ${SPEED}`)).not.toBeInTheDocument();
  await shows({ Queued: [CSV, CONFIG, SPEED] });
  server.change("speed", { starting: false });
  // The server starts it just before it is asked to withdraw it.
  starts.now = () => server.change("speed", { starting: true });
  await drag(SPEED, column("To do"));
  await popUp("Could not take it out of the queue", STARTING_MESSAGE);
  await shows({ "To do": TODO, Queued: [CSV, CONFIG, SPEED] });
  expect(calls).toEqual([...moves, withdraw("speed")]);
});

it("only a card that can go somewhere has a handle, and no other column takes one", async () => {
  await using opened = await openBoard("handles", {
    tasks: [
      ...planTasks().filter(({ id }) => id !== "docs"),
      plannedTask("starting", "Fix the login", { ...queued, starting: true }),
      plannedTask(
        "problem",
        "Publish the package",
        { ...queued, problem: "Codex is signed out." },
        { updatedAt: "2026-03-17T10:00:00.000Z" },
      ),
    ],
  });
  const { server } = opened;
  const board = {
    "To do": [NOTES],
    Queued: [...QUEUED, "Fix the login"],
    Working: [],
    "Needs you": ["Publish the package", "Plan"],
    "In review": [],
    Done: [NODE],
  };
  await shows(board);
  const handles = () =>
    main()
      .getByRole("button", { name: /^Reorder / })
      .elements()
      .map((handle) => handle.getAttribute("aria-label"));
  // The only card in To do can still go to Queued.
  expect(handles()).toEqual([NOTES, ...QUEUED].map((title) => `Reorder ${title}`));
  const done = column("Done").getByRole("status");
  for (const title of [NOTES, CSV]) {
    for (const name of COLUMNS.slice(2)) {
      await using held = await hold(title);
      await held.over(column(name));
      await (name === "Done"
        ? expect.element(done).toMatchTextContent("Use Mark done in the card's menu.")
        : expect.element(done).not.toBeInTheDocument());
      await held.drop();
      await says(`Put ${title} back.`);
      await shows(board);
    }
  }
  expect(server.calls).toEqual([]);

  // Its text was edited while its worker was being started.
  server.change("notes", { approval: "changed", starting: true });
  await expect.element(card("To do", NOTES).getByText("Starting…")).toBeVisible();
  await expect.element(button(`Approve: ${NOTES}`)).not.toBeInTheDocument();
  await expect.element(button("Review: Plan")).not.toBeInTheDocument();
  expect(handles()).toEqual(QUEUED.map((title) => `Reorder ${title}`));
});

it("a card that waits for approval says so, and is approved from its button or menu", async () => {
  await using opened = await openBoard("from-card", {
    tasks: [...planTasks(), plannedTask("config", CONFIG, { approval: "changed" })],
  });
  const { calls } = opened.server;
  const waiting = "Waiting for your approval";
  await shows({ "To do": TODO, Queued: QUEUED, Blocked: [CONFIG] });
  await expect.element(card("To do", NOTES).getByText(waiting)).toBeVisible();
  await expect
    .element(card("Blocked", CONFIG).getByText("Changed since you approved it"))
    .toBeVisible();
  await expect.element(card("To do", DOCS).getByText(waiting)).not.toBeInTheDocument();
  await expect.element(button(`Approve: ${DOCS}`)).not.toBeInTheDocument();
  await button(`Approve: ${NOTES}`).click();
  await shows({ "To do": [DOCS], Queued: [...QUEUED, NOTES] });
  await act(DOCS, "Approve");
  await shows({ "To do": [], Queued: [...QUEUED, NOTES, DOCS] });
  expect(calls).toEqual([approve("notes"), approve("docs")]);

  // What was drawn as the menu opened, not what came while it was open.
  await button(`Actions for ${CONFIG}`).click();
  const approveInMenu = page.getByRole("menuitem", { name: "Approve", exact: true });
  await expect.element(approveInMenu).toBeVisible();
  const renamed = "Rename all config files";
  opened.server.change("config", { fingerprint: "config-2" }, { title: renamed });
  await says(renamed);
  await approveInMenu.click();
  await eventually(() => expect(calls.slice(2)).toEqual([approve("config")]));
  await expect
    .element(card("Blocked", renamed).getByRole("alert"))
    .toMatchTextContent(CHANGED_MESSAGE);
});

it("a card on hold says so with its note, and is taken off hold or approved from its menu", async () => {
  await using opened = await openBoard("on-hold", {
    tasks: [
      plannedTask("csv", CSV, onHold("After the launch")),
      plannedTask("notes", NOTES, onHold("")),
      plannedTask("speed", SPEED, queuedAfter("csv")),
      plannedTask("docs", DOCS),
    ],
  });
  const { calls } = opened.server;
  const waiting = "Waiting for your approval";
  const heldCause = "You put it on hold. Approve it.";
  await shows({ "To do": [CSV, NOTES, DOCS], "Needs you": [], Blocked: [SPEED] });
  await expect.element(card("To do", CSV)).toMatchTextContent(/On hold.*After the launch/);
  await expect.element(card("To do", CSV)).not.toMatchTextContent(waiting);
  await expect.element(card("To do", NOTES)).toMatchTextContent("On hold");
  await expect.element(card("To do", DOCS)).not.toMatchTextContent("On hold");
  await expect.element(card("Blocked", SPEED)).toMatchTextContent(heldCause);
  await act(CSV, "Take off hold");
  await expect.element(card("To do", CSV)).toMatchTextContent(waiting);
  await expect.element(card("To do", CSV)).not.toMatchTextContent("On hold");
  await expect.element(card("Blocked", SPEED)).toMatchTextContent("It isn't approved. Approve it.");
  await act(NOTES, "Approve");
  await shows({ "To do": [CSV, DOCS], "Needs you": ["Plan"], Queued: [NOTES] });
  await button(`Actions for ${DOCS}`).click();
  await expect.element(page.getByRole("menuitem", { name: "Approve" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Take off hold" }))
    .not.toBeInTheDocument();
  expect(calls).toEqual([
    { method: "initiativePlan.takeOffHold", input: { id: "csv" } },
    approve("notes"),
  ]);
});

/** The coordinator's own limit of one worker, with a hold if `until` is given. */
const heldBack = (until?: string | null): InitiativeQueue["coordinator"] => {
  const at = "2026-03-17T19:12:28.000Z";
  return {
    seq: 1,
    limit: { value: 1, reason: "Usage is running low", at },
    hold: until === undefined ? null : { reason: FULL_DISK, at, until },
  };
};

it("the header says how many workers run, and opens the limit", async () => {
  await using opened = await openBoard("header-plan", { tasks: planTasks() });
  const { server } = opened;
  const rows: ReadonlyArray<readonly [string, Partial<InitiativeQueue>]> = [
    ["2 of 3 workers running", { running: 2 }],
    ["4 workers running, limit 3", { running: 4 }],
    ["1 of 1 worker running", { limit: 1, running: 1 }],
    ["Nothing new starts", { limit: 0, running: 0 }],
    ["2 running · Nothing new starts", { limit: 0, running: 2 }],
    ["0 of 1 worker running", { limit: 3, running: 0, coordinator: heldBack() }],
    [
      "0 of 3 workers running",
      { limit: 3, running: 0, coordinator: { seq: 2, limit: null, hold: null } },
    ],
  ];
  await shows({ "To do": TODO, Queued: QUEUED });
  await expect.element(button("Workers at once: 3")).toBeVisible();
  for (const [text, queue] of rows) {
    server.setQueue(queue);
    await expect.element(button(text)).toBeVisible();
  }
  await button("0 of 3 workers running").click();
  await expect.element(page.getByLabelText("Workers at once", { exact: true })).toHaveValue("3");
  await page.getByRole("button", { name: "Fewer workers at once" }).click();
  await expect.element(page.getByText("0 of 2 workers running").first()).toBeInTheDocument();
  await eventually(() =>
    expect(server.calls).toEqual([
      { method: "initiativePlan.setWorkerLimit", input: { limit: 2 } },
    ]),
  );
});

const openQuestion = () => column("Needs you").getByRole("group", { name: /^Requests from / });
const answerBox = () => openQuestion().getByRole("textbox", { name: "Your answer" });

it("a queued card says what it waits for, and the board why nothing starts", async () => {
  const waits = [
    ["Waits for a free worker", { kind: "slot" }],
    [`Waits for ${NOTES}`, { kind: "tasks", taskIds: [taskId("notes")] }],
    ["Starts after you resume the initiative", { kind: "paused" }],
    ["Its Linear issue is in another project now", { kind: "issue", mark: "moved" }],
    ["Its Linear issue can't be found", { kind: "issue", mark: "not-visible" }],
  ] as const;
  await using opened = await openBoard("waits-plan", {
    tasks: [
      ...waits.map(([, waiting], index) =>
        plannedTask(`wait-${index}`, `Task ${index}`, { ...queued, waiting }),
      ),
      plannedTask("notes", NOTES, proposed),
    ],
  });
  const textOf = (index: number) =>
    card(
      column("Queued").getByText(`Task ${index}`).elements().length > 0 ? "Queued" : "Blocked",
      `Task ${index}`,
    ).element().textContent;
  const [free, ...blocked] = waits.map((_, index) => `Task ${index}`);
  await shows({ "To do": [NOTES], Queued: [free!], Blocked: blocked });
  await eventually(() =>
    expect(waits.filter(([text], index) => !textOf(index).includes(text))).toEqual([]),
  );
  const reason = "Three tasks in a row could not start.";
  opened.server.setQueue({ stopped: { reason, at: "2026-03-17T19:12:28.000Z" } });
  // A click meant for what was here before must not continue a stop nobody has read.
  await eventually(() => {
    const appeared = button("Continue").element();
    expect(appeared.closest(".pointer-events-none")).not.toBeNull();
    if (appeared instanceof HTMLElement) appeared.click();
  });
  opened.server.setStatus("paused");
  const lines = ["The queue stopped", reason, "This initiative is paused."];
  await eventually(() =>
    expect(lines.filter((text) => main().getByText(text).elements().length !== 1)).toEqual([]),
  );
  opened.server.setQueue({ limit: 0 });
  await eventually(() => expect(textOf(0)).toContain("Nothing starts while the worker limit is 0"));
  // No worker will become free.
  await shows({ Queued: [], Blocked: [free!, ...blocked] });
  await button("Continue").click();
  await expect.element(main().getByText(reason)).not.toBeInTheDocument();
  expect(opened.server.calls).toEqual([
    { method: "initiativePlan.continue", input: { stoppedAt: "2026-03-17T19:12:28.000Z" } },
  ]);
});

it("a worker whose workspace could not be set up is tried again from Needs you", async () => {
  const id = "failed-setup";
  const run = RunId.make("setup-run");
  const reason = "Could not create the branch t3/export: it already exists.";
  const csv = worker(ThreadId.make(id), "csv", "Export worker");
  await using opened = await openBoard(id, {
    tasks: [
      plannedTask(
        "csv",
        CSV,
        {},
        workedBy(csv.id, { lastTurnFailed: true, state: "setup-failed", heldMessages: 1 }),
      ),
      plannedTask("notes", NOTES, queuedAfter("csv")),
    ],
    threads: () => [
      {
        ...csv,
        shell: {
          status: "failed",
          lastError: reason,
          lastErrorCode: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
          latestRunId: run,
        },
      },
    ],
  });
  await shows({ "Needs you": [CSV] });
  await expect.element(card("Needs you", CSV).getByText(reason)).toBeVisible();
  const held = card("Needs you", CSV).getByText("1 message waits. It is sent once setup works.");
  await expect.element(held).toBeVisible();
  await expect
    .element(card("Blocked", NOTES))
    .toMatchTextContent(`Waits for ${CSV}Its worker could not be set up. Try its setup again.`);
  // The worker's new state hasn't arrived yet, and a second try would be refused.
  await button(`Try again: ${CSV}`).dblClick();
  await expect.element(button(`Try again: ${CSV}`)).toBeDisabled();
  await eventually(() =>
    expect(dispatchedCommands()).toMatchObject([
      { type: "prepared-run.retry", threadId: csv.id, runId: run },
    ]),
  );
  await expect.element(button(`Try again: ${CSV}`)).toBeEnabled();
  // The queue read the worker again, and its message was sent.
  opened.server.change("csv", {}, workedBy(csv.id, { state: "setup-failed" }));
  await expect.element(held).not.toBeInTheDocument();
});

it("Needs you has the plan and the tasks that could not start, with one thing open at a time", async () => {
  const id = "needs-plan";
  const root = ThreadId.make(id);
  const asks = asking(worker(root, "asks", "Date worker"), "Which time zone?", 0);
  const late = asking(worker(root, "late", "Docs worker"), "Which language?", 5);
  const at = (minute: number) => ({ updatedAt: `2026-03-17T19:${10 + minute}:28.000Z` });
  await using opened = await openBoard(id, {
    tasks: [
      plannedTask("notes", NOTES, proposed, at(20)),
      plannedTask("csv", CSV, { ...queued, problem: SIGNED_OUT }, at(1)),
      plannedTask("docs", DOCS, { approval: "changed" }, at(10)),
    ],
    threads: () => [asks],
  });
  const { calls } = opened.server;
  await shows({
    "Needs you": [CSV, asks.title, "Plan"],
    "To do": [NOTES],
    Queued: [],
    Blocked: [DOCS],
  });
  await expect.element(button("3 need you")).toBeVisible();
  await expect.element(header("Needs you")).toMatchTextContent(/^Needs you\s*\(?3\)?$/);
  await expect.element(card("Needs you", CSV).getByText("Could not start")).toBeVisible();
  await expect.element(card("Needs you", CSV).getByText(SIGNED_OUT)).toBeVisible();
  const plan = card("Needs you", "Plan");
  await expect.element(plan.getByText("2 tasks wait for your approval")).toBeVisible();

  await userEvent.fill(answerBox(), "UT");
  await button("Review: Plan").click();
  await expect.element(button("Approve all")).toBeVisible();
  await expect.element(openQuestion()).not.toBeInTheDocument();
  addThread(late);
  await shows({ "Needs you": [CSV, asks.title, "Plan", late.title] });
  await expect.element(button("Hide: Plan")).toBeVisible();
  await expect.element(openQuestion()).not.toBeInTheDocument();
  await expect.element(main().getByText(/answered/i)).not.toBeInTheDocument();
  await button(`Answer: ${asks.title}`).click();
  await expect.element(answerBox()).toHaveValue("UT");
  await expect.element(button("Approve all")).not.toBeInTheDocument();
  expect(sentAnswers()).toEqual([]);

  await button("Review: Plan").click();
  await button("Approve all").click();
  await shows({ "Needs you": [CSV, asks.title, late.title], Queued: [NOTES, DOCS] });
  // The next plan arrives closed.
  opened.server.change("notes", { approval: "changed", queued: false });
  await expect.element(plan.getByText("1 task waits for your approval")).toBeVisible();
  await expect.element(button("Review: Plan")).toBeVisible();
  await button(`Try again: ${CSV}`).click();
  await shows({ Queued: [CSV, DOCS] });
  expect(calls).toEqual([
    {
      method: "initiativePlan.approve",
      input: { tasks: [...approve("notes").input.tasks, ...approve("docs").input.tasks] },
    },
    approve("csv"),
  ]);
});

it("a held task is counted only in the column that holds it", async () => {
  await using opened = await openBoard("held-plan", {
    tasks: planTasks().filter(({ id }) => id !== "notes"),
  });
  const { server } = opened;
  await shows({ "To do": [DOCS], Queued: QUEUED, "Needs you": [] });
  const others = { ...queued, problem: SIGNED_OUT };
  {
    await using held = await hold(CSV);
    await held.over(column("Working"));
    server.change("csv", others);
    server.change("docs", others);
    // To do was held as well.
    server.setTasks((tasks) => [...tasks, plannedTask("config", CONFIG, others)]);
    await shows({ "To do": [DOCS], Queued: QUEUED, "Needs you": [CONFIG] });
    await expect.element(header("Needs you")).toMatchTextContent(/^Needs you\s*\(?1\)?$/);
    await expect.element(button("1 needs you")).toBeVisible();
  }
  await shows({ "To do": [], Queued: [SPEED] });
  await eventually(() =>
    expect(titles("Needs you").toSorted()).toEqual([CSV, DOCS, CONFIG].toSorted()),
  );
  await expect.element(button("3 need you")).toBeVisible();
});

it("an archived plan and one of a read-only server can be read, not changed", async () => {
  await using opened = await openBoard("reading-plan", {
    tasks: [
      ...planTasks(),
      plannedTask(
        "config",
        CONFIG,
        { ...queued, problem: SIGNED_OUT },
        { updatedAt: "2026-03-17T20:00:00.000Z" },
      ),
    ],
    queue: { running: 2, stopped: { reason: "Three failed.", at: "2026-03-17T19:12:28.000Z" } },
  });
  const { server } = opened;
  const controls = () =>
    main()
      .getByRole("button", {
        name: /^(Reorder|Actions for|Approve|Try again|Withdraw|Send back|Continue)/,
      })
      .elements()
      .map((control) => control.getAttribute("aria-label") ?? control.textContent);
  const isReadable = async () => {
    await eventually(() => expect(controls()).toEqual([]));
    await shows({ "To do": TODO, Queued: QUEUED });
    await expect.element(card("Needs you", CONFIG).getByText(SIGNED_OUT)).toBeVisible();
    await expect.element(main().getByText("2 of 3 workers running").first()).toBeVisible();
    await expect.element(button("2 of 3 workers running")).not.toBeInTheDocument();
    await button("Review: Plan").click();
    await expect.element(card("Needs you", "Plan").getByText(NOTES).first()).toBeVisible();
    expect(controls()).toEqual([]);
  };
  await shows({ "To do": TODO, Queued: QUEUED, "Needs you": ["Plan", CONFIG] });
  await expect.element(button(`Try again: ${CONFIG}`)).toBeVisible();
  server.setStatus("archived");
  await isReadable();
  server.setStatus("active");
  await expect.element(button(`Try again: ${CONFIG}`)).toBeVisible();
  await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
  await isReadable();
});

it("a server that does not announce plan approval shows none of it, whatever it sends", async () => {
  await using _opened = await openBoard("unannounced-plan", {
    announced: false,
    queue: { running: 2, stopped: { reason: SIGNED_OUT, at: "2026-03-17T19:12:28.000Z" } },
    tasks: [
      plannedTask("notes", NOTES, proposed),
      plannedTask("docs", DOCS, { approval: "changed" }),
      plannedTask("csv", CSV),
    ],
  });
  await shows({ "To do": [NOTES, DOCS, CSV], "Needs you": [] });
  const regions = main().getByRole("region").elements();
  const names = regions.map((region) => region.getAttribute("aria-label"));
  expect(names.filter((name) => name !== null && COLUMNS.includes(name))).toEqual(
    COLUMNS.filter((name) => name !== "Queued"),
  );
  const text = main().element().textContent;
  expect(text).not.toMatch(/approv|queue|workers? (running|at once)|Codex/i);
  await button(`Actions for ${NOTES}`).click();
  const items = page.getByRole("menuitem");
  await expect.element(items.first()).toBeVisible();
  expect(items.elements().map((item) => item.textContent)).not.toContain("Approve");
});

const task = () => main().getByRole("region", { name: "Task", exact: true });
const sentBack = { sentBack: { at: "2026-03-17T19:12:28.000Z", note: "Split it" } } as const;
/** Text that is missing from each of these cards, without the spaces that no element has. */
const missingTexts = (
  rows: ReadonlyArray<readonly [column: string, title: string, texts: ReadonlyArray<string>]>,
) =>
  rows.flatMap(([name, title, texts]) => {
    const shown = card(name, title).elements()[0]?.textContent ?? "";
    const missing = texts.filter((text) => !shown.includes(text));
    return missing.length === 0 ? [] : [{ title, missing, shown }];
  });

it("four approved tasks that wait for others are blocked, with the start of the chain and what it needs", async () => {
  const id = "sent-back-chain";
  const busy = running(worker(ThreadId.make(id), "node", "Node worker"));
  await using opened = await openBoard(id, {
    queue: { limit: 3, running: 1 },
    tasks: [
      plannedTask("csv", CSV, queuedAfter("notes")),
      plannedTask("speed", SPEED, queuedAfter("csv")),
      plannedTask("docs", DOCS, queuedAfter("speed")),
      plannedTask("config", CONFIG, queuedAfter("node")),
      plannedTask("notes", NOTES, sentBack),
      plannedTask("node", NODE, { fingerprint: null }, workedBy(busy.id, { state: "working" })),
    ],
    threads: () => [busy],
  });
  const { server } = opened;
  const board = { "To do": [NOTES], Queued: [], Blocked: [CSV, SPEED, DOCS, CONFIG] };
  await shows({ ...board, Working: [NODE] });
  const chain = `It is blocked too. The chain starts at ${NOTES}. Approve it.`;
  expect(
    missingTexts([
      ["Blocked", CSV, ["Needs you", `Waits for ${NOTES}`, "You sent it back. Approve it."]],
      ["Blocked", SPEED, ["Needs you", `Waits for ${CSV}`, chain]],
      ["Blocked", DOCS, ["Needs you", `Waits for ${SPEED}`, chain]],
      ["Blocked", CONFIG, ["Automatic", `Waits for ${NODE}`, "Its worker is working."]],
    ]),
  ).toEqual([]);
  const idle = main().getByRole("region", { name: "Free workers", exact: true });
  await expect
    .element(idle)
    .toMatchTextContent(
      `Free workers: 2 of 3. No approved task can start yet.${NOTES} Approve it. Waiting behind it: ${CSV}, then ${SPEED}, then ${DOCS}.`,
    );
  // Each name opens its task.
  const opensTask = async (link: Locator, title: string) => {
    await link.click();
    await expect.element(task().getByRole("textbox", { name: "Title" })).toHaveValue(title);
  };
  await opensTask(card("Blocked", DOCS).getByRole("button", { name: SPEED, exact: true }), SPEED);
  // The page says the same, and its links work too.
  await expect.element(task()).toMatchTextContent(chain);
  await opensTask(task().getByRole("button", { name: CSV, exact: true }).first(), CSV);
  await opensTask(card("Blocked", DOCS).getByRole("button", { name: NOTES, exact: true }), NOTES);
  await opensTask(idle.getByRole("button", { name: NOTES, exact: true }), NOTES);

  // Nothing could start then, whatever the user approves.
  server.setStatus("paused");
  await expect.element(idle).not.toBeInTheDocument();
  server.setStatus("active");
  await expect.element(idle).toBeVisible();
  // A queue that could not be read says nothing of workers.
  server.setTasks((tasks) =>
    tasks.map((entry) => {
      const { waiting: _, ...plan } = entry.plan!;
      return { ...entry, plan };
    }),
  );
  await shows({ "To do": [NOTES], Queued: [CSV, SPEED, DOCS, CONFIG] });
  await expect.element(column("Blocked")).not.toBeInTheDocument();
  await expect.element(idle).not.toBeInTheDocument();
  expect(missingTexts([["Queued", CSV, ["Waiting to start"]]])).toEqual([]);
  expect(main().element().textContent).not.toContain("free worker");
});

it("each blocked card says what holds it, what ends that, and whether it needs the user", async () => {
  const AT = "2099-01-01T00:00:00.000Z";
  const gone = (name: string, fields: Parameters<typeof workedBy>[1]) =>
    workedBy(ThreadId.make(`gone-${name}`), fields);
  const retry = { kind: "retry", at: AT, message: "Later." } as const;
  const prerequisites: ReadonlyArray<
    readonly [
      name: string,
      plan: Parameters<typeof plannedTask>[2],
      fields: Partial<InitiativeTask>,
      by: "Needs you" | "Automatic",
      text: string,
    ]
  > = [
    ["held", onHold("Later"), {}, "Needs you", "You put it on hold. Approve it."],
    [
      "asks",
      {},
      gone("asks", { state: "asks" }),
      "Needs you",
      "Its worker asks you something. Answer it.",
    ],
    [
      "limited",
      {},
      gone("limited", { state: "limited" }),
      "Automatic",
      "Its worker hit a usage limit. T3 Code resumes it when the limit ends.",
    ],
    [
      "failed",
      {},
      gone("failed", { state: "failed" }),
      "Needs you",
      "Its worker failed. Open its worker.",
    ],
    [
      "stopped",
      {},
      gone("stopped", { state: "stopped" }),
      "Needs you",
      "Its worker was stopped. Open its worker.",
    ],
    [
      "unmerged",
      {},
      gone("unmerged", { state: "finished", pullRequests: [pullRequest(1, "open")] }),
      "Needs you",
      "Its pull request has to be merged. Merge it, or mark the task done.",
    ],
    [
      "unchecked",
      {},
      gone("unchecked", { state: "finished" }),
      "Needs you",
      "Work on it has ended, but it isn't marked done. Check it and mark it done.",
    ],
    [
      "problem",
      { ...queued, problem: SIGNED_OUT },
      {},
      "Needs you",
      "Its worker could not be started. Open it to see why.",
    ],
    [
      "changed",
      { approval: "changed" },
      {},
      "Needs you",
      "It changed since you approved it. Approve it.",
    ],
    ["proposed", proposed, {}, "Needs you", "It isn't approved. Approve it."],
    ["queued", queued, {}, "Automatic", "It is in the queue."],
  ];
  const own: ReadonlyArray<
    readonly [
      name: string,
      waiting: NonNullable<InitiativeTask["plan"]>["waiting"],
      texts: ReadonlyArray<string>,
    ]
  > = [
    [
      "canceled",
      { kind: "canceled-task", taskId: taskId("asks") },
      [
        "Needs you",
        "Waits for P asks",
        "It was canceled. Select Start without waiting in this task's menu.",
      ],
    ],
    [
      "removed",
      { kind: "tasks", taskIds: [taskId("nowhere")] },
      [
        "Needs you",
        "A task it waits for is no longer in this initiative",
        "Select Start without waiting in this task's menu.",
      ],
    ],
    ["limit", { ...retry, cause: "usage-limit" }, ["Automatic", "Later. Tries again at"]],
    ["start", { ...retry, cause: "start-failed" }, ["Automatic", "Later. Tries again at"]],
    [
      "disk",
      { ...retry, cause: "disk-space" },
      ["Needs you", "Later. Tries again at", "Free up disk space."],
    ],
    ["paused", { kind: "paused" }, ["Needs you", "Starts after you resume the initiative"]],
    ["archived", { kind: "archived" }, ["Needs you", "Nothing starts until you unarchive"]],
    ["stopped", { kind: "queue-stopped" }, ["Needs you", "The queue stopped", "Select Continue."]],
    [
      "questions",
      { kind: "first-questions" },
      [
        "Needs you",
        "Starts once the coordinator's first questions are over",
        "If the coordinator asks something, answer it.",
      ],
    ],
    [
      "never",
      { kind: "never-ran" },
      [
        "Needs you",
        "Starts after the coordinator has run at least once",
        "Send the coordinator a message.",
      ],
    ],
    [
      "held",
      { kind: "held" },
      [
        "Needs you",
        "The coordinator is holding new tasks",
        "Select Lift in the Tasks tab to end the coordinator's hold.",
      ],
    ],
    [
      "held-until",
      { kind: "held", until: AT },
      ["Automatic", "The coordinator is holding new tasks until "],
    ],
    ["folder", { kind: "shared-folder" }, ["Automatic", "Waits until no other worker uses"]],
    ["finding", { kind: "finding-base" }, ["Automatic", "Finding the branch to start from"]],
    [
      "base",
      { kind: "base", reason: "not-pushed", taskIds: [taskId("asks")] },
      [
        "Automatic",
        "Needs the work of P asks",
        "Not all of it is pushed. T3 Code keeps looking, and tells the coordinator if this lasts.",
      ],
    ],
    [
      "issue",
      { kind: "issue", mark: "archived" },
      ["Needs you", "Its Linear issue was archived", "Check the issue in Linear."],
    ],
  ];
  await using _opened = await openBoard("all-causes", {
    queue: { limit: 3, running: 3 },
    tasks: [
      ...prerequisites.map(([name, plan, fields]) => plannedTask(name, `P ${name}`, plan, fields)),
      ...prerequisites.map(([name]) =>
        plannedTask(`after-${name}`, `After ${name}`, queuedAfter(name)),
      ),
      ...own.map(([name, waiting]) =>
        plannedTask(`own-${name}`, `Own ${name}`, { ...queued, ...(waiting && { waiting }) }),
      ),
      plannedTask("several", "Several", queuedAfter("queued", "asks", "failed")),
    ],
  });
  await eventually(() =>
    expect(
      missingTexts([
        ...prerequisites.map(
          ([name, , , by, text]) =>
            ["Blocked", `After ${name}`, [by, `Waits for P ${name}`, text]] as const,
        ),
        ...own.map(([name, , texts]) => ["Blocked", `Own ${name}`, texts] as const),
        ["Blocked", "Several", ["Needs you", "Waits for P asks and 2 more"]],
      ]),
    ).toEqual([]),
  );
  // All three run, so nothing is idle.
  await expect.element(main().getByText(/Free workers/)).not.toBeInTheDocument();
});

it("free workers are counted by the coordinator's limit, and its hold needs the user unless it has an end", async () => {
  const until = "2099-01-01T00:00:00.000Z";
  await using opened = await openBoard("held-board", {
    queue: { limit: 3, running: 0, coordinator: heldBack(null) },
    tasks: [
      plannedTask("csv", CSV, { ...queued, waiting: { kind: "held" } }),
      plannedTask("speed", SPEED, queuedAfter("notes")),
      plannedTask("notes", NOTES),
    ],
  });
  const { server } = opened;
  await shows({ "To do": [NOTES], Blocked: [CSV, SPEED] });
  const idle = main().getByRole("region", { name: "Free workers", exact: true });
  await expect.element(idle).toMatchTextContent(/^Free workers: 1 of 1\. /);
  await expect
    .element(idle)
    .toMatchTextContent("Select Lift in the Tasks tab to end the coordinator's hold.");
  await expect.element(idle).toMatchTextContent(`${NOTES} Approve it.`);

  server.setQueue({ coordinator: heldBack(until) });
  server.setTasks((tasks) =>
    tasks.map((entry) =>
      entry.id === "csv"
        ? { ...entry, plan: { ...entry.plan!, waiting: { kind: "held", until } } }
        : entry,
    ),
  );
  await expect.element(card("Blocked", CSV)).toMatchTextContent(/Automatic.*new tasks until /);
  await expect.element(idle).not.toMatchTextContent("Select Lift");
});

it("a dependency says why it exists, and that it may be out of date", async () => {
  const OUTDATED = "This dependency may be out of date.";
  const [notes, docs] = [taskId("notes"), taskId("docs")];
  await using opened = await openBoard("reasons", {
    tasks: [
      plannedTask("notes", NOTES, { expectedFiles: ["NOTES.md"] }),
      plannedTask("docs", DOCS, { expectedFiles: ["docs"] }),
      plannedTask("csv", CSV, {
        ...queuedAfter("notes", "docs"),
        expectedFiles: ["src/csv.ts"],
        waitReasons: [{ taskId: notes, kind: "needs-code", why: "Uses its parser." }],
      }),
      plannedTask("speed", SPEED, {
        ...queuedAfter("docs"),
        expectedFiles: ["docs/speed.md"],
        waitReasons: [{ taskId: docs, kind: "same-files", files: ["docs/speed.md"] }],
      }),
    ],
  });
  await shows({ Blocked: [CSV, SPEED] });
  expect(
    missingTexts([
      ["Blocked", CSV, ["Needs its code: Uses its parser."]],
      ["Blocked", SPEED, ["Changes the same files: docs/speed.md"]],
    ]),
  ).toEqual([]);
  await expect.element(column("Blocked").getByText(OUTDATED)).not.toBeInTheDocument();
  // The page has the other dependency as well.
  await button(CSV).click();
  await expect
    .element(task().getByRole("list", { name: "Waits for" }))
    .toMatchTextContent(`${NOTES}Needs its code: Uses its parser.${DOCS}${OUTDATED}`);
  opened.server.change("docs", { expectedFiles: ["guide"] });
  await expect.element(card("Blocked", SPEED).getByText(OUTDATED)).toBeVisible();
  await shows({ Blocked: [CSV, SPEED] });
  expect(opened.server.calls).toEqual([]);
});

it("a blocked task is started without a dependency as it was when its menu opened", async () => {
  const without = (id: string, fingerprint: string, other: string) => ({
    method: "initiativePlan.approve",
    input: { tasks: [{ id, fingerprint, withoutWaitingFor: other }] },
  });
  const startWithout = (title: string) =>
    page.getByRole("menuitem", { name: `Start without waiting for ${title}`, exact: true });
  await using opened = await openBoard("without-waiting", {
    tasks: [
      plannedTask("notes", NOTES, sentBack),
      plannedTask("docs", DOCS),
      plannedTask("csv", CSV, queuedAfter("notes", "docs")),
      plannedTask("speed", SPEED, queued),
    ],
  });
  const { server } = opened;
  await shows({ Queued: [SPEED], Blocked: [CSV] });
  await button(`Actions for ${SPEED}`).click();
  await expect.element(page.getByRole("menuitem", { name: "Withdraw" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: /without/ })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  await button(`Actions for ${CSV}`).click();
  await expect.element(startWithout(DOCS)).toBeVisible();
  // Changed after the menu opened, so the server refuses what the user chose.
  server.change("csv", { fingerprint: "csv-2" }, { title: "Add CSV and JSON export" });
  await says("Add CSV and JSON export");
  await startWithout(NOTES).click();
  await popUp(NOT_APPROVED, CHANGED_MESSAGE);
  await shows({ Queued: [SPEED], Blocked: ["Add CSV and JSON export"] });
  expect(server.calls).toEqual([without("csv", "csv-1", "notes")]);

  await act("Add CSV and JSON export", `Start without waiting for ${NOTES}`);
  await eventually(() =>
    expect(missingTexts([["Blocked", "CSV and JSON", [`Waits for ${DOCS}`]]])).toEqual([]),
  );
  await act("Add CSV and JSON export", `Start without waiting for ${DOCS}`);
  await shows({ Queued: ["Add CSV and JSON export", SPEED] });
  await expect.element(column("Blocked")).not.toBeInTheDocument();
  expect(server.calls.slice(1)).toEqual([
    without("csv", "csv-2", "notes"),
    without("csv", "csv-without-notes", "docs"),
  ]);
});

it("no dependency can be taken off on a server that would ignore that", async () => {
  await using _opened = await openBoard("keeps-dependencies", {
    removesDependencies: false,
    tasks: [
      plannedTask("notes", NOTES, {}, marked("canceled")),
      plannedTask("csv", CSV, {
        ...queuedAfter("notes"),
        waiting: { kind: "canceled-task", taskId: taskId("notes") },
      }),
    ],
  });
  await expect
    .element(card("Blocked", CSV))
    .toMatchTextContent("It was canceled. Ask the coordinator to remove this dependency.");
  await button(`Actions for ${CSV}`).click();
  await expect.element(page.getByRole("menuitem", { name: "Withdraw" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: /without/ })).not.toBeInTheDocument();
});

const blockedPlan = () => [
  ...planTasks(),
  plannedTask("config", CONFIG, queuedAfter("docs")),
  plannedTask("changed", CHANGED, { approval: "changed" }),
];
const CHANGED = "Move the settings";
it.each<{
  readonly when: string;
  readonly title: string;
  readonly over: () => Locator;
  readonly calls: ReadonlyArray<object>;
  readonly meanwhile?: (server: Server) => void;
}>([
  {
    when: "a blocked card on To do",
    title: CONFIG,
    over: () => column("To do"),
    calls: [withdraw("config")],
  },
  {
    when: "a card that stopped being blocked meanwhile on To do",
    title: CONFIG,
    meanwhile: (server) => server.change("config", { openWaits: [], waiting: { kind: "slot" } }),
    over: () => column("To do"),
    calls: [withdraw("config")],
  },
  { when: "a blocked card on Queued", title: CONFIG, over: () => column("Queued"), calls: [] },
  {
    when: "a changed card on Queued",
    title: CHANGED,
    over: () => card("Queued", SPEED),
    calls: [approve("changed", "csv")],
  },
  {
    when: "a card of To do on Blocked",
    title: NOTES,
    over: () => card("Blocked", CONFIG),
    calls: [],
  },
  {
    when: "a card of Queued on Blocked",
    title: CSV,
    over: () => card("Blocked", CONFIG),
    calls: [],
  },
  {
    when: "a card of Blocked on another",
    title: CHANGED,
    over: () => card("Blocked", CONFIG),
    calls: [move("changed", "docs")],
  },
])("dropping $when", async ({ when, title, over, calls, meanwhile }) => {
  await using opened = await openBoard(`blocked-${when.replaceAll(" ", "-")}`, {
    tasks: blockedPlan(),
  });
  const { server } = opened;
  const before = { "To do": TODO, Queued: QUEUED, Blocked: [CONFIG, CHANGED] };
  await shows(before);
  {
    await using held = await hold(title);
    await held.over(over(), "top");
    if (meanwhile !== undefined) {
      meanwhile(server);
      server.change("docs", {}, { title: "Write all the docs" });
      await expect.element(card("To do", "Write all the docs")).toBeVisible();
      // Nothing moves away while a card is held.
      await shows({ Queued: QUEUED, Blocked: [CONFIG, CHANGED] });
    }
    await held.over(over(), "top");
  }
  // Sent last, so once it is there, nothing else was sent.
  await act(SPEED, "Mark done");
  await eventually(() => expect(server.calls.at(-1)).toMatchObject({ input: { id: "speed" } }));
  expect(server.calls.slice(0, -1)).toEqual(calls);
  await says(calls.length === 0 ? `Put ${title} back.` : /^Dropped /);
});

it("Blocked is sorted by keyboard and menu, and comes and goes only while nothing is dragged", async () => {
  await using opened = await openBoard("sorting-blocked", { tasks: blockedPlan() });
  const { server } = opened;
  await shows({ Blocked: [CONFIG, CHANGED] });
  await button(`Reorder ${CONFIG}`).click();
  await userEvent.keyboard(" ");
  await says(new RegExp(`^(Picked up ${CONFIG}\\.|${CONFIG} is back in its place\\.)$`));
  await userEvent.keyboard("{ArrowDown}");
  await says(`${CONFIG} is over ${CHANGED}.`);
  await userEvent.keyboard(" ");
  await shows({ Blocked: [CHANGED, CONFIG] });
  await act(CONFIG, "Move up");
  await shows({ Blocked: [CONFIG, CHANGED] });
  await eventually(() =>
    expect(server.calls).toEqual([move("config", "changed"), move("config", "docs")]),
  );

  const unblock = (id: string) => {
    server.change(id, { ...queued, openWaits: [], waiting: { kind: "slot" } });
  };
  {
    await using held = await hold(CSV);
    await held.over(column("Working"));
    unblock("config");
    unblock("changed");
    server.change("docs", {}, { title: "Write all the docs" });
    await expect.element(card("To do", "Write all the docs")).toBeVisible();
    await shows({ Queued: QUEUED, Blocked: [CONFIG, CHANGED] });
  }
  await shows({ Queued: [...QUEUED, CONFIG, CHANGED] });
  await expect.element(column("Blocked")).not.toBeInTheDocument();
  {
    await using held = await hold(CSV);
    await held.over(column("Working"));
    server.change("speed", queuedAfter("docs"));
    server.change("docs", {}, { title: DOCS });
    await expect.element(card("To do", DOCS)).toBeVisible();
    await shows({ Queued: [...QUEUED, CONFIG, CHANGED] });
    await expect.element(column("Blocked")).not.toBeInTheDocument();
  }
  await shows({ Queued: [CSV, CONFIG, CHANGED], Blocked: [SPEED] });

  // In a narrow window, the column that was picked can go.
  await page.viewport(500, 900);
  const picker = main().getByRole("combobox", { name: "Column", exact: true });
  await picker.click();
  await page.getByRole("option", { name: "Blocked (1)", exact: true }).click();
  await expect.element(card("Blocked", SPEED)).toBeVisible();
  server.change("speed", { ...queued, openWaits: [], waiting: { kind: "slot" } });
  await expect.element(picker).toMatchTextContent(/^(Needs you|To do)/);
  await expect.element(column("Blocked")).not.toBeInTheDocument();
});

it("the summary counts what was approved since", async () => {
  await using _opened = await openBoard("approved-since", {
    tasks: planTasks(),
    lastSeen: {
      at: "2026-03-17T18:40:00.000Z",
      tasks: [
        { id: taskId("node"), column: "done" },
        { id: taskId("csv"), column: "queued" },
        { id: taskId("speed"), column: "todo" },
        { id: taskId("notes"), column: "todo" },
        { id: taskId("docs"), column: "queued" },
      ],
    },
  });
  const summary = main().getByRole("region", { name: "Since you last looked", exact: true });
  const counts = summary.getByRole("button", { name: /^\d/ });
  await eventually(() =>
    expect(counts.elements().map((element) => element.textContent.trim())).toEqual([
      "1 approved",
      "1 back to do",
    ]),
  );
});
