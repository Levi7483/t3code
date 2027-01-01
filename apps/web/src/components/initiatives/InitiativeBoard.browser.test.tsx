import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it, vi } from "vite-plus/test";
import { commands, type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { openCommandPalette } from "~/commandPaletteBus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { environmentPresentations } from "~/state/presentation";
import { resolveThreadRouteTarget } from "~/threadRoutes";
import {
  addThread,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  PROJECT_ID,
  signInWith,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import {
  asking,
  fakeInitiative,
  marked,
  pullRequest,
  refusedTask,
  running,
  savedTask,
  sentAnswers,
  serveInitiative,
  settled,
  workedBy,
} from "../../../test/initiativeFixtures";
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

type Served = Parameters<typeof serveInitiative>[2] & {
  readonly threads?: ReadonlyArray<FakeThread>;
  readonly coordinator?: FakeThread;
};

/** A busy machine can need most of a test's 15 seconds, and less keeps the assertion's own message. */
const eventually = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 14_000 });

const boardPath = (id: string) => `/initiatives/${ENVIRONMENT_ID}/${id}`;
const threadPath = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
const main = () => page.getByRole("main");
const button = (name: string | RegExp) => main().getByRole("button", { name, exact: true });
const column = (name: string) => main().getByRole("region", { name, exact: true });
const header = (name: string) => column(name).getByRole("heading").first();

/** Serves an initiative and opens the app wide enough for all five columns, on its board. */
async function openBoard(
  fixture: ReturnType<typeof fakeInitiative>,
  { threads = [], coordinator = fixture.coordinator, ...served }: Served = {},
  { path = boardPath(fixture.initiative.id), width = 1_800 } = {},
) {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(serveInitiative(fixture.initiative, [coordinator, ...threads], served));
  await page.viewport(width, 900);
  const app = stack.use(await openApp(path));
  const opened = stack.move();
  return { app, server, [Symbol.asyncDispose]: () => opened.disposeAsync() };
}

/** The words on each card of a column, its title first and the rest sorted, so the layout is free. */
const cards = (name: string) =>
  column(name)
    .getByRole("list", { name, exact: true })
    .elements()
    .flatMap((list) => [...list.children])
    .map((card) => {
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      const texts: Array<string> = [];
      while (walker.nextNode()) texts.push(...(walker.currentNode.textContent ?? "").split("·"));
      const [title = "", ...rest] = texts.map((text) => text.trim()).filter((text) => text !== "");
      return [title, ...rest.toSorted()];
    });
const titles = (name: string) => cards(name).map(([title]) => title);
const showsCards = (name: string, expected: ReadonlyArray<ReadonlyArray<string>>) =>
  eventually(() => expect(cards(name)).toEqual(expected));
const showsTitles = (name: string, expected: ReadonlyArray<string>) =>
  eventually(() => expect(titles(name)).toEqual(expected));
const card = (name: string, title: string) =>
  column(name)
    .getByRole("list", { name, exact: true })
    .getByRole("listitem")
    .filter({ hasText: title });

async function act(task: string, action: string) {
  await button(`Actions for ${task}`).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

/** In the Overview panel beside the chat. */
const initiativeSection = (name: string) =>
  page
    .getByRole("group", { name: "Initiative section" })
    .getByRole("button", { name, exact: true });
const tabTask = (title: string) =>
  page.getByRole("list", { name: "Open tasks" }).getByRole("button", { name: title, exact: true });
const tabTitle = () => page.getByRole("textbox", { name: "Title", exact: true });

const failurePopUp = (title: string) => page.getByRole("dialog").filter({ hasText: title });
const goesTo = (app: Awaited<ReturnType<typeof openApp>>, path: string) =>
  eventually(() => expect(app.router.state.location.pathname).toBe(path));

/** Finished by its closed Linear issue alone. */
const closedInLinear = (outcome: "done" | "canceled") => ({
  linear: { state: { name: "Closed", type: "completed" }, mark: null, outcome },
});

const linearIssue = (key: string) => ({
  tracker: IssueTrackerKind.make("linear"),
  key,
  url: `https://linear.app/acme/issue/${key}`,
});

const CSV = "Add CSV export";
const NODE = "Drop Node 18";
const SPEED = "Speed up search";
const NOTES = "Write release notes";
const CONFIG = "Rename the config file";
/** To do is not first in the list, and a task of another column is in the middle of it. */
const mixedTasks = (worker: FakeThread) => [
  savedTask("node", NODE, marked("done")),
  savedTask("csv", CSV),
  savedTask("config", CONFIG, workedBy(worker.id)),
  savedTask("speed", SPEED),
  savedTask("notes", NOTES),
];

it("shows each task once in its column, in the saved order, and moves it without a reload", async () => {
  const fixture = fakeInitiative("columns");
  const { worker } = fixture;
  const csv = worker("csv", "Export worker");
  const search = worker("search", "Search worker");
  const charts = worker("charts", "Research worker");
  const config = worker("config", "Config worker", settled);
  const publish = asking(worker("publish", "Release worker"), null, 0);
  const help = ThreadId.make("columns-help");
  const merged = ThreadId.make("columns-merged");
  using _titles = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, () =>
    Effect.succeed({ [help]: "Help worker", [merged]: "Login worker" }),
  );
  const tasks = [
    savedTask("notes", NOTES),
    savedTask("speed", SPEED, workedBy(search.id, { pullRequests: [pullRequest(12, "open")] })),
    savedTask("node", NODE, { ...closedInLinear("done"), issue: linearIssue("WEB-10") }),
    savedTask("csv", CSV, {
      ...workedBy(csv.id),
      issue: linearIssue("WEB-12"),
    }),
    savedTask("logo", "Draw a logo", {
      ...closedInLinear("canceled"),
      issue: linearIssue("WEB-11"),
    }),
    savedTask("publish", "Publish the package", workedBy(publish.id)),
    savedTask("charts", "Compare chart libraries", workedBy(charts.id)),
    savedTask("config", CONFIG, workedBy(config.id)),
    savedTask(
      "help",
      "Sort the help text",
      workedBy(help, { gone: "archived", pullRequests: [pullRequest(31, "open")] }),
    ),
    savedTask("color", "Color the output", workedBy(ThreadId.make("gone"), { gone: "deleted" })),
    savedTask(
      "login",
      "Fix the login",
      workedBy(merged, { gone: "archived", pullRequests: [pullRequest(7, "merged")] }),
    ),
  ];
  await using opened = await openBoard(fixture, {
    tasks,
    threads: [running(csv), search, charts, config, publish],
  });
  const working = [CSV, "Export worker", "WEB-12"];
  const reviewed = [
    [SPEED, "PR #12", "Search worker"],
    ["Sort the help text", "Archived", "Help worker", "PR #31"],
  ];
  const stopped = (count: string) => main().getByRole("region", { name: count, exact: true });
  const finished = [
    [CONFIG, "Config worker", "Done because its worker is settled."],
    [
      "Fix the login",
      "Archived",
      "Done because all its worker's pull requests are merged.",
      "Login worker",
      "PR #7",
    ],
  ];
  await showsCards("To do", [[NOTES], ["Color the output", "Deleted worker"]]);
  await showsCards("Working", [working]);
  await showsTitles("Needs you", ["Publish the package"]);
  await showsCards("In review", reviewed);
  await expect
    .element(stopped("1 stopped task without a review under way"))
    .toMatchTextContent(/Compare chart libraries\s*No open pull request$/);
  const closed = [NODE, "Closed in Linear", "WEB-10"];
  // The day the issue was closed is not known.
  await showsCards("Done", [finished[0]!, closed, finished[1]!]);
  // The Canceled group has its own count.
  await expect.element(header("Done")).toMatchTextContent(/^Done\s*\(?3\)?$/);
  const canceled = column("Done").getByRole("button", { name: /^Canceled/ });
  await expect.element(canceled).toMatchTextContent(/^Canceled\s*\(?1\)?$/);
  await expect.element(canceled).toHaveAttribute("aria-expanded", "false");
  await expect.element(main().getByText("Draw a logo")).not.toBeInTheDocument();
  await canceled.click();
  await expect.element(column("Done").getByText("Draw a logo")).toBeVisible();
  await expect.element(column("Done").getByText("Canceled in Linear")).toBeVisible();

  addThread(csv);
  await showsCards("Working", []);
  await showsCards("In review", reviewed);
  await stopped("2 stopped tasks without a review under way")
    .getByRole("button", { name: CSV, exact: true })
    .click();
  await expect.element(taskRegion()).toBeVisible();
  await taskButton("Back to tasks").click();
  opened.server.setTasks([
    { ...tasks[0]!, ...marked("done") },
    savedTask("docs", "Write the docs"),
    ...tasks.slice(2),
  ]);
  await showsCards("Done", [[NOTES], finished[0]!, closed, finished[1]!]);
  await showsCards("To do", [["Write the docs"], ["Color the output", "Deleted worker"]]);

  await act(NODE, "Reopen");
  await act("Draw a logo", "Reopen");
  const { id: initiativeId } = fixture.initiative;
  await eventually(() =>
    expect(opened.server.calls).toEqual([
      { initiativeId, id: "node", resolution: null },
      { initiativeId, id: "logo", resolution: null },
    ]),
  );
});

