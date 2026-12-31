import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type InitiativeTaskWorker, ownPullRequests } from "@t3tools/contracts/initiativeTask";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import { isOnlyInStack } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";

import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "./state/models.ts";
import { resolveThreadActivityTimestamp } from "./state/threadSort.ts";
import { resolveThreadListStatus } from "./state/threadStatus.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "./threadPullRequests.ts";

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
  /** What a thread below the worker waits on you for. */
  readonly pendingSubagentRequest: PendingSubagentRequest | null;
  /** The threads below the worker that wait on you. */
  readonly askingBelow: ReadonlyArray<EnvironmentThreadShell>;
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
export type ReadBranchPullRequestState = (
  pullRequest: ThreadLinkedPullRequest,
) => PullRequestState | null;

const UNKNOWN_STATE: ReadBranchPullRequestState = () => null;

/** The one group a worker is in: the first that fits, in the order checked here. */
export function initiativeWorkerPlacement(
  shell: OrchestrationV2ThreadShell,
  /** What a thread below the worker waits on you for. */
  pendingSubagentRequest: PendingSubagentRequest | null = null,
  branchPullRequestState = UNKNOWN_STATE,
  taskWorker?: InitiativeTaskWorker,
): {
  readonly group: InitiativeGroup;
  readonly reason: InitiativeWorkerReason;
} {
  const thread = presentThreadShell(
    ANY_ENVIRONMENT,
    shell.lastTurnFailed ? { ...shell, status: "failed" } : shell,
    pendingSubagentRequest,
  );
  const status = resolveThreadListStatus(thread);
  switch (status) {
    case "approval":
      return { group: "waiting", reason: "approval" };
    case "input":
    case "action":
    case "request":
      return { group: "waiting", reason: "answer" };
    case "preparing":
    case "working":
    case "waiting":
      return { group: "working", reason: null };
  }
  if (shell.settledOverride === "settled") return { group: "resolved", reason: null };
  if (status === "failed" || status === "limited") return { group: "waiting", reason: status };
  const linked = visibleThreadPullRequests(thread.pullRequests);
  // One found a moment ago, or that could not be read, has no state; it is almost always open.
  const branch = thread.branchPullRequest;
  const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
  const isOnBranch = (link: (typeof linked)[number]) =>
    branchKey !== null && threadPullRequestKeysEqual(link, branchKey);
  const all: Array<{ number: number; state: PullRequestState; stacked: boolean }> = linked.map(
    (link) => ({
      number: link.number,
      state: link.snapshot?.state ?? "open",
      stacked: isOnlyInStack(link, thread.branch) && !isOnBranch(link),
    }),
  );
  if (
    branch &&
    !all.some(({ state, stacked }) => state === "open" && !stacked) &&
    !linked.some(isOnBranch)
  ) {
    const state = branchPullRequestState(branch) ?? "open";
    all.push({ number: branch.number, state, stacked: false });
  }
  // A thread link supersedes the task snapshot for the same PR, including a dismissed link.
  let saved: InitiativeTaskWorker["pullRequests"] = [];
  if (shell.status === "interrupted" && taskWorker?.pullRequests.length) {
    const known = new Set(thread.pullRequests.map(threadPullRequestKeyOf));
    if (branchKey) known.add(threadPullRequestKeyOf(branchKey));
    saved = taskWorker.pullRequests.filter(
      (pr) => !pr.stacked && !known.has(threadPullRequestKeyOf(legacyThreadPullRequestKey(pr))),
    );
  }
  const pullRequests = saved.length > 0 ? all.filter((pr) => !pr.stacked) : ownPullRequests(all);
  const open = pullRequests.find(({ state }) => state === "open");
  if (open !== undefined) return { group: "ready", reason: { pullRequest: open.number } };
  const allMerged = pullRequests.every((pr) => pr.state === "merged");
  if (shell.status === "interrupted") {
    const merged =
      (saved.length > 0 || all.some((pr) => !pr.stacked)) &&
      allMerged &&
      saved.every((pr) => pr.state === "merged");
    const inactive =
      !isLiveSubagentShell(shell) &&
      shell.activeRunId === null &&
      thread.runningSubagentCount === 0 &&
      !shell.hasActionableProposedPlan &&
      !shell.handoffBlocked;
    return {
      group:
        merged && inactive && shell.settledOverride !== "active" && !taskWorker?.lastTurnFailed
          ? "resolved"
          : "idle",
      reason: null,
    };
  }
  return {
    group:
      shell.settledOverride !== "active" && pullRequests.length > 0 && allMerged
        ? "resolved"
        : "idle",
    reason: null,
  };
}

/** A thread's summary holds only its newest request, so an older one still open is not seen here. */
export const workerAskedAtMs = ({ shell, askingBelow, activityAt }: InitiativeWorkerRow) => {
  const askedAt = [shell, ...askingBelow.map(({ source }) => source)].flatMap(
    ({ pendingRuntimeRequest }) =>
      pendingRuntimeRequest === null
        ? []
        : [DateTime.toEpochMillis(pendingRuntimeRequest.createdAt)],
  );
  return askedAt.length === 0 ? Date.parse(activityAt) : Math.min(...askedAt);
};

/**
 * The groups that have workers, in reading order, each with the newest activity first. Workers
 * waiting on you come oldest request first.
 */
export function groupInitiativeWorkers(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  pendingSubagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map(),
  branchPullRequestState = UNKNOWN_STATE,
  /** Asked only for a worker with a pending subagent request. */
  threadsAskingBelow: (worker: ThreadId) => ReadonlyArray<EnvironmentThreadShell> = () => [],
): ReadonlyArray<{
  readonly group: InitiativeGroup;
  readonly workers: ReadonlyArray<InitiativeWorkerRow>;
}> {
  const placed = shells.map((shell) => {
    const thread = presentThreadShell(ANY_ENVIRONMENT, shell);
    const activityAt = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
    const pendingSubagentRequest = pendingSubagentRequests.get(shell.id) ?? null;
    return {
      ...initiativeWorkerPlacement(shell, pendingSubagentRequest, branchPullRequestState),
      shell,
      pendingSubagentRequest,
      askingBelow: pendingSubagentRequest === null ? [] : threadsAskingBelow(shell.id),
      activityAt,
    };
  });
  placed.sort((left, right) => Date.parse(right.activityAt) - Date.parse(left.activityAt));
  return DISPLAY_ORDER.flatMap((group) => {
    const workers = placed.filter((worker) => worker.group === group);
    if (group === "waiting")
      workers.sort((left, right) => workerAskedAtMs(left) - workerAskedAtMs(right));
    return workers.length === 0 ? [] : [{ group, workers }];
  });
}
