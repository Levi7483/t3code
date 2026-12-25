import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

import {
  initiativeWorkerPlacement,
  type ReadBranchPullRequestState,
} from "./initiativeOverview.ts";
import type { PendingSubagentRequest } from "./state/models.ts";

export type InitiativeTaskStage =
  | "todo"
  | "working"
  | "needs-you"
  | "in-review"
  | "done"
  | "canceled";

/** Where a task stands: the first that fits. Null while that is not known yet. */
export function initiativeTaskStage(
  task: Pick<InitiativeTask, "resolution" | "worker">,
  /** The worker's thread, null while it is not loaded. Never pass a stand-in. */
  workerShell: OrchestrationV2ThreadShell | null,
  /** What a thread below the worker waits on you for. */
  pendingSubagentRequest: PendingSubagentRequest | null = null,
  /** Also asked for what an archived or deleted worker left unmerged, which nothing refreshes. */
  readPullRequestState: ReadBranchPullRequestState = () => null,
): InitiativeTaskStage | null {
  const { resolution, worker } = task;
  if (resolution !== null) return resolution.outcome;
  if (worker === null) return "todo";
  if (worker.gone !== null) {
    const states = worker.pullRequests.map((pullRequest) =>
      pullRequest.state === "merged"
        ? "merged"
        : (readPullRequestState(pullRequest) ?? pullRequest.state ?? "open"),
    );
    const allMerged = states.length > 0 && states.every((state) => state === "merged");
    if (worker.resolved || allMerged) return "done";
    if (worker.gone === "archived") return "in-review";
    return states.some((state) => state !== "closed") ? "in-review" : "todo";
  }
  if (workerShell === null) return null;
  switch (
    initiativeWorkerPlacement(workerShell, pendingSubagentRequest, readPullRequestState).group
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
      if (workerShell.latestRunId === null || workerShell.status === "rolled_back") {
        return "needs-you";
      }
      // Asked before the status: a stop between a run's end and its checkpoint marks the finished
      // run interrupted, and a later one leaves it completed.
      if (worker.stoppedAfterTurn !== null) {
        return worker.stoppedAfterTurn === "waiting" ? "needs-you" : "in-review";
      }
      return workerShell.status === "interrupted" || workerShell.status === "cancelled"
        ? "needs-you"
        : "in-review";
  }
}