it("a card's pull request and issue links open the pages that show them", async () => {
  const fixture = fakeInitiative("links");
  const search = fixture.worker("search", "Search worker");
  const linear = IssueTrackerKind.make("linear");
  using _trackers = answerRpc(WS_METHODS.issueTrackersList, () =>
    Effect.succeed({
      trackers: [
        {
          tracker: linear,
          displayName: "Linear",
          host: "linear.app",
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
          connected: true,
          account: "Acme",
          detail: null,
          workspace: "acme",
          scopes: [{ key: "WEB", name: "Website" }],
        },
      ],
      bindings: { [PROJECT_ID]: { tracker: linear, scope: "WEB" } },
    }),
  );
  await using opened = await openBoard(fixture, {
    knowsRepository: true,
    tasks: [
      savedTask("speed", SPEED, {
        ...workedBy(search.id, { pullRequests: [pullRequest(12, "open")] }),
        issue: {
          tracker: IssueTrackerKind.make("github"),
          key: "#31",
          url: "https://github.com/acme/website/issues/31",
        },
      }),
      savedTask("notes", NOTES, {
        issue: { tracker: linear, key: "WEB-12", url: "https://linear.app/acme/issue/WEB-12" },
      }),
    ],
    threads: [search],
  });
  // An earlier test's board can have asked for them, with no answer.
  appAtomRegistry.refresh(
    issueTrackerEnvironment.connections({ environmentId: ENVIRONMENT_ID, input: {} }),
  );
  // A link the app leaves to the browser must not open a site from here.
  await using leaving = new AsyncDisposableStack();
  const stay = (event: Event) => event.preventDefault();
  window.addEventListener("click", stay);
  leaving.defer(() => window.removeEventListener("click", stay));
  const { router } = opened.app;
  const board = boardPath(fixture.initiative.id);
  const opens = async (link: Locator, pathname: string, selected: object) => {
    await expect.element(link).toBeVisible();
    // Again if need be, since the app may not know its trackers yet.
    await eventually(() => {
      const element = link.query();
      if (element instanceof HTMLElement) element.click();
      expect(router.state.location.pathname).toBe(pathname);
    });
    expect(router.state.location.search).toMatchObject({
      ...selected,
      selectedEnvironmentId: ENVIRONMENT_ID,
      selectedProjectId: PROJECT_ID,
    });
  };
  const onCard = (name: string) => main().getByRole("link", { name, exact: true });
  await opens(onCard("PR #12"), "/pull-requests", { repository: "acme/website", number: 12 });
  router.history.push(board);
  await opens(onCard("#31"), "/issues", { scope: "acme/website", key: "31" });
  router.history.push(board);
  await opens(onCard("WEB-12"), "/issues", { tracker: linear, scope: "WEB" });
  router.history.push(`${board}?task=notes`);
  await opens(taskRegion().getByRole("link", { name: "WEB-12", exact: true }), "/issues", {
    tracker: linear,
    scope: "WEB",
  });
});

it("the palette, the list and the Overview open the board, and the board opens the chat", async () => {
  const fixture = fakeInitiative("ways");
  const { id, name } = fixture.initiative;
  await using opened = await openBoard(
    fixture,
    {
      tasks: [savedTask("csv", CSV)],
      threads: [fixture.worker("one", "First helper"), fixture.worker("two", "Second helper")],
    },
    { path: threadPath(id) },
  );
  const { app, server } = opened;
  const threadsTab = page
    .getByRole("group", { name: "Initiative section" })
    .getByRole("button", { name: "Threads", exact: true });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await expect.element(threadsTab).not.toBeInTheDocument();
  openCommandPalette({ query: "initiative board" });
  await page.getByRole("option", { name: /Open initiative board/ }).click();
  await goesTo(app, boardPath(id));
  await showsTitles("To do", [CSV]);
  // Shortcuts, the sidebar and the palette act on the thread they find here.
  const params = Object.assign({}, ...app.router.state.matches.map((match) => match.params));
  expect(resolveThreadRouteTarget(params)).toBeNull();

  await button("Open chat").click();
  await goesTo(app, threadPath(id));
  await expect.element(threadsTab).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Open board", exact: true }).click();
  await goesTo(app, boardPath(id));
  await button("2 workers without a task").click();
  await goesTo(app, threadPath(id));
  await expect.element(threadsTab).toHaveAttribute("aria-pressed", "true");

  app.router.history.push("/initiatives");
  await button(`Open board: ${name}`).click();
  await goesTo(app, boardPath(id));
  app.router.history.back();
  await goesTo(app, "/initiatives");
  server.setInitiatives([{ ...fixture.initiative, status: "archived" }]);
  await expect.element(button(`Unarchive ${name}`)).toBeVisible();
  await button(`Open board: ${name}`).click();
  await goesTo(app, boardPath(id));
  await showsTitles("To do", [CSV]);
});

const REQUESTS = /^Requests from /;
const openRequests = () => column("Needs you").getByRole("group", { name: REQUESTS });

it("answers what waits for you in one place, longest wait first and one at a time", async () => {
  const fixture = fakeInitiative("answering-board");
  const { worker, initiative } = fixture;
  const publish = asking(worker("publish", "Release worker"), null, 5);
  const alone = asking(worker("alone", "Date worker"), "Which time zone?", 0);
  await using _opened = await openBoard(fixture, {
    tasks: [
      savedTask("csv", CSV),
      savedTask("publish", "Publish the package", workedBy(publish.id)),
    ],
    threads: [publish, alone],
    coordinator: asking(fixture.coordinator, "Which provider?", 2),
  });
  const order = [alone.title, "Coordinator", "Publish the package"];
  await showsTitles("Needs you", order);
  await expect.element(button("3 need you")).toBeVisible();
  await expect.element(openRequests()).toMatchTextContent(/Which time zone\?/);
  expect(openRequests().elements()).toHaveLength(1);
  const typed = openRequests().getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UT");
  await card("Needs you", alone.title)
    .getByRole("button", { name: /^Hide request: / })
    .click();
  await expect.element(openRequests()).not.toBeInTheDocument();
  await card("Needs you", alone.title)
    .getByRole("button", { name: /^Answer: / })
    .click();
  await expect.element(typed).toHaveValue("UT");
  await typed.click();
  await userEvent.keyboard("{End}");

  // It has waited longest, but nothing may move while an answer is being typed.
  const late = asking(worker("late", "Docs worker"), "Which language?", -5);
  addThread(late);
  await showsTitles("Needs you", [...order, late.title]);
  await expect.element(button("4 need you")).toBeVisible();
  await userEvent.keyboard("C");
  await expect.element(typed).toHaveValue("UTC");

  await openRequests()
    .getByRole("button", { name: /^Submit/ })
    .click();
  await eventually(() => expect(sentAnswers()).toHaveLength(1));
  addThread(running(alone));
  await expect.element(openRequests()).toMatchTextContent(/Which provider\?/);
  await showsTitles("Needs you", ["Coordinator", "Publish the package", late.title]);
  await userEvent.fill(typed, "The first");
  await openRequests()
    .getByRole("button", { name: /^Submit/ })
    .click();
  await eventually(() => expect(sentAnswers()).toHaveLength(2));

  const approve = openRequests().getByRole("button", { name: "Approve", exact: true });
  addThread(running(fixture.coordinator));
  // The rest of a double-click lands on the approval that took the question's place.
  await eventually(() => {
    const element = approve.element();
    if (!(element instanceof HTMLElement)) throw new Error("Approve is not a button");
    const { x, y, width, height } = element.getBoundingClientRect();
    expect(element.contains(document.elementFromPoint(x + width / 2, y + height / 2))).toBe(false);
    element.click();
  });
  expect(sentAnswers()).toHaveLength(2);
  // Playwright waits until the button takes clicks.
  await approve.click();
  await eventually(() => expect(sentAnswers()).toHaveLength(3));
  expect(sentAnswers()).toMatchObject([
    { threadId: alone.id, answers: { answer: "UTC" } },
    { threadId: initiative.id, answers: { answer: "The first" } },
    { threadId: publish.id, decision: "accept" },
  ]);
});

/** Keeps an explanation from starting until `release` is done. */
const heldFork = (release: Deferred.Deferred<void>) =>
  answerRpc(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command: OrchestrationV2Command, usual) =>
    command.type === "thread.fork"
      ? Effect.andThen(
          Deferred.await(release),
          Effect.suspend(usual as () => Effect.Effect<unknown>),
        )
      : usual(),
  );

it("Explain on the board opens beside it, with the question still there to answer, and Back closes it", async () => {
  const fixture = fakeInitiative("explaining");
  const dates = asking(fixture.worker("dates", "Date worker"), "Which time zone?", 0);
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(fixture, { threads: [dates] });
  using _held = heldFork(release);
  await openRequests().getByRole("button", { name: "Explain", exact: true }).click();
  // Another question arrives while the explanation starts.
  const late = asking(fixture.worker("late", "Docs worker"), "Which language?", 5);
  addThread(late);
  await showsTitles("Needs you", [dates.title, late.title]);
  await goesTo(opened.app, boardPath(fixture.initiative.id));
  Deferred.doneUnsafe(release, Effect.void);
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toBeVisible();
  await expect.element(openRequests()).toMatchTextContent(/Which time zone\?/);
  await goesTo(opened.app, boardPath(fixture.initiative.id));
  await openRequests().getByRole("textbox", { name: "Your answer" }).fill("UTC");

  opened.app.router.history.back();
  await expect.element(pane).not.toBeInTheDocument();
  await goesTo(opened.app, boardPath(fixture.initiative.id));
  opened.app.router.history.forward();
  await expect.element(pane).toBeVisible();
  expect(sentAnswers()).toEqual([]);
  await openRequests()
    .getByRole("button", { name: /^Submit/ })
    .click();
  await eventually(() =>
    expect(sentAnswers()).toMatchObject([{ threadId: dates.id, answers: { answer: "UTC" } }]),
  );
  await expect.element(pane).toBeVisible();
});

