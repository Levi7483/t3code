import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTask, InitiativeTaskPlan } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { TaskHold } from "@t3tools/shared/initiativeHolds";
import { expect, it } from "vite-plus/test";

import { initiativeTaskStage } from "./initiativeTaskStage.ts";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

type Task = Pick<InitiativeTask, "resolution" | "worker">;
type State = PullRequestState | null;

const pullRequest = (index: number) => ({
  repository: "acme/todo-cli",
  number: index + 1,
  url: `https://github.com/acme/todo-cli/pull/${index + 1}`,
});
const at = "2026-06-20T00:00:00.000Z";
const synced = { title: "Change", baseBranch: "main", isDraft: false, updatedAt: null };
const link = (state: State, index: number): ThreadPullRequestLink => ({
  ...pullRequest(index),
  host: "github.com",
  source: "agent",
  linkedAt: at,
  snapshot: state && { ...synced, state, headBranch: `change-${index}`, syncedAt: at },
  stack: null,
});

/** Linked by T3 only because it is in the same stack. */
const inStack = (state: State, index: number): ThreadPullRequestLink => ({
  ...link(state, index),
  source: "stack",
});

const threadId = ThreadId.make("worker");
const projectId = ProjectId.make("project");
type Worker = NonNullable<Task["worker"]>;
const task = (worker: Partial<Worker> = {}, outcome?: "done" | "canceled"): Task => ({
  resolution: outcome ? { outcome, at } : null,
  worker: {
    threadId,
    gone: null,
    resolved: false,
    unfinished: false,
    pullRequests: [],
    ...worker,
  },
});
const goneBelow = (kind: "archived" | "deleted", own: State, above: State) =>
  task({
    gone: kind,
    pullRequests: [
      { ...pullRequest(0), projectId, state: own },
      { ...pullRequest(1), projectId, state: above, stacked: true },
    ],
  });
const gone = (kind: "archived" | "deleted", states: ReadonlyArray<State>, resolved = false) =>
  task({
    gone: kind,
    resolved,
    pullRequests: states.map((state, index) => ({ ...pullRequest(index), projectId, state })),
  });
/** Its last turn was cut short, or it has not run one. */
const unfinished = { unfinished: true } as const;
const interruptedTask = (...states: ReadonlyArray<State>) =>
  task({
    ...unfinished,
    pullRequests: states.map((state, index) => ({ ...pullRequest(index), projectId, state })),
  });
const archived = (...states: ReadonlyArray<State>) => gone("archived", states);
const deleted = (...states: ReadonlyArray<State>) => gone("deleted", states);

