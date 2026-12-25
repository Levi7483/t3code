import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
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

const threadId = ThreadId.make("worker");
const projectId = ProjectId.make("project");
type Worker = NonNullable<Task["worker"]>;
const task = (worker: Partial<Worker> = {}, outcome?: "done" | "canceled"): Task => ({
  resolution: outcome ? { outcome, at } : null,
  worker: {
    threadId,
    gone: null,
    resolved: false,
    stoppedAfterTurn: null,
    pullRequests: [],
    ...worker,
  },
});
const gone = (kind: "archived" | "deleted", states: ReadonlyArray<State>, resolved = false) =>
  task({
    gone: kind,
    resolved,
    pullRequests: states.map((state, index) => ({ ...pullRequest(index), projectId, state })),
  });
/** Its turn had ended: it waited on work it had started, or had only left a command running. */
const waiting = { stoppedAfterTurn: "waiting" } as const;
const leftover = { stoppedAfterTurn: "leftover" } as const;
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
  ["failed, marked resolved", task(), shell({ ...failed, ...settled }, "merged"), "needs-you"],
  ["usage limit", task(), shell(outOfUsage), "needs-you"],
  ["running, one open", task(), shell(running, "open"), "working"],
  ["running, all merged", task(), shell(running, "merged"), "working"],
  ["first run queued", task(), shell({ status: "queued" }), "working"],
  ["marked resolved, one open", task(), shell(settled, "open"), "done"],
  ["marked resolved after a stop", task(), shell({ ...stopped, ...settled }), "done"],
  ["all merged", task(), shell({}, "merged", "merged"), "done"],
  ["all merged, then reopened", task(), shell(reopened, "merged"), "in-review"],
  ["one open", task(), shell({}, "merged", "open"), "in-review"],
  ["one unknown", task(), shell({}, "merged", null), "in-review"],
  ["stopped, one open", task(), shell(stopped, "open"), "in-review"],
  ["stopped", task(), shell(stopped), "needs-you"],
  ["cancelled, one closed", task(), shell(cancelled, "closed"), "needs-you"],
  ["rolled back", task(), shell(rolledBack), "needs-you"],
  ["stop asked, but not why", task(), shell(stoppedLater), "in-review"],
  ["leftover stopped", task(leftover), shell(stoppedLater), "in-review"],
  ["leftover stopped before the checkpoint", task(leftover), shell(stopped), "in-review"],
  ["leftover stopped, rolled back", task(leftover), shell(rolledBack), "needs-you"],
  ["stopped while waiting", task(waiting), shell(stoppedLater), "needs-you"],
  ["stopped while waiting, before the checkpoint", task(waiting), shell(stopped), "needs-you"],
  ["stopped while waiting, running again", task(waiting), shell(running), "working"],
  ["stopped while waiting, one open", task(waiting), shell(stoppedLater, "open"), "in-review"],
  ["stopped while waiting, all merged", task(waiting), shell(stoppedLater, "merged"), "done"],
  ["stopped while waiting, resolved", task(waiting), shell(settled), "done"],
  ["stopped while waiting, archived", task({ ...waiting, gone: "archived" }), null, "in-review"],
  ["stopped while waiting, deleted", task({ ...waiting, gone: "deleted" }), null, "todo"],
  ["never ran", task(), shell(neverRan), "needs-you"],
  ["finished without one", task(), shell(), "in-review"],
  ["finished, merged and closed", task(), shell({}, "merged", "closed"), "in-review"],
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
  // Nothing refreshes the saved states of an archived or deleted worker's pull requests.
  expect(stage(archived("merged", "open", null), null, "merged")).toBe("done");
  expect(stage(deleted("open"), null, "closed")).toBe("todo");
  expect(stage(deleted("merged", "open"), null, "closed")).toBe("in-review");
  expect(stage(deleted("open"), null, null)).toBe("in-review");
});
