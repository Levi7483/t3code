import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeQueue,
  type InitiativeTask,
  InitiativeTaskId,
  type InitiativeTaskPlan,
  type InitiativeTaskWait,
  type InitiativeWaitReason,
} from "@t3tools/contracts/initiativeTask";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { idleCapacity, outOfDateWaits, pathsOverlap, taskHolds } from "./initiativeHolds.ts";

const AT = "2026-06-20T00:00:00.000Z";
const id = (name: string) => InitiativeTaskId.make(name);
type Plan = Partial<InitiativeTaskPlan>;
type Worker = NonNullable<InitiativeTask["worker"]>;

const task = (name: string, plan: Plan = {}, fields: Partial<InitiativeTask> = {}) => {
  const hasWorker = fields.worker != null && fields.worker.gone !== "deleted";
  return {
    id: id(name),
    title: name,
    worker: null,
    issue: null,
    resolution: null,
    createdAt: AT,
    updatedAt: AT,
    plan: {
      approval: "none",
      fingerprint: hasWorker || fields.resolution != null ? null : name,
      waitsFor: [],
      expectedFiles: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      queued: false,
      starting: false,
      ...plan,
    },
    ...fields,
  } satisfies InitiativeTask;
};
const queued = (waiting?: InitiativeTaskWait): Plan => ({
  approval: "approved",
  queued: true,
  ...(waiting === undefined ? {} : { waiting }),
});
/** Approved, and the queue says that these aren't done. */
const after = (...names: ReadonlyArray<string>): Plan => {
  const taskIds = names.map(id);
  return { ...queued({ kind: "tasks", taskIds }), waitsFor: taskIds, openWaits: taskIds };
};
const worker = (fields: Partial<Worker> = {}): Partial<InitiativeTask> => ({
  worker: {
    threadId: ThreadId.make("worker"),
    gone: null,
    resolved: false,
    unfinished: false,
    pullRequests: [],
    ...fields,
  },
});
const pullRequest = (state: "open" | "merged" | "closed" | null) => ({
  projectId: ProjectId.make("project"),
  repository: "acme/web",
  number: 1,
  url: "https://github.com/acme/web/pull/1",
  state,
});
const list = (tasks: ReadonlyArray<InitiativeTask>, queue: Partial<InitiativeQueue> = {}) => ({
  tasks,
  queue: { limit: 3, running: 1, stopped: null, ...queue },
});
const holdsOf = (...args: Parameters<typeof list>) => Object.fromEntries(taskHolds(list(...args)));

