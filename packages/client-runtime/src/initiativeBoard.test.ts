import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  initiativeBoard,
  initiativeBoardDrop,
  initiativeNeedsYou,
  keepBoardRows,
} from "./initiativeBoard.ts";
import { groupInitiativeWorkers } from "./initiativeOverview.ts";
import { type InitiativeTaskRow, initiativeTaskRows } from "./initiativeTaskList.ts";
import { type PendingSubagentRequest, presentThreadShell } from "./state/models.ts";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const taskId = (id: string) => InitiativeTaskId.make(id);
const time = (minute: number) => DateTime.add(v2Now, { minutes: minute });
const iso = (minute: number) => DateTime.formatIso(time(minute));
type Worker = NonNullable<InitiativeTask["worker"]>;

const task = (id: string, fields: Partial<InitiativeTask> = {}): InitiativeTask => ({
  id: taskId(id),
  title: `Task ${id}`,
  worker: null,
  issue: null,
  resolution: null,
  createdAt: iso(0),
  updatedAt: iso(0),
  ...fields,
});
const resolved = (outcome: "done" | "canceled") => ({ resolution: { outcome, at: iso(0) } });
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
const row = (
  id: string,
  stage: InitiativeTaskRow["stage"],
  fields: Partial<InitiativeTask> = {},
): InitiativeTaskRow => ({
  task: task(id, fields),
  stage,
  finished: stage === "done" || stage === "canceled",
  doneBy: null,
  canAnswer: false,
  workerTitle: null,
});
const ids = (rows: ReadonlyArray<InitiativeTaskRow>) => rows.map(({ task }) => task.id).join(" ");

const notStarted: Partial<InitiativeTask> = {
  plan: {
    approval: "approved",
    fingerprint: "fingerprint",
    waitsFor: [],
    expectedFiles: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    queued: true,
    starting: false,
    problem: "Codex is signed out.",
  },
};

describe("initiativeBoard", () => {
  const rows = [
    row("review-1", "in-review"),
    row("done-1", "done", resolved("done")),
    row("todo-2", "todo"),
    row("checking-1", "loading"),
    row("needs-1", "needs-you"),
    row("canceled-1", "canceled", resolved("canceled")),
    row("todo-1", "todo", workedBy("gone", { gone: "deleted" })),
    row("unknown-1", "unknown"),
    row("working-1", "working"),
    row("done-2", "done"),
    row("checking-2", "loading"),
    row("working-2", "working"),
    row("todo-3", "todo"),
    row("queued-1", "queued"),
    row("not-started", "needs-you", notStarted),
    row("not-restarted", "needs-you", { ...notStarted, ...workedBy("gone", { gone: "deleted" }) }),
  ];
  const show = (held?: ReadonlyArray<string>) => {
    const { columns, canceled, unknown, checking } = initiativeBoard(rows, held?.map(taskId));
    return {
      ...Object.fromEntries(Object.entries(columns).map(([column, shown]) => [column, ids(shown)])),
      canceled: ids(canceled),
      unknown: ids(unknown),
      checking,
    };
  };
  const board = {
    todo: "todo-2 todo-1 todo-3 queued-1 not-started not-restarted",
    working: "working-1 working-2",
    "needs-you": "needs-1",
    "in-review": "review-1",
    done: "done-1 done-2",
    canceled: "canceled-1",
    unknown: "unknown-1",
    checking: 2,
  };

  it("puts each task in one place, in the saved order, and never guesses a column", () => {
    expect(show()).toEqual(board);
  });

  it("keeps To do as it was at pick-up, also the tasks that left it or were removed", () => {
    expect(show(["todo-3", "working-1", "todo-2", "removed", "done-2", "todo-1"])).toEqual({
      ...board,
      todo: "todo-3 working-1 todo-2 done-2 todo-1 queued-1 not-started not-restarted",
      working: "working-2",
      done: "done-1",
    });
  });
});

