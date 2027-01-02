import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { taskHolds } from "@t3tools/shared/initiativeHolds";
import { expect, it } from "vite-plus/test";

import {
  awaitsApproval,
  canStartOn,
  initiativePlanGroups,
  overlappingTasks,
  waitOnceApproved,
} from "./initiativePlan.ts";
import type { InitiativeTaskRow } from "./initiativeTaskList.ts";

const at = "2026-06-20T00:00:00.000Z";
const plan = (fields: Partial<InitiativeTaskPlan> = {}): InitiativeTaskPlan => ({
  approval: "none",
  fingerprint: "fingerprint",
  waitsFor: [],
  expectedFiles: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  queued: false,
  starting: false,
  ...fields,
});
const task = (id: string, fields: Partial<InitiativeTask> = {}): InitiativeTask => ({
  id: InitiativeTaskId.make(id),
  title: `Task ${id}`,
  worker: null,
  issue: null,
  resolution: null,
  createdAt: at,
  updatedAt: at,
  ...fields,
});
type Worker = NonNullable<InitiativeTask["worker"]>;
const worker = (fields: Partial<Worker> = {}): Pick<InitiativeTask, "worker"> => ({
  worker: {
    threadId: ThreadId.make("worker"),
    gone: null,
    resolved: false,
    unfinished: false,
    pullRequests: [],
    ...fields,
  },
});
const deleted = { gone: "deleted" } as const;
const pullRequest = (state: "open" | "merged"): Pick<Worker, "pullRequests"> => ({
  pullRequests: [
    {
      projectId: ProjectId.make("project"),
      repository: "acme/todo-cli",
      number: 1,
      url: "https://github.com/acme/todo-cli/pull/1",
      state,
    },
  ],
});
/** An own pull request with one above it that T3 linked because of the stack. */
const inStack = (
  own: "open" | "merged",
  above: "open" | "merged",
): Pick<Worker, "pullRequests"> => ({
  pullRequests: [
    ...pullRequest(own).pullRequests,
    ...pullRequest(above).pullRequests.map((entry) => ({ ...entry, number: 2, stacked: true })),
  ],
});
const done = { resolution: { outcome: "done", at } } as const;
const linear = (outcome: "done" | "canceled" | null): Pick<InitiativeTask, "linear"> => ({
  linear: { state: { name: "State", type: "type" }, mark: null, outcome },
});

const approved = { approval: "approved", queued: true } as const;
const problem = { ...approved, problem: "Codex is signed out." } as const;

const groupOf = (entry: InitiativeTask) =>
  Object.entries(initiativePlanGroups([entry])).flatMap(([group, tasks]) =>
    tasks.length === 0 ? [] : [group],
  );

it.each<[string, Partial<InitiativeTask>]>([
  ["no worker", {}],
  ["Linear issue open", linear(null)],
  ["deleted worker", worker(deleted)],
  ["deleted worker, one open", worker({ ...deleted, ...pullRequest("open") })],
])("a task's group follows its approval: %s", (_name, fields) => {
  const group = (given?: InitiativeTaskPlan) =>
    groupOf(task("a", given === undefined ? fields : { ...fields, plan: given }));
  expect({
    withoutPlan: group(),
    none: group(plan()),
    proposed: group(plan({ approval: "proposed" })),
    changed: group(plan({ approval: "changed" })),
    queued: group(plan(approved)),
    starting: group(plan({ ...approved, starting: true })),
    problem: group(plan(problem)),
    onHold: group(plan({ onHold: { at, note: "" } })),
  }).toEqual({
    withoutPlan: [],
    none: [],
    proposed: ["awaiting"],
    changed: ["awaiting"],
    queued: ["queued"],
    starting: ["queued"],
    problem: ["problems"],
    onHold: ["onHold"],
  });
  expect(awaitsApproval(task("a", { ...fields, plan: plan({ approval: "changed" }) }))).toBe(true);
  expect(awaitsApproval(task("a", { ...fields, plan: plan(approved) }))).toBe(false);
  expect(awaitsApproval(task("a", fields))).toBe(false);
});