it("only the question that an explanation is about can be answered beside it", async () => {
  const fixture = fakeInitiative("explaining-alike");
  const first = asking(fixture.worker("first", "Date worker"), "Which time zone?", 0);
  const second = asking(fixture.worker("second", "Docs worker"), "Which time zone?", 5);
  await using opened = await openBoard(fixture, { threads: [first, second] });
  const answer = (title: string) =>
    card("Needs you", title).getByRole("button", { name: /^Answer: / });
  const inForm = (name: string) => openRequests().getByRole("button", { name, exact: true });
  const formOf = (title: string) =>
    expect.element(openRequests()).toHaveAccessibleName(`Requests from ${title}`);
  const pane = page.getByTestId("side-thread-pane");
  await answer(second.title).click();
  await formOf(second.title);
  await inForm("Explain").click();
  await expect.element(pane).toBeVisible();
  const send = dispatchedCommands().find((command) => command.type === "message.dispatch");
  if (send?.type !== "message.dispatch") throw new Error("The explanation was not sent");
  addThread({ ...threadWithHistory(send.threadId, 1), title: "Zones", sideChatOf: second.id });

  // From its link the longest wait is not what opens.
  const { href } = opened.app.router.state.location;
  await opened.app.router.navigate({ to: "/initiatives" });
  await expect.element(pane).not.toBeInTheDocument();
  await opened.app.router.navigate({ href });
  await expect.element(pane).toBeVisible();
  await formOf(second.title);
  await expect.element(inForm("Close explanation")).toBeVisible();

  // Another question at the same card stays out of the way, but in reach.
  const helper = asking(
    { ...fixture.worker("helper", "Docs helper"), workerOf: second.id },
    "Which language?",
    6,
  );
  addThread(helper);
  const others = card("Needs you", second.title).getByRole("button", { name: /^Close the expl/ });
  await expect.element(others).toBeVisible();
  await expect.element(openRequests()).not.toMatchTextContent(/Which language/);
  await others.click();
  await expect.element(pane).not.toBeInTheDocument();
  await expect.element(openRequests()).toMatchTextContent(/Which time zone.*Which language/);
  addThread(running(helper));
  await opened.app.router.navigate({ href });
  await expect.element(pane).toBeVisible();

  // The other one asks the same, and is not explained.
  await answer(first.title).click();
  await expect.element(pane).not.toBeInTheDocument();
  await formOf(first.title);
  await expect.element(inForm("Explain")).toBeVisible();

  // Once it is answered, no other form takes its place there.
  await opened.app.router.navigate({ href });
  await expect.element(pane).toBeVisible();
  await formOf(second.title);
  await openRequests().getByRole("textbox", { name: "Your answer" }).fill("UTC");
  await openRequests()
    .getByRole("button", { name: /^Submit/ })
    .click();
  await eventually(() => expect(sentAnswers()).toMatchObject([{ threadId: second.id }]));
  addThread(running(second));
  await showsTitles("Needs you", [first.title]);
  await expect.element(openRequests()).not.toBeInTheDocument();
  await expect.element(pane).toBeVisible();
});

it("a link to an explanation opens its question among several, which can still be gone through", async () => {
  const fixture = fakeInitiative("explaining-several");
  const question = (id: string, text: string) => ({
    id,
    header: "Question",
    question: text,
    options: [],
  });
  const dates = asking(
    fixture.worker("dates", "Date worker"),
    [question("zone", "Which time zone?"), question("form", "Which date format?")],
    0,
  );
  await using opened = await openBoard(fixture, { threads: [dates] });
  const form = openRequests();
  const pane = page.getByTestId("side-thread-pane");
  await form.getByRole("textbox", { name: "Your answer" }).fill("UTC");
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await expect.element(form).toMatchTextContent(/Which date format/);
  await form.getByRole("button", { name: "Explain", exact: true }).click();
  await expect.element(pane).toBeVisible();
  const { href } = opened.app.router.state.location;
  // The user goes back and forth beside it, and leaves at the other question.
  await form.getByRole("button", { name: /^Previous/ }).click();
  await expect.element(form).toMatchTextContent(/Which time zone/);
  await opened.app.router.navigate({ to: "/initiatives" });
  await expect.element(pane).not.toBeInTheDocument();

  await opened.app.router.navigate({ href });
  await expect.element(pane).toBeVisible();
  await expect.element(form).toMatchTextContent(/Which date format/);
  await form.getByRole("button", { name: /^Previous/ }).click();
  await expect.element(form).toMatchTextContent(/Which time zone/);
  await form.getByRole("button", { name: "Next", exact: true }).click();
  await expect.element(form).toMatchTextContent(/Which date format/);
});

it("an explanation that starts late doesn't take the place of a task opened meanwhile", async () => {
  const fixture = fakeInitiative("explaining-beside-task");
  const dates = asking(fixture.worker("dates", "Date worker"), "Which time zone?", 0);
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV)],
    threads: [dates],
  });
  using _held = heldFork(release);
  const explain = openRequests().getByRole("button", { name: "Explain", exact: true });
  await explain.click();
  await card("To do", CSV).getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(page.getByRole("region", { name: "Task", exact: true })).toBeVisible();
  Deferred.doneUnsafe(release, Effect.void);
  await expect.element(explain).toBeEnabled();
  expect(opened.app.router.state.location.search).toMatchObject({ task: "csv" });
  await expect.element(page.getByTestId("side-thread-pane")).not.toBeInTheDocument();
});

it("an explanation that starts late leaves the user at the question they opened meanwhile", async () => {
  const fixture = fakeInitiative("explaining-late");
  const dates = asking(fixture.worker("dates", "Date worker"), "Which time zone?", 0);
  const docs = asking(fixture.worker("docs", "Docs worker"), "Which language?", 5);
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(fixture, { threads: [dates, docs] });
  using _held = heldFork(release);
  const answer = (title: string) =>
    card("Needs you", title)
      .getByRole("button", { name: /^Answer: / })
      .click();
  await openRequests().getByRole("button", { name: "Explain", exact: true }).click();
  await answer(docs.title);
  await expect.element(openRequests()).toMatchTextContent(/Which language\?/);
  Deferred.doneUnsafe(release, Effect.void);
  const targetThreadId = await eventually(() => {
    const send = dispatchedCommands().find((command) => command.type === "message.dispatch");
    if (send?.type !== "message.dispatch") throw new Error("The explanation was not sent");
    return send.threadId;
  });
  addThread({
    ...threadWithHistory(targetThreadId, 1),
    title: "Explain: Time zone",
    sideChatOf: dates.id,
  });
  await answer(dates.title);
  await expect
    .element(openRequests().getByRole("button", { name: "Open explanation", exact: true }))
    .toBeEnabled();
  await goesTo(opened.app, boardPath(fixture.initiative.id));
});

it("a change among the entries that are not on screen does not swallow a click", async () => {
  const fixture = fakeInitiative("off-screen");
  const { worker } = fixture;
  const first = asking(worker("first", "Date worker"), "Which time zone?", -2);
  const second = asking(worker("second", "Docs worker"), "Which language?", -1);
  const failed = worker("failed", "Export worker", { status: "failed" });
  const last = asking(worker("last", "Release worker"), "Which version?", 5);
  const names = Array.from({ length: 49 }, (_, index) => `Task ${index + 1}`);
  await using _opened = await openBoard(fixture, {
    tasks: names.map((name, index) => savedTask(`task-${index}`, name, workedBy(failed.id))),
    threads: [first, second, failed, last],
  });
  await showsTitles("Needs you", [first.title, second.title, ...names.slice(0, 48)]);
  await expect.element(header("Needs you")).toMatchTextContent(/52\)?$/);
  const answer = card("Needs you", second.title).getByRole("button", { name: /^Answer: / });
  // Playwright waits until what loading moved takes clicks.
  await answer.hover();
  addThread(running(last));
  await eventually(() => {
    expect(header("Needs you").element().textContent).toMatch(/51\)?$/);
    const element = answer.element();
    if (!(element instanceof HTMLElement)) throw new Error("Answer is not a button");
    element.click();
  });
  await expect.element(openRequests()).toMatchTextContent(/Which language\?/);
});

