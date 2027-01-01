import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  boardColumnOf,
  initiativeBoard,
  initiativeBoardApproval,
  initiativeBoardColumns,
  initiativeBoardDrop,
  initiativeBoardPlace,
  initiativeNeedsYou,
  isNotHeld,
  keepBoardRows,
  unreadNeedsYou,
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
  heldByFailure: false,
  needsMarkDone: false,
  task: task(id, fields),
  stage,
  finished: stage === "done" || stage === "canceled",
  doneBy: null,
  canAnswer: false,
  failedSetup: null,
  workerTitle: null,
  review: stage === "in-review" ? "awaiting" : null,
  completedAt: fields.resolution?.at ?? null,
});
const approved = (checksState: "passing" | "failing" | "pending" | null) => ({
  reviewDecision: "approved" as const,
  checksState,
});
const ids = (rows: ReadonlyArray<InitiativeTaskRow>) => rows.map(({ task }) => task.id).join(" ");

const planned = (plan: Partial<InitiativeTaskPlan>): Pick<InitiativeTask, "plan"> => ({
  plan: {
    approval: "approved",
    fingerprint: "fingerprint",
    waitsFor: [],
    expectedFiles: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    queued: true,
    starting: false,
    ...plan,
  },
});
const notStarted = planned({ problem: "Codex is signed out." });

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
    row("blocked-1", "blocked", planned({})),
    row("changed-1", "blocked", planned({ approval: "changed", queued: false })),
    row("not-started", "needs-you", notStarted),
    row("not-restarted", "needs-you", { ...notStarted, ...workedBy("gone", { gone: "deleted" }) }),
  ];
  const show = ({
    todo = [],
    queued = [],
    blocked = [],
    approving = [],
  }: Partial<Record<"todo" | "queued" | "blocked" | "approving", ReadonlyArray<string>>> = {}) => {
    const { columns, canceled, idle, unknown, checking } = initiativeBoard(rows, {
      held: {
        todo: todo.map(taskId),
        queued: queued.map(taskId),
        blocked: blocked.map(taskId),
      },
      approving: approving.map(taskId),
    });
    return {
      ...Object.fromEntries(Object.entries(columns).map(([column, shown]) => [column, ids(shown)])),
      canceled: ids(canceled),
      idle: ids(idle),
      unknown: ids(unknown),
      checking,
    };
  };
  const board = {
    todo: "todo-2 todo-1 todo-3",
    queued: "queued-1",
    blocked: "blocked-1 changed-1",
    working: "working-1 working-2",
    "needs-you": "needs-1 not-started not-restarted",
    "in-review": "review-1",
    done: "done-1 done-2",
    canceled: "canceled-1",
    idle: "",
    unknown: "unknown-1",
    checking: 2,
  };

  it("puts each task in one place, in the saved order, and never guesses a column", () => {
    expect(show()).toEqual(board);
    expect(initiativeBoard(rows)).toEqual(
      initiativeBoard(rows, { held: { todo: [], queued: [], blocked: [] }, approving: [] }),
    );
  });

  it("keeps To do, Queued and Blocked as they were at pick-up, also the tasks that left them or were removed", () => {
    expect(
      show({
        todo: ["todo-3", "working-1", "todo-2", "removed", "done-2", "todo-1", "queued-1"],
        queued: ["not-started", "working-2", "gone", "blocked-1"],
        blocked: ["not-restarted", "changed-1", "gone"],
      }),
    ).toEqual({
      ...board,
      todo: "todo-3 working-1 todo-2 done-2 todo-1 queued-1",
      queued: "not-started working-2 blocked-1",
      blocked: "not-restarted changed-1",
      working: "",
      "needs-you": "needs-1",
      done: "done-1",
    });
  });

  it("shows a task whose approval by drop is on its way in Queued, unless it already went on or is held", () => {
    const approving = ["queued-1", "todo-3", "todo-2", "working-1", "not-started", "canceled-1"];
    const queued = { ...board, todo: "todo-1", queued: "todo-2 todo-3 queued-1" };
    expect(show({ approving })).toEqual(queued);
    expect(show({ approving, todo: ["todo-1", "todo-2"] })).toEqual({
      ...queued,
      todo: "todo-1 todo-2",
      queued: "todo-3 queued-1",
    });
    expect(show({ approving: ["changed-1"] })).toEqual({
      ...board,
      queued: "queued-1 changed-1",
      blocked: "blocked-1",
    });
  });

  it("has a Queued column only where tasks are approved", () => {
    const columns = ["todo", "working", "needs-you", "in-review", "done"];
    expect(initiativeBoardColumns(false)).toEqual(columns);
    expect(initiativeBoardColumns(true)).toEqual(columns.toSpliced(1, 0, "queued"));
  });

  it("has a Blocked column behind Queued only while something is in it", () => {
    expect(initiativeBoardColumns(true, true).slice(0, 4)).toEqual([
      "todo",
      "queued",
      "blocked",
      "working",
    ]);
  });

  it("a blocked task counts as queued or to do for what changed, as older apps know no Blocked", () => {
    expect(rows.slice(14, 16).map(boardColumnOf)).toEqual(["queued", "todo"]);
  });

  it("a card that a drag keeps in Blocked is not under Needs you too", () => {
    const entry = { row: rows.find(({ task }) => task.id === "not-started") };
    const held = { todo: [], queued: [], blocked: [taskId("not-started")] };
    expect(isNotHeld(held)(entry as Parameters<ReturnType<typeof isNotHeld>>[0])).toBe(false);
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
    ["canceled-failed", 4, null, { shell: failed, task: resolved("canceled") }],
    ["alone-asks", 10, "worker approval answer", { shell: asks(10, "command"), task: null }],
    ["alone-limited", 7, "worker limited", { shell: limited, task: null }],
    ["alone-stopped", 0, null, { shell: stopped, task: null }],
  ];
  const needsYou = ({
    shells = [],
    tasks = [],
    below = new Map(),
    coordinatorAsking = [],
    interviewSince = null,
  }: {
    readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly tasks?: ReadonlyArray<InitiativeTask>;
    readonly below?: ReadonlyMap<ThreadId, readonly [PendingSubagentRequest, Shell]>;
    readonly coordinatorAsking?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly interviewSince?: string | null;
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
        interviewSince,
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
        failedSetup: null,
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
      interviewSince: null,
    });
    expect(entries).toEqual([
      {
        key: "task:a",
        threadId: "a",
        title: "Task a",
        row: kept,
        reason: null,
        canAnswer: false,
        failedSetup: null,
        since: iso(0),
      },
      {
        key: "start:b",
        threadId: null,
        title: "Task b",
        row: notRestarted,
        reason: "not-started",
        canAnswer: false,
        failedSetup: null,
        since: iso(0),
      },
    ]);
  });

  it("has an entry for each task that could not start and one for all that wait for approval, by when they last changed", () => {
    const at = (minute: number) => ({ updatedAt: iso(minute) });
    const proposed = planned({ approval: "proposed", queued: false });
    const changed = planned({ approval: "changed", queued: false });
    const plan = (since: number) => ({
      key: "plan",
      threadId: null,
      title: "",
      row: null,
      reason: "plan",
      canAnswer: false,
      failedSetup: null,
      since: iso(since),
    });
    const { entries, rows, workersWithoutTask } = needsYou({
      interviewSince: iso(7),
      tasks: [
        task("late", { ...proposed, ...at(8) }),
        task("asks", { ...workedBy("asks"), ...at(9) }),
        task("early", { ...changed, ...at(4) }),
        task("stuck", { ...notStarted, ...at(6) }),
        task("restart", { ...notStarted, ...workedBy("gone", { gone: "deleted" }), ...at(2) }),
        // None of these waits for approval, though each is older.
        task("queued", { ...planned({}), ...at(1) }),
        task("finished", { ...proposed, ...resolved("done"), ...at(1) }),
        task("starting", { ...planned({ ...changed.plan, starting: true }), ...at(1) }),
      ],
      shells: [thread("asks", 0, asks(5, "command"))],
    });
    const start = (id: string, since: number) => ({
      ...plan(since),
      key: `start:${id}`,
      title: `Task ${id}`,
      row: rows.find((entry) => entry.task.id === id),
      reason: "not-started",
    });
    expect(entries).toEqual([
      start("restart", 2),
      plan(4),
      expect.objectContaining({ key: "task:asks", since: iso(5) }),
      start("stuck", 6),
      { ...plan(7), key: "interview", reason: "interview" },
    ]);
    expect(workersWithoutTask).toBe(0);
    // Only an entry whose worker is being read again is kept.
    const kept = unreadNeedsYou({ previous: entries, entries: [], workers: [] });
    expect(kept.map(({ key }) => key)).toEqual(["task:asks"]);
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
        failedSetup: null,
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

describe("a board that changes while it is open", () => {
  type Shell = Partial<OrchestrationV2ThreadShell>;
  type Link = NonNullable<OrchestrationV2ThreadShell["pullRequests"]>[number];
  type Snapshot = Partial<NonNullable<Link["snapshot"]>>;
  const link = (number: number, snapshot: Snapshot | null = { state: "open" }): Link => ({
    host: "github.com",
    repository: "acme/website",
    number,
    url: `https://github.com/acme/website/pull/${number}`,
    source: "agent",
    linkedAt: iso(0),
    stack: null,
    snapshot: snapshot && {
      state: "open",
      title: "Change",
      headBranch: `change-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: iso(0),
      ...snapshot,
    },
  });
  /** A worker whose run ended at `minute`. */
  const thread = (id: string, minute: number, overrides: Shell = {}) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: `Thread ${id}`,
    latestRunId: RunId.make(`run-${id}`),
    status: "completed" as const,
    createdAt: time(minute - 1),
    latestRunCompletedAt: time(minute),
    updatedAt: time(minute),
    ...overrides,
  });
  const show = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    tasks: ReadonlyArray<InitiativeTask> = [],
    previous: ReadonlyArray<InitiativeTaskRow> = [],
  ) => {
    const workers = groupInitiativeWorkers(shells);
    const rows = keepBoardRows(
      previous,
      initiativeTaskRows({
        tasks,
        workers: new Map(
          workers.flatMap((group) => group.workers.map((worker) => [worker.shell.id, worker])),
        ),
        workersPending: false,
        readPullRequestState: () => null,
      }),
    );
    const { columns, idle } = initiativeBoard(rows);
    const { entries } = initiativeNeedsYou({
      rows,
      workers,
      coordinator: { id: ThreadId.make("coordinator"), title: "Coordinator" },
      coordinatorAsking: [],
      interviewSince: null,
    });
    return { rows, columns, idle, needsYou: entries.map(({ key }) => key) };
  };

  it.each<[string, ReadonlyArray<Link>, InitiativeTaskRow["review"]]>([
    ["open, never reviewed", [link(1)], "awaiting"],
    ["approved, checks running", [link(1, approved("pending"))], "awaiting"],
    ["approved, checks failing", [link(1, approved("failing"))], "awaiting"],
    ["approved, checks not reported", [link(1, { reviewDecision: "approved" })], "awaiting"],
    ["passing, not approved", [link(1, { checksState: "passing" })], "awaiting"],
    ["one ready, one not", [link(1, approved("passing")), link(2)], "awaiting"],
    ["approved and passing", [link(1, approved("passing"))], "ready"],
    ["approved, without checks", [link(1, approved(null))], "ready"],
    ["ready, but a draft", [link(1, { ...approved("passing"), isDraft: true })], "awaiting"],
    [
      "ready, but conflicting",
      [link(1, { ...approved("passing"), mergeability: "conflicting" })],
      "awaiting",
    ],
    ["one ready, one never read", [link(1, approved("passing")), link(2, null)], "unknown"],
    ["never read", [link(1, null)], "unknown"],
    ["closed", [link(1, { state: "closed" })], "none"],
    ["no pull request", [], "none"],
  ])("only a pull request awaiting review or checks is in review: %s", (_name, links, review) => {
    const { rows, columns, idle } = show(
      [thread("w", 1, { pullRequests: links })],
      [task("a", workedBy("w"))],
    );
    expect(rows[0]?.review).toBe(review);
    expect([ids(columns["in-review"]), ids(idle)]).toEqual(
      review === "awaiting" ? ["a", ""] : ["", "a"],
    );
  });

  it("lists done tasks by when they were finished, and those without a time last", () => {
    const done = (id: string, minute: number) =>
      task(id, { resolution: { outcome: "done", at: iso(minute) }, updatedAt: iso(500 - minute) });
    const settled = { settledOverride: "settled" as const, settledAt: time(40) };
    const { columns } = show(
      [
        thread("settled", 1, settled),
        thread("merged", 1, {
          pullRequests: [link(1, { state: "merged", mergedAt: iso(30) })],
        }),
        // Settling it after the merge does not finish it again.
        thread("both", 1, {
          ...settled,
          pullRequests: [link(2, { state: "merged", mergedAt: iso(20) })],
        }),
      ],
      [
        task("gone-1", workedBy("x", { gone: "archived", resolved: true })),
        done("at-10", 10),
        task("both-20", workedBy("both")),
        task("merged-30", workedBy("merged")),
        task("gone-2", workedBy("y", { gone: "archived", resolved: true })),
        done("at-50", 50),
        task("settled-40", workedBy("settled")),
      ],
    );
    expect(ids(columns.done)).toBe("at-50 settled-40 merged-30 both-20 at-10 gone-1 gone-2");
  });

  it("counts unstarted tasks for the same issue once, and leaves similar titles apart", () => {
    const issue = (key: string, externalId?: string, title = "") => ({
      issue: {
        tracker: IssueTrackerKind.make("linear"),
        key,
        url: `https://linear.app/acme/issue/${key}${title}`,
        ...(externalId === undefined ? {} : { externalId }),
      },
    });
    const badAddress = { issue: { ...issue("BAD-1").issue, url: "no address" } };
    const rows = [
      row("first", "todo", issue("WEB-1")),
      row("renamed", "todo", issue("web-1", undefined, "/new-title")),
      row("other", "todo", { ...issue("WEB-2", "two"), title: "Task first" }),
      row("moved", "todo", issue("APP-9", "two")),
      row("plain", "todo", { title: "Add a page" }),
      row("alike", "todo", { title: "Add a page" }),
      row("in-queue", "todo", issue("WEB-3")),
      row("queued", "queued", issue("WEB-3")),
      row("started", "working", issue("WEB-4")),
      row("split", "todo", issue("WEB-4")),
      row("held-up", "todo", issue("WEB-5")),
      row("blocked", "blocked", issue("WEB-5")),
      row("unreadable", "todo", badAddress),
      row("readable", "todo", issue("BAD-1")),
    ];
    const { columns } = initiativeBoard(rows);
    expect(ids(columns.todo)).toBe("first other plain alike split unreadable readable");
    expect(ids(columns.queued)).toBe("queued");
    // Holding the first card for a drag must not bring out its copy.
    const held = { todo: columns.todo.map(({ task }) => task.id), queued: [], blocked: [] };
    expect(ids(initiativeBoard(rows, { held }).columns.todo)).toBe(ids(columns.todo));
  });

  const review = { lineage: { ...v2ThreadShell.lineage, role: "review" as const } };
  const failedReview = thread("old", 10, {
    ...review,
    status: "failed",
    pullRequests: [link(1)],
  });
  const next = (minute: number, overrides: Shell = {}) =>
    thread("new", minute, { ...review, pullRequests: [link(1)], ...overrides });
  it.each<[string, OrchestrationV2ThreadShell, Shell | null, boolean]>([
    ["completed", next(20), null, true],
    ["is still running", next(20, { status: "running" }), null, false],
    ["failed too", next(20, { status: "failed" }), null, false],
    ["was started before the failure", next(20, { createdAt: time(5) }), null, false],
    ["reviewed another pull request", next(20, { pullRequests: [link(2)] }), null, false],
    ["has another role", next(20, { lineage: v2ThreadShell.lineage }), null, false],
    [
      "completed while the first asks something",
      next(20),
      {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request"),
          kind: "user_input",
          createdAt: time(9),
        },
      },
      false,
    ],
    ["covers one of two pull requests", next(20), { pullRequests: [link(1), link(2)] }, false],
    ["completed, for a review of nothing known", next(20), { pullRequests: [] }, false],
  ])("a failed review whose replacement %s", (_name, replacement, changed, isHidden) => {
    const old = { ...failedReview, ...changed };
    expect(show([old]).needsYou).toEqual(["worker:old"]);
    expect(show([old, replacement]).needsYou.includes("worker:old")).toBe(!isHidden);
  });

  it("shows the same after each update as a board opened then, and keeps other blockers", () => {
    const tasks = [task("a", workedBy("a")), task("b", workedBy("b"))];
    const asks = (id: string): Shell => ({
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(id),
        kind: "user_input",
        createdAt: time(1),
      },
    });
    const blocked = thread("b", 1, asks("b"));
    const states: ReadonlyArray<readonly [OrchestrationV2ThreadShell, string]> = [
      [thread("a", 1, asks("a")), "needs-you"],
      [thread("a", 2, { status: "running" }), "working"],
      [thread("a", 3), "idle"],
      [thread("a", 4, { pullRequests: [link(1)] }), "in-review"],
      [thread("a", 5, { pullRequests: [link(1, approved("passing"))] }), "idle"],
      [thread("a", 6, { pullRequests: [link(1, { state: "merged", mergedAt: iso(6) })] }), "done"],
    ];
    let previous: ReadonlyArray<InitiativeTaskRow> = [];
    for (const [shell, place] of states) {
      const live = show([shell, blocked], tasks, previous);
      expect(live).toEqual(show([shell, blocked], tasks));
      expect(live.needsYou).toEqual(place === "needs-you" ? ["task:a", "task:b"] : ["task:b"]);
      const places = Object.entries({ ...live.columns, idle: live.idle });
      expect(places.flatMap(([name, shown]) => (ids(shown).includes("a") ? [name] : []))).toEqual([
        place,
      ]);
      previous = live.rows;
    }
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
  ])("a task dropped %s", (_name, order, column, shown, id, over, after) => {
    const drop = initiativeBoardDrop({
      order: [...order].map(taskId),
      columnIds: [...column].map(taskId),
      shownIds: [...shown].map(taskId),
      id: taskId(id),
      overId: taskId(over),
    });
    expect(drop).toEqual(after === "nothing" ? null : { after });
  });
});