/** The worker's thread after a finished run, unless told otherwise. */
const shell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  ...states: ReadonlyArray<State>
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: threadId,
  latestRunId: RunId.make("run"),
  status: "completed",
  pullRequests: states.map(link),
  ...overrides,
});
/** The first link's head branch is the thread's own. */
const onBranch = (...pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
  shell({ branch: "change-0", pullRequests });
const asks = (kind: "command" | "user_input") => ({
  status: "waiting" as const,
  pendingRuntimeRequest: { id: RuntimeRequestId.make("request"), kind, createdAt: v2Now },
});
const settled = { settledOverride: "settled", settledAt: v2Now } as const;
const reopened = { settledOverride: "active", settledAt: null } as const;
const running = { status: "running" } as const;
const failed = { status: "failed" } as const;
const stopped = { status: "interrupted" } as const;
const cancelled = { status: "cancelled" } as const;
const hiddenFailure = { ...cancelled, lastTurnFailed: true } as const;
const rolledBack = { status: "rolled_back" } as const;
/** Stop was asked for after its run had completed. */
const stoppedLater = { latestRunStopRequested: true } as const;
const neverRan = { latestRunId: null, status: "idle" } as const;
const outOfUsage = { ...failed, lastErrorClass: "usage_limit" } as const;

it.each<[string, Task, OrchestrationV2ThreadShell | null, ReturnType<typeof initiativeTaskStage>]>([
  ["done while running", task({}, "done"), shell(running), "done"],
  ["canceled with all merged", task({}, "canceled"), shell({}, "merged"), "canceled"],
  ["done, then archived", task({ gone: "archived" }, "done"), null, "done"],
  ["canceled, then deleted", task({ gone: "deleted" }, "canceled"), null, "canceled"],
  ["canceled, worker not loaded", task({}, "canceled"), null, "canceled"],
  ["no worker", { ...task(), worker: null }, null, "todo"],
  ["no worker, but done", { ...task({}, "done"), worker: null }, null, "done"],
  ["worker not loaded", task({ resolved: true }), null, null],
  ["approval", task(), shell(asks("command"), "open"), "needs-you"],
  ["question", task(), shell(asks("user_input")), "needs-you"],
  ["failed, marked resolved", task(), shell({ ...failed, ...settled }, "merged"), "done"],
  [
    "failed, then a follow-up cancelled",
    task(unfinished),
    shell(hiddenFailure, "open"),
    "needs-you",
  ],
  ["usage limit", task(), shell(outOfUsage), "needs-you"],
  ["usage limit, marked resolved", task(), shell({ ...outOfUsage, ...settled }), "done"],
  ["question, marked resolved", task(), shell({ ...asks("user_input"), ...settled }), "needs-you"],
  ["running, one open", task(), shell(running, "open"), "working"],
  ["running, all merged", task(), shell(running, "merged"), "working"],
  ["first run queued", task(), shell({ status: "queued" }), "working"],
  ["marked resolved, one open", task(), shell(settled, "open"), "done"],
  ["marked resolved after a stop", task(unfinished), shell({ ...stopped, ...settled }), "done"],
  ["all merged", task(), shell({}, "merged", "merged"), "done"],
  ["all merged, then reopened", task(), shell(reopened, "merged"), "in-review"],
  ["one open", task(), shell({}, "merged", "open"), "in-review"],
  ["one unknown", task(), shell({}, "merged", null), "in-review"],
  [
    "stopped, merges known only to the task",
    interruptedTask("merged", "merged"),
    shell(stopped),
    "done",
  ],
  [
    "stopped, shell confirms saved open PR merged",
    interruptedTask("open"),
    shell(stopped, "merged"),
    "done",
  ],
  [
    "stopped, shell confirms saved unknown PR merged",
    interruptedTask(null),
    shell(stopped, "merged"),
    "done",
  ],
  [
    "stopped, separate unknown PR",
    interruptedTask("merged", null),
    shell(stopped, "merged"),
    "needs-you",
  ],
  [
    "stopped, separate open PR",
    interruptedTask("merged", "open"),
    shell(stopped, "merged"),
    "needs-you",
  ],
  [
    "stopped, unrelated dismissed link",
    interruptedTask("merged"),
    shell({ ...stopped, pullRequests: [{ ...link("open", 1), source: "stack-dismissed" }] }),
    "done",
  ],
  [
    "stopped, dismissed own link",
    interruptedTask("merged"),
    shell({ ...stopped, pullRequests: [{ ...link("merged", 0), source: "stack-dismissed" }] }),
    "needs-you",
  ],
  [
    "stopped, unrelated open stack link",
    interruptedTask("merged"),
    shell({ ...stopped, pullRequests: [inStack("open", 1)] }),
    "done",
  ],
  ["stopped, another PR open", interruptedTask("merged", "open"), shell(stopped), "needs-you"],
  ["stopped, another PR unknown", interruptedTask("merged", null), shell(stopped), "needs-you"],
  [
    "stopped, only the stack merged",
    task(unfinished),
    shell({ ...stopped, pullRequests: [inStack("merged", 1)] }),
    "needs-you",
  ],
  [
    "stopped, question after merge",
    interruptedTask("merged"),
    shell({ ...asks("user_input"), ...stopped }),
    "needs-you",
  ],
  [
    "stopped, child still running",
    interruptedTask("merged"),
    shell({ ...stopped, runningSubagentCount: 1 }),
    "needs-you",
  ],
  [
    "stopped, then reopened",
    interruptedTask("merged"),
    shell({ ...stopped, ...reopened }),
    "needs-you",
  ],
  ["stopped, one open", task(unfinished), shell(stopped, "open"), "in-review"],
  ["stopped", task(unfinished), shell(stopped), "needs-you"],
  ["stopped, one closed", task(unfinished), shell(stopped, "closed"), "needs-you"],
  ["stopped, then a follow-up cancelled", task(unfinished), shell(cancelled), "needs-you"],
  ["rolled back", task(unfinished), shell(rolledBack), "needs-you"],
  ["finished, then stopped", task(), shell(stoppedLater), "in-review"],
  ["finished, stopped before the checkpoint", task(), shell(stopped), "in-review"],
  ["finished, then a follow-up cancelled", task(), shell(cancelled), "in-review"],
  ["stopped while waiting", task(unfinished), shell(stoppedLater), "needs-you"],
  ["unfinished, running again", task(unfinished), shell(running), "working"],
  ["unfinished, all merged", task(unfinished), shell(stoppedLater, "merged"), "done"],
  ["unfinished, archived", task({ ...unfinished, gone: "archived" }), null, "in-review"],
  ["unfinished, deleted", task({ ...unfinished, gone: "deleted" }), null, "todo"],
  ["never ran", task(unfinished), shell(neverRan), "needs-you"],
  ["finished without one", task(), shell(), "in-review"],
  ["finished, merged and closed", task(), shell({}, "merged", "closed"), "in-review"],
  ["merged, one open above", task(), onBranch(link("merged", 0), inStack("open", 1)), "done"],
  ["open, the stack merged", task(), onBranch(link("open", 0), inStack("merged", 1)), "in-review"],
  [
    "linked by the stack, but on its branch",
    task(),
    onBranch(inStack("open", 0), inStack("merged", 1)),
    "in-review",
  ],
  ["only the stack, merged", task(), onBranch(inStack("merged", 1), inStack("merged", 2)), "done"],
  [
    "only the stack, one open",
    task(),
    onBranch(inStack("merged", 1), inStack("open", 2)),
    "in-review",
  ],
  ["archived, merged, one open above", goneBelow("archived", "merged", "open"), null, "done"],
  ["archived, open, the stack merged", goneBelow("archived", "open", "merged"), null, "in-review"],
  ["deleted, merged, one open above", goneBelow("deleted", "merged", "open"), null, "done"],
  ["archived, marked resolved", gone("archived", ["open"], true), null, "done"],
  ["archived, all merged", archived("merged", "merged"), null, "done"],
  ["archived, one open", archived("merged", "open"), null, "in-review"],
  ["archived, one unknown", archived("merged", null), null, "in-review"],
  ["archived, one closed", archived("merged", "closed"), null, "in-review"],
  ["archived, none", archived(), null, "in-review"],
  ["archived, all merged, still loaded", archived("merged"), shell(reopened, "merged"), "done"],
  ["deleted, marked resolved", gone("deleted", [], true), null, "done"],
  ["deleted, all merged", deleted("merged", "merged"), null, "done"],
  ["deleted, one open", deleted("closed", "open"), null, "in-review"],
  ["deleted, one unknown", deleted("closed", null), null, "in-review"],
  ["deleted, merged and closed", deleted("merged", "closed"), null, "in-review"],
  ["deleted, only closed", deleted("closed", "closed"), null, "todo"],
  ["deleted, none", deleted(), null, "todo"],
])("%s", (_name, given, workerShell, stage) => {
  expect(initiativeTaskStage(given, workerShell)).toBe(stage);
});

it("takes in a request below the worker and pull request states the server does not have", () => {
  expect(initiativeTaskStage(task(), shell(running), "approval")).toBe("needs-you");
  const branch = shell({ branchPullRequest: { ...pullRequest(9), projectId } });
  const stage = (given: Task, workerShell: OrchestrationV2ThreadShell | null, state: State) =>
    initiativeTaskStage(given, workerShell, null, () => state);
  expect(stage(task(), branch, "merged")).toBe("done");
  expect(stage(task(), branch, null)).toBe("in-review");
  const interrupted = shell({ ...stopped, branchPullRequest: { ...pullRequest(0), projectId } });
  expect(stage(interruptedTask(null), interrupted, "merged")).toBe("done");
  const files = shell({
    ...stopped,
    branchPullRequest: { ...pullRequest(0), projectId, url: pullRequest(0).url + "/files" },
  });
  expect(stage(interruptedTask("open"), files, "merged")).toBe("done");
  expect(stage(interruptedTask("merged"), interrupted, null)).toBe("in-review");
  expect(initiativeTaskStage(interruptedTask("merged"), shell(stopped), "approval")).toBe(
    "needs-you",
  );
  // Nothing refreshes the saved states of an archived or deleted worker's pull requests.
  expect(stage(archived("merged", "open", null), null, "merged")).toBe("done");
  expect(stage(deleted("open"), null, "closed")).toBe("todo");
  expect(stage(deleted("merged", "open"), null, "closed")).toBe("in-review");
  expect(stage(deleted("open"), null, null)).toBe("in-review");
});

const linearIssue = (outcome: "done" | "canceled" | null) => ({
  state: { name: "State", type: "type" },
  mark: null,
  outcome,
});

it.each<[string, InitiativeTask["linear"], Task, OrchestrationV2ThreadShell | null, string]>([
  ["no Linear issue", undefined, { ...task(), worker: null }, null, "todo"],
  ["open", linearIssue(null), { ...task(), worker: null }, null, "todo"],
  ["completed", linearIssue("done"), { ...task(), worker: null }, null, "done"],
  ["canceled", linearIssue("canceled"), { ...task(), worker: null }, null, "canceled"],
  [
    "your decision first",
    linearIssue("done"),
    { ...task({}, "canceled"), worker: null },
    null,
    "canceled",
  ],
  ["completed, with a worker", linearIssue("done"), task(), shell(running), "working"],
  ["canceled, its worker deleted", linearIssue("canceled"), deleted(), null, "todo"],
  ["completed, its worker deleted", linearIssue("done"), deleted("open"), null, "in-review"],
])("Linear issue: %s", (_name, linear, given, workerShell, stage) => {
  const followed = linear === undefined ? given : { ...given, linear };
  expect(initiativeTaskStage(followed, workerShell)).toBe(stage);
});

const plan = (fields: Partial<InitiativeTaskPlan>): InitiativeTaskPlan => ({
  approval: "none",
  fingerprint: "fingerprint",
  waitsFor: [],
  expectedFiles: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  queued: false,
  starting: false,
  ...fields,
});
const approved = { approval: "approved", queued: true } as const;
const noWorker: Task = { ...task(), worker: null };
type Stage = ReturnType<typeof initiativeTaskStage>;
/** What the queue says of it: see `taskHolds`. */
const heldBack = {
  state: "blocked",
  cause: "disk-space",
  remedy: "free-space",
  by: "user",
  more: 0,
} as const;

/**
 * Queued and problem are the same as unapproved where an approval changes nothing. A task without a
 * plan has the stage of an unapproved one unless given.
 */
it.each<
  [
    name: string,
    given: Task & Pick<InitiativeTask, "linear">,
    workerShell: OrchestrationV2ThreadShell | null,
    unapproved: Stage,
    queued: Stage,
    problem: Stage,
    withoutPlan?: Stage,
  ]
>([
  ["no worker", noWorker, null, "todo", "queued", "needs-you"],
  ["issue open", { ...noWorker, linear: linearIssue(null) }, null, "todo", "queued", "needs-you"],
  ["deleted", deleted(), null, "todo", "queued", "needs-you"],
  ["deleted, one open", deleted("open"), null, "in-review", "queued", "needs-you"],
  ["deleted, all merged", deleted("merged"), null, "done", "done", "done"],
  ["deleted, settled", gone("deleted", [], true), null, "done", "done", "done"],
  ["issue completed", { ...noWorker, linear: linearIssue("done") }, null, "done", "done", "done"],
  [
    "deleted with one open, issue completed",
    { ...deleted("open"), linear: linearIssue("done") },
    null,
    "done",
    "done",
    "done",
    "in-review",
  ],
  [
    "deleted, issue canceled",
    { ...deleted(), linear: linearIssue("canceled") },
    null,
    "canceled",
    "canceled",
    "canceled",
    "todo",
  ],
  ["marked done", { ...task({}, "done"), worker: null }, null, "done", "done", "done"],
  [
    "deleted, marked canceled",
    task({ gone: "deleted" }, "canceled"),
    null,
    "canceled",
    "canceled",
    "canceled",
  ],
  ["running", task(), shell(running), "working", "working", "working"],
  ["finished", task(), shell(), "in-review", "in-review", "in-review"],
  ["not loaded", task(), null, null, null, null],
  ["archived", archived(), null, "in-review", "in-review", "in-review"],
])(
  "approval: %s",
  (_name, given, workerShell, unapproved, queued, problem, withoutPlan = unapproved) => {
    const stage = (fields: Partial<InitiativeTaskPlan>, hold?: TaskHold) =>
      initiativeTaskStage({ ...given, plan: plan(fields) }, workerShell, null, undefined, hold);
    const blocked = queued === "queued" ? "blocked" : queued;
    expect({
      withoutPlan: initiativeTaskStage(given, workerShell),
      none: stage({}),
      proposed: stage({ approval: "proposed" }),
      changed: stage({ approval: "changed" }),
      queued: stage(approved),
      starting: stage({ ...approved, starting: true }),
      problem: stage({ ...approved, problem: "Codex is signed out." }),
      waitsForWorker: stage(approved, { ...heldBack, state: "queued", cause: "slot" }),
      heldBack: stage(approved, heldBack),
      changedAndHeldBack: stage({ approval: "changed" }, { ...heldBack, cause: "changed" }),
    }).toEqual({
      withoutPlan,
      none: unapproved,
      proposed: unapproved,
      changed: unapproved,
      queued,
      starting: queued,
      problem,
      waitsForWorker: queued,
      heldBack: blocked,
      changedAndHeldBack: blocked,
    });
  },
);