it("the longest wait is first also when its worker loads late, and typed text and the order stay", async () => {
  const fixture = fakeInitiative("late-family");
  const { worker } = fixture;
  // Like a real server, which lists only the threads that ask or run until it is asked for more.
  const unlisted = (name: string, title: string) =>
    worker(
      name,
      title,
      { status: "failed", settledOverride: null, settledAt: null },
      { olderSettled: true },
    );
  const failed = unlisted("failed", "Export worker");
  const alone = unlisted("alone", "Release worker");
  const first = asking(worker("first", "Date worker"), "Which time zone?", 5);
  const second = asking(worker("second", "Docs worker"), "Which language?", 8);
  let loaded = Deferred.makeUnsafe<void>();
  let reads = 0;
  await using _opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV, workedBy(failed.id))],
    threads: [failed, alone, first, second],
    familyRead: Effect.suspend(() => {
      reads += 1;
      return Deferred.await(loaded);
    }),
  });
  await showsTitles("Needs you", [first.title, second.title]);
  await expect.element(openRequests()).toMatchTextContent(/Which time zone\?/);
  const typed = openRequests().getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UTC");
  Deferred.doneUnsafe(loaded, Effect.void);
  await showsTitles("Needs you", [CSV, alone.title, first.title, second.title]);
  await expect.element(typed).toHaveValue("UTC");

  // The workers are read again after a reconnect, which must not send anyone to the end.
  loaded = Deferred.makeUnsafe<void>();
  const before = reads;
  await dropConnection().reconnect();
  await eventually(() => expect(reads).toBeGreaterThan(before));
  Deferred.doneUnsafe(loaded, Effect.void);
  // Sent later, and last in any case.
  const late = asking(worker("late", "Search worker"), "Which version?", 9);
  addThread(late);
  await showsTitles("Needs you", [CSV, alone.title, first.title, second.title, late.title]);
  // One that was answered and asks again does go there.
  addThread(running(second));
  await showsTitles("Needs you", [CSV, alone.title, first.title, late.title]);
  addThread(second);
  await showsTitles("Needs you", [CSV, alone.title, first.title, late.title, second.title]);

  // Nor does a reconnect that fails to read the workers send anyone there, once they are read.
  const unread = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    refusedTask("The workers could not be read."),
  );
  try {
    await dropConnection().reconnect();
    await expect.element(main().getByText("Status unknown")).toBeVisible();
    await showsTitles("Needs you", [first.title, late.title, second.title]);
  } finally {
    unread[Symbol.dispose]();
  }
  await dropConnection().reconnect();
  await showsTitles("Needs you", [CSV, alone.title, first.title, late.title, second.title]);
});

it("a change to one worker redraws no other card", async () => {
  const fixture = fakeInitiative("redraws");
  const { worker } = fixture;
  const failed = { status: "failed" } as const;
  const changing = worker("changing", "Export worker", failed);
  const waiting = worker("waiting", "Search worker", failed);
  const finished = worker("finished", "Config worker");
  const drawn = new Set<string>();
  // Drawing a card reads its issue. So does the first comparison with an update, but no later one.
  const watched = (task: ReturnType<typeof savedTask>) =>
    Object.defineProperty(task, "issue", {
      get: () => {
        drawn.add(task.title);
        return null;
      },
    });
  await using _opened = await openBoard(fixture, {
    tasks: [
      watched(savedTask("csv", CSV, workedBy(changing.id))),
      watched(savedTask("speed", SPEED, workedBy(waiting.id))),
      watched(
        savedTask(
          "config",
          CONFIG,
          workedBy(finished.id, { pullRequests: [pullRequest(9, "open")] }),
        ),
      ),
    ],
    threads: [changing, waiting, finished, worker("alone", "Docs worker")],
  });
  await showsTitles("Needs you", [CSV, SPEED]);
  await showsTitles("In review", [CONFIG]);
  // Shown once all workers have loaded.
  await expect.element(button("1 worker without a task")).toBeVisible();
  const says = (reason: string) =>
    expect.element(card("Needs you", CSV).getByText(reason, { exact: true })).toBeVisible();
  addThread({ ...changing, shell: { ...failed, lastErrorClass: "usage_limit" } });
  await says("Hit a usage limit");
  drawn.clear();
  addThread(changing);
  await says("Failed");
  expect([...drawn].filter((title) => title !== CSV)).toEqual([]);
});

it("says why each one waits, and offers every request once", async () => {
  const fixture = fakeInitiative("reasons");
  const { worker } = fixture;
  const shared = asking(worker("shared", "Release worker"), null, 1);
  const finished = asking(worker("finished", "Date worker"), "Which time zone?", 2);
  const failed = worker("failed", "Export worker", { status: "failed" });
  const limited = worker("limited", "Search worker", {
    status: "failed",
    lastErrorClass: "usage_limit",
  });
  const stopped = worker("stopped", "Config worker", { status: "interrupted" });
  await using _opened = await openBoard(fixture, {
    tasks: [
      savedTask("first", "Publish the package", workedBy(shared.id)),
      savedTask("second", "Tag the release", workedBy(shared.id)),
      savedTask("dates", "Fix the dates", { ...workedBy(finished.id), ...marked("done") }),
      savedTask("csv", CSV, workedBy(failed.id)),
      savedTask("speed", SPEED, workedBy(limited.id)),
      savedTask("config", CONFIG, workedBy(stopped.id, { unfinished: true })),
    ],
    threads: [shared, finished, failed, limited, stopped],
    coordinator: asking(fixture.coordinator, "Which provider?", 3),
  });
  const reasons = [
    "Needs approval",
    "Asks a question",
    "Waits for you",
    "Failed",
    "Hit a usage limit",
    "Didn't finish",
  ];
  const offers = (title: string) =>
    card("Needs you", title)
      .getByRole("button", { name: /^(Answer|Hide request): / })
      .elements().length;
  await eventually(() =>
    expect(
      cards("Needs you").map(([title = "", ...words]) => [
        title,
        ...words.filter((word) => reasons.includes(word)),
        offers(title),
      ]),
    ).toEqual([
      [CSV, "Failed", 0],
      [SPEED, "Hit a usage limit", 0],
      [CONFIG, "Didn't finish", 0],
      ["Publish the package", "Needs approval", 1],
      ["Tag the release", "Needs approval", 0],
      [finished.title, "Asks a question", 1],
      ["Coordinator", "Asks a question", 1],
    ]),
  );
  await showsTitles("Done", ["Fix the dates"]);
  await expect.element(button("7 need you")).toBeVisible();

  // The coordinator's requests are its own, not those of every worker below it.
  await card("Needs you", "Coordinator")
    .getByRole("button", { name: /^Answer: / })
    .click();
  await expect.element(openRequests()).toMatchTextContent(/Which provider\?/);
  expect(openRequests().elements()).toHaveLength(1);
  await expect.element(openRequests()).not.toMatchTextContent(/Which time zone|npm publish/);
});

it("a To do card is reordered with the keyboard, and goes back when that is refused", async () => {
  const fixture = fakeInitiative("reordering");
  const config = running(fixture.worker("config", "Config worker"));
  const reason = "Could not save the task.";
  await using opened = await openBoard(fixture, {
    tasks: mixedTasks(config),
    threads: [config],
    replyToTask: (save, index) => (index === 0 ? refusedTask(reason) : save),
  });
  const { initiative } = fixture;
  await showsTitles("To do", [CSV, SPEED, NOTES]);
  const handle = button(`Reorder ${NOTES}`);
  await handle.click();
  const press = async (key: string, says: string | RegExp) => {
    await userEvent.keyboard(key);
    await expect.element(page.getByText(says, { exact: true })).toBeInTheDocument();
  };
  const pickUp = () =>
    press(" ", new RegExp(`^(Picked up ${NOTES}\\.|${NOTES} is back in its place\\.)$`));
  const toTop = async () => {
    await pickUp();
    await press("{ArrowUp}", `${NOTES} is over ${SPEED}.`);
    await press("{ArrowUp}", `${NOTES} is over ${CSV}.`);
  };
  await pickUp();
  await press("{ArrowUp}", `${NOTES} is over ${SPEED}.`);
  await press("{ArrowDown}", `${NOTES} is back in its place.`);
  await press(" ", `Put ${NOTES} back.`);
  expect(opened.server.calls).toEqual([]);

  // Behind the finished task above To do, not at the top of the whole list.
  const move = { initiativeId: initiative.id, id: "notes", after: "node" };
  await toTop();
  await userEvent.keyboard(" ");
  const refusal = failurePopUp("Could not move the task");
  await expect.element(refusal.getByText(reason)).toBeVisible();
  await showsTitles("To do", [CSV, SPEED, NOTES]);
  expect(opened.server.calls).toEqual([move]);

  await handle.click();
  await toTop();
  await userEvent.keyboard(" ");
  await showsTitles("To do", [NOTES, CSV, SPEED]);
  await eventually(() => expect(opened.server.calls).toEqual([move, move]));
});

