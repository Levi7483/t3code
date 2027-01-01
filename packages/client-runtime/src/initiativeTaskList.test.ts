import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import { groupInitiativeWorkers } from "./initiativeOverview.ts";
import {
  applyInitiativeTaskMoves,
  editTaskField,
  initiativeTaskDrop,
  initiativeTaskRows,
  isAnswered,
  createCorrection,
  readTaskField,
  unlandedInitiativeTaskMoves,
} from "./initiativeTaskList.ts";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const at = "2026-06-20T00:00:00.000Z";
const taskId = (id: string) => InitiativeTaskId.make(id);
type Worker = NonNullable<InitiativeTask["worker"]>;

const task = (id: string, fields: Partial<InitiativeTask> = {}): InitiativeTask => ({
  id: taskId(id),
  title: `Task ${id}`,
  worker: null,
  issue: null,
  resolution: null,
  createdAt: at,
  updatedAt: at,
  ...fields,
});
const resolved = (outcome: "done" | "canceled") => ({ resolution: { outcome, at } });
const closedInLinear = (outcome: "done" | "canceled") => ({
  linear: { state: { name: "Closed", type: "completed" }, mark: null, outcome },
});

const pullRequest = (number: number): ThreadLinkedPullRequest => ({
  projectId: ProjectId.make("project"),
  repository: "acme/todo-cli",
  number,
  url: `https://github.com/acme/todo-cli/pull/${number}`,
});
const states = (...all: ReadonlyArray<PullRequestState | null>) =>
  all.map((state, index) => ({ ...pullRequest(index + 1), state }));
const workedBy = (id: string, worker: Partial<Worker> = {}) => ({
  worker: {
    threadId: ThreadId.make(id),
    gone: null,
    resolved: false,
    unfinished: false,
    pullRequests: [],
    ...worker,
  },
});

/** The worker's loaded thread. */
const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  state?: PullRequestState,
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  latestRunId: RunId.make(`run-${id}`),
  status: "completed",
  pullRequests:
    state === undefined
      ? []
      : [
          {
            ...pullRequest(1),
            host: "github.com",
            source: "agent",
            linkedAt: at,
            snapshot: {
              state,
              title: "Change",
              headBranch: "change",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: at,
            },
            stack: null,
          },
        ],
  ...overrides,
});
const asks = (kind: "command" | "user_input") => ({
  status: "waiting" as const,
  pendingRuntimeRequest: { id: RuntimeRequestId.make("request"), kind, createdAt: v2Now },
});
const running = { status: "running" } as const;
const settled = { settledOverride: "settled", settledAt: v2Now } as const;
const reopened = { settledOverride: "active", settledAt: null } as const;

