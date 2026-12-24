import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import { type PendingSubagentRequest, presentThreadShell } from "./state/models.ts";
import { resolveThreadActivityTimestamp } from "./state/threadSort.ts";
import { resolveThreadListStatus } from "./state/threadStatus.ts";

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

/** The one group a worker is in: the first that fits, in the order checked here. */
export function initiativeWorkerPlacement(
  shell: OrchestrationV2ThreadShell,
  /** What a thread below the worker waits on you for. */
  pendingSubagentRequest: PendingSubagentRequest | null = null,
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
  const pullRequests = visibleThreadPullRequests(thread.pullRequests);
  const allMerged =
    pullRequests.length > 0 && pullRequests.every(({ snapshot }) => snapshot?.state === "merged");
  if (shell.settledOverride === "settled" || (shell.settledOverride !== "active" && allMerged)) {
    return { group: "resolved", reason: null };
  }
  // A pull request linked a moment ago has no state yet; it is almost always open.
  const open = pullRequests.find(({ snapshot }) => snapshot === null || snapshot.state === "open");
  return open === undefined
    ? { group: "idle", reason: null }
    : { group: "ready", reason: { pullRequest: open.number } };
}

/** The groups that have workers, in reading order, each with the newest activity first. */
export function groupInitiativeWorkers(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  pendingSubagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map(),
): ReadonlyArray<{
  readonly group: InitiativeGroup;
  readonly workers: ReadonlyArray<InitiativeWorkerRow>;
}> {
  const placed = shells.map((shell) => {
    const thread = presentThreadShell(ANY_ENVIRONMENT, shell);
    const activityAt = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
    return {
      ...initiativeWorkerPlacement(shell, pendingSubagentRequests.get(shell.id)),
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