describe("initiativeBoardPlace", () => {
  const place = (order: string, now: string, held: string, gap: number) =>
    initiativeBoardPlace({
      order: [...order].map(taskId),
      columnIds: [...now].map(taskId),
      heldIds: [...held].map(taskId),
      id: taskId("X"),
      gap,
    });

  // X is dropped on Queued. W is in another column, and N arrived there during the drag.
  it.each([
    ["between two", "XABC", "ABC", "ABC", 1, { after: "A" }],
    ["between two, past a task of another column", "XAWBC", "ABC", "ABC", 1, { after: "A" }],
    ["behind the last", "XABCW", "ABC", "ABC", 3, { after: "C" }],
    ["on top, behind what comes before it", "WABCX", "ABC", "ABC", 0, { after: "W" }],
    ["on top, with itself before that", "WXABC", "ABC", "ABC", 0, { after: "W" }],
    ["on top of the whole list", "ABCX", "ABC", "ABC", 0, { after: null }],
    ["where nothing was or is", "WX", "", "", 0, {}],
    ["behind tasks that all left", "ABX", "", "AB", 2, {}],
    ["between two, after the first left", "XABC", "BC", "ABC", 2, { after: "B" }],
    ["behind one that left", "XABC", "AC", "ABC", 2, { after: "A" }],
    ["behind only one that left", "WABCX", "BC", "ABC", 1, { after: "A" }],
    ["behind only one that was removed", "BCX", "BC", "ABC", 1, { after: null }],
    ["though it was itself approved meanwhile", "AXB", "AXB", "AB", 2, { after: "B" }],
    ["on top, while another came far below", "ABCNX", "ABCN", "ABC", 0, null],
    ["where only another came", "NX", "N", "", 0, null],
    ["after one left and another came", "ABNX", "BN", "AB", 1, null],
    ["after the first went last", "BCAX", "BCA", "ABC", 1, null],
  ])("a task dropped %s", (_name, order, now, held, gap, expected) => {
    expect(place(order, now, held, gap)).toEqual(expected);
  });

  it("puts it between the nearest two it was seen between, or nowhere", () => {
    const orders = (all: ReadonlyArray<string>): ReadonlyArray<string> =>
      all.length === 0
        ? [""]
        : all.flatMap((id) => orders(all.filter((other) => other !== id)).map((rest) => id + rest));
    const subsets = ["", "A", "B", "C", "AB", "AC", "BC", "ABC"];
    let placed = 0;
    for (const order of orders([..."ABCX"])) {
      for (const queued of subsets) {
        const now = [...order].filter((id) => queued.includes(id)).join("");
        for (const held of subsets.flatMap((ids) => orders([...ids]))) {
          for (let gap = 0; gap <= held.length; gap += 1) {
            const drop = place(order, now, held, gap);
            const stayed = [...held].filter((id) => now.includes(id)).join("");
            const seen = { order, now, held, gap };
            if (stayed !== now) {
              expect({ ...seen, drop }).toEqual({ ...seen, drop: null });
            } else if (now === "") {
              expect({ ...seen, drop }).toEqual({ ...seen, drop: {} });
            } else {
              const others = [...order].filter((id) => id !== "X");
              const after = drop?.after ?? null;
              const saved = others
                .toSpliced(after === null ? 0 : others.indexOf(after) + 1, 0, "X")
                .filter((id) => id === "X" || now.includes(id));
              const at = saved.indexOf("X");
              const isThere = (id: string) => now.includes(id);
              expect({
                ...seen,
                refused: drop === null,
                above: saved[at - 1],
                below: saved[at + 1],
              }).toEqual({
                ...seen,
                refused: false,
                above: [...held].slice(0, gap).findLast(isThere),
                below: [...held].slice(gap).find(isThere),
              });
              placed += 1;
            }
          }
        }
      }
    }
    expect(placed).toBeGreaterThan(1_000);
  });
});