describe("taskHolds", () => {
  const automatic = { more: 0, remedy: "wait", by: "automatic" } as const;
  const user = { state: "blocked", more: 0, by: "user" } as const;
  const retry = { kind: "retry", at: AT, message: "Later." } as const;
  const shown = { at: AT, message: "Later." };

  const waits: ReadonlyArray<readonly [string, Plan, object, Partial<InitiativeQueue>?]> = [
    ["a slot", queued({ kind: "slot" }), { state: "queued", cause: "slot", ...automatic }],
    [
      "starting",
      { ...queued(), starting: true },
      { state: "queued", cause: "starting", ...automatic },
    ],
    ["no reason", queued(), { state: "queued", cause: "unknown", ...automatic }],
    [
      "the branch to start from",
      queued({ kind: "finding-base" }),
      { state: "blocked", cause: "finding-base", ...automatic },
    ],
    [
      "a slot that no worker will free",
      queued({ kind: "slot" }),
      { ...user, cause: "worker-limit", remedy: "raise-limit" },
      { limit: 0, running: 0 },
    ],
    [
      "a usage limit",
      queued({ ...retry, cause: "usage-limit" }),
      { state: "blocked", cause: "usage-limit", ...automatic, ...shown },
    ],
    [
      "a failed start",
      queued({ ...retry, cause: "start-failed" }),
      { state: "blocked", cause: "start-failed", ...automatic, ...shown },
    ],
    [
      "a retry of an older server",
      queued(retry),
      { state: "blocked", cause: "retry", ...automatic, by: "unknown", ...shown },
    ],
    [
      "the disk",
      queued({ ...retry, cause: "disk-space" }),
      { ...user, cause: "disk-space", remedy: "free-space", ...shown },
    ],
    ["a pause", queued({ kind: "paused" }), { ...user, cause: "paused", remedy: "resume" }],
    ["an archive", queued({ kind: "archived" }), { ...user, cause: "archived", remedy: "restore" }],
    [
      "a stop",
      queued({ kind: "queue-stopped" }),
      { ...user, cause: "queue-stopped", remedy: "continue" },
    ],
    [
      "the coordinator until a time",
      queued({ kind: "held", until: AT }),
      { state: "blocked", cause: "coordinator-hold", ...automatic, at: AT },
    ],
    [
      "the coordinator without an end",
      queued({ kind: "held" }),
      { ...user, cause: "coordinator-hold", remedy: "lift-hold" },
    ],
    [
      "first questions",
      queued({ kind: "first-questions" }),
      { ...user, cause: "first-questions", remedy: "answer-coordinator" },
    ],
    [
      "a coordinator that never ran",
      queued({ kind: "never-ran" }),
      { ...user, cause: "never-ran", remedy: "message-coordinator" },
    ],
    [
      "the shared folder",
      queued({ kind: "shared-folder" }),
      { state: "blocked", cause: "shared-folder", ...automatic },
    ],
    [
      "its issue",
      queued({ kind: "issue", mark: "moved" }),
      { ...user, cause: "issue", remedy: "check-issue" },
    ],
    [
      "no one branch",
      queued({ kind: "base", reason: "several", taskIds: [id("P")] }),
      { state: "blocked", cause: "no-base", taskId: "P", ...automatic },
    ],
    [
      "a new approval",
      { approval: "changed", waitsFor: [id("P")], openWaits: [id("P")] },
      { ...user, cause: "changed", remedy: "approve" },
    ],
    [
      "a canceled task",
      queued({ kind: "canceled-task", taskId: id("P") }),
      { ...user, cause: "task-canceled", taskId: "P", remedy: "remove-dependency" },
    ],
    [
      "a removed task",
      after("Gone"),
      { ...user, cause: "task-removed", taskId: "Gone", remedy: "remove-dependency" },
    ],
  ];
  it.each(waits.map(([name, plan, expected, queue = {}]) => ({ name, plan, expected, queue })))(
    "waits for $name",
    ({ plan, expected, queue }) => {
      expect(holdsOf([task("P"), task("A", plan)], queue).A).toEqual(expected);
    },
  );

  const open = { pullRequests: [pullRequest("open")] };
  const closed = { pullRequests: [pullRequest("closed")] };
  const merged = { pullRequests: [pullRequest("merged")] };
  const reworks = { run: { reworks: true } as NonNullable<InitiativeTaskPlan["run"]> };
  const prerequisites: ReadonlyArray<
    readonly [string, InitiativeTask, cause: string, remedy: string, by?: "automatic" | "unknown"]
  > = [
    ["asks", task("P", {}, worker({ state: "asks", ...open })), "task-asks", "answer"],
    [
      "works",
      task("P", {}, worker({ state: "working", ...open })),
      "task-working",
      "wait",
      "automatic",
    ],
    [
      "waits for its limit",
      task("P", {}, worker({ state: "limited", lastTurnFailed: true })),
      "task-limited",
      "wait",
      "automatic",
    ],
    [
      "has no workspace",
      task("P", {}, worker({ state: "setup-failed", lastTurnFailed: true })),
      "task-setup-failed",
      "retry-setup",
    ],
    ["failed", task("P", {}, worker({ state: "failed", ...open })), "task-failed", "open-worker"],
    [
      "failed, by an older server",
      task("P", {}, worker({ lastTurnFailed: true, ...open })),
      "task-failed",
      "open-worker",
    ],
    ["finished", task("P", {}, worker({ state: "finished", ...open })), "task-unmerged", "merge"],
    [
      "finished, its pull request unread",
      task("P", {}, worker({ state: "finished", pullRequests: [pullRequest(null)] })),
      "task-unmerged",
      "merge",
    ],
    [
      "finished, with an open one above its closed one",
      task(
        "P",
        {},
        worker({
          state: "finished",
          pullRequests: [pullRequest("closed"), { ...pullRequest("open"), stacked: true }],
        }),
      ),
      "task-unchecked",
      "mark-done",
    ],
    [
      "finished without a pull request",
      task("P", {}, worker({ state: "finished" })),
      "task-unchecked",
      "mark-done",
    ],
    [
      "closed its pull request",
      task("P", {}, worker({ state: "finished", ...closed })),
      "task-unchecked",
      "mark-done",
    ],
    [
      "reworked and merged",
      task("P", reworks, worker({ state: "finished", resolved: true, ...merged })),
      "task-unchecked",
      "mark-done",
    ],
    ["was stopped", task("P", {}, worker({ state: "stopped" })), "task-stopped", "open-worker"],
    ["is unknown", task("P", {}, worker()), "task-open", "wait", "unknown"],
    [
      "failed and was deleted",
      task("P", {}, worker({ gone: "deleted", lastTurnFailed: true, state: "failed" })),
      "task-unchecked",
      "mark-done",
    ],
    [
      "was deleted, and its task proposed again",
      task("P", { approval: "proposed" }, worker({ gone: "deleted" })),
      "task-unapproved",
      "approve",
    ],
    [
      "couldn't start",
      task("P", { ...queued(), problem: "Sign in." }),
      "task-problem",
      "fix-problem",
    ],
    ["was sent back", task("P", { sentBack: { at: AT, note: "" } }), "task-sent-back", "approve"],
    ["is on hold", task("P", { onHold: { at: AT, note: "" } }), "task-on-hold", "approve"],
    [
      "is on hold, and had a worker",
      task("P", { onHold: { at: AT, note: "" } }, worker({ gone: "deleted" })),
      "task-on-hold",
      "approve",
    ],
    ["was changed", task("P", { approval: "changed" }), "task-changed", "approve"],
    ["was proposed", task("P", { approval: "proposed" }), "task-unapproved", "approve"],
    ["wasn't proposed", task("P"), "task-unapproved", "approve"],
    ["waits for a slot", task("P", queued({ kind: "slot" })), "task-queued", "wait", "automatic"],
    ["starts", task("P", { ...queued(), starting: true }), "task-queued", "wait", "automatic"],
  ];
  it.each(
    prerequisites.map(([name, prerequisite, cause, remedy, by = "user"]) => ({
      name,
      prerequisite,
      cause,
      remedy,
      by,
    })),
  )("waits for a task that $name", ({ prerequisite, cause, remedy, by }) => {
    expect(holdsOf([prerequisite, task("A", after("P"))]).A).toEqual({
      state: "blocked",
      cause,
      taskId: "P",
      more: 0,
      rootId: "P",
      remedy,
      by,
    });
  });

  it("names where a chain starts, and what that needs", () => {
    const blocked = { state: "blocked", cause: "task-blocked", more: 0 };
    const sentBack = { rootId: "R", remedy: "approve", by: "user" };
    const chain = [
      task("C", after("B")),
      task("B", after("A")),
      task("A", after("R")),
      task("D", after("S")),
      task("R", { sentBack: { at: AT, note: "Split it" } }),
      task("S", {}, worker({ state: "working" })),
    ];
    expect(holdsOf(chain)).toEqual({
      A: { ...blocked, cause: "task-sent-back", taskId: "R", ...sentBack },
      B: { ...blocked, taskId: "A", ...sentBack },
      C: { ...blocked, taskId: "B", ...sentBack },
      D: {
        ...blocked,
        cause: "task-working",
        taskId: "S",
        rootId: "S",
        remedy: "wait",
        by: "automatic",
      },
    });
    // Something other than a task can be at the start.
    const full = queued({ kind: "retry", at: AT, message: "Full.", cause: "disk-space" });
    expect(holdsOf([task("A", full), task("B", after("A")), task("C", after("B"))]).C).toEqual({
      ...blocked,
      taskId: "B",
      rootId: "A",
      remedy: "free-space",
      by: "user",
      at: AT,
      message: "Full.",
    });
  });

  it.each<readonly [string, Partial<InitiativeQueue>, string]>([
    ["paused", { halted: "paused" }, "resume"],
    ["archived", { halted: "archived" }, "restore"],
    ["asking its first questions", { halted: "first-questions" }, "answer-coordinator"],
    ["stopped", { stopped: { reason: "Stop.", at: AT } }, "continue"],
    ["at a limit of 0", { limit: 0, running: 0 }, "raise-limit"],
    [
      "held by the coordinator without an end",
      { coordinator: { seq: 1, limit: null, hold: { reason: "Disk", at: AT, until: null } } },
      "lift-hold",
    ],
  ])("promises no start by itself while the queue is %s", (_, queue, remedy) => {
    const tasks = [
      task("C", after("B")),
      task("B", after("A")),
      task("A", {}, worker({ state: "working" })),
      task("D", after("R")),
      task("R", { sentBack: { at: AT, note: "" } }),
    ];
    expect(holdsOf(tasks, queue)).toMatchObject({
      B: { cause: "task-working", taskId: "A", remedy, by: "user" },
      C: { cause: "task-blocked", taskId: "B", rootId: "A", remedy, by: "user" },
      D: { cause: "task-sent-back", taskId: "R", remedy: "approve", by: "user" },
    });
  });

  it("names the first of several that needs the user, or else the first", () => {
    const working = (name: string) => task(name, {}, worker({ state: "working" }));
    const failed = task("F", {}, worker({ state: "failed" }));
    const stopped = task("G", {}, worker({ state: "stopped" }));
    const a = task("A", after("S", "F", "G"));
    expect(holdsOf([working("S"), failed, stopped, a]).A).toMatchObject({
      cause: "task-failed",
      taskId: "F",
      more: 2,
      by: "user",
    });
    expect(holdsOf([working("S"), working("F"), working("G"), a]).A).toMatchObject({
      cause: "task-working",
      taskId: "S",
      more: 2,
      by: "automatic",
    });
  });

  it("ends on tasks that wait for each other", () => {
    const loop = holdsOf([task("A", after("B")), task("B", after("A")), task("C", after("B"))]);
    for (const name of ["A", "B", "C"]) {
      expect(loop[name], name).toMatchObject({
        state: "blocked",
        remedy: "remove-dependency",
        by: "user",
      });
    }
  });

  it("says that T3 looks for a branch where that, not a merge, comes next", () => {
    const finding = (...names: ReadonlyArray<string>): Plan => {
      const taskIds = names.map(id);
      const waiting = { kind: "tasks", taskIds, findingBase: true } as const;
      return { ...queued(waiting), waitsFor: taskIds, openWaits: taskIds };
    };
    const built = task("P", {}, worker({ state: "finished", ...open }));
    const failed = task("F", {}, worker({ state: "failed" }));
    const looking = { state: "blocked", cause: "finding-base", ...automatic };
    expect(holdsOf([built, task("A", finding("P"))]).A).toEqual(looking);
    expect(holdsOf([built, failed, task("A", finding("P", "F"))]).A).toMatchObject({
      cause: "task-failed",
      taskId: "F",
    });
    // All of it is done, and only the branch isn't known.
    const done = { ...finding("P"), openWaits: [] };
    expect(holdsOf([built, task("A", done)]).A).toEqual(looking);
  });

  it("leaves out what isn't approved, has a worker, can't start or is finished", () => {
    const resolution = { outcome: "done", at: AT } as const;
    const others = [
      task("Proposed", { approval: "proposed" }),
      task("Busy", {}, worker({ state: "working" })),
      task("Problem", { ...queued(), problem: "Sign in." }),
      task("Done", { approval: "changed" }, { resolution }),
    ];
    expect(holdsOf(others)).toEqual({});
  });
});

