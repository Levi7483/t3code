import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import { groupInitiativeWorkers } from "./initiativeOverview.ts";
import {
  applyInitiativeTaskMoves,
  editTaskField,
  initiativeTaskDrop,
  initiativeTaskRows,
  createCorrection,
  readTaskField,
  savedTaskField,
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
  /**
   * The stage, `finished` for that section, what made it done, and `answer` when that is offered.
   * The saved order mixes open and finished tasks, and `?` is a worker not known yet.
   */
  const cases: ReadonlyArray<readonly [string, Partial<InitiativeTask>, string]> = [
    ["no worker", {}, "todo"],
    ["marked done", resolved("done"), "done finished"],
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
    ["failed", loaded("e", { status: "failed" }), "needs-you"],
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
    ["deleted", deleted({}), "todo"],
    ["deleted, settled", deleted(kept), "done finished settled"],
    ["deleted, merged", deleted(merged), "done finished merged"],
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
    const shown = rows.map(({ task, stage, finished, doneBy, canAnswer }) => [
      task.id,
      [stage, finished ? "finished" : null, doneBy, canAnswer ? "answer" : null]
        .filter((word) => word !== null)
        .join(" "),
    ]);
    expect(shown).toEqual(
      cases.map(([name, , expected]) => [name, expected === "?" ? unknown : expected]),
    );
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
  const edited = editTaskField(undefined, "Old", "Mine");
  const saved = savedTaskField(edited, "Old");
  const savedOver = savedTaskField(edited, "Theirs");
  const editedOn = editTaskField(edited, "Theirs", "Mine too");
  const editedBack = editTaskField(edited, "Old", "Old");
  const editedAgain = editTaskField(saved, "Old", "Mine again");
  const undone = editTaskField(saved, "Old", "Old");

  it.each([
    ["edited", edited, "Old", "Mine", "dirty"],
    ["changed elsewhere", edited, "Theirs", "Mine", "dirty changed"],
    ["changed elsewhere, then edited on", editedOn, "Theirs", "Mine too", "dirty changed"],
    ["changed elsewhere to the same text", edited, "Mine", "Mine", "finished"],
    ["typed back to what it was", editedBack, "Old", "Old", "finished"],
    ["saved, before the list shows it", saved, "Old", "Mine", ""],
    ["saved, once the list shows it", saved, "Mine", "Mine", "finished"],
    ["saved, then changed elsewhere", saved, "Theirs", "Theirs", "finished"],
    ["saved over a change, before the list shows it", savedOver, "Theirs", "Mine", ""],
    ["edited again, before the list shows the save", editedAgain, "Old", "Mine again", "dirty"],
    ["edited again, once the list shows the save", editedAgain, "Mine", "Mine again", "dirty"],
    ["undone after a save, before the list shows the save", undone, "Old", "Old", "dirty"],
    ["undone after a save, once the list shows the save", undone, "Mine", "Old", "dirty"],
  ] as const)("%s", (_name, draft, current, text, state) => {
    expect(readTaskField(draft, current)).toEqual({
      text,
      dirty: state.includes("dirty"),
      changed: state.includes("changed"),
      finished: state === "finished",
    });
  });
});

describe("a create sent again corrects only the text that some attempt sent differently", () => {
  const now = { title: "Export", description: "As CSV" };
  // Any attempt may be the one that was saved, so an earlier one counts as much as the last.
  const attempts = {
    "the same": ["now", "now"],
    "different in the last": ["now", "old"],
    "different only earlier": ["old", "now"],
  } as const;
  const names = Object.keys(attempts) as ReadonlyArray<keyof typeof attempts>;
  const rows = names.flatMap((title) => names.map((description) => [title, description] as const));

  it.each(rows)("title %s, description %s", (title, description) => {
    const sent = [0, 1].map((index) => ({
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