it.each<[string, Partial<InitiativeTask>]>([
  ["running worker", worker()],
  ["archived worker", worker({ gone: "archived" })],
  ["marked done", done],
  ["Linear issue completed", linear("done")],
  ["Linear issue canceled, its worker deleted", { ...worker(deleted), ...linear("canceled") }],
  ["deleted worker, settled", worker({ ...deleted, resolved: true })],
  ["deleted worker, all merged", worker({ ...deleted, ...pullRequest("merged") })],
])("nothing waits for approval: %s", (_name, fields) => {
  for (const approval of ["proposed", "changed"] as const) {
    const entry = task("a", { ...fields, plan: plan({ approval }) });
    expect(awaitsApproval(entry)).toBe(false);
    expect(groupOf(entry)).toEqual([]);
  }
});

it("a task edited while its worker is being started is queued, not waiting for approval", () => {
  const entry = task("a", { plan: plan({ approval: "changed", starting: true }) });
  expect(awaitsApproval(entry)).toBe(false);
  expect(groupOf(entry)).toEqual(["queued"]);
});

it("each group keeps the saved order", () => {
  const groups = initiativePlanGroups([
    task("queued-z", { plan: plan(approved) }),
    task("changed", { plan: plan({ approval: "changed" }) }),
    task("problem-z", { plan: plan(problem) }),
    task("todo"),
    task("starting", { plan: plan({ ...approved, starting: true }) }),
    task("proposed", { plan: plan({ approval: "proposed" }) }),
    task("problem-a", { plan: plan(problem) }),
    task("queued-a", { plan: plan(approved) }),
  ]);
  const ids = (tasks: ReadonlyArray<InitiativeTask>) => tasks.map(({ id }) => id);
  expect(ids(groups.awaiting)).toEqual(["changed", "proposed"]);
  expect(ids(groups.problems)).toEqual(["problem-z", "problem-a"]);
  expect(ids(groups.queued)).toEqual(["queued-z", "starting", "queued-a"]);
});

it("a queued task is in the group of blocked ones when something else than a worker holds it", () => {
  const wait = (kind: "slot" | "paused") => plan({ ...approved, waiting: { kind } });
  const tasks = [
    task("paused", { plan: wait("paused") }),
    task("slot", { plan: wait("slot") }),
    task("problem", { plan: plan(problem) }),
    task("changed", { plan: plan({ approval: "changed" }) }),
  ];
  const holds = taskHolds({ tasks, queue: { limit: 3, stopped: null } });
  const groups = Object.entries(initiativePlanGroups(tasks, holds));
  expect(
    Object.fromEntries(groups.map(([name, group]) => [name, group.map(({ id }) => id)])),
  ).toEqual({
    awaiting: ["changed"],
    problems: ["problem"],
    queued: ["slot"],
    blocked: ["paused"],
    onHold: [],
  });
});

const overlaps = (tasks: ReadonlyArray<InitiativeTask>) =>
  Object.fromEntries(
    [...overlappingTasks(tasks)].flatMap(([id, others]) => {
      const ids = [...others].toSorted();
      return ids.length === 0 ? [] : [[id, ids]];
    }),
  );
const changes = (
  id: string,
  expectedFiles: ReadonlyArray<string>,
  waitsFor: ReadonlyArray<string> = [],
  fields: Partial<InitiativeTask> = {},
) =>
  task(id, {
    ...fields,
    plan: plan({ expectedFiles, waitsFor: waitsFor.map((other) => InitiativeTaskId.make(other)) }),
  });
const MARKED = { a: ["b"], b: ["a"] };

