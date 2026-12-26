import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeBlockingWorker } from "@t3tools/contracts/initiative";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { OrchestratorProjectionError, OrchestratorV2 } from "./Orchestrator.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { willResumeAfterLimit } from "./usageLimitRecovery.ts";

export const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

/** The nested threads below these ones, parents before their children. */
export function threadIdsBelow(
  threadIds: ReadonlyArray<ThreadId>,
  nested: ReadonlyArray<{ readonly threadId: ThreadId; readonly parentThreadId: ThreadId }>,
): ReadonlyArray<ThreadId> {
  const visited = new Set(threadIds);
  const queue = [...threadIds];
  for (let index = 0; index < queue.length; index += 1) {
    for (const child of nested) {
      if (child.parentThreadId !== queue[index] || visited.has(child.threadId)) continue;
      visited.add(child.threadId);
      queue.push(child.threadId);
    }
  }
  return queue.slice(threadIds.length);
}

type DelegatedWorkReads = Pick<
  ProjectionStoreV2Shape,
  | "getThreadRecords"
  | "getThreadShell"
  | "listAppOwnedChildThreadIds"
  | "listIdleAppOwnedChildThreadIds"
>;

/** What a delegated thread itself is doing, null once it is deleted. Part of its caller's span. */
const readOwnWork = Effect.fnUntraced(function* (
  projections: DelegatedWorkReads,
  threadId: ThreadId,
) {
  const shell = yield* projections.getThreadShell(threadId);
  if (shell === null || shell.deletedAt !== null) return null;
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
  });
  const isHeld = (run: (typeof runs)[number]) => run.status === "queued" && run.queueHeld === true;
  const inTurn = runs.some((run) => !isHeld(run));
  // A delegated thread's watch only waits on the host and is ended without waking it.
  const backgroundTasks = (shell.pendingBackgroundTasks ?? []).filter(
    (task) => !isPullRequestWatchTask(task),
  );
  return {
    title: shell.title,
    active: inTurn || backgroundWorkHoldsCompletion(backgroundTasks),
    hasHeldMessage: runs.some(isHeld),
    heldMessageIds: new Set(runs.filter(isHeld).map((run) => run.userMessageId)),
    inTurn,
    onlyQueued: runs.every((run) => run.status === "queued"),
    queuedMessageIds: new Set(
      runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
    ),
    runIds: new Set(runs.map((run) => run.id)),
    backgroundTasks,
    archived: shell.archivedAt !== null,
    hasOpenRequest: shell.pendingRuntimeRequest !== null,
  };
});

/**
 * Whether any thread this one delegated to, at any depth, is working. Unlike the task records,
 * this also sees a worker that is busy with a message of its own.
 */
export const hasActiveDelegatedWork = Effect.fn("DelegatedWork.hasActiveDelegatedWork")(function* (
  projections: DelegatedWorkReads,
  threadId: ThreadId,
) {
  const visited = new Set([threadId]);
  for (const parentId of visited) {
    const { subagents } = yield* projections.getThreadRecords(parentId, ["subagents"], {
      omitSettledSubagents: true,
    });
    if (hasRunningDelegatedTasks(subagents)) return true;
    const childIds = yield* projections.listAppOwnedChildThreadIds(parentId);
    if (childIds.length === 0) continue;
    const idle = new Set(yield* projections.listIdleAppOwnedChildThreadIds(parentId));
    for (const childId of childIds) {
      if (idle.has(childId) || visited.has(childId)) continue;
      const work = yield* readOwnWork(projections, childId);
      if (work === null) continue;
      if (work.active) return true;
      visited.add(childId);
    }
  }
  return false;
});

/**
 * The workers, at any depth, that run or whose task waits on a held message. This can be none while
 * `hasActiveDelegatedWork` still waits: a busy parent records only later that its worker stopped.
 */
export const listActiveDelegatedWorkers = Effect.fn("DelegatedWork.listActiveDelegatedWorkers")(
  function* (projections: DelegatedWorkReads, threadId: ThreadId) {
    const workers: Array<InitiativeBlockingWorker> = [];
    const visited = new Set([threadId]);
    for (const parentId of visited) {
      const { subagents } = yield* projections.getThreadRecords(parentId, ["subagents"], {
        omitSettledSubagents: true,
      });
      const childIds = yield* projections.listAppOwnedChildThreadIds(parentId);
      if (childIds.length === 0) continue;
      const idle = new Set(yield* projections.listIdleAppOwnedChildThreadIds(parentId));
      for (const childId of childIds) {
        if (visited.has(childId)) continue;
        const recorded = hasRunningDelegatedTasks(
          subagents.filter((task) => task.childThreadId === childId),
        );
        if (idle.has(childId) && !recorded) continue;
        const work = yield* readOwnWork(projections, childId);
        if (work === null) continue;
        visited.add(childId);
        if (work.active || (recorded && work.hasHeldMessage)) {
          workers.push({ id: childId, title: work.title, hasQueuedMessage: !work.active });
        }
      }
    }
    return workers;
  },
);

/**
 * Whether the thread's turn can't go on until the user answers. The shell can't tell: it shows one
 * request of several, and calls a link card blocking although its agent doesn't wait for it.
 */
const isBlockedByRequest = Effect.fnUntraced(function* (
  projections: DelegatedWorkReads,
  threadId: ThreadId,
  liveRunIds: ReadonlySet<RunId>,
) {
  const { runtimeRequests, turnItems } = yield* projections.getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems"],
    {
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["secret_request"],
      turnItemStatuses: ["waiting"],
    },
  );
  return (
    runtimeRequests.some(
      (request) =>
        request.status === "pending" &&
        // The user is never shown this one.
        request.kind !== "auth_refresh" &&
        request.responseCapability.type !== "message",
    ) || turnItems.some((item) => item.runId !== null && liveRunIds.has(item.runId))
  );
});