it("a card moves one place at a time past a much taller one", async () => {
  const fixture = fakeInitiative("tall");
  const long = Array.from({ length: 100 }, () => "words").join(" ");
  await using opened = await openBoard(fixture, {
    tasks: [
      savedTask("csv", CSV),
      savedTask("speed", SPEED),
      savedTask("long", long),
      savedTask("notes", NOTES),
    ],
  });
  await showsTitles("To do", [CSV, SPEED, long, NOTES]);
  const says = (text: string) =>
    expect.element(page.getByText(text, { exact: true })).toBeInTheDocument();
  await button(`Reorder ${CSV}`).click();
  await userEvent.keyboard(" ");
  await says(`${CSV} is back in its place.`);
  const goesOver = async (key: string, title: string) => {
    await userEvent.keyboard(key);
    await says(`${CSV} is over ${title}.`);
  };
  await goesOver("{ArrowDown}", SPEED);
  await goesOver("{ArrowDown}", long);
  await goesOver("{ArrowDown}", NOTES);
  // The second press has nowhere to go.
  await userEvent.keyboard("{ArrowDown}");
  await goesOver("{ArrowUp}", long);
  await goesOver("{ArrowUp}", SPEED);
  await userEvent.keyboard(" ");
  const { id: initiativeId } = fixture.initiative;
  const moves = [{ initiativeId, id: "csv", after: "speed" }];
  await eventually(() => expect(opened.server.calls).toEqual(moves));
  await showsTitles("To do", [SPEED, CSV, long, NOTES]);

  // With the pointer, near the end of the tall card and so nearer to the middle of the next one.
  const tall = card("To do", long);
  await userEvent.hover(button(`Reorder ${SPEED}`));
  await commands.pointerDown();
  try {
    await userEvent.hover(column("Working"), { force: true });
    const { height } = tall.element().getBoundingClientRect();
    await userEvent.hover(tall, { force: true, position: { x: 40, y: height - 60 } });
    await says(`${SPEED} is over ${long}.`);
  } finally {
    await commands.pointerUp();
  }
  await eventually(() =>
    expect(opened.server.calls).toEqual([...moves, { initiativeId, id: "speed", after: "long" }]),
  );
});

it("a held card whose worker asks moves to Needs you when it is let go, not before", async () => {
  const fixture = fakeInitiative("held");
  const csv = running(fixture.worker("csv", "Export worker"));
  const other = running(fixture.worker("other", "Date worker"));
  await using opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV), savedTask("speed", SPEED), savedTask("node", NODE)],
    threads: [csv, other],
  });
  await showsTitles("To do", [CSV, SPEED, NODE]);
  await button(`Reorder ${CSV}`).click();
  await userEvent.keyboard(" ");
  await expect
    .element(page.getByText(`${CSV} is back in its place.`, { exact: true }))
    .toBeInTheDocument();
  opened.server.setTasks([
    savedTask("csv", CSV, workedBy(csv.id)),
    savedTask("speed", SPEED),
    savedTask("node", NODE),
    savedTask("notes", NOTES, marked("done")),
  ]);
  await showsTitles("Done", [NOTES]);
  addThread(asking(csv, "Which delimiter?", 0));
  // It comes after the other one, so once it shows, both have arrived.
  addThread(asking(other, "Which time zone?", 1));
  await eventually(() => expect(titles("Needs you")).toContain(other.title));
  expect(titles("Needs you")).toEqual([other.title]);
  await expect.element(header("Needs you")).toMatchTextContent(/^Needs you\s*\(?1\)?$/);
  expect(titles("To do")).toEqual([CSV, SPEED, NODE]);
  await userEvent.keyboard("{Escape}");
  await eventually(() =>
    expect(titles("Needs you").toSorted()).toEqual([CSV, other.title].toSorted()),
  );
  await showsTitles("To do", [SPEED, NODE]);
});

it("a card is dropped between the two it was held between, or not at all, when tasks arrive meanwhile", async () => {
  const fixture = fakeInitiative("arriving");
  const [csv, speed, node] = [
    savedTask("csv", CSV),
    savedTask("speed", SPEED),
    savedTask("node", NODE),
  ];
  await using opened = await openBoard(fixture, { tasks: [csv, speed, node] });
  const { server } = opened;
  await showsTitles("To do", [CSV, SPEED, NODE]);
  const holdOver = async (title: string, key: string, over: string) => {
    await button(`Reorder ${title}`).click();
    for (const [press, says] of [
      [" ", new RegExp(`^(Picked up ${title}\\.|${title} is back in its place\\.)$`)],
      [key, `${title} is over ${over}.`],
    ] as const) {
      await userEvent.keyboard(press);
      await expect.element(page.getByText(says, { exact: true })).toBeInTheDocument();
    }
  };
  const initiativeId = fixture.initiative.id;
  const saved = { initiativeId, id: "node", after: "csv" };

  await holdOver(NODE, "{ArrowUp}", SPEED);
  server.setTasks([csv, savedTask("notes", NOTES), speed, node]);
  await showsTitles("To do", [CSV, SPEED, NODE, NOTES]);
  await userEvent.keyboard(" ");
  await eventually(() => expect(server.calls).toEqual([saved]));

  server.setTasks([csv, speed, node]);
  await showsTitles("To do", [CSV, SPEED, NODE]);
  await holdOver(SPEED, "{ArrowDown}", NODE);
  server.setTasks([node, savedTask("docs", "Write the docs"), csv, speed]);
  await showsTitles("To do", [CSV, SPEED, NODE, "Write the docs"]);
  await userEvent.keyboard(" ");
  await showsTitles("To do", [NODE, "Write the docs", CSV, SPEED]);
  expect(server.calls).toEqual([saved]);
});

it("a card dropped on another column goes back, and Done says how to finish a task", async () => {
  const fixture = fakeInitiative("dropping");
  const config = running(fixture.worker("config", "Config worker"));
  await using opened = await openBoard(fixture, { tasks: mixedTasks(config), threads: [config] });
  await showsTitles("To do", [CSV, SPEED, NOTES]);
  const handles = main().getByRole("button", { name: /^Reorder / });
  expect(handles.elements().map((handle) => handle.getAttribute("aria-label"))).toEqual(
    [CSV, SPEED, NOTES].map((title) => `Reorder ${title}`),
  );
  const hint = main().getByRole("status").filter({ hasText: "Use Mark done in the card's menu." });
  /** The last place is where the card is dropped. */
  const drag = async (places: ReadonlyArray<Locator>, beforeDrop: () => Promise<unknown>) => {
    await userEvent.hover(button(`Reorder ${NOTES}`));
    await commands.pointerDown();
    try {
      // Forced, since the dragged card is under the pointer.
      for (const place of places) await userEvent.hover(place, { force: true });
      await beforeDrop();
    } finally {
      await commands.pointerUp();
    }
  };
  const staysPut = async () => {
    await showsTitles("To do", [CSV, SPEED, NOTES]);
    await showsTitles("Working", [CONFIG]);
    await showsTitles("Done", [NODE]);
    expect(opened.server.calls).toEqual([]);
  };

  await drag([column("Working"), column("Done")], () => expect.element(hint).toBeVisible());
  await expect.element(hint).toBeVisible();
  await staysPut();
  await drag([column("Done"), column("Working")], () =>
    expect.element(hint).not.toBeInTheDocument(),
  );
  await staysPut();
  // The same gesture does move a card inside To do.
  await drag([column("Done"), card("To do", CSV)], () =>
    expect.element(page.getByText(`${NOTES} is over ${CSV}.`, { exact: true })).toBeInTheDocument(),
  );
  await showsTitles("To do", [NOTES, CSV, SPEED]);
  await eventually(() =>
    expect(opened.server.calls).toEqual([
      { initiativeId: fixture.initiative.id, id: "notes", after: "node" },
    ]),
  );
});

it("only an initiative that isn't archived can be changed, and only with permission", async () => {
  const fixture = fakeInitiative("permitted");
  const { initiative } = fixture;
  const asks = asking(fixture.worker("asks", "Release worker"), null, 0);
  const config = running(fixture.worker("config", "Config worker"));
  await using opened = await openBoard(fixture, {
    tasks: mixedTasks(config),
    threads: [config, asks],
  });
  const lines = {
    archived: main().getByText("This initiative is archived. Unarchive it to continue."),
    paused: main().getByText("This initiative is paused."),
  };
  const controls = () =>
    main()
      .getByRole("button", { name: /^(Reorder|Actions for|Answer|Hide request|Approve|Open chat)/ })
      .elements()
      .map((control) => control.getAttribute("aria-label") ?? control.textContent)
      .map((name) => name.replace(/^Hide request: .*/, "Hide request"))
      .toSorted();
  const showsControls = async (all: ReadonlyArray<string>, reading: ReadonlyArray<string>) => {
    for (const status of ["archived", "paused", "active"] as const) {
      opened.server.setInitiatives([{ ...initiative, status }]);
      const expected = status === "archived" ? [] : [...all, ...reading].toSorted();
      await eventually(() => expect([status, controls()]).toEqual([status, expected]));
      for (const [line, shown] of Object.entries(lines)) {
        await (line === status
          ? expect.element(shown).toBeVisible()
          : expect.element(shown).not.toBeInTheDocument());
      }
      expect(titles("To do")).toEqual([CSV, SPEED, NOTES]);
      expect(cards("Needs you").at(0)).toContain("Needs approval");
    }
  };
  const all = [
    ...[NODE, CSV, CONFIG, SPEED, NOTES].map((title) => `Actions for ${title}`),
    ...[CSV, SPEED, NOTES].map((title) => `Reorder ${title}`),
    "Approve",
    "Hide request",
  ];
  await showsControls(all, ["Open chat"]);
  await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
  await showsControls([], ["Open chat"]);
});