describe("outOfDateWaits", () => {
  const needsCode = (taskId: string): InitiativeWaitReason => ({
    taskId: id(taskId),
    kind: "needs-code",
    why: "Uses its parser.",
  });
  const sameFiles = (...files: ReadonlyArray<string>): InitiativeWaitReason => ({
    taskId: id("P"),
    kind: "same-files",
    files,
  });
  const marks = (prerequisite: InitiativeTask, plan: Plan) =>
    Object.fromEntries(outOfDateWaits(list([prerequisite, task("A", { ...after("P"), ...plan })])));
  const files = (...expectedFiles: ReadonlyArray<string>): Plan => ({ expectedFiles });
  const marked = { A: ["P"] };
  const canceledIssue = {
    linear: { state: { name: "Canceled", type: "canceled" }, mark: null, outcome: "canceled" },
  } as const;

  it.each<readonly [string, InitiativeTask, Plan, object]>([
    ["no reason or files", task("P"), {}, marked],
    ["no reason, other files", task("P", files("src/b.ts")), files("src/a.ts"), marked],
    ["no reason, a shared folder", task("P", files("src")), files("./src/a.ts"), {}],
    ["needs its code", task("P", files("b")), { ...files("a"), waitReasons: [needsCode("P")] }, {}],
    ["needs the code of another", task("P"), { waitReasons: [needsCode("Q")] }, marked],
    ["the same files, as given", task("P"), { waitReasons: [sameFiles("src/a.ts")] }, {}],
    [
      "the same files, still",
      task("P", files("src/a.ts")),
      { ...files("src/**"), waitReasons: [sameFiles("src/a.ts")] },
      {},
    ],
    [
      "the same files, until one moved",
      task("P", files("src/b.ts")),
      { ...files("src/a.ts"), waitReasons: [sameFiles("src/a.ts")] },
      marked,
    ],
    [
      "the same files, until the only known side moved",
      task("P", files("src/b.ts")),
      { waitReasons: [sameFiles("src/a.ts")] },
      marked,
    ],
    [
      "needs the code of one that failed",
      task("P", {}, worker({ state: "failed", lastTurnFailed: true })),
      { waitReasons: [needsCode("P")] },
      {},
    ],
    [
      "needs the code of one that was sent back",
      task("P", { sentBack: { at: AT, note: "" } }),
      { waitReasons: [needsCode("P")] },
      {},
    ],
    ["one that is done", task("P"), { openWaits: [] }, {}],
    [
      "one that is canceled",
      task("P", {}, { resolution: { outcome: "canceled", at: AT } }),
      queued({ kind: "canceled-task", taskId: id("P") }),
      {},
    ],
    ["one whose Linear issue is canceled", task("P", {}, canceledIssue), {}, {}],
    [
      "one whose Linear issue is canceled, which its worker has yet to follow",
      task("P", {}, { ...worker({ state: "stopped" }), ...canceledIssue }),
      {},
      marked,
    ],
  ])("%s", (_, prerequisite, plan, expected) => {
    expect(marks(prerequisite, plan)).toEqual(expected);
  });

  it("goes by what the queue says of an older server, and else says nothing", () => {
    const { openWaits: _, ...waits } = after("P");
    const older = (plan: Plan) =>
      Object.fromEntries(outOfDateWaits(list([task("P"), task("A", plan)])));
    expect(older(waits)).toEqual(marked);
    expect(older({ ...waits, ...queued({ kind: "paused" }) })).toEqual({});
  });
});