interface OccupiedWorkerReads {
  readonly projections: ProjectionStoreV2Shape;
  readonly orchestrator: Pick<
    OrchestratorV2["Service"],
    "restartContinuationOwed" | "owesTurnAfterRun" | "usageLimitHoldsQueue"
  >;
  /** Read after the limit it is for, which settings read earlier can miss. */
  readonly limitSettings: Effect.Effect<
    Parameters<typeof willResumeAfterLimit>[2],
    ServerSettingsError
  >;
}

type OwnWork = NonNullable<Effect.Success<ReturnType<typeof readOwnWork>>>;

/** Whether a worker with no turn of its own gets one without the user. */
const willGoOn = Effect.fnUntraced(function* (
  { projections, orchestrator, limitSettings }: OccupiedWorkerReads,
  threadId: ThreadId,
  work: OwnWork,
  isStuck: (helperId: ThreadId) => boolean,
) {
  // Stop's own read, which keeps the older runs that still owe a wake or a continuation.
  const { runs, subagents } = yield* projections.getThreadRecords(threadId, ["runs", "subagents"], {
    stopRunIds: [],
    omitSettledSubagents: true,
  });
  // Also when the helper the wake tells of is gone, but not when the wake itself is held.
  const isWoken = runs.some((run) => {
    const delivery = run.delegatedCompletion?.delivery;
    return (
      run.status !== "rolled_back" &&
      delivery != null &&
      !work.heldMessageIds.has(delivery.messageId)
    );
  });
  if (isWoken) return true;
  const tasks = work.backgroundTasks.filter((pending) => {
    if (pending.needsUserAction === true) return false;
    const task = subagents.find(
      (candidate) => candidate.id === pending.taskId && candidate.origin === "app_owned",
    );
    // A finished helper's result is on its way only as the delivery above. One that waits for the
    // user, or is gone, can leave its task open with nothing working.
    return (
      task === undefined ||
      (isOrchestrationV2WorkActive(task.status) &&
        !(task.childThreadId !== null && isStuck(task.childThreadId)))
    );
  });
  if (backgroundWorkHoldsCompletion(tasks)) return true;
  const ended = runs.filter((run) => !work.runIds.has(run.id));
  if (Option.isSome(yield* Effect.findFirst(ended, orchestrator.restartContinuationOwed))) {
    return true;
  }
  const latest = latestExecutedRun(runs);
  if (latest === null) return false;
  if (yield* orchestrator.owesTurnAfterRun(latest)) return true;
  return (
    latest.status === "failed" &&
    (yield* willResumeAfterLimit(projections, threadId, yield* limitSettings))
  );
});

interface WorkerState {
  /** Something works in the thread or in a helper below it. */
  readonly busy: boolean;
  readonly blocked: boolean;
  /** Nothing goes on until the user acts, in the thread itself or below it. */
  readonly stalled: boolean;
}

/**
 * The direct workers in which something goes on without the user. A question that a worker can't
 * go on without frees its slot even while its helpers run, so it doesn't stop everything else.
 * Run it in one read transaction: a worker that changes between two reads can look idle in both.
 */
export const countOccupiedWorkers = Effect.fn("DelegatedWork.countOccupiedWorkers")(function* (
  reads: OccupiedWorkerReads,
  threadId: ThreadId,
) {
  const { projections } = reads;
  const visited = new Set([threadId]);
  const gone = new Set<ThreadId>();
  const readWorkers = Effect.fnUntraced(function* (
    parentId: ThreadId,
  ): Effect.fn.Return<
    ReadonlyMap<ThreadId, WorkerState>,
    Effect.Error<ReturnType<typeof willGoOn>> | OrchestratorProjectionError
  > {
    const states = new Map<ThreadId, WorkerState>();
    const childIds = yield* projections.listAppOwnedChildThreadIds(parentId);
    if (childIds.length === 0) return states;
    const idle = new Set(
      yield* projections.listIdleAppOwnedChildThreadIds(parentId, { owedNoTurn: true }),
    );
    for (const childId of childIds) {
      if (idle.has(childId) || visited.has(childId)) continue;
      visited.add(childId);
      let work = yield* readOwnWork(projections, childId);
      if (work === null || work.archived) {
        gone.add(childId);
        continue;
      }
      if (
        work.inTurn &&
        work.onlyQueued &&
        (yield* reads.orchestrator.usageLimitHoldsQueue(childId))
      ) {
        // The same as held, until the limited turn is resumed.
        work = {
          ...work,
          inTurn: false,
          hasHeldMessage: true,
          heldMessageIds: work.queuedMessageIds,
        };
      }
      const blocked =
        work.hasOpenRequest && (yield* isBlockedByRequest(projections, childId, work.runIds));
      const helpers = yield* readWorkers(childId);
      const helping = [...helpers.values()];
      const busy =
        helping.some((helper) => helper.busy) ||
        (!blocked &&
          (work.inTurn ||
            (yield* willGoOn(
              reads,
              childId,
              work,
              (helperId) => gone.has(helperId) || helpers.get(helperId)?.stalled === true,
            ))));
      states.set(childId, {
        busy,
        blocked,
        stalled:
          !busy &&
          (work.hasOpenRequest ||
            work.hasHeldMessage ||
            backgroundWorkNeedsUserAction(work.backgroundTasks) ||
            helping.some((helper) => helper.stalled)),
      });
    }
    return states;
  });
  const workers = yield* readWorkers(threadId);
  return [...workers.values()].filter((worker) => worker.busy && !worker.blocked).length;
});