it.each<[string, ReadonlyArray<string>, ReadonlyArray<string>, boolean]>([
  ["the same file", ["src/a.ts"], ["src/b.ts", "src/a.ts"], true],
  ["a file in the other's folder", ["src/ui/button.tsx"], ["src/ui"], true],
  ["a folder in the other's folder", ["src"], ["src/ui/forms"], true],
  ["two files in one folder", ["src/a.ts"], ["src/b.ts"], false],
  ["names that start alike", ["src/ui"], ["src/ui-kit"], false],
  ["another case", ["src/UI"], ["src/ui"], false],
  ["a slash behind", ["src/ui/"], ["src/ui"], true],
  ["a star behind", ["src/ui/*"], ["src/ui/button.tsx"], true],
  ["two stars behind", ["src/ui/**"], ["src/ui/forms/field.tsx"], true],
  ["a dot and a slash in front", ["./src/ui"], ["src/ui"], true],
  ["a slash in front", ["/src/ui"], ["src/ui"], true],
  ["spaces around", ["  src/ui "], ["src/ui"], true],
  ["the whole project", ["."], ["docs/readme.md"], true],
  ["the whole project with a slash", ["./"], ["docs/readme.md"], true],
  ["nothing named", [], ["src"], false],
])("overlap: %s", (_name, a, b, marked) => {
  expect(overlaps([changes("a", a), changes("b", b)])).toEqual(marked ? MARKED : {});
  expect(overlaps([changes("a", b), changes("b", a)])).toEqual(marked ? MARKED : {});
});

it.each<[string, ReadonlyArray<InitiativeTask>, Record<string, ReadonlyArray<string>>]>([
  ["one waits for the other", [changes("a", ["src"]), changes("b", ["src"], ["a"])], {}],
  [
    "it waits through a third one",
    [changes("a", ["src"], ["c"]), changes("c", ["docs"], ["b"]), changes("b", ["src"])],
    {},
  ],
  [
    "both wait for a third one",
    [
      changes("a", ["src"], ["c"]),
      changes("b", ["src"], ["c"]),
      changes("c", ["src"]),
      changes("d", ["src/ui"]),
    ],
    { a: ["b", "d"], b: ["a", "d"], c: ["d"], d: ["a", "b", "c"] },
  ],
  [
    "others wait in a loop",
    [
      changes("a", ["src"], ["c"]),
      changes("c", ["docs"], ["d"]),
      changes("d", ["tests"], ["c"]),
      changes("b", ["src"]),
    ],
    MARKED,
  ],
  [
    "it waits for a task that is gone",
    [changes("a", ["src"], ["x"]), changes("b", ["src"])],
    MARKED,
  ],
  [
    "it waits through one marked done",
    [changes("a", ["src"], ["c"]), changes("c", ["docs"], ["b"], done), changes("b", ["src"])],
    MARKED,
  ],
  [
    "it waits through one whose pull requests are merged",
    [
      changes("a", ["src"], ["c"]),
      changes("c", ["docs"], ["b"], worker(pullRequest("merged"))),
      changes("b", ["src"]),
    ],
    MARKED,
  ],
  [
    "it waits through one that is merged below an open one",
    [
      changes("a", ["src"], ["c"]),
      changes("c", ["docs"], ["b"], worker(inStack("merged", "open"))),
      changes("b", ["src"]),
    ],
    MARKED,
  ],
  [
    "it waits through an open one below a merged one",
    [
      changes("a", ["src"], ["c"]),
      changes("c", ["docs"], ["b"], worker(inStack("open", "merged"))),
      changes("b", ["src"]),
    ],
    {},
  ],
  ["one has no plan", [changes("a", ["src"]), task("b")], {}],
  [
    "one has a running worker",
    [changes("a", ["src"], [], worker()), changes("b", ["src"])],
    MARKED,
  ],
  [
    "a closed Linear issue whose worker still runs",
    [changes("a", ["src"], [], { ...worker(), ...linear("done") }), changes("b", ["src"])],
    MARKED,
  ],
  ["one is marked done", [changes("a", ["src"], [], done), changes("b", ["src"])], {}],
  [
    "one's Linear issue is closed",
    [changes("a", ["src"], [], linear("canceled")), changes("b", ["src"])],
    {},
  ],
  [
    "one's worker is settled",
    [changes("a", ["src"], [], worker({ resolved: true })), changes("b", ["src"])],
    {},
  ],
  [
    "one's pull requests are merged",
    [changes("a", ["src"], [], worker(pullRequest("merged"))), changes("b", ["src"])],
    {},
  ],
])("overlap between tasks: %s", (_name, tasks, marked) => {
  expect(overlaps(tasks)).toEqual(marked);
});