it("says that tasks are loading or could not be read, and is only then empty", async () => {
  const fixture = fakeInitiative("reading");
  const reason = "Could not read the tasks.";
  const refused = Deferred.makeUnsafe<never, InitiativeTaskError>();
  let read = (_live: Stream.Stream<unknown>): Stream.Stream<unknown, Error> =>
    Stream.fromEffect(Deferred.await(refused));
  await using _opened = await openBoard(fixture, {
    threads: [asking(fixture.worker("asks", "Release worker"), null, 0)],
    readTasks: (live) => read(live),
  });
  const empty = main().getByText("No tasks yet");
  const problem = main().getByText(reason);
  const loading = main().getByRole("status", { name: "Loading the board" });
  await expect.element(loading).toBeVisible();
  await expect.element(empty).not.toBeInTheDocument();
  Deferred.doneUnsafe(refused, refusedTask(reason));
  await expect.element(problem).toBeVisible();
  await expect.element(loading).not.toBeInTheDocument();
  await expect.element(empty).not.toBeInTheDocument();
  read = (live) => live;
  await button("Try again").click();
  await expect.element(empty).toBeVisible();
  await expect.element(problem).not.toBeInTheDocument();
  await showsTitles("Needs you", ["Release worker"]);
});

it("tasks whose worker is not known are above the columns, never in a guessed one", async () => {
  const fixture = fakeInitiative("checking");
  const family = Deferred.makeUnsafe<never, Error>();
  using unread = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    Deferred.await(family),
  );
  // The app gets these only with the workers' threads, which have not answered yet.
  const old = ["config", "speed"].map((name) =>
    fixture.worker(name, `Worker ${name}`, {}, { olderSettled: true }),
  );
  const csv = running(fixture.worker("csv", "Export worker"));
  const tasks = [
    savedTask("config", CONFIG, workedBy(old[0]!.id)),
    savedTask("notes", NOTES),
    savedTask("speed", SPEED, workedBy(old[1]!.id)),
    savedTask("csv", CSV, workedBy(csv.id)),
  ];
  await using _opened = await openBoard(fixture, { tasks, threads: [csv, ...old] });
  const checking = main().getByText("Checking 2 tasks…");
  const unknown = main().getByText("Status unknown");
  const columns = () =>
    ["To do", "Working", "Needs you", "In review", "Done"].map((name) => titles(name));
  await expect.element(checking).toBeVisible();
  await eventually(() => expect(columns()).toEqual([[NOTES], [CSV], [], [], []]));

  Deferred.doneUnsafe(family, refusedTask("The workers could not be read."));
  await expect.element(unknown).toBeVisible();
  await expect.element(checking).not.toBeInTheDocument();
  await expect.element(main().getByText(/The workers could not be read\./)).toBeVisible();
  await expect.element(main().getByText(CONFIG)).toBeVisible();
  await expect.element(main().getByText(SPEED)).toBeVisible();
  expect(columns()).toEqual([[NOTES], [CSV], [], [], []]);
  unread[Symbol.dispose]();
  await button("Try again").first().click();
  await showsTitles("Done", [CONFIG, SPEED]);
  await expect.element(unknown).not.toBeInTheDocument();
});

it("a wrong link and a deleted initiative lead to the list, but not while the list loads", async () => {
  const fixture = fakeInitiative("deleting");
  const listed = Deferred.makeUnsafe<void>();
  await using opened = await openBoard(
    fixture,
    { tasks: [savedTask("csv", CSV)], listed: Deferred.await(listed) },
    { path: boardPath("never-existed") },
  );
  const { app, server } = opened;
  const missing = main().getByText("Initiative not found");
  await expect.element(main().getByRole("status", { name: "Loading the board" })).toBeVisible();
  await expect.element(missing).not.toBeInTheDocument();
  Deferred.doneUnsafe(listed, Effect.void);
  await expect.element(missing).toBeVisible();
  await main().getByText("Open initiatives").click();
  await goesTo(app, "/initiatives");
  app.router.history.push(`/initiatives/environment-gone/${fixture.initiative.id}`);
  await expect.element(missing).toBeVisible();
  app.router.history.push(boardPath(fixture.initiative.id));
  await showsTitles("To do", [CSV]);
  await expect.element(missing).not.toBeInTheDocument();
  server.setInitiatives([]);
  await expect.element(missing).toBeVisible();
});

it("a server too old for tasks offers no way to the board and gets no request for them", async () => {
  const fixture = fakeInitiative("too-old");
  const { id, name } = fixture.initiative;
  await using opened = await openBoard(fixture, { supportsTasks: false }, { path: "/initiatives" });
  const { app, server } = opened;
  await expect.element(main().getByText(name)).toBeVisible();
  await expect.element(button(`Open board: ${name}`)).not.toBeInTheDocument();
  await main().getByText(name).click();
  await expect.element(page.getByText("No workers yet")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open board", exact: true }))
    .not.toBeInTheDocument();
  openCommandPalette({ query: "initiative" });
  await expect
    .element(page.getByRole("option", { name: /Open initiative overview/ }))
    .toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /Open initiative board/ }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  app.router.history.push(boardPath(id));
  await expect.element(main().getByText("The board isn't available")).toBeVisible();
  expect(server.reads()).toBe(0);
});

it("losing the connection keeps the board, and a move says why it failed and goes back", async () => {
  const fixture = fakeInitiative("offline-board");
  const config = running(fixture.worker("config", "Config worker"));
  await using opened = await openBoard(fixture, { tasks: mixedTasks(config), threads: [config] });
  await showsTitles("To do", [CSV, SPEED, NOTES]);
  await using _lost = dropConnection();
  // A move sent before the app has noticed would still arrive.
  await eventually(() =>
    expect(
      appAtomRegistry.get(environmentPresentations.presentationAtom(ENVIRONMENT_ID))?.connection
        .phase,
    ).not.toBe("connected"),
  );
  await act(NOTES, "Move to top");
  await expect
    .element(
      failurePopUp("Could not move the task").getByText("Render scenarios is not connected."),
    )
    .toBeVisible();
  await showsTitles("To do", [CSV, SPEED, NOTES]);
  await showsTitles("Working", [CONFIG]);
  await showsTitles("Done", [NODE]);
  expect(opened.server.calls).toEqual([]);
});

it("a board that never loaded says why there is no connection, and loads once there is", async () => {
  const fixture = fakeInitiative("unreached");
  const listed = Deferred.makeUnsafe<void>();
  const sent = Deferred.makeUnsafe<void>();
  await using _opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV)],
    listed: Deferred.await(listed),
    readTasks: (live) => Stream.unwrap(Effect.as(Deferred.await(sent), live)),
  });
  const loading = main().getByRole("status", { name: "Loading the board" });
  const saysWhyUntil = async (loaded: typeof listed, refused?: string) => {
    await expect.element(loading).toBeVisible();
    await using lost = dropConnection(refused);
    await expect.element(main().getByText("This environment isn't connected.")).toBeVisible();
    if (refused !== undefined) await expect.element(main().getByText(refused)).toBeVisible();
    await expect.element(loading).not.toBeInTheDocument();
    Deferred.doneUnsafe(loaded, Effect.void);
    await lost.reconnect();
  };
  await saysWhyUntil(listed);
  await expect
    .element(main().getByRole("heading", { name: fixture.initiative.name }))
    .toBeVisible();
  await saysWhyUntil(sent, "This device may not connect.");
  await showsTitles("To do", [CSV]);
});

it("a board whose initiative stopped updating says why, once, and can try again", async () => {
  const fixture = fakeInitiative("stale");
  const reason = "The server is busy.";
  const refused = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const tasksRefused = Deferred.makeUnsafe<never, InitiativeTaskError>();
  let fails = true;
  const until = (failure: typeof refused) => (live: Stream.Stream<unknown>) =>
    fails ? Stream.merge(live, Stream.fromEffect(Deferred.await(failure))) : live;
  await using opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV)],
    readInitiatives: until(refused),
    readTasks: until(tasksRefused),
  });
  await showsTitles("To do", [CSV]);
  const problem = main().getByText(reason);
  Deferred.doneUnsafe(refused, refusedTask(reason));
  await expect.element(problem).toBeVisible();
  expect(titles("To do")).toEqual([CSV]);
  opened.server.setTasks([savedTask("csv", CSV), savedTask("speed", SPEED)]);
  await showsTitles("To do", [CSV, SPEED]);
  Deferred.doneUnsafe(tasksRefused, refusedTask(reason));
  // Sent later, so once it shows, the failure has arrived.
  addThread(asking(fixture.worker("asks", "Release worker"), null, 0));
  await showsTitles("Needs you", ["Release worker"]);
  opened.server.setInitiatives([{ ...fixture.initiative, status: "archived" }]);
  fails = false;
  await button("Try again").click();
  await expect.element(main().getByText(/^This initiative is archived\./)).toBeVisible();
  await expect.element(problem).not.toBeInTheDocument();
  expect(titles("To do")).toEqual([CSV, SPEED]);
});

const taskRegion = () => main().getByRole("region", { name: "Task", exact: true });
const taskForm = (name: string) => taskRegion().getByRole("form", { name, exact: true });
const taskTitle = () => taskRegion().getByRole("textbox", { name: "Title", exact: true });
const taskButton = (name: string) => taskRegion().getByRole("button", { name, exact: true });
/** The title of a card, which opens its task. */
const cardTitle = (name: string, title: string) =>
  card(name, title).getByRole("button", { name: title, exact: true });

