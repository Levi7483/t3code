import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { InitiativeLastSeen } from "@t3tools/contracts/initiativeLastSeen";
import { type InitiativeTaskError, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  addThread,
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  signInWith,
} from "../../../test/fakeEnvironment";
import {
  asking,
  fakeInitiative,
  marked,
  refusedTask,
  pullRequest,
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

/** A busy machine can need most of a test's 15 seconds, and less keeps the assertion's own message. */
const eventually = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 14_000 });

/** In March 2026 on this machine's clock, whatever its time zone. */
const march = (day: number, hour: number, minute: number, second = 0) =>
  new Date(2026, 2, day, hour, minute, second);
/** Sets the date only, so timers still run. */
function clockAt(now: Date): Disposable {
  vi.setSystemTime(now);
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

const seen = (at: Date, columns: Readonly<Record<string, string>>): InitiativeLastSeen => ({
  at: at.toISOString(),
  tasks: Object.entries(columns).map(([id, column]) => ({
    id: InitiativeTaskId.make(id),
    column,
  })),
});

/** Opens the board for a user who chose a 24-hour clock. */
const openBoard = (id: string) =>
  openApp(`/initiatives/${ENVIRONMENT_ID}/${id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      timestampFormat: "24-hour",
    }),
  );
async function serveAndOpen(
  { initiative, coordinator }: ReturnType<typeof fakeInitiative>,
  {
    threads = [],
    ...served
  }: Parameters<typeof serveInitiative>[2] & { readonly threads?: ReadonlyArray<FakeThread> },
) {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(serveInitiative(initiative, [coordinator, ...threads], served));
  await page.viewport(1_800, 900);
  const app = stack.use(await openBoard(initiative.id));
  const opened = stack.move();
  return { app, server, [Symbol.asyncDispose]: () => opened.disposeAsync() };
}

const main = () => page.getByRole("main");
const button = (name: string) => main().getByRole("button", { name, exact: true });
const column = (name: string) => main().getByRole("region", { name, exact: true });
const showsTask = (name: string, title: string) =>
  expect
    .element(column(name).getByRole("button", { name: title, exact: true }))
    .toBeInTheDocument();
const summary = () => main().getByRole("region", { name: "Since you last looked", exact: true });
const count = (name: string) => summary().getByRole("button", { name, exact: true });

/** The words alone, as what separates the counts is a matter of layout. */
const plain = (text: string) =>
  text
    .replace(/[·,]|:(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** What the board says of the time since the last look, and whether that can be marked as seen. */
function shown() {
  const [region] = summary().elements();
  const [mark] = button("Mark as seen").elements();
  const words: Array<string> = [];
  if (region !== undefined) {
    const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (mark?.contains(walker.currentNode) !== true) {
        words.push(walker.currentNode.textContent ?? "");
      }
    }
  }
  return {
    summary: region === undefined ? null : plain(words.join(" ")),
    firstVisit:
      main()
        .getByText("Select Mark as seen, and next time the board says what changed since then.")
        .elements().length > 0,
    mark:
      mark === undefined ? null : mark.matches(":disabled, [aria-disabled=true]") ? "off" : "on",
  };
}
/** Playwright would wait until the button is on. */
function markWhileOff() {
  const mark = button("Mark as seen").element();
  if (!(mark instanceof HTMLElement)) throw new Error("Mark as seen is not a button");
  expect(shown().mark).toBe("off");
  mark.click();
}
const NOTHING = { summary: null, firstVisit: false, mark: null };
const FIRST_VISIT = { summary: null, firstVisit: true, mark: "on" };
const says = (text: string, mark: "on" | "off" | null = "on") => ({
  summary: plain(text),
  firstVisit: false,
  mark,
});
const shows = (expected: ReturnType<typeof says> | typeof NOTHING | typeof FIRST_VISIT) =>
  eventually(() => expect(shown()).toEqual(expected));

const listed = () =>
  page
    .getByRole("menuitem")
    .elements()
    .map(({ textContent }) => textContent);

const CSV = "Add CSV export";
const SPEED = "Speed up search";
const NOTES = "Write release notes";
const CONFIG = "Rename the config file";
const PUBLISH = "Publish the package";
const DOCS = "Write the docs";
const LOGO = "Draw a logo";

it("says what changed until it is marked as seen, also after a task or the app was closed", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("summary");
  const { id } = fixture.initiative;
  const publish = running(fixture.worker("publish", "Release worker"));
  await using stack = new AsyncDisposableStack();
  const server = stack.use(
    serveInitiative(fixture.initiative, [fixture.coordinator, publish], {
      tasks: [
        savedTask("docs", DOCS),
        savedTask("speed", SPEED, marked("done")),
        savedTask("publish", PUBLISH, workedBy(publish.id)),
        savedTask("notes", NOTES),
        savedTask("csv", CSV, marked("done")),
        savedTask("logo", LOGO),
        savedTask("config", CONFIG),
      ],
      lastSeen: seen(march(17, 18, 40), {
        config: "todo",
        csv: "in-review",
        publish: "working",
        speed: "todo",
      }),
    }),
  );
  await page.viewport(1_800, 900);
  const before = says("Since yesterday, 18:40: 2 finished, 3 new");
  const now = says("Since yesterday, 18:40: 1 needs you, 2 finished, 3 new");
  {
    await using app = await openBoard(id);
    await shows(before);
    addThread(asking(publish, null, 0));
    await shows(now);
    // Asked and answered, so nothing is left to say about it.
    addThread(publish);
    await shows(before);
    addThread(asking(publish, null, 0));
    await shows(now);
    for (const [name, titles] of [
      ["1 needs you", [PUBLISH]],
      ["2 finished", [SPEED, CSV]],
      ["3 new", [DOCS, NOTES, LOGO]],
    ] as const) {
      await count(name).click();
      await eventually(() => expect(listed()).toEqual(titles));
      await userEvent.keyboard("{Escape}");
      await eventually(() => expect(listed()).toEqual([]));
    }
    await count("2 finished").click();
    await page.getByRole("menuitem", { name: CSV, exact: true }).click();
    await eventually(() => expect(app.router.state.location.search).toEqual({ task: "csv" }));
    await expect.element(column("Task").getByRole("form", { name: CSV })).toBeVisible();
    await shows(now);
  }
  await using _app = await openBoard(id);
  await shows(now);
  expect(server.marks).toEqual([]);
  await button("Mark as seen").click();
  await shows(NOTHING);
  expect(server.marks).toEqual([
    {
      initiativeId: id,
      tasks: [
        { id: "docs", column: "todo" },
        { id: "speed", column: "done" },
        { id: "publish", column: "needs-you" },
        { id: "notes", column: "todo" },
        { id: "csv", column: "done" },
        { id: "logo", column: "todo" },
        { id: "config", column: "todo" },
      ],
    },
  ]);
});

it("counts each task once by where it is now, and removed ones without a list", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("words");
  const failed = fixture.worker("failed", "Release worker", { status: "failed" });
  const finished = fixture.worker("finished", "Search worker");
  const works = running(fixture.worker("works", "Export worker"));
  await using opened = await serveAndOpen(fixture, {
    tasks: [
      savedTask("logo", LOGO, marked("canceled")),
      savedTask("notes", NOTES),
      savedTask("docs", DOCS),
      savedTask("csv", CSV, workedBy(works.id)),
      savedTask("speed", SPEED, workedBy(finished.id, { pullRequests: [pullRequest(12, "open")] })),
      savedTask("config", CONFIG, marked("done")),
      savedTask("dates", "Fix the dates", marked("done")),
      savedTask("publish", PUBLISH, workedBy(failed.id)),
    ],
    threads: [failed, finished, works],
    lastSeen: seen(march(12, 18, 40), {
      logo: "todo",
      notes: "needs-you",
      csv: "todo",
      speed: "working",
      config: "in-review",
      publish: "working",
      gone: "todo",
      "also-gone": "done",
    }),
  });
  // The dates are finished, but were not on the list.
  const counts = [
    "1 needs you",
    "2 finished",
    "1 in review",
    "1 started",
    "1 back to do",
    "1 canceled",
    "1 new",
  ];
  await shows(says(`Since Mar 12, 2026, 18:40: ${counts.join(", ")}, 2 removed`));
  expect(
    counts.filter((name) => count(name).elements().length === 1),
    "a count without a list",
  ).toEqual(counts);
  expect(
    summary()
      .getByRole("button", { name: /removed/ })
      .elements(),
  ).toEqual([]);
  await count("1 canceled").click();
  await eventually(() => expect(listed()).toEqual([LOGO]));
  expect(opened.server.marks).toEqual([]);
});

it("the first visit only explains Mark as seen, which then saves every task", async () => {
  using _clock = clockAt(march(18, 14, 5));
  const fixture = fakeInitiative("first");
  // More than a column shows.
  const tasks = Array.from({ length: 60 }, (_, index) =>
    savedTask(`task-${index}`, `Task ${index}`, index === 58 ? marked("done") : {}),
  );
  await using opened = await serveAndOpen(fixture, { tasks, lastSeen: null });
  const { server } = opened;
  await shows(FIRST_VISIT);
  expect(server.marks).toEqual([]);
  await button("Mark as seen").click();
  await shows(NOTHING);
  expect(server.marks).toEqual([
    {
      initiativeId: fixture.initiative.id,
      tasks: tasks.map(({ id }, index) => ({ id, column: index === 58 ? "done" : "todo" })),
    },
  ]);
  server.setTasks([...tasks, savedTask("notes", NOTES)]);
  await shows(says("Since 14:05: 1 new"));
});

it("follows the mark of another device, and offers its own only to who may change the board", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("devices");
  const { initiative } = fixture;
  const changed = seen(march(17, 18, 40), { csv: "todo" });
  const same = seen(march(17, 18, 40), { csv: "done" });
  await using opened = await serveAndOpen(fixture, {
    tasks: [savedTask("csv", CSV, marked("done"))],
    lastSeen: changed,
  });
  const { server } = opened;
  const text = "Since yesterday, 18:40: 1 finished";
  const follows = async (status: typeof initiative.status, mayChange: boolean) => {
    server.setInitiatives([{ ...initiative, status }]);
    // Each that shows nothing comes after one that does.
    for (const [record, expected] of [
      [changed, says(text, mayChange ? "on" : null)],
      [null, mayChange ? FIRST_VISIT : NOTHING],
      [changed, says(text, mayChange ? "on" : null)],
      [same, NOTHING],
    ] as const) {
      server.setLastSeen(record);
      await eventually(() =>
        expect({ status, mayChange, ...shown() }).toEqual({ status, mayChange, ...expected }),
      );
    }
  };
  await follows("active", true);
  await follows("paused", true);
  await follows("archived", false);
  await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
  await follows("active", false);
});

it("a server too old to keep it gets no request, and its board says nothing of it", async () => {
  const fixture = fakeInitiative("no-summary");
  await using opened = await serveAndOpen(fixture, { tasks: [savedTask("csv", CSV)] });
  await showsTask("To do", CSV);
  // Sent later, so once it shows, a request would have been made too.
  addThread(asking(fixture.worker("asks", "Release worker"), null, 0));
  await expect.element(button("1 needs you")).toBeVisible();
  expect(shown()).toEqual(NOTHING);
  expect(opened.server.lastSeenReads()).toBe(0);
});

it("says nothing until the last look was read, and why when that fails", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("unread");
  const reason = "Could not read what you last saw.";
  const refused = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const refusedLater = Deferred.makeUnsafe<never, InitiativeTaskError>();
  let read = (_live: Stream.Stream<unknown>): Stream.Stream<unknown, Error> =>
    Stream.fromEffect(Deferred.await(refused));
  await using opened = await serveAndOpen(fixture, {
    tasks: [savedTask("csv", CSV, marked("done"))],
    lastSeen: seen(march(17, 18, 40), { csv: "todo" }),
    readLastSeen: (live) => read(live),
  });
  const problem = main().getByText(reason);
  await showsTask("Done", CSV);
  // Not taken for a first visit.
  expect(shown()).toEqual(NOTHING);
  Deferred.doneUnsafe(refused, refusedTask(reason));
  await expect.element(problem).toBeVisible();
  expect(shown()).toEqual(NOTHING);

  read = (live) => Stream.merge(live, Stream.fromEffect(Deferred.await(refusedLater)));
  await button("Try again").click();
  await eventually(() => expect(shown().summary).toBe(plain("Since yesterday, 18:40: 1 finished")));
  await expect.element(problem).not.toBeInTheDocument();
  Deferred.doneUnsafe(refusedLater, refusedTask(reason));
  await expect.element(problem).toBeVisible();
  expect(shown()).toEqual(says("Since yesterday, 18:40: 1 finished"));

  // The reply says what was saved, as the live record no longer does.
  await button("Mark as seen").click();
  await shows(NOTHING);
  await expect.element(problem).toBeVisible();
  read = (live) => live;
  await button("Try again").click();
  await expect.element(problem).not.toBeInTheDocument();
  expect(shown()).toEqual(NOTHING);
  // Another device's, whose later mark wins. The server's clock is ahead of this one.
  opened.server.setLastSeen(seen(march(18, 10, 0), { csv: "todo" }));
  await shows(says("Since 10:00: 1 finished"));
});

it("can't be marked while tasks are checked, and one that stays unknown keeps its last state", async () => {
  using _clock = clockAt(march(18, 14, 5));
  const fixture = fakeInitiative("unknown");
  const family = Deferred.makeUnsafe<never, Error>();
  using unread = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    Deferred.await(family),
  );
  // The app gets these only with the workers' threads, which have not answered yet.
  const old = fixture.worker("old", "Config worker", settled, { olderSettled: true });
  const added = fixture.worker(
    "added",
    "Docs worker",
    { settledOverride: null, settledAt: null },
    { olderSettled: true },
  );
  await using opened = await serveAndOpen(fixture, {
    tasks: [
      savedTask("config", CONFIG, workedBy(old.id)),
      savedTask("docs", DOCS, workedBy(added.id, { pullRequests: [pullRequest(12, "open")] })),
      savedTask("csv", CSV, marked("done")),
    ],
    threads: [old, added],
    lastSeen: seen(march(17, 18, 40), { config: "working", csv: "todo" }),
  });
  await expect.element(main().getByText("Checking 2 tasks…")).toBeVisible();
  await shows(says("Since yesterday, 18:40: 1 finished", "off"));
  markWhileOff();
  Deferred.doneUnsafe(family, refusedTask("The workers could not be read."));
  await expect.element(main().getByText("Status unknown")).toBeVisible();
  await shows(says("Since yesterday, 18:40: 1 finished"));
  await button("Mark as seen").click();
  await shows(NOTHING);
  expect(opened.server.marks).toEqual([
    {
      initiativeId: fixture.initiative.id,
      tasks: [
        { id: "config", column: null },
        { id: "docs", column: null },
        { id: "csv", column: "done" },
      ],
    },
  ]);
  unread[Symbol.dispose]();
  await button("Try again").first().click();
  // The docs had no state to keep, so they count as a task that was not on the list.
  await shows(says("Since 14:05: 1 finished, 1 in review"));
});

it("a mark that fails changes nothing, and what arrives during one still shows afterwards", async () => {
  using _clock = clockAt(march(18, 14, 5));
  const fixture = fakeInitiative("marking");
  const reason = "Could not save what you last saw.";
  const held = Deferred.makeUnsafe<void>();
  await using opened = await serveAndOpen(fixture, {
    tasks: [savedTask("csv", CSV, marked("done")), savedTask("speed", SPEED)],
    lastSeen: seen(march(17, 18, 40), { csv: "todo", speed: "todo" }),
    replyToMark: (save, index) =>
      index === 0
        ? refusedTask(reason)
        : index === 1
          ? Effect.andThen(Deferred.await(held), save)
          : Effect.andThen(save, Effect.interrupt),
  });
  const { server } = opened;
  const mark = button("Mark as seen");
  const before = "Since yesterday, 18:40: 1 finished";
  await shows(says(before));
  /** Pop-ups stay, and would cover the button. */
  const saysAndDismisses = async (text: string) => {
    const popUp = page.getByRole("dialog").filter({ hasText: text });
    await expect.element(popUp).toBeVisible();
    await popUp.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(popUp).not.toBeInTheDocument();
  };
  await mark.click();
  await expect
    .element(page.getByRole("dialog").filter({ hasText: "Could not mark the board as seen" }))
    .toBeVisible();
  await saysAndDismisses(reason);
  await shows(says(before));

  await mark.click();
  await eventually(() => expect(server.marks).toHaveLength(2));
  await shows(says(before, "off"));
  markWhileOff();
  server.setTasks([
    savedTask("csv", CSV, marked("done")),
    savedTask("speed", SPEED, marked("done")),
  ]);
  await shows(says("Since yesterday, 18:40: 2 finished", "off"));
  Deferred.doneUnsafe(held, Effect.void);
  await shows(says("Since 14:05: 1 finished"));
  expect(server.marks).toHaveLength(2);
  await count("1 finished").click();
  await eventually(() => expect(listed()).toEqual([SPEED]));
  await userEvent.keyboard("{Escape}");
  await eventually(() => expect(listed()).toEqual([]));

  await mark.click();
  await saysAndDismisses(
    "The connection was lost before T3 Code knew whether the board was marked as seen. After reconnecting, check it.",
  );
  // It was saved, only the reply was lost.
  await shows(NOTHING);
});

it("a look earlier today becomes yesterday's at midnight", async () => {
  using _clock = clockAt(march(17, 23, 59, 59));
  await using _opened = await serveAndOpen(fakeInitiative("midnight"), {
    tasks: [savedTask("csv", CSV, marked("done"))],
    lastSeen: seen(march(17, 18, 40), { csv: "todo" }),
  });
  await shows(says("Since 18:40: 1 finished"));
  vi.setSystemTime(march(18, 0, 0, 1));
  await shows(says("Since yesterday, 18:40: 1 finished"));
});

it("goes by what became of a held card, not by the column that holds it", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("held-summary");
  const unloaded = fixture.worker("unloaded", "Export worker", {}, { olderSettled: true });
  const others = [savedTask("speed", SPEED), savedTask("config", CONFIG, marked("done"))];
  await using opened = await serveAndOpen(fixture, {
    tasks: [savedTask("csv", CSV), ...others],
    lastSeen: seen(march(17, 18, 40), { csv: "todo", speed: "todo", config: "todo" }),
    threads: [unloaded],
    familyRead: Effect.never,
  });
  await shows(says("Since yesterday, 18:40: 1 finished"));
  await button(`Reorder ${CSV}`).click();
  await userEvent.keyboard(" ");
  await expect
    .element(page.getByText(`${CSV} is back in its place.`, { exact: true }))
    .toBeInTheDocument();
  opened.server.setTasks([savedTask("csv", CSV, workedBy(unloaded.id)), ...others]);
  await shows(says("Since yesterday, 18:40: 1 finished", "off"));
  await showsTask("To do", CSV);
  opened.server.setTasks([savedTask("csv", CSV, marked("done")), ...others]);
  await shows(says("Since yesterday, 18:40: 2 finished"));
  await showsTask("To do", CSV);
  await userEvent.keyboard("{Escape}");
  await showsTask("Done", CSV);
  expect(shown()).toEqual(says("Since yesterday, 18:40: 2 finished"));
});

it("a click on what the summary just moved is ignored, but not when only a count changed", async () => {
  using _clock = clockAt(march(18, 9, 0));
  const fixture = fakeInitiative("moved");
  const publish = asking(fixture.worker("publish", "Release worker"), null, 0);
  const tasks = [
    savedTask("publish", PUBLISH, workedBy(publish.id)),
    savedTask("csv", CSV, marked("done")),
  ];
  await using opened = await serveAndOpen(fixture, {
    tasks,
    threads: [publish],
    lastSeen: seen(march(17, 18, 40), { publish: "needs-you", csv: "done" }),
  });
  const approve = column("Needs you").getByRole("button", { name: "Approve", exact: true });
  // Playwright waits until what loading moved takes clicks.
  await approve.hover();
  const clickOnce = (expected: ReturnType<typeof says>) =>
    eventually(() => {
      const element = approve.element();
      if (!(element instanceof HTMLElement)) throw new Error("Approve is not a button");
      expect(shown()).toEqual(expected);
      element.click();
    });
  opened.server.setLastSeen(seen(march(17, 18, 40), { publish: "needs-you", csv: "todo" }));
  await clickOnce(says("Since yesterday, 18:40: 1 finished"));
  await approve.hover();
  expect(sentAnswers()).toEqual([]);
  opened.server.setTasks([...tasks, savedTask("notes", NOTES)]);
  await clickOnce(says("Since yesterday, 18:40: 1 finished, 1 new"));
  await eventually(() => expect(sentAnswers()).toMatchObject([{ decision: "accept" }]));
});