describe("initiativeTaskRows", () => {
  const shells: Array<OrchestrationV2ThreadShell> = [];
  const loaded = (
    id: string,
    overrides?: Partial<OrchestrationV2ThreadShell>,
    state?: PullRequestState,
    worker?: Partial<Worker>,
  ) => {
    shells.push(shell(id, overrides, state));
    return workedBy(id, worker);
  };
  const archived = (worker: Partial<Worker>) => workedBy("gone", { gone: "archived", ...worker });
  const deleted = (worker: Partial<Worker>) => workedBy("gone", { gone: "deleted", ...worker });
  const away = workedBy("away");
  const stopped = { status: "interrupted" } as const;
  const merged = { pullRequests: states("merged") };
  const unmerged = { pullRequests: states("open") };
  const kept = { resolved: true };
  const broke = { unfinished: true, lastTurnFailed: true } as const;
  // As a server with plan approval sends it, where a closed issue also finishes a deleted worker's task.
  const planned = {
    plan: {
      approval: "none",
      fingerprint: "1",
      waitsFor: [],
      expectedFiles: [],
      modelSelection: null,
      queued: false,
      starting: false,
    },
  } as const;
  /**
   * The stage, `finished` for that section, what made it done, and `answer` when that is offered, and
   * the run whose setup can be tried again, and `held` when a failure holds back what waits for it.
   * The saved order mixes open and finished tasks, and `?` is a worker not known yet.
   */
  const cases: ReadonlyArray<readonly [string, Partial<InitiativeTask>, string]> = [
    ["no worker", {}, "todo"],
    ["marked done", resolved("done"), "done finished"],
    ["completed in Linear", closedInLinear("done"), "done finished"],
    ["canceled in Linear", closedInLinear("canceled"), "canceled finished"],
    ["running", loaded("run", running), "working"],
    ["not loaded", away, "?"],
    ["not loaded, settled", workedBy("away", kept), "?"],
    ["marked done, not loaded", { ...away, ...resolved("done") }, "done finished"],
    [
      "marked done, asks",
      { ...loaded("a", asks("command")), ...resolved("done") },
      "done finished",
    ],
    [
      "canceled, settled",
      { ...loaded("b", settled), ...resolved("canceled") },
      "canceled finished",
    ],
    ["approval", loaded("c", asks("command")), "needs-you answer"],
    ["question", loaded("d", asks("user_input")), "needs-you answer"],
    ["a thread below it asks", loaded("parent", running), "needs-you answer"],
    ["failed", loaded("e", { status: "failed" }), "needs-you held"],
    [
      "failed, settled",
      loaded("n", { ...settled, status: "failed" }),
      "done finished settled held",
    ],
    [
      "failed behind a removed message, settled",
      loaded("o", { ...settled, status: "cancelled", lastTurnFailed: true }),
      "done finished settled held",
    ],
    [
      "failed, settled, marked done",
      { ...loaded("p", { ...settled, status: "failed" }), ...resolved("done") },
      "done finished",
    ],
    [
      "failed before it had a workspace",
      loaded("setup", {
        status: "failed",
        latestRunId: RunId.make("run-setup"),
        lastErrorCode: "workspace_preparation_failed",
      }),
      "needs-you run-setup held",
    ],
    ["stopped", loaded("f", stopped, undefined, { unfinished: true }), "needs-you"],
    ["one open", loaded("g", {}, "open"), "in-review"],
    ["no pull request", loaded("h"), "in-review"],
    ["settled", loaded("i", settled), "done finished settled"],
    ["merged", loaded("j", {}, "merged"), "done finished merged"],
    ["settled and merged", loaded("k", settled, "merged"), "done finished settled"],
    // The thread is newer than what the task says of it.
    ["settled before", loaded("l", {}, "merged", kept), "done finished merged"],
    ["merged, then reopened", loaded("m", reopened, "merged"), "in-review"],
    ["archived", archived(unmerged), "in-review"],
    ["archived, settled", archived({ ...kept, ...unmerged }), "done finished settled"],
    ["archived, merged", archived(merged), "done finished merged"],
    ["archived, settled and merged", archived({ ...kept, ...merged }), "done finished settled"],
    ["archived, settled, failed", archived({ ...kept, ...broke }), "done finished settled held"],
    [
      "archived, settled, failed, merged",
      archived({ ...kept, ...broke, ...merged }),
      "done finished settled",
    ],
    [
      "archived, settled, failed, marked done",
      { ...archived({ ...kept, ...broke }), ...resolved("done") },
      "done finished",
    ],
    ["deleted, settled, failed", deleted({ ...kept, ...broke }), "todo held"],
    [
      "deleted, settled, failed, one open",
      deleted({ ...kept, ...broke, ...unmerged }),
      "in-review held",
    ],
    [
      "deleted, settled, failed, completed in Linear",
      { ...planned, ...deleted({ ...kept, ...broke }), ...closedInLinear("done") },
      "done finished held",
    ],
    [
      "deleted, settled, failed, canceled in Linear",
      { ...planned, ...deleted({ ...kept, ...broke }), ...closedInLinear("canceled") },
      "canceled finished",
    ],
    [
      "deleted, failed, marked done, completed in Linear",
      { ...planned, ...deleted(broke), ...closedInLinear("done"), ...resolved("done") },
      "done finished",
    ],
    [
      "deleted, settled, failed, merged",
      deleted({ ...kept, ...broke, ...merged }),
      "done finished merged",
    ],
    ["deleted", deleted({}), "todo"],
    ["deleted, settled", deleted(kept), "done finished settled"],
    ["deleted, merged", deleted(merged), "done finished merged"],
    [
      "deleted, completed in Linear",
      { ...planned, ...deleted(unmerged), ...closedInLinear("done") },
      "done finished",
    ],
    [
      "deleted, canceled in Linear",
      { ...planned, ...deleted({}), ...closedInLinear("canceled") },
      "canceled finished",
    ],
    [
      "deleted, merged, completed in Linear",
      { ...planned, ...deleted(merged), ...closedInLinear("done") },
      "done finished merged",
    ],
  ];
  const workers = new Map(
    groupInitiativeWorkers(shells, new Map([[ThreadId.make("parent"), "approval"]])).flatMap(
      (group) => group.workers.map((worker) => [worker.shell.id, worker] as const),
    ),
  );

  it.each([
    { workersPending: true, unknown: "loading" },
    { workersPending: false, unknown: "unknown" },
  ])("a worker that is not loaded is $unknown, never a guess", ({ workersPending, unknown }) => {
    const rows = initiativeTaskRows({
      tasks: cases.map(([name, fields]) => task(name, fields)),
      workers,
      workersPending,
      readPullRequestState: () => null,
    });
    const shown = rows.map((row) => [
      row.task.id,
      [
        row.stage,
        row.finished ? "finished" : null,
        row.doneBy,
        row.canAnswer ? "answer" : null,
        row.failedSetup?.runId ?? null,
        row.heldByFailure ? "held" : null,
      ]
        .filter((word) => word !== null)
        .join(" "),
    ]);
    expect(shown).toEqual(
      cases.map(([name, , expected]) => [name, expected === "?" ? unknown : expected]),
    );
  });

  it("a failed setup says how many messages wait for it", () => {
    const failed = {
      status: "failed",
      lastError: "No space.",
      lastErrorCode: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
    } as const;
    const broken = ["with", "without"].map((id) => shell(id, failed));
    const groups = groupInitiativeWorkers(broken, new Map());
    const rows = initiativeTaskRows({
      tasks: [
        task("with", workedBy("with", { state: "setup-failed", heldMessages: 2 })),
        task("without", workedBy("without", { state: "setup-failed" })),
      ],
      workers: new Map(
        groups.flatMap(({ workers }) => workers.map((worker) => [worker.shell.id, worker])),
      ),
      workersPending: false,
      readPullRequestState: () => null,
    });
    expect(rows.map(({ failedSetup }) => failedSetup)).toEqual([
      { runId: "run-with", reason: "No space.", heldMessages: 2 },
      { runId: "run-without", reason: "No space." },
    ]);
  });

  it("a changed answer whose worker was settled can still be marked done", () => {
    const plan = (reworks: boolean) => ({ run: { runId: null, reworks } }) as never;
    const rows = initiativeTaskRows({
      tasks: [
        task("rework", { ...archived(kept), plan: plan(true) }),
        task("marked", { ...archived(kept), plan: plan(true), ...resolved("done") }),
        task("ordinary", { ...archived(kept), plan: plan(false) }),
      ],
      workers: new Map(),
      workersPending: false,
      readPullRequestState: () => null,
    });
    expect(rows.map(({ finished, needsMarkDone }) => [finished, needsMarkDone])).toEqual([
      [true, true],
      [true, false],
      [true, false],
    ]);
  });

  it("looks up only what an archived or deleted worker left unmerged and undecided", () => {
    const asked: Array<ThreadLinkedPullRequest> = [];
    const open = (number: number) => ({
      pullRequests: [{ ...pullRequest(number), state: "open" as const }],
    });
    const rows = initiativeTaskRows({
      tasks: [
        task("archived", archived({ pullRequests: states("merged", "open", null) })),
        task("deleted", deleted(open(9))),
        task("settled", archived({ ...kept, ...open(7) })),
        task("done", { ...deleted(open(8)), ...resolved("done") }),
      ],
      workers: new Map(),
      workersPending: false,
      readPullRequestState: (reference) => {
        asked.push(reference);
        return reference.number === 9 ? "closed" : "merged";
      },
    });
    expect(rows.map(({ stage, doneBy }) => [stage, doneBy])).toEqual([
      ["done", "merged"],
      ["todo", null],
      ["done", "settled"],
      ["done", null],
    ]);
    // The lookup is shared by every field it is given, so the saved state must not be one of them.
    expect([...new Map(asked.map((reference) => [reference.number, reference])).values()]).toEqual(
      [2, 3, 9].map(pullRequest),
    );
  });
});

