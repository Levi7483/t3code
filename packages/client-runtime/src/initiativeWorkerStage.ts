import { InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { shellRuntime, threadRuntimeIsActive } from "./state/models.ts";

const isPhase = Schema.is(InitiativeWorkPhase);

export interface InitiativeWorkerActivity {
  /** What it is known to be doing, and since when as an ISO time. Null while that is unknown. */
  readonly stage: {
    readonly phase: Exclude<InitiativeWorkPhase, "other">;
    readonly startedAt: string;
    /**
     * 0 when the time is the stage's own. Otherwise this is how many reviewers run, and the time is
     * only that of the longest-running one: when the review began is not known.
     */
    readonly reviewers: number;
  } | null;
  readonly waitsFor:
    | { readonly kind: "tests"; readonly ahead: number }
    | { readonly kind: "reviewers" | "helpers"; readonly count: number }
    | { readonly kind: "background" }
    /** A thread that the server does not name, so nothing may say which. */
    | { readonly kind: "thread" }
    | null;
}

function stageOf(
  worker: OrchestrationV2ThreadShell,
  reviewers: ReadonlyArray<OrchestrationV2ThreadShell>,
  reported: ReadonlyArray<InitiativeWorkerStage>,
): InitiativeWorkerActivity["stage"] {
  // The list comes apart from the threads, so only the run that goes on now can have a stage.
  const report =
    worker.activeRunId === null
      ? undefined
      : reported.find(({ runId }) => runId === worker.activeRunId);
  const since = report === undefined ? -Infinity : Date.parse(report.startedAt);
  const reviews = reviewers.flatMap(({ activityRunStartedAt }) => {
    const startedAt = activityRunStartedAt && DateTime.toEpochMillis(activityRunStartedAt);
    return startedAt ? [startedAt] : [];
  });
  if (report?.phase !== "review" && reviews.some((startedAt) => startedAt > since)) {
    const startedAt = DateTime.formatIso(DateTime.makeUnsafe(Math.min(...reviews)));
    return { phase: "review", startedAt, reviewers: reviews.length };
  }
  return report !== undefined && isPhase(report.phase) && report.phase !== "other"
    ? { phase: report.phase, startedAt: report.startedAt, reviewers: 0 }
    : null;
}

function waitOf(
  worker: OrchestrationV2ThreadShell,
  reviewers: number,
  helpers: number,
): InitiativeWorkerActivity["waitsFor"] {
  if (worker.testQueue) return { kind: "tests", ahead: worker.testQueue.ahead };
  if (worker.activeRunId !== null) return worker.blockedOnThreadWait ? { kind: "thread" } : null;
  // The provider's own helpers are only in the worker's count.
  const count = Math.max(helpers, worker.runningSubagentCount ?? 0);
  if (count > 0) return { kind: count === reviewers ? "reviewers" : "helpers", count };
  return backgroundWorkHoldsCompletion(worker.pendingBackgroundTasks ?? [])
    ? { kind: "background" }
    : null;
}

/**
 * What a worker that is at work does, from what its current run `reported` and from the threads in
 * its initiative's `family`. Nothing is guessed from text or from how many helpers there were.
 */
export function initiativeWorkerActivity(
  worker: OrchestrationV2ThreadShell,
  family: ReadonlyArray<OrchestrationV2ThreadShell>,
  reported: ReadonlyArray<InitiativeWorkerStage>,
): InitiativeWorkerActivity {
  const helpers = family.filter(
    (thread) =>
      thread.lineage.parentThreadId === worker.id &&
      thread.lineage.relationshipToParent === "subagent" &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      threadRuntimeIsActive(shellRuntime(thread)),
  );
  const reviewers = helpers.filter(({ lineage }) => lineage.role === "review");
  return {
    stage: stageOf(worker, reviewers, reported),
    waitsFor: waitOf(worker, reviewers.length, helpers.length),
  };
}
