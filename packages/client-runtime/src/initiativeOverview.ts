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

export interface InitiativeWorkerRow {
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

interface WorkerPullRequest {
  readonly number: number;
  /** Null while unknown. */
  readonly state: PullRequestState | null;
  readonly stacked: boolean;
  /** Approved, with no check left to pass, and nothing known that prevents the merge. */
  readonly ready: boolean;
  readonly mergedAt: string | null;
}

/** The pull requests that say where a worker stands: those it links, and else its branch's. */
function workerPullRequests(
  thread: EnvironmentThreadShell,
  branchPullRequestState: ReadBranchPullRequestState,
): ReadonlyArray<WorkerPullRequest> {
  const linked = visibleThreadPullRequests(thread.pullRequests);
  const branch = thread.branchPullRequest;
  const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
  const isOnBranch = (link: (typeof linked)[number]) =>
    branchKey !== null && threadPullRequestKeysEqual(link, branchKey);
  const all = linked.map((link): WorkerPullRequest => {
    const {
      state = null,
      reviewDecision,
      checksState,
      isDraft,
      mergeability,
      mergedAt = null,
    } = link.snapshot ?? {};
    return {
      number: link.number,
      state,
      stacked: isOnlyInStack(link, thread.branch) && !isOnBranch(link),
      // An older server leaves the checks out, which is not the same as having none.
      ready:
        reviewDecision === "approved" &&
        (checksState === "passing" || checksState === null) &&
        isDraft !== true &&
        mergeability !== "conflicting",
      mergedAt,
    };
  });
  const isUnderWay = ({ state, stacked }: WorkerPullRequest) =>
    (state ?? "open") === "open" && !stacked;
  if (!branch || all.some(isUnderWay) || linked.some(isOnBranch)) return all;
  const state = branchPullRequestState(branch);
  return [...all, { number: branch.number, state, stacked: false, ready: false, mergedAt: null }];
}

/** The task's own saved pull requests that its worker's thread does not have, dismissed or not. */
function savedPullRequests(
  thread: EnvironmentThreadShell,
  taskWorker: InitiativeTaskWorker | undefined,
): InitiativeTaskWorker["pullRequests"] {
  if (!taskWorker?.pullRequests.length) return [];
  const known = new Set(thread.pullRequests.map(threadPullRequestKeyOf));
  if (thread.branchPullRequest) {
    known.add(threadPullRequestKeyOf(legacyThreadPullRequestKey(thread.branchPullRequest)));
  }
  return taskWorker.pullRequests.filter(
    (pr) => !pr.stacked && !known.has(threadPullRequestKeyOf(legacyThreadPullRequestKey(pr))),
  );
}

/**
 * What the pull requests of finished work wait for: a review or checks, a merge once none is left
 * to pass, or nothing. `unknown` when none is known to be waiting and one could not be read.
 */
export type InitiativeReview = "awaiting" | "ready" | "unknown" | "none";

export function initiativeReview(
  pullRequests: ReadonlyArray<Pick<WorkerPullRequest, "state"> & { readonly ready?: boolean }>,
): InitiativeReview {
  const open = pullRequests.filter(({ state }) => state === "open");
  if (open.some(({ ready }) => ready !== true)) return "awaiting";
  if (pullRequests.some(({ state }) => state === null)) return "unknown";
  return open.length > 0 ? "ready" : "none";
}

export function initiativeWorkerReview(
  shell: OrchestrationV2ThreadShell,
  branchPullRequestState: ReadBranchPullRequestState,
  taskWorker: InitiativeTaskWorker,
): InitiativeReview {
  const thread = presentThreadShell(ANY_ENVIRONMENT, shell);
  return initiativeReview(
    ownPullRequests<Pick<WorkerPullRequest, "state" | "stacked"> & { readonly ready?: boolean }>([
      ...workerPullRequests(thread, branchPullRequestState),
      ...savedPullRequests(thread, taskWorker).map(({ state }) => ({ state, stacked: false })),
    ]),
  );
}

/** When a worker that is done became so: settled, or its last pull request merged. Null if unknown. */
export function initiativeWorkerCompletedAt(shell: OrchestrationV2ThreadShell): string | null {
  const thread = presentThreadShell(ANY_ENVIRONMENT, shell);
  const own = ownPullRequests(workerPullRequests(thread, UNKNOWN_STATE));
  const merges = own.map(({ state, mergedAt }) =>
    state === "merged" && mergedAt !== null ? Date.parse(mergedAt) : Number.NaN,
  );
  const settledAt =
    thread.settledOverride === "settled" && thread.settledAt !== null
      ? Date.parse(thread.settledAt)
      : Number.NaN;
  const times = [settledAt, merges.length === 0 ? Number.NaN : Math.max(...merges)].filter(
    (time) => !Number.isNaN(time),
  );
  return times.length === 0 ? null : DateTime.formatIso(DateTime.makeUnsafe(Math.min(...times)));
}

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
  if (shell.asksCoordinator === true) return { group: "working", reason: null };
  // One found a moment ago, or that could not be read, has no state; it is almost always open.
  const all = workerPullRequests(thread, branchPullRequestState).map((pr) => ({
    ...pr,
    state: pr.state ?? "open",
  }));
  // A thread link supersedes the task snapshot for the same PR, including a dismissed link.
  const saved = shell.status === "interrupted" ? savedPullRequests(thread, taskWorker) : [];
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

/** The pull requests a worker links as its own work, by identity. */
const ownPullRequestKeys = (shell: OrchestrationV2ThreadShell) =>
  visibleThreadPullRequests(shell.pullRequests ?? [])
    .filter((link) => !isOnlyInStack(link, shell.branch))
    .map(threadPullRequestKeyOf);

const completedAtMs = ({ latestRunCompletedAt }: OrchestrationV2ThreadShell) =>
  latestRunCompletedAt == null ? null : DateTime.toEpochMillis(latestRunCompletedAt);

/**
 * Whether `next` was started after `failed` had ended, in the same role on the same pull requests,
 * and completed. Titles prove nothing, and reviewers that ran side by side don't replace each other.
 */
export function replacesFailedWorker(failed: InitiativeWorkerRow, next: InitiativeWorkerRow) {
  const endedAt = completedAtMs(failed.shell);
  const { role } = failed.shell.lineage;
  if (
    (failed.reason !== "failed" && failed.reason !== "limited") ||
    failed.shell.hasActionableProposedPlan ||
    endedAt === null ||
    role === undefined ||
    next.shell.lineage.role !== role ||
    next.shell.status !== "completed" ||
    next.shell.lastTurnFailed === true ||
    next.reason === "approval" ||
    next.reason === "answer" ||
    isLiveSubagentShell(next.shell) ||
    DateTime.toEpochMillis(next.shell.createdAt) < endedAt
  ) {
    return false;
  }
  const keys = ownPullRequestKeys(failed.shell);
  const nextKeys = new Set(ownPullRequestKeys(next.shell));
  return keys.length > 0 && keys.every((key) => nextKeys.has(key));
}