it("a card opens its task beside the columns, and Back closes it before it leaves the board", async () => {
  const fixture = fakeInitiative("opening");
  const { id: initiativeId, name } = fixture.initiative;
  const publish = asking(fixture.worker("publish", "Release worker"), null, 0);
  await using opened = await openBoard(
    fixture,
    {
      tasks: [
        savedTask("csv", CSV),
        savedTask("speed", SPEED),
        savedTask("publish", "Publish the package", workedBy(publish.id)),
      ],
      threads: [publish],
    },
    { path: "/initiatives" },
  );
  const { app, server } = opened;
  const board = boardPath(initiativeId);
  const opensTask = (task: string | undefined) =>
    eventually(() => expect(app.router.state.location.search).toEqual(task ? { task } : {}));
  await button(`Open board: ${name}`).click();
  await showsTitles("To do", [CSV, SPEED]);
  await cardTitle("To do", CSV).click();
  await expect.element(taskForm(CSV)).toBeVisible();
  await opensTask("csv");
  expect(column("To do").element().getBoundingClientRect().right).toBeLessThanOrEqual(
    taskRegion().element().getBoundingClientRect().left,
  );
  const both = "Add CSV and TSV export";
  await userEvent.fill(taskTitle(), both);
  await taskButton("Save").click();
  await showsTitles("To do", [both, SPEED]);

  await cardTitle("Needs you", "Publish the package").click();
  await expect.element(taskForm("Publish the package")).toBeVisible();
  expect(taskRegion().elements()).toHaveLength(1);
  await opensTask("publish");
  await taskButton("Mark done").click();
  await showsTitles("Done", ["Publish the package"]);
  await expect.element(taskButton("Reopen")).toBeVisible();
  expect(server.calls).toEqual([
    { initiativeId, id: "csv", title: both },
    { initiativeId, id: "publish", resolution: "done" },
  ]);

  // The tasks replaced each other, so one step back closes the last one.
  await cardTitle("To do", both).click();
  await expect.element(taskForm(both)).toBeVisible();
  await taskTitle().click();
  app.router.history.back();
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await opensTask(undefined);
  await goesTo(app, board);
  await expect.element(cardTitle("To do", both)).toHaveFocus();
  await cardTitle("To do", SPEED).click();
  await taskButton("Back to tasks").click();
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await goesTo(app, board);
  await expect.element(cardTitle("To do", SPEED)).toHaveFocus();
  app.router.history.back();
  await goesTo(app, "/initiatives");

  // Also after leaving the board and coming back to its open task.
  await button(`Open board: ${name}`).click();
  await cardTitle("To do", SPEED).click();
  await expect.element(taskForm(SPEED)).toBeVisible();
  await button("Open chat").click();
  await goesTo(app, threadPath(initiativeId));
  app.router.history.back();
  await taskButton("Back to tasks").click();
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await goesTo(app, board);
  app.router.history.back();
  await goesTo(app, "/initiatives");
});

it("a copied link opens the board with its task, in place of the columns when it is narrow", async () => {
  const fixture = fakeInitiative("copied");
  const board = boardPath(fixture.initiative.id);
  const tasks = [savedTask("csv", CSV), savedTask("speed", SPEED)];
  await using opened = await openBoard(fixture, { tasks }, { path: `${board}?task=speed` });
  const { history } = opened.app.router;
  await expect.element(taskForm(SPEED)).toBeVisible();
  await showsTitles("To do", [CSV, SPEED]);
  // Wide enough for several columns, but not for them and a task.
  await page.viewport(1_000, 900);
  await expect.element(column("To do")).not.toBeInTheDocument();
  await expect.element(taskForm(SPEED)).toBeVisible();
  await taskButton("Back to tasks").click();
  await showsTitles("To do", [CSV, SPEED]);
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await expect.element(cardTitle("To do", SPEED)).toHaveFocus();
  await goesTo(opened.app, board);

  await page.viewport(1_800, 900);
  history.push(`${board}?task=speed`);
  await expect.element(taskForm(SPEED)).toBeVisible();
  opened.server.setTasks(tasks.slice(0, 1));
  await expect.element(taskRegion().getByText("This task is no longer on the list.")).toBeVisible();
  await expect.element(taskForm(SPEED)).not.toBeInTheDocument();
  await taskButton("Close").click();
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await showsTitles("To do", [CSV]);

  // An id like any other, not the form for a new task.
  history.push(`${board}?task=new`);
  await expect.element(taskRegion().getByText("This task is no longer on the list.")).toBeVisible();

  history.push("/initiatives");
  await goesTo(opened.app, "/initiatives");
  history.push(`${board}?task=%5B1%5D&new=maybe&column=done`);
  await showsTitles("To do", [CSV]);
  await expect.element(taskRegion()).not.toBeInTheDocument();
});

it("New task adds a card to To do, and a save that ends late moves nobody", async () => {
  const fixture = fakeInitiative("adding");
  const { id: initiativeId } = fixture.initiative;
  const held = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  await using opened = await openBoard(fixture, {
    // The first is saved at once.
    replyToTask: (save, index) =>
      index === 0 ? save : Effect.andThen(Deferred.await(held[index - 1]!), save),
  });
  const { app, server } = opened;
  const add = async (title: string) => {
    await expect.element(taskForm("New task")).toBeVisible();
    await expect.element(taskTitle()).toHaveValue("");
    await userEvent.fill(taskTitle(), title);
    await taskButton("Save").click();
  };
  await expect.element(main().getByText("No tasks yet")).toBeVisible();
  // In the header and where the tasks would be.
  await eventually(() => expect(button("New task").elements()).toHaveLength(2));
  await button("New task").last().click();
  await add(CSV);
  await showsTitles("To do", [CSV]);
  await expect.element(taskRegion()).not.toBeInTheDocument();

  await button("New task").click();
  await add(SPEED);
  await eventually(() => expect(server.calls).toHaveLength(2));
  await cardTitle("To do", CSV).click();
  await expect.element(taskForm(CSV)).toBeVisible();
  const { href } = app.router.state.location;
  Deferred.doneUnsafe(held[0]!, Effect.void);
  await showsTitles("To do", [CSV, SPEED]);
  // Sent later, so once it shows, the reply has arrived.
  addThread(asking(fixture.worker("asks", "Release worker"), null, 0));
  await showsTitles("Needs you", ["Release worker"]);
  await expect.element(taskForm(CSV)).toBeVisible();
  expect(app.router.state.location.href).toBe(href);

  await button("New task").click();
  await add(NOTES);
  await eventually(() => expect(server.calls).toHaveLength(3));
  await button("Open chat").click();
  await goesTo(app, threadPath(initiativeId));
  await initiativeSection("Tasks").click();
  Deferred.doneUnsafe(held[1]!, Effect.void);
  await expect.element(tabTask(NOTES)).toBeVisible();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await expect.element(tabTitle()).toHaveValue("");
  expect(app.router.state.location.pathname).toBe(threadPath(initiativeId));
  expect(server.calls).toEqual(
    [CSV, SPEED, NOTES].map((title) => expect.objectContaining({ initiativeId, title })),
  );
});

it("the board and the Tasks tab share unsaved text, but not which page is open", async () => {
  const fixture = fakeInitiative("sharing");
  await using _opened = await openBoard(fixture, {
    tasks: [savedTask("csv", CSV), savedTask("speed", SPEED)],
  });
  await button("Open chat").click();
  await initiativeSection("Tasks").click();
  await tabTask(CSV).click();
  await userEvent.fill(tabTitle(), "Add CSV and TSV");
  await page.getByRole("button", { name: "Open board", exact: true }).click();
  await cardTitle("To do", CSV).click();
  await expect.element(taskTitle()).toHaveValue("Add CSV and TSV");
  await userEvent.fill(taskTitle(), "Add TSV export");
  await button("New task").click();
  await expect.element(taskForm("New task")).toBeVisible();
  await userEvent.fill(taskTitle(), NOTES);
  await button("Open chat").click();
  await initiativeSection("Tasks").click();
  await expect.element(tabTitle()).toHaveValue("Add TSV export");
  await page.getByRole("button", { name: "Back to tasks", exact: true }).click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await expect.element(tabTitle()).toHaveValue(NOTES);
});

it("an open task can only be read while archived or without permission", async () => {
  const fixture = fakeInitiative("reading-task");
  const { initiative } = fixture;
  await using opened = await openBoard(
    fixture,
    { tasks: [savedTask("csv", CSV)] },
    { path: `${boardPath(initiative.id)}?task=csv` },
  );
  const changes = ["New task", "Mark done", "Cancel task", "Save"];
  const offers = (names: ReadonlyArray<string>) =>
    eventually(() => {
      expect(changes.filter((name) => button(name).elements().length > 0)).toEqual(names);
      expect(taskTitle().element().hasAttribute("readonly")).toBe(names.length === 0);
    });
  await expect.element(taskTitle()).toHaveValue(CSV);
  await offers(changes);
  opened.server.setInitiatives([{ ...initiative, status: "archived" }]);
  await offers([]);
  opened.server.setInitiatives([initiative]);
  await offers(changes);
  await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
  await offers([]);
});