describe("initiativeBoardApproval", () => {
  // X was pressed in To do. A, B, C and N are queued, and W is in another column.
  const pressed = { approval: "proposed", queued: false, fingerprint: "pressed" } as const;
  const x = (
    stage: InitiativeTaskRow["stage"],
    plan: Partial<InitiativeTaskPlan> = {},
    fields: Partial<InitiativeTask> = {},
  ) => row("X", stage, { ...planned({ ...pressed, ...plan }), ...fields });
  const approve = (input: {
    readonly order: string;
    readonly held: string;
    readonly gap: number;
    readonly x?: InitiativeTaskRow | null;
    /** In To do for the server still, though the user has approved them. */
    readonly approving?: string;
  }) => {
    const { order, held, gap, approving = "" } = input;
    const xRow = input.x === undefined ? x("todo") : input.x;
    return initiativeBoardApproval({
      rows: [...order].flatMap((id) =>
        id === "X"
          ? (xRow ?? [])
          : id === "W"
            ? row(id, "working", workedBy("w"))
            : approving.includes(id)
              ? row(id, "todo", planned({ approval: "proposed", queued: false }))
              : row(id, "queued", planned({})),
      ),
      approving: [...approving].map(taskId),
      id: taskId("X"),
      fingerprint: "pressed",
      heldIds: [...held].map(taskId),
      gap,
    });
  };
  const alreadyApproved = { kind: "already-approved" };
  const reordered = { kind: "reordered" };
  const send = (after?: string | null) => ({ kind: "send", after });

  // Dropped behind A and B.
  const queues = { "stayed the same": "ABX", "lost B": "AWX", "got N": "ABNX", turned: "BAX" };
  const byPlace = [send("B"), send("A"), reordered, reordered];
  const anyway = [send("B"), send("A"), send(), send()];
  const never = [alreadyApproved, alreadyApproved, alreadyApproved, alreadyApproved];
  it.each<[string, InitiativeTaskRow | null, ReadonlyArray<object>]>([
    ["still waits", x("todo"), byPlace],
    ["had a worker that was deleted", x("todo", {}, workedBy("x", { gone: "deleted" })), byPlace],
    ["was approved elsewhere", x("queued", { approval: "approved", queued: true }), never],
    [
      "was approved elsewhere and changed before",
      x("queued", { approval: "approved", queued: true, fingerprint: "newer" }),
      never,
    ],
    [
      "was approved elsewhere and is being started",
      x("queued", { approval: "approved", queued: true, starting: true }),
      never,
    ],
    [
      "was approved elsewhere and could not start",
      x("needs-you", { approval: "approved", queued: true, problem: "Codex is signed out." }),
      never,
    ],
    ["changed", x("todo", { fingerprint: "newer" }), anyway],
    ["is being started", x("todo", { starting: true }), anyway],
    ["has a worker", x("working", {}, workedBy("x")), anyway],
    ["is finished", x("done", { fingerprint: null }, resolved("done")), anyway],
    ["was removed", null, anyway],
  ])(
    "a dropped task that %s goes by its own state first, then by the queue",
    (_name, own, expected) => {
      const results = Object.entries(queues).map(([queue, order]) => [
        queue,
        approve({ order, held: "AB", gap: 2, x: own }),
      ]);
      expect(results).toEqual(Object.keys(queues).map((queue, index) => [queue, expected[index]]));
    },
  );

  it.each([
    ["on top, behind what comes before it", { order: "WABX", held: "AB", gap: 0 }, send("W")],
    ["on top of the whole list", { order: "ABX", held: "AB", gap: 0 }, send(null)],
    ["where nothing was or is", { order: "WX", held: "", gap: 0 }, send()],
    ["behind tasks that all left", { order: "WX", held: "AB", gap: 2 }, send()],
    ["where only another came", { order: "NX", held: "", gap: 0 }, reordered],
    [
      "behind the user's own approval on its way",
      { order: "ABCX", held: "ABC", gap: 3, approving: "C" },
      send("C"),
    ],
    [
      "before the user's own approval came",
      { order: "ABCX", held: "AB", gap: 2, approving: "C" },
      reordered,
    ],
  ] as const)("a task dropped %s", (_name, input, expected) => {
    expect(approve(input)).toEqual(expected);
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
