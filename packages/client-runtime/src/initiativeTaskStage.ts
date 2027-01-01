import {
  ownPullRequests,
  type InitiativeTask,
  type InitiativeTaskWorker,
} from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { TaskHold } from "@t3tools/shared/initiativeHolds";

import {
  initiativeWorkerPlacement,
  type ReadBranchPullRequestState,
} from "./initiativeOverview.ts";
import type { PendingSubagentRequest } from "./state/models.ts";

export type InitiativeTaskStage =
  | "todo"
  /** Approved, and waiting to start. */
  | "queued"
  /** Approved, and something else than a free worker has to come first. */
  | "blocked"
  | "working"
  | "needs-you"
  | "in-review"
  | "done"
  | "canceled";

/** For a task that nothing works on. */
function stageWithoutWorker(
  { linear, plan }: Pick<InitiativeTask, "linear" | "plan">,
  hold: TaskHold | undefined,
): InitiativeTaskStage | null {
  if (linear?.outcome != null) return linear.outcome;
  if (hold?.state === "blocked") return "blocked";
  if (plan?.queued !== true) return null;
  return plan.problem === undefined ? "queued" : "needs-you";
}

/** Whether settling an archived or deleted worker still puts its task under Done. */
export const isSettledGone = ({ gone, resolved, lastTurnFailed }: InitiativeTaskWorker) =>
  // The server starts over with the task of a deleted worker that failed.
  gone !== null && resolved && !(gone === "deleted" && lastTurnFailed === true);

/** Where a task stands: the first that fits. Null while that is not known yet. */
export function initiativeTaskStage(
  task: Pick<InitiativeTask, "resolution" | "worker" | "linear" | "plan">,
  /** The worker's thread, null while it is not loaded. Never pass a stand-in. */
  workerShell: OrchestrationV2ThreadShell | null,
  /** What a thread below the worker waits on you for. */
  pendingSubagentRequest: PendingSubagentRequest | null = null,
  /** Also asked for what an archived or deleted worker left unmerged, which nothing refreshes. */
  readPullRequestState: ReadBranchPullRequestState = () => null,
  /** What holds it back, from `taskHolds`. Without it, a blocked task counts as queued. */
  hold?: TaskHold,
): InitiativeTaskStage | null {
  const { resolution, worker } = task;
  if (resolution !== null) return resolution.outcome;
  if (worker === null) return stageWithoutWorker(task, hold) ?? "todo";
  if (worker.gone !== null) {
    const states = ownPullRequests(worker.pullRequests).map((pullRequest) =>
      pullRequest.state === "merged"
        ? "merged"
        : (readPullRequestState(pullRequest) ?? pullRequest.state ?? "open"),
    );
    const allMerged = states.length > 0 && states.every((state) => state === "merged");
    if (isSettledGone(worker) || allMerged) return "done";
    if (worker.gone === "archived") return "in-review";
    // Without plan approval, a deleted worker's task stays where that worker left it.
    const planned = task.plan === undefined ? null : stageWithoutWorker(task, hold);
    return planned ?? (states.some((state) => state !== "closed") ? "in-review" : "todo");
  }
  if (workerShell === null) return null;
  switch (
    initiativeWorkerPlacement(workerShell, pendingSubagentRequest, readPullRequestState, worker)
      .group
  ) {
    case "waiting":
      return "needs-you";
    case "working":
      return "working";
    case "resolved":
      return "done";
    case "ready":
      return "in-review";
    case "idle":
      return worker.unfinished ? "needs-you" : "in-review";
  }
}
