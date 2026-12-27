import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  awaitsApproval,
  initiativePlanGroups,
  overlappingTasks,
  planWait,
} from "./initiativePlan.ts";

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
  }).toEqual({
    withoutPlan: [],
    none: [],
    proposed: ["awaiting"],
    changed: ["awaiting"],
    queued: ["queued"],
    starting: ["queued"],
    problem: ["problems"],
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

it("why a queued task has not started reaches the app as the server says it", () => {
  for (const kind of ["never-ran", "shared-folder", "slot"] as const) {
    expect(planWait(task("a", { plan: plan({ ...approved, waiting: { kind } }) }), [])).toEqual({
      kind,
    });
  }
});

it("a task that waits for a branch names the tasks whose work is missing", () => {
  const [a, b] = [task("a"), task("b")];
  const wait = (taskIds: ReadonlyArray<string>) =>
    planWait(
      task("c", {
        plan: plan({
          ...approved,
          waiting: {
            kind: "base",
            reason: "not-in-line",
            taskIds: taskIds.map((id) => InitiativeTaskId.make(id)),
          },
        }),
      }),
      [a, b],
    );
  expect(wait(["b", "gone", "a"])).toEqual({
    kind: "base",
    reason: "not-in-line",
    titles: ["Task b", "Task a"],
  });
  expect(wait(["gone"])).toEqual({ kind: "missing-task" });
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