it("a column of a long list shows 50 cards and then more, and Done its latest five", async () => {
  const names = Array.from({ length: 500 }, (_, index) => `Task ${index + 1}`);
  const doneAt = (minute: number) => ({
    resolution: {
      outcome: "done" as const,
      at: DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 2, 17, 0, minute))),
    },
  });
  // Every fifth task is done, each after the one before it.
  const tasks = names.map((name, index) =>
    savedTask(`task-${index}`, name, index % 5 === 0 ? doneAt(index) : {}),
  );
  await using opened = await openBoard(fakeInitiative("large"), { tasks });
  const todo = names.filter((_, index) => index % 5 !== 0);
  await showsTitles("To do", todo.slice(0, 50));
  await expect.element(header("To do")).toMatchTextContent(/^To do\s*\(?400\)?$/);
  const latest = names.filter((_, index) => index % 5 === 0).toReversed();
  await showsTitles("Done", latest.slice(0, 5));
  await expect.element(header("Done")).toMatchTextContent(/^Done\s*\(?100\)?$/);
  await column("To do").getByRole("button", { name: "Show 50 more" }).click();
  await showsTitles("To do", todo.slice(0, 100));
  expect(titles("Done")).toHaveLength(5);

  const older = column("Done").getByRole("list", { name: "Older completions" });
  await button("Show 95 older completions").click();
  await expect.element(older.getByText(latest[5]!, { exact: true })).toBeVisible();
  // One more finishes: it comes first, and the fifth joins the older ones.
  opened.server.setTasks(
    tasks.map((task) => (task.title === "Task 2" ? { ...task, ...doneAt(900) } : task)),
  );
  await showsTitles("Done", ["Task 2", ...latest.slice(0, 4)]);
  await expect.element(header("Done")).toMatchTextContent(/^Done\s*\(?101\)?$/);
  await expect.element(older.getByText(latest[4]!, { exact: true })).toBeVisible();
  // Going back to an older one keeps its list open, and does not keep the card once it is hidden.
  await older.getByRole("button", { name: latest[5]!, exact: true }).click();
  await taskButton("Back to tasks").click();
  await expect.element(older.getByText(latest[5]!, { exact: true })).toBeVisible();
  await button("Hide older completions").click();
  await expect.element(older).not.toBeInTheDocument();
  await expect.element(button("Show 96 older completions")).toBeVisible();
});

it("a card shown past the limit is moved from its menu only and is no place to drop one, until the list reaches it", async () => {
  const fixture = fakeInitiative("past-limit");
  const { id: initiativeId } = fixture.initiative;
  const names = Array.from({ length: 53 }, (_, index) => `Task ${index + 1}`);
  await using opened = await openBoard(
    fixture,
    { tasks: names.map((name, index) => savedTask(`task-${index + 1}`, name)) },
    { path: `${boardPath(initiativeId)}?task=task-53` },
  );
  const { calls } = opened.server;
  await taskButton("Back to tasks").click();
  await showsTitles("To do", [...names.slice(0, 50), "Task 53"]);
  await expect.element(button("Reorder Task 50")).toBeVisible();
  await expect.element(button("Reorder Task 53")).not.toBeInTheDocument();
  await act("Task 53", "Move up");
  const up = { initiativeId, id: "task-53", after: "task-51" };
  await eventually(() => expect(calls).toEqual([up]));

  // It is no place for the last card of the list either.
  await button("Reorder Task 50").click();
  await userEvent.keyboard(" ");
  const says = (text: string) =>
    expect.element(page.getByText(text, { exact: true })).toBeInTheDocument();
  await says("Task 50 is back in its place.");
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{ArrowUp}");
  await says("Task 50 is over Task 49.");
  await userEvent.keyboard(" ");
  await eventually(() =>
    expect(calls).toEqual([up, { initiativeId, id: "task-50", after: "task-48" }]),
  );

  // Nor with the pointer, on it or in the gap above it.
  const extra = card("To do", "Task 53");
  extra.element().scrollIntoView({ block: "end" });
  const { height } = extra.element().getBoundingClientRect();
  for (const [title, y] of [
    ["Task 48", height / 2],
    ["Task 47", -2],
  ] as const) {
    await userEvent.hover(button(`Reorder ${title}`));
    await commands.pointerDown();
    try {
      await userEvent.hover(column("Working"), { force: true });
      await userEvent.hover(card("To do", "Task 50"), { force: true });
      await says(`${title} is over Task 50.`);
      await userEvent.hover(extra, { force: true, position: { x: 40, y } });
    } finally {
      await commands.pointerUp();
    }
  }
  // Sent later, so once it is there, so are the moves of both drops.
  const last = { initiativeId, id: "task-3", after: "task-1" };
  await act("Task 3", "Move up");
  await eventually(() => expect(calls).toContainEqual(last));
  const listed = names.slice(0, 50).map((_, index) => `task-${index + 1}`);
  expect(calls.filter(({ id, after }) => id !== "task-53" && !listed.includes(after!))).toEqual([]);

  await column("To do")
    .getByRole("button", { name: /^Show \d+ more$/ })
    .click();
  await expect.element(button("Reorder Task 53")).toBeVisible();
});

it("typing in a task does not draw the board again", async () => {
  const fixture = fakeInitiative("typing");
  let reads = 0;
  // The board reads the id of each task to group and to draw it.
  const watched = Object.defineProperty(savedTask("speed", SPEED), "id", {
    get: () => {
      reads += 1;
      return "speed";
    },
  });
  await using _opened = await openBoard(fixture, { tasks: [savedTask("csv", CSV), watched] });
  const type = async (form: string) => {
    await expect.element(taskForm(form)).toBeVisible();
    await userEvent.fill(taskTitle(), "Add");
    // Playwright waits until the cards that the form moved take clicks again.
    await cardTitle("To do", CSV).hover();
    await taskTitle().click();
    await userEvent.keyboard("{End}");
    reads = 0;
    await userEvent.keyboard(" TSV");
    await expect.element(taskTitle()).toHaveValue("Add TSV");
    expect([form, reads]).toEqual([form, 0]);
  };
  await button("New task").click();
  await type("New task");
  await cardTitle("To do", CSV).click();
  await type(CSV);
});

it("a narrow board shows one column with a picker, first the one that needs you", async () => {
  const fixture = fakeInitiative("narrow");
  const held = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  const asks = asking(fixture.worker("asks", "Release worker"), null, 0);
  const config = running(fixture.worker("config", "Config worker"));
  await using opened = await openBoard(
    fixture,
    {
      tasks: mixedTasks(config),
      threads: [config, asks],
      // After the move and the first new task.
      replyToTask: (save, index) =>
        index < 2 ? save : Effect.andThen(Deferred.await(held[index - 2]!), save),
    },
    { width: 600 },
  );
  const showsOnly = (name: string) =>
    eventually(() =>
      expect(
        ["To do", "Working", "Needs you", "In review", "Done"].filter(
          (each) => column(each).elements().length > 0,
        ),
      ).toEqual([name]),
    );
  await showsOnly("Needs you");
  await main().getByRole("combobox", { name: "Column" }).click();
  await eventually(() =>
    expect(
      page
        .getByRole("option")
        .elements()
        .map(({ textContent }) => textContent),
    ).toEqual(["To do (3)", "Working (1)", "Needs you (1)", "In review (0)", "Done (1)"]),
  );
  await page.getByRole("option", { name: "To do (3)" }).click();
  await showsOnly("To do");
  await act(NOTES, "Move up");
  await showsTitles("To do", [CSV, NOTES, SPEED]);
  await eventually(() =>
    expect(opened.server.calls).toEqual([
      { initiativeId: fixture.initiative.id, id: "notes", after: "csv" },
    ]),
  );

  await button("1 needs you").click();
  await showsOnly("Needs you");
  await openRequests().getByRole("button", { name: "Approve", exact: true }).click();
  await eventually(() => expect(sentAnswers()).toHaveLength(1));
  addThread(running(asks));
  await expect.element(main().getByRole("button", { name: /needs? you$/ })).not.toBeInTheDocument();
  await showsOnly("Needs you");

  const create = async (title: string) => {
    await button("New task").click();
    await expect.element(taskTitle()).toHaveValue("");
    await userEvent.fill(taskTitle(), title);
    await taskButton("Save").click();
  };
  await create("Write the docs");
  await showsOnly("To do");
  await expect.element(cardTitle("To do", "Write the docs")).toHaveFocus();

  // A save that ends after its form was closed changes nothing on screen.
  await main().getByRole("combobox", { name: "Column" }).click();
  await page.getByRole("option", { name: "Needs you (0)" }).click();
  await showsOnly("Needs you");
  await create("Draw a logo");
  await eventually(() => expect(opened.server.calls).toHaveLength(3));
  await taskButton("Back to tasks").click();
  await showsOnly("Needs you");
  Deferred.doneUnsafe(held[0]!, Effect.void);
  // Sent later, so once it shows, the reply has arrived.
  const late = asking(fixture.worker("late", "Docs worker"), null, 1);
  addThread(late);
  await showsTitles("Needs you", [late.title]);
  await showsOnly("Needs you");

  // One that ends after a visit to the chat shows its card on the board that is there now.
  await create("Test the installer");
  await eventually(() => expect(opened.server.calls).toHaveLength(4));
  await button("Open chat").click();
  await goesTo(opened.app, threadPath(fixture.initiative.id));
  opened.app.router.history.back();
  await expect.element(taskForm("New task")).toBeVisible();
  Deferred.doneUnsafe(held[1]!, Effect.void);
  await expect.element(taskRegion()).not.toBeInTheDocument();
  await showsOnly("To do");
  await expect.element(cardTitle("To do", "Test the installer")).toHaveFocus();
});