/** A task as the board has it. */
const rowOf = (
  id: string,
  fields: Partial<InitiativeTask> = {},
  stage: InitiativeTaskRow["stage"] = "todo",
  heldByFailure = false,
): InitiativeTaskRow => ({
  task: task(id, { plan: plan(), ...fields }),
  stage,
  finished: stage === "done" || stage === "canceled",
  doneBy: null,
  failedSetup: null,
  canAnswer: false,
  workerTitle: null,
  heldByFailure,
  needsMarkDone: heldByFailure,
  review: null,
  completedAt: null,
});
type Approval = Parameters<typeof waitOnceApproved>[0];
/** What the column says of `row`. Unless told otherwise, one of three workers is busy. */
const waitOf = (row: InitiativeTaskRow, given: Partial<Approval> = {}) =>
  waitOnceApproved({
    row,
    above: [],
    queue: { limit: 3, running: 1, stopped: null },
    paused: false,
    isSavingLimit: false,
    isUpToDate: true,
    workersRead: true,
    mayShareFolder: false,
    canStartOnModel: true,
    othersUnanswered: false,
    runState: null,
    ...given,
    rows: [row, ...(given.rows ?? [])],
  });
const stopped = { limit: 0, running: 1, stopped: { reason: "Three failed.", at } } as const;
const inQueue = (id: string, fields: Partial<InitiativeTaskPlan> = {}) =>
  task(id, { plan: plan({ ...approved, ...fields }) });

it("says the first reason that a task would have to wait once approved", () => {
  const open = rowOf("open");
  const canceled = rowOf("canceled", { resolution: { outcome: "canceled", at } }, "canceled");
  const unsure = rowOf("unsure", worker({ resolved: true }), "working");
  const waitsFor = (...ids: ReadonlyArray<string>) => ({
    plan: plan({ waitsFor: ids.map((id) => InitiativeTaskId.make(id)) }),
  });
  const linearIssue = (mark: "moved" | null) => ({
    linear: { state: { name: "State", type: "type" }, mark, outcome: null },
  });
  const everything = {
    rows: [open, canceled, unsure],
    paused: true,
    queue: stopped,
    isSavingLimit: true,
  } satisfies Partial<Approval>;
  const all = ["unsure", "open", "canceled"];
  const says = (given: Partial<Approval>, ...ids: ReadonlyArray<string>) =>
    waitOf(rowOf("a", waitsFor(...ids)), { ...everything, ...given });
  // Each has all the reasons below it as well.
  expect([
    waitOf(rowOf("a", { ...waitsFor(...all), ...linearIssue("moved") }), everything),
    waitOf(rowOf("a", { ...waitsFor(...all), ...linearIssue(null) }), everything),
    says({}, "unsure", "open", "removed"),
    says({}, "unsure"),
    says({}),
    says({ paused: false }),
    says({ paused: false, queue: { ...stopped, stopped: null } }),
    says({ paused: false, queue: { ...stopped, stopped: null }, isSavingLimit: false }),
  ]).toEqual([
    { kind: "issue", mark: "moved" },
    { kind: "canceled-task", taskId: "canceled" },
    { kind: "tasks", taskIds: ["open", "removed"] },
    "unsure",
    { kind: "paused" },
    { kind: "queue-stopped" },
    "unsure",
    { kind: "slot" },
  ]);
});