describe("initiativeNeedsYou", () => {
  type Shell = Partial<OrchestrationV2ThreadShell>;
  const coordinatorId = ThreadId.make("coordinator");
  const thread = (id: string, minute: number, overrides: Shell = {}) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: `Thread ${id}`,
    latestRunId: RunId.make(`run-${id}`),
    status: "completed" as const,
    updatedAt: time(minute),
    ...overrides,
  });
  // The thread goes on after it asked, which must not make its wait look shorter.
  const asks = (minute: number, kind: "command" | "user_input", userOnly = false): Shell => ({
    status: "waiting",
    updatedAt: time(minute + 100),
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request-${minute}`),
      kind,
      createdAt: time(minute),
      ...(userOnly ? { userOnly } : {}),
    },
  });
  /** Waits for a step only the user can do, such as opening a sign-in link. */
  const step = (minute: number): Shell => ({
    pendingBackgroundTasks: [
      {
        kind: "command",
        taskId: "sign-in",
        awaited: true,
        needsUserAction: true,
        needsUserActionAt: iso(minute),
      },
    ],
  });
  const limited: Shell = { status: "failed", lastErrorClass: "usage_limit" };
  const stopped: Shell = { status: "interrupted" };
  const running: Shell = { status: "running" };

  const failed: Shell = { status: "failed" };
  const unfinished = (id: string) => ({
    worker: { ...workedBy(id).worker, unfinished: true },
  });
  const later = (at: number): Shell => ({ updatedAt: time(at + 100) });

  interface Case {
    readonly shell?: Shell;
    /** A thread below the worker that asks. */
    readonly below?: readonly [PendingSubagentRequest, Shell];
    /** Null for a worker without a task. */
    readonly task?: Partial<InitiativeTask> | null;
  }
  /** Each worker, the minute it began to wait, and its entry: kind, reason, and `answer` if offered. */
  const cases: ReadonlyArray<readonly [string, number, string | null, Case]> = [
    ["approval", 9, "task approval answer", { shell: asks(9, "command") }],
    ["question", 3, "task question answer", { shell: asks(3, "user_input") }],
    ["failed", 12, "task failed", { shell: failed }],
    [
      "below-a",
      1,
      "task approval answer",
      { shell: later(1), below: ["approval", asks(1, "command")] },
    ],
    [
      "below-q",
      14,
      "task question answer",
      { shell: later(14), below: ["user_input", asks(14, "user_input")] },
    ],
    ["user-only", 5, "task waits answer", { shell: asks(5, "user_input", true) }],
    ["step", 11, "task waits", { shell: step(11) }],
    ["guest", 2, "task waits", { shell: { pendingGuestMessageCount: 1 } }],
    ["limited", 8, "task limited", { shell: limited }],
    ["stopped", 6, "task unfinished", { shell: stopped, task: unfinished("stopped") }],
    ["running", 0, null, { shell: running }],
    ["finished", 0, null, {}],
    [
      "done-asks",
      13,
      "worker question answer",
      { shell: asks(13, "user_input"), task: resolved("done") },
    ],
    ["canceled-failed", 4, "worker failed", { shell: failed, task: resolved("canceled") }],
    ["alone-asks", 10, "worker approval answer", { shell: asks(10, "command"), task: null }],
    ["alone-limited", 7, "worker limited", { shell: limited, task: null }],
    ["alone-stopped", 0, null, { shell: stopped, task: null }],
  ];
  const needsYou = ({
    shells = [],
    tasks = [],
    below = new Map(),
    coordinatorAsking = [],
  }: {
    readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly tasks?: ReadonlyArray<InitiativeTask>;
    readonly below?: ReadonlyMap<ThreadId, readonly [PendingSubagentRequest, Shell]>;
    readonly coordinatorAsking?: ReadonlyArray<OrchestrationV2ThreadShell>;
  }) => {
    const present = (shell: OrchestrationV2ThreadShell) =>
      presentThreadShell(EnvironmentId.make("environment"), shell);
    const workers = groupInitiativeWorkers(
      shells,
      new Map([...below].map(([id, [request]]) => [id, request])),
      undefined,
      (id) => [present(thread(`${id}-child`, 200, below.get(id)?.[1]))],
    );
    const rows = initiativeTaskRows({
      tasks,
      workers: new Map(
        workers.flatMap((group) => group.workers.map((worker) => [worker.shell.id, worker])),
      ),
      workersPending: false,
      readPullRequestState: () => null,
    });
    return {
      rows,
      ...initiativeNeedsYou({
        rows,
        workers,
        coordinator: { id: coordinatorId, title: "Coordinator" },
        coordinatorAsking: coordinatorAsking.map(present),
      }),
    };
  };

  it("lists what waits for you once, longest wait first, with the reason and what to answer", () => {
    const { entries, rows } = needsYou({
      shells: cases.map(([id, at, , { shell }]) => thread(id, at, shell)),
      tasks: cases.flatMap(([id, , , { task: fields = {} }]) =>
        fields === null ? [] : [task(id, { ...workedBy(id), ...fields })],
      ),
      below: new Map(
        cases.flatMap(([id, , , { below }]) =>
          below ? [[ThreadId.make(id), below] as const] : [],
        ),
      ),
    });
    const expected = cases.flatMap(([id, at, shows]) => {
      if (shows === null) return [];
      const [kind, reason, answer] = shows.split(" ");
      const isTask = kind === "task";
      return {
        key: `${kind}:${id}`,
        threadId: id,
        title: isTask ? `Task ${id}` : `Thread ${id}`,
        row: isTask ? rows.find((entry) => entry.task.id === id) : null,
        reason,
        canAnswer: answer === "answer",
        since: iso(at),
      };
    });
    expect(entries).toEqual(
      expected.toSorted((left, right) => left.since.localeCompare(right.since)),
    );
  });

  it("a task whose worker is being read again stays, without a reason or an answer, but not one whose worker was deleted", () => {
    const kept = row("a", "needs-you", workedBy("a"));
    const notRestarted = row("b", "needs-you", {
      ...notStarted,
      ...workedBy("b", { gone: "deleted" }),
    });
    const { entries } = initiativeNeedsYou({
      rows: [kept, notRestarted],
      workers: [],
      coordinator: { id: coordinatorId, title: "Coordinator" },
      coordinatorAsking: [],
    });
    expect(entries).toEqual([
      {
        key: "task:a",
        threadId: "a",
        title: "Task a",
        row: kept,
        reason: null,
        canAnswer: false,
        since: expect.any(String),
      },
    ]);
  });

  it.each([
    {
      asking: "something only you can do",
      threads: [thread("coordinator", 0, asks(4, "user_input", true))],
      shows: { reason: "waits", at: 4 },
    },
    {
      asking: "a question, after its side chat did",
      threads: [
        thread("coordinator", 0, asks(4, "user_input")),
        thread("side-chat", 0, asks(2, "user_input")),
      ],
      shows: { reason: "question", at: 2 },
    },
  ])("the coordinator asking $asking", ({ threads, shows }) => {
    expect(needsYou({ coordinatorAsking: threads }).entries).toEqual([
      {
        key: "coordinator",
        threadId: "coordinator",
        title: "Coordinator",
        row: null,
        reason: shows.reason,
        canAnswer: true,
        since: iso(shows.at),
      },
    ]);
  });

  it("puts the coordinator where its wait belongs, and counts the workers without a task", () => {
    const { entries, workersWithoutTask } = needsYou({
      tasks: [
        task("late", workedBy("late")),
        task("early", workedBy("early")),
        task("old", { ...workedBy("linked"), ...resolved("done") }),
        // Its worker asks for the open task above, not once more for this one.
        task("older", { ...workedBy("late"), ...resolved("done") }),
      ],
      shells: [
        thread("late", 0, asks(8, "command")),
        thread("early", 0, asks(2, "command")),
        thread("linked", 0),
        thread("alone-running", 0, running),
        thread("alone-stopped", 0, stopped),
      ],
      coordinatorAsking: [thread("coordinator", 0, asks(5, "user_input"))],
    });
    expect(entries.map(({ key }) => key)).toEqual(["task:early", "coordinator", "task:late"]);
    expect(workersWithoutTask).toBe(2);
  });
});

describe("initiativeBoardDrop", () => {
  // D is done and W is being worked on, so To do shows A, B and C.
  it.each([
    ["to the top, behind what comes before it", "DAWBC", "ABC", "ABC", "C", "A", "D"],
    ["to the top of the whole list", "AWBC", "ABC", "ABC", "C", "A", null],
    ["up one", "DAWBC", "ABC", "ABC", "C", "B", "A"],
    ["down one, past a task in another column", "DAWBC", "ABC", "ABC", "A", "B", "B"],
    ["to the end", "DAWBC", "ABC", "ABC", "A", "C", "C"],
    ["where it is", "DAWBC", "ABC", "ABC", "A", "A", "nothing"],
    ["where someone else just moved it", "DCAWB", "CAB", "ABC", "C", "A", "nothing"],
    ["behind only a task that left To do", "DAWBC", "BC", "ABC", "C", "B", "W"],
    ["that left To do itself", "DAWBC", "AB", "ABC", "C", "A", "nothing"],
    // Others changed the list during the drag. E is one more task, and N is new.
    ["behind one that moved away", "BACE", "BACE", "ABCE", "E", "C", "nothing"],
    ["to the top, where another is now", "CAB", "CAB", "ABC", "B", "A", "nothing"],
    ["to the end, where another is now", "ACB", "ACB", "ABC", "A", "C", "nothing"],
    ["where only a new task came between", "ANBC", "ANBC", "ABC", "C", "B", "A"],
    ["in front of one that left To do", "ABCE", "ACE", "ABCE", "E", "B", "A"],
    ["while another moved elsewhere", "EABC", "EABC", "ABCE", "C", "B", "A"],
  ])("a task dropped %s", (_name, order, todo, shown, id, over, after) => {
    const drop = initiativeBoardDrop({
      order: [...order].map(taskId),
      todoIds: [...todo].map(taskId),
      shownIds: [...shown].map(taskId),
      id: taskId(id),
      overId: taskId(over),
    });
    expect(drop).toEqual(after === "nothing" ? null : { after });
  });
});

describe("keepBoardRows", () => {
  it("a change to one row leaves every other row the same object, in the new order", () => {
    const previous = [row("a", "todo"), row("b", "working"), row("c", "in-review")];
    const changed = row("b", "in-review");
    const [first, second, third] = keepBoardRows(previous, [
      row("c", "in-review"),
      row("a", "todo"),
      changed,
    ]);
    expect(first).toBe(previous[2]);
    expect(second).toBe(previous[0]);
    expect(third).toEqual(changed);
  });

  const worker = workedBy("w");
  it.each([
    ["never seen before", [], row("a", "loading", worker), "loading"],
    ["seen before", [row("a", "needs-you", worker)], row("a", "loading", worker), "needs-you"],
    ["done by its worker", [row("a", "done", worker)], row("a", "loading", worker), "done"],
    [
      "given another worker",
      [row("a", "working", worker)],
      row("a", "loading", workedBy("other")),
      "loading",
    ],
    ["given its first worker", [row("a", "todo")], row("a", "loading", worker), "loading"],
    [
      "reopened",
      [row("a", "done", { ...worker, ...resolved("done") })],
      row("a", "loading", worker),
      "loading",
    ],
    [
      "whose worker could not be read",
      [row("a", "working", worker)],
      row("a", "unknown", worker),
      "unknown",
    ],
  ] as const)("a task being read again, %s", (_name, previous, next, stage) => {
    // Twice, since the workers can take longer than one update of the list.
    const [kept] = keepBoardRows(keepBoardRows(previous, [next]), [{ ...next }]);
    expect(kept).toEqual({ ...next, stage, finished: stage === "done" });
  });
});