it("finds shared files by path, not by how it is written", () => {
  expect(pathsOverlap(["./src/**"], ["src/a.ts"])).toBe(true);
  expect(pathsOverlap(["./src/**"], ["src2/a.ts"])).toBe(false);
  expect(pathsOverlap(["docs", "src/a.ts"], ["src/a.ts/"])).toBe(true);
  expect(pathsOverlap([], ["src"])).toBe(false);
});

describe("idleCapacity", () => {
  const sentBack = task("R", { sentBack: { at: AT, note: "" } });
  const chain = [
    task("C", after("B")),
    task("B", after("A")),
    task("A", after("R")),
    task("D", after("S")),
    sentBack,
    task("S", {}, worker({ state: "working" })),
  ];

  it("names every step with its own remedy when a task needs several", () => {
    const stopped = task("S", {}, worker({ state: "stopped" }));
    expect(idleCapacity(list([task("A", after("R", "S")), sentBack, stopped]))?.actions).toEqual([
      { rootId: "R", remedy: "approve", unblocks: [] },
      { rootId: "S", remedy: "open-worker", unblocks: [] },
    ]);
  });

  it("says what the user can do, and what that lets start in turn", () => {
    expect(idleCapacity(list(chain))).toEqual({
      limit: 3,
      running: 1,
      free: 2,
      actions: [{ rootId: "R", remedy: "approve", unblocks: ["A", "B", "C"] }],
    });
    const changed = [task("B", after("A")), task("A", { approval: "changed" })];
    expect(idleCapacity(list(changed))?.actions).toEqual([
      { rootId: "A", remedy: "approve", unblocks: ["B"] },
    ]);
  });

  const controls = (limit: number | null, until?: string | null) => ({
    coordinator: {
      seq: 1,
      limit: limit === null ? null : { value: limit, reason: "Disk is low", at: AT },
      hold: until === undefined ? null : { reason: "Disk is low", at: AT, until },
    },
  });

  it("counts the workers that the coordinator lets run", () => {
    expect(idleCapacity(list(chain, controls(2)))).toMatchObject({ limit: 2, running: 1, free: 1 });
    expect(idleCapacity(list(chain, controls(1)))).toBeNull();
    expect(idleCapacity(list(chain, { ...controls(2), limit: 1 }))).toBeNull();
  });

  it("names the coordinator's hold beside what else a task needs, unless it ends by itself", () => {
    const actionsOf = (until: string | null) => {
      const held = queued({ kind: "held", ...(until === null ? {} : { until }) });
      const tasks = [task("X", held), task("Y", after("X")), task("A", after("R")), sentBack];
      return idleCapacity(list(tasks, controls(null, until)))?.actions;
    };
    expect(actionsOf(null)).toEqual([
      { rootId: "X", remedy: "lift-hold", unblocks: ["Y"] },
      { rootId: "R", remedy: "approve", unblocks: [] },
      { rootId: "A", remedy: "lift-hold", unblocks: [] },
    ]);
    expect(actionsOf(AT)).toEqual([{ rootId: "R", remedy: "approve", unblocks: ["A"] }]);
  });

  const working = task("W", {}, worker({ state: "working" }));
  const proposed = (name: string, ...names: ReadonlyArray<string>) =>
    task(name, { approval: "proposed", waitsFor: names.map(id), openWaits: names.map(id) });
  const canceled = (...others: ReadonlyArray<string>) =>
    task("T", {
      ...queued({ kind: "canceled-task", taskId: id("Q") }),
      waitsFor: ["Q", ...others].map(id),
      openWaits: ["Q", ...others].map(id),
    });
  it.each<readonly [string, ReadonlyArray<InitiativeTask>, object]>([
    ["two approvals", [task("A", after("R", "S")), proposed("R"), proposed("S")], { R: [], S: [] }],
    [
      "two approvals, one further on",
      [task("B", after("A")), task("A", after("S")), proposed("S", "R"), proposed("R")],
      { S: [], R: [] },
    ],
    [
      "an approval and a worker",
      [task("A", after("R", "W")), proposed("R"), working],
      { R: ["A"] },
    ],
    [
      "one approval, by two ways",
      [task("A", after("R", "B")), task("B", after("R")), proposed("R")],
      { R: ["A", "B"] },
    ],
    [
      "a new approval, and another for what that waits for",
      [
        task("B", after("A")),
        task("A", { approval: "changed", waitsFor: [id("R")], openWaits: [id("R")] }),
        proposed("R"),
      ],
      { A: [], R: [] },
    ],
    ["a canceled task", [task("B", after("T")), canceled()], { T: ["B"] }],
    [
      "a canceled task and an approval",
      [task("B", after("T")), canceled("R"), proposed("R")],
      { T: [], R: [] },
    ],
    [
      "two canceled tasks",
      [
        task("B", after("T")),
        canceled("R"),
        task("R", {}, { resolution: { outcome: "canceled", at: AT } }),
      ],
      { T: [] },
    ],
    ["two removed tasks", [task("B", after("T")), task("T", after("Gone", "Gone too"))], { T: [] }],
  ])(
    "lists all that the user has to do, and only what one action alone releases: %s",
    (_, tasks, expected) => {
      const actions = idleCapacity(list(tasks))!.actions;
      expect(Object.fromEntries(actions.map(({ rootId, unblocks }) => [rootId, unblocks]))).toEqual(
        expected,
      );
    },
  );

  it.each([
    ["the server says it is halted", list(chain, { halted: "paused" })],
    ["no worker is free", list(chain, { running: 3 })],
    ["more run than may", list(chain, { limit: 1, running: 2 })],
    ["the server doesn't say how many run", { tasks: chain, queue: { limit: 3, stopped: null } }],
    ["the queue stands still", list(chain, { stopped: { reason: "Stop.", at: AT } })],
    ["it is paused", list([...chain, task("X", queued({ kind: "paused" }))])],
    ["first questions are open", list([...chain, task("X", queued({ kind: "first-questions" }))])],
    ["something may start", list([...chain, task("X", queued())])],
    ["something starts", list([...chain, task("X", { ...queued(), starting: true })])],
    ["nothing is approved", list([sentBack])],
  ])("says nothing while %s", (_, shown) => {
    expect(idleCapacity(shown)).toBeNull();
  });
});