it.each<
  [string, "done" | "not done" | "unsure", InitiativeTaskRow["stage"], Partial<InitiativeTask>]
>([
  ["marked done, its worker running", "done", "done", { ...done, ...worker() }],
  ["no worker", "not done", "todo", {}],
  ["no worker, Linear issue open", "not done", "todo", linear(null)],
  ["no worker, Linear issue done", "done", "done", linear("done")],
  ["deleted worker", "not done", "todo", worker(deleted)],
  ["deleted worker, Linear issue done", "done", "done", { ...worker(deleted), ...linear("done") }],
  ["deleted worker, settled", "done", "done", worker({ ...deleted, resolved: true })],
  ["deleted worker, all merged", "done", "done", worker({ ...deleted, ...pullRequest("merged") })],
  ["archived worker", "not done", "in-review", worker({ gone: "archived" })],
  ["archived worker, settled", "done", "done", worker({ gone: "archived", resolved: true })],
  [
    "archived worker, all merged",
    "done",
    "done",
    worker({ gone: "archived", ...pullRequest("merged") }),
  ],
  ["live worker, nothing merged", "not done", "in-review", worker(pullRequest("open"))],
  // Shown as done by what this app loaded, which the server has not saved yet.
  ["live worker, not settled by the server", "not done", "done", worker()],
  ["live worker, Linear issue done", "not done", "in-review", { ...worker(), ...linear("done") }],
  ["live worker, settled", "done", "done", worker({ resolved: true })],
  ["live worker, all merged", "done", "done", worker(pullRequest("merged"))],
  ["settled, runs again", "unsure", "working", worker({ resolved: true })],
  ["settled, asks", "unsure", "needs-you", worker({ resolved: true })],
  ["settled, not loaded", "unsure", "loading", worker({ resolved: true })],
  ["settled, unknown", "unsure", "unknown", worker({ resolved: true })],
  ["all merged, reopened", "unsure", "in-review", worker(pullRequest("merged"))],
])("a task it waits for counts as it does on the server: %s", (_name, counts, stage, fields) => {
  const row = rowOf("a", { plan: plan({ waitsFor: [InitiativeTaskId.make("b")] }) });
  const waits = { kind: "tasks", taskIds: ["b"] };
  expect(waitOf(row, { rows: [rowOf("b", fields, stage)] })).toEqual(
    counts === "done" ? "now" : counts === "unsure" ? "unsure" : waits,
  );
});

it.each<[string, Partial<InitiativeTask>, boolean, ReturnType<typeof waitOf>]>([
  [
    "settled",
    worker({ resolved: true }),
    true,
    { kind: "tasks", taskIds: [InitiativeTaskId.make("b")] },
  ],
  ["settled, not read", worker({ resolved: true }), false, "unsure"],
  [
    "settled, archived",
    worker({ gone: "archived", resolved: true }),
    true,
    { kind: "tasks", taskIds: [InitiativeTaskId.make("b")] },
  ],
  [
    "deleted, completed in Linear",
    { ...worker(deleted), ...linear("done") },
    true,
    { kind: "tasks", taskIds: [InitiativeTaskId.make("b")] },
  ],
])("a failed worker holds back what waits for its task: %s", (_name, fields, workersRead, says) => {
  const row = rowOf("a", { plan: plan({ waitsFor: [InitiativeTaskId.make("b")] }) });
  const rows = [rowOf("b", fields, "done", true)];
  expect(waitOf(row, { rows, workersRead })).toEqual(says);
});

it("a live worker counts as settled only once the workers were read", () => {
  const row = rowOf("a", { plan: plan({ waitsFor: [InitiativeTaskId.make("b")] }) });
  const rows = [rowOf("b", worker({ resolved: true }), "done")];
  expect(waitOf(row, { rows, workersRead: false })).toBe("unsure");
});