describe("moving a task", () => {
  const list = (ids: string) => [...ids].map((id) => task(id));
  const order = (tasks: ReadonlyArray<InitiativeTask>) => tasks.map(({ id }) => id).join("");
  const move = (id: string, after: string | null, savedAt: string | null = null) => ({
    id: taskId(id),
    after: after === null ? null : taskId(after),
    savedAt,
  });

  it.each([
    { name: "to the top", moves: [move("C", null)], shown: "CABD" },
    { name: "down", moves: [move("A", "C")], shown: "BCAD" },
    { name: "two, in the order made", moves: [move("C", null), move("A", "C")], shown: "CABD" },
    { name: "the same two, swapped", moves: [move("A", "C"), move("C", null)], shown: "CBAD" },
    {
      name: "past a task and an anchor that are gone",
      moves: [move("X", "A"), move("A", "Y"), move("D", "A")],
      shown: "ADBC",
    },
  ])("shows a move at once: $name", ({ moves, shown }) => {
    expect(order(applyInitiativeTaskMoves(list("ABCD"), moves))).toBe(shown);
  });

  it("keeps a move until the list shows what the reply said", () => {
    const [early, reply, late] = ["01", "02", "03"].map((day) => `2026-06-${day}T00:00:00.000Z`);
    const tasks = [
      task("A", { updatedAt: early! }),
      task("B", { updatedAt: reply! }),
      task("C", { updatedAt: late! }),
    ];
    const moves = (["A", "B", "C"] as const).flatMap((id) => [
      move(id, null, null),
      move(id, null, reply!),
    ]);
    expect(unlandedInitiativeTaskMoves(tasks, moves)).toEqual([
      move("A", null, null),
      move("A", null, reply!),
      move("B", null, null),
      move("C", null, null),
    ]);
  });

  it("an accepted approval lands only with a list read after the reply, whatever else changed", () => {
    const approve = (accepted: { readonly read: number | undefined } | null) => ({
      ...move("A", null),
      approval: { accepted },
    });
    const before = [task("A"), task("B")];
    const plan = {
      approval: "approved",
      fingerprint: "another",
      waitsFor: [],
      expectedFiles: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      queued: true,
      starting: false,
    } as const;
    const after = [task("A", { plan, updatedAt: "2026-06-21T00:00:00.000Z" }), task("B")];
    const lands = (accepted: Parameters<typeof approve>[0], read: number | undefined) =>
      [before, after].map(
        (tasks) => unlandedInitiativeTaskMoves(tasks, [approve(accepted)], read).length === 0,
      );
    expect({
      unsent: lands(null, 5),
      sameRead: lands({ read: 4 }, 4),
      newerRead: lands({ read: 4 }, 5),
      firstRead: lands({ read: undefined }, 5),
      noRead: lands({ read: undefined }, undefined),
    }).toEqual({
      unsent: [false, false],
      sameRead: [false, false],
      newerRead: [true, true],
      firstRead: [true, true],
      noRead: [false, false],
    });
    expect(
      [move("A", null), move("A", null, at), approve(null), approve({ read: 4 })].map(isAnswered),
    ).toEqual([false, true, false, true]);
  });

  it("an approval without a place leaves the task where it is", () => {
    const kept = { ...move("C", null), after: undefined, approval: { accepted: null } };
    expect(order(applyInitiativeTaskMoves(list("ABCD"), [move("D", null), kept]))).toBe("DABC");
  });

  it.each([
    ["to the top", "ABC", "ABC", "C", "A", { after: null }],
    ["up one", "ABC", "ABC", "C", "B", { after: "A" }],
    ["down one", "ABC", "ABC", "A", "B", { after: "B" }],
    ["to the end", "ABC", "ABC", "A", "C", { after: "C" }],
    ["where it is", "ABC", "ABC", "B", "B", null],
    ["that was finished meanwhile", "ABC", "AB", "C", "A", null],
    ["behind one finished meanwhile", "ABCD", "ACD", "D", "C", { after: "A" }],
    ["behind only finished ones", "BCA", "CA", "A", "C", { after: null }],
    ["where someone else just moved it", "ABC", "CAB", "C", "A", null],
    ["where it was picked up, though someone else moved it", "ABC", "CAB", "C", "C", null],
    ["behind one that moved away", "ABCD", "BACD", "D", "C", null],
    ["to the end, where another is now", "ABC", "ACB", "A", "C", null],
    ["where only a new task came between", "ABC", "ANBC", "C", "B", { after: "A" }],
    ["while another moved elsewhere", "ABCD", "DABC", "C", "B", { after: "A" }],
  ])("drops a task %s", (_name, shown, open, id, over, drop) => {
    const result = initiativeTaskDrop({
      shownIds: [...shown].map(taskId),
      openIds: [...open].map(taskId),
      id: taskId(id),
      overId: taskId(over),
    });
    expect(result).toEqual(drop);
  });
});

