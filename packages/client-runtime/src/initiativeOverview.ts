import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";

import { type PendingSubagentRequest, presentThreadShell } from "./state/models.ts";
import { resolveThreadActivityTimestamp } from "./state/threadSort.ts";
import { resolveThreadListStatus } from "./state/threadStatus.ts";
import { branchPullRequestFallback, visibleThreadPullRequests } from "./threadPullRequests.ts";

export type InitiativeGroup = "waiting" | "ready" | "working" | "idle" | "resolved";

/** What a row says next to its title, or null when its group says it all. */
export type InitiativeWorkerReason =
  | "approval"
  | "answer"
  | "failed"
  | "limited"
  | { readonly pullRequest: number }
  | null;

interface InitiativeWorkerRow {
  readonly shell: OrchestrationV2ThreadShell;
  readonly reason: InitiativeWorkerReason;
  /** When the worker last did something, as an ISO time. */
  readonly activityAt: string;
}

const DISPLAY_ORDER: ReadonlyArray<InitiativeGroup> = [
  "waiting",
  "ready",
  "working",
  "idle",
  "resolved",
];

// Presenting a shell needs an environment, but nothing read from it here depends on which one.
const ANY_ENVIRONMENT = EnvironmentId.make("initiative");

/** The threads the coordinator delegated to; what those delegate further is not listed. */
export function initiativeWorkers(
  coordinatorId: ThreadId,
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return shells.filter(
    (shell) =>
      shell.lineage.parentThreadId === coordinatorId &&
      shell.lineage.relationshipToParent === "subagent" &&
      !isProviderNativeSubagentThread(shell) &&
      shell.archivedAt === null &&
      shell.deletedAt === null,
  );
}

/**
 * Reads the state of a pull request known only from a worker's branch, null while it is unknown.
 * Asked only for a worker whose group depends on it.
 */
type ReadBranchPullRequestState = (pullRequest: ThreadLinkedPullRequest) => PullRequestState | null;

const UNKNOWN_STATE: ReadBranchPullRequestState = () => null;

/** The one group a worker is in: the first that fits, in the order checked here. */
export function initiativeWorkerPlacement(
  shell: OrchestrationV2ThreadShell,
  /** What a thread below the worker waits on you for. */
  pendingSubagentRequest: PendingSubagentRequest | null = null,
  branchPullRequestState = UNKNOWN_STATE,
): {
  readonly group: InitiativeGroup;
  readonly reason: InitiativeWorkerReason;
} {
  const thread = presentThreadShell(ANY_ENVIRONMENT, shell, pendingSubagentRequest);
  switch (resolveThreadListStatus(thread)) {
    case "approval":
      return { group: "waiting", reason: "approval" };
    case "input":
    case "action":
    case "request":
      return { group: "waiting", reason: "answer" };
    case "failed":
      return { group: "waiting", reason: "failed" };
    case "limited":
      return { group: "waiting", reason: "limited" };
    case "preparing":
    case "working":
    case "waiting":
      return { group: "working", reason: null };
  }
  if (shell.settledOverride === "settled") return { group: "resolved", reason: null };
  const branch = branchPullRequestFallback(thread);
  const pullRequests =
    branch === null
      ? visibleThreadPullRequests(thread.pullRequests).map(({ number, snapshot }) => ({
          number,
          state: snapshot?.state ?? null,
        }))
      : [{ number: branch.number, state: branchPullRequestState(branch) }];
  const allMerged =
    pullRequests.length > 0 && pullRequests.every(({ state }) => state === "merged");
  if (shell.settledOverride !== "active" && allMerged) return { group: "resolved", reason: null };
  // One found a moment ago, or that could not be read, has no state; it is almost always open.
  const open = pullRequests.find(({ state }) => state === null || state === "open");
  return open === undefined
    ? { group: "idle", reason: null }
    : { group: "ready", reason: { pullRequest: open.number } };
}

/** The groups that have workers, in reading order, each with the newest activity first. */
export function groupInitiativeWorkers(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  pendingSubagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map(),
  branchPullRequestState = UNKNOWN_STATE,
): ReadonlyArray<{
  readonly group: InitiativeGroup;
  readonly workers: ReadonlyArray<InitiativeWorkerRow>;
}> {
  const placed = shells.map((shell) => {
    const thread = presentThreadShell(ANY_ENVIRONMENT, shell);
    const activityAt = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
    return {
      ...initiativeWorkerPlacement(
        shell,
        pendingSubagentRequests.get(shell.id),
        branchPullRequestState,
      ),
      shell,
      activityAt,
    };
  });
  placed.sort((left, right) => Date.parse(right.activityAt) - Date.parse(left.activityAt));
  return DISPLAY_ORDER.flatMap((group) => {
    const workers = placed.filter((worker) => worker.group === group);
    return workers.length === 0 ? [] : [{ group, workers }];
  });
}