it("doesn't say what a task waits for when it could build on unfinished work", () => {
  const open = rowOf("open");
  const row = rowOf("a", { plan: plan({ waitsFor: [InitiativeTaskId.make("open")] }) });
  const waits = { kind: "tasks", taskIds: ["open"] };
  const says = (given: Partial<Approval>, of = row) => waitOf(of, { rows: [open], ...given });
  expect([
    says({ runState: "running" }),
    says({ runState: "running", queue: stopped }),
    says({ runState: "running", paused: true }),
    says({ runState: "first-questions" }),
    says({ runState: "ended" }),
    says({ runState: "running" }, open),
    says({ runState: "first-questions" }, open),
  ]).toEqual([
    "unsure",
    { kind: "queue-stopped" },
    waits,
    waits,
    waits,
    "now",
    { kind: "first-questions" },
  ]);
});

const queueOf = (running: number | undefined, limit = 3) => ({
  limit,
  stopped: null,
  ...(running === undefined ? {} : { running }),
});
const diskFull = { kind: "retry", at, message: "Full.", cause: "disk-space" } as const;
const suggested = rowOf("b", { plan: plan({ approval: "proposed" }) });
/** A queue that the coordinator holds or limits, with one of the user's three workers busy. */
const controlled = (limit: number | null, until?: string | null) => ({
  ...queueOf(1),
  coordinator: {
    seq: 1,
    limit: limit === null ? null : { value: limit, reason: "Disk is low", at },
    hold: until === undefined ? null : { reason: "Disk is low", at, until },
  },
});
it.each<[string, ReturnType<typeof waitOnceApproved>, Partial<Approval>]>([
  ["a worker is free", "now", {}],
  ["no worker is free", { kind: "slot" }, { queue: queueOf(3) }],
  ["more run than the limit", { kind: "slot" }, { queue: queueOf(4) }],
  ["the limit is 0", { kind: "slot" }, { queue: queueOf(0, 0) }],
  [
    "the disk is full, which a free worker would not change",
    diskFull,
    { queue: queueOf(3), rows: [rowOf("c", { plan: plan({ ...approved, waiting: diskFull }) })] },
  ],
  ["the limit is 0, nobody knows how many run", { kind: "slot" }, { queue: queueOf(undefined, 0) }],
  ["nobody knows how many run", "unsure", { queue: queueOf(undefined) }],
  ["the coordinator lets one run", { kind: "slot" }, { queue: controlled(1) }],
  ["the coordinator lets two run", "now", { queue: controlled(2) }],
  ["the coordinator holds the queue", { kind: "held" }, { queue: controlled(null, null) }],
  ["it does so for a while", { kind: "held", until: at }, { queue: controlled(1, at) }],
  [
    "the user's new limit may end the hold",
    "unsure",
    { queue: controlled(null, null), isSavingLimit: true },
  ],
  [
    "the user stopped what the coordinator holds",
    { kind: "queue-stopped" },
    { queue: { ...controlled(null, null), stopped: stopped.stopped } },
  ],
  ["another approval is on its way", "unsure", { othersUnanswered: true }],
  [
    "another approval is on its way, and no worker is free",
    { kind: "slot" },
    { othersUnanswered: true, queue: queueOf(3) },
  ],
  [
    "another approval is on its way, and the initiative is paused",
    { kind: "paused" },
    { othersUnanswered: true, paused: true },
  ],
  ["the list is out of date", "unsure", { isUpToDate: false }],
  ["one starts first, and another worker is free", "now", { above: [inQueue("c")] }],
  [
    "two start first, on the two free workers",
    "unsure",
    { above: [inQueue("c"), inQueue("d", { waiting: { kind: "slot" } })] },
  ],
  [
    "one is tried again soon, and one starts first, on the two free workers",
    "unsure",
    { above: [inQueue("c"), inQueue("d", { waiting: { kind: "retry", at, message: "Busy" } })] },
  ],
  [
    "those above can't start, or already count as running",
    "now",
    {
      above: [
        inQueue("c", { waiting: { kind: "tasks", taskIds: [InitiativeTaskId.make("b")] } }),
        inQueue("d", { problem: "Codex is signed out." }),
        inQueue("e", { starting: true }),
      ],
    },
  ],
  [
    "another initiative may use the only folder",
    "unsure",
    { mayShareFolder: true, queue: queueOf(0), rows: [suggested] },
  ],
  ["its provider can't start now", "unsure", { canStartOnModel: false }],
  ["nothing shows that the coordinator ever worked", "unsure", { queue: queueOf(0) }],
  [
    "nothing runs, but the coordinator suggested a task",
    "now",
    { queue: queueOf(0), rows: [suggested] },
  ],
])("says that a task starts at once only when that is certain: %s", (_name, says, given) => {
  expect(waitOf(rowOf("a"), given)).toEqual(says);
});

