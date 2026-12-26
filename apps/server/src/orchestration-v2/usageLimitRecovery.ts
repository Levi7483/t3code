import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/** Whether a thread that hit its usage limit will resume by itself, armed for it already or not yet. */
export const willResumeAfterLimit = Effect.fnUntraced(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2Shape,
    "getLimitRecoveryCandidates" | "hasRunInterruptRequest"
  >,
  threadId: ThreadId,
  settings: {
    readonly autoResumeLimitedThreads: boolean;
    readonly snoozeLimitedThreads: boolean;
  },
) {
  const now = yield* DateTime.now;
  const [candidate] = yield* projections.getLimitRecoveryCandidates({
    threadId,
    now,
    autoResume: settings.autoResumeLimitedThreads,
    snooze: settings.snoozeLimitedThreads,
    includePendingResumes: true,
  });
  if (candidate === undefined) return false;
  const recovery = candidate.limitRecovery;
  if (
    recovery?.autoResume &&
    recovery.runId === candidate.latestRunId &&
    recovery.resetAt === candidate.usageLimitResetAt
  )
    return true;
  const arm = limitRecoveryCommand(
    candidate,
    settings.autoResumeLimitedThreads,
    DateTime.toEpochMillis(now),
    settings.snoozeLimitedThreads,
  );
  return (
    arm?.type === "thread.metadata.update" &&
    arm.limitRecovery?.autoResume === true &&
    !(yield* projections.hasRunInterruptRequest(threadId, arm.limitRecovery.runId))
  );
});