describe("a field being edited", () => {
  // "Old" is there at 0, "Mine" is saved at 2, and others change the task at 1 or 3.
  const time = (second: number) => `2026-06-20T00:00:0${second}.000Z`;
  const server = (text: string, second: number) => ({ text, updatedAt: time(second) });
  const old = server("Old", 0);
  const theirs = server("Theirs", 1);
  const edited = editTaskField(undefined, old, "Mine");
  const editedOn = editTaskField(edited, theirs, "Mine too");
  const editedBack = editTaskField(edited, old, "Old");
  const editedAnew = editTaskField(editedBack, theirs, "Mine");
  const saved = { saved: server("Mine", 2) };
  const editedAgain = editTaskField(saved, old, "Mine again");
  const editedLater = editTaskField(saved, server("Theirs", 3), "Mine again");
  const undone = editTaskField(saved, old, "Old");
  const undoneAgain = editTaskField(editedAgain, old, "Mine");

  it.each([
    ["not edited", undefined, theirs, "Theirs", ""],
    ["edited", edited, old, "Mine", "dirty"],
    ["changed elsewhere", edited, theirs, "Mine", "dirty changed"],
    ["changed elsewhere, then edited on", editedOn, theirs, "Mine too", "dirty changed"],
    ["changed elsewhere to the same text", edited, server("Mine", 1), "Mine", ""],
    ["changed elsewhere and back", edited, server("Old", 2), "Mine", "dirty"],
    ["typed back to what it was", editedBack, old, "Old", ""],
    ["typed back, and changed elsewhere", editedBack, theirs, "Theirs", ""],
    ["typed back, changed elsewhere, then edited", editedAnew, theirs, "Mine", "dirty"],
    ["saved, before the list shows it", saved, old, "Mine", ""],
    ["saved over a change, before the list shows it", saved, theirs, "Mine", ""],
    ["saved, and only its text is there yet", saved, server("Mine", 0), "Mine", ""],
    ["saved, and only its time is there yet", saved, server("Old", 2), "Mine", ""],
    ["saved, once the list shows it", saved, server("Mine", 2), "Mine", ""],
    ["saved, then the task changed otherwise", saved, server("Mine", 3), "Mine", ""],
    ["saved, then changed elsewhere", saved, server("Theirs", 3), "Theirs", ""],
    ["saved, then changed back elsewhere", saved, server("Old", 3), "Old", ""],
    ["edited again, before the list shows the save", editedAgain, old, "Mine again", "dirty"],
    ["edited again, once it does", editedAgain, server("Mine", 2), "Mine again", "dirty"],
    ["edited again, changed back", editedAgain, server("Old", 3), "Mine again", "dirty changed"],
    ["edited after a later change", editedLater, server("Theirs", 3), "Mine again", "dirty"],
    ["edited again and typed back to the save", undoneAgain, old, "Mine", ""],
    ["undone after a save, before the list shows the save", undone, old, "Old", "dirty"],
    ["undone after a save, once the list shows it", undone, server("Mine", 2), "Old", "dirty"],
    ["undone after a save, also elsewhere", undone, server("Old", 3), "Old", ""],
  ] as const)("%s", (_name, edit, current, text, state) => {
    expect(readTaskField(edit, current)).toEqual({
      text,
      dirty: state.includes("dirty"),
      changed: state.includes("changed"),
    });
  });
});

describe("a create sent again corrects only the text that some attempt sent differently", () => {
  const now = { title: "Export", description: "As CSV" };
  // Any attempt may be the one that was saved, so the first one counts as much as the last.
  const attempts = {
    "the same": ["now", "now", "now"],
    "different in the last": ["now", "now", "old"],
    "different only in the first": ["old", "now", "now"],
  } as const;
  const names = Object.keys(attempts) as ReadonlyArray<keyof typeof attempts>;
  const rows = names.flatMap((title) => names.map((description) => [title, description] as const));

  it.each(rows)("title %s, description %s", (title, description) => {
    const sent = [0, 1, 2].map((index) => ({
      title: attempts[title][index] === "now" ? now.title : "Import",
      description: attempts[description][index] === "now" ? now.description : "",
    }));
    const corrected = {
      ...(title === "the same" ? {} : { title: "Export" }),
      ...(description === "the same" ? {} : { description: "As CSV" }),
    };
    expect(createCorrection(sent, now)).toEqual(
      title === "the same" && description === "the same" ? null : corrected,
    );
  });

  it("the first try has nothing to correct", () => {
    expect(createCorrection([], now)).toBeNull();
  });
});