it("is not sure that an issue in Linear is still there", () => {
  expect(waitOf(rowOf("a", linear(null)))).toBe("unsure");
});

it.each<[string, boolean, Partial<ServerProvider>]>([
  ["ready", true, {}],
  ["signed out", false, { auth: { status: "unauthenticated" } }],
  ["switched off", false, { enabled: false }],
  ["not installed", false, { installed: false }],
  ["unavailable", false, { availability: "unavailable" }],
  ["failing its check", false, { status: "error" }],
  ["warning", true, { status: "warning" }],
  [
    "used up",
    false,
    {
      usageLimits: {
        checkedAt: at,
        windows: [{ id: "primary", kind: "session", label: "5 hours", usedPercent: 100 }],
      },
    },
  ],
])("whether a task's worker can start on its provider: %s", (_name, starts, fields) => {
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: at,
    models: [
      {
        slug: plan().modelSelection.model,
        name: "Model",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [{ id: "high", label: "High" }],
            },
            { id: "fast", label: "Fast", type: "boolean" },
            {
              id: "session",
              label: "Session",
              type: "select",
              role: "mode",
              options: [{ id: "yolo", label: "Yolo" }],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
    ...fields,
  };
  const startsOn = (given: Partial<Parameters<typeof canStartOn>[0]> = {}) =>
    canStartOn({
      selection: plan().modelSelection,
      providers: [provider],
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: ProjectId.make("project"),
      now: Date.parse(at),
      ...given,
    });
  expect(startsOn()).toBe(starts);
  if (starts) {
    const selection = plan().modelSelection;
    const effort = (value: string | boolean, id = "effort") => ({ id, value });
    const withOptions = (...options: ReadonlyArray<ReturnType<typeof effort>>) =>
      startsOn({ selection: { ...selection, options } });
    expect(withOptions(effort("high"), effort(true, "fast"))).toBe(true);
    expect(withOptions(effort("extreme"))).toBe(false);
    expect(withOptions(effort("yes", "fast"))).toBe(false);
    expect(withOptions(effort("high"), effort("high"))).toBe(false);
    expect(withOptions(effort("high", "gone"))).toBe(false);
    expect(withOptions(effort("yolo", "session"))).toBe(false);
    expect(startsOn({ selection: { ...selection, model: "gone" } })).toBe(false);
    // A provider that lists nothing takes any model.
    expect(startsOn({ providers: [{ ...provider, models: [] }] })).toBe(true);
  }
  expect(startsOn({ providers: [] })).toBe(false);
  expect(startsOn({ settings: null })).toBe(false);
  expect(
    startsOn({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [ProjectId.make("project")]: {
            providerInstances: { [provider.instanceId]: { enabled: false } },
          },
        },
      },
    }),
  ).toBe(false);
});
