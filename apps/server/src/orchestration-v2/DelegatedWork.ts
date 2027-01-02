import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeBlockingWorker } from "@t3tools/contracts/initiative";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
    provider: { projectId: shell.projectId, instanceId: shell.modelSelection.instanceId },
    inTurn,
    active: inTurn || backgroundWorkHoldsCompletion(backgroundTasks),
    hasHeldMessage: runs.some(isHeld),
    isRunning: runs.some((run) => run.status !== "queued"),
    queuedRuns: runs.filter((run) => run.status === "queued"),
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
    "restartContinuationOwed" | "mayStillStartTurn" | "expectsTurnAfterRun" | "usageLimitHoldsQueue"
  >;
  /** Read after the limit it is for, which settings read earlier can miss. */
  readonly limitSettings: Effect.Effect<
    Parameters<typeof willResumeAfterLimit>[2],
    ServerSettingsError
  >;
  /** A limited worker of a provider that is switched off doesn't resume until it is on again. */
  readonly isProviderEnabled: (provider: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean, ServerSettingsError>;
}

type OwnWork = NonNullable<Effect.Success<ReturnType<typeof readOwnWork>>>;

/**
 * Whether a worker with no turn running goes on without the user. What is saved as coming counts
 * for as long as it is saved. Any other turn is only expected, and counts for a limited time.
 */
const readOutlook = Effect.fnUntraced(function* (
  { projections, orchestrator, limitSettings, isProviderEnabled }: OccupiedWorkerReads,
  threadId: ThreadId,
  work: OwnWork,
  isStuck: (helperId: ThreadId) => boolean,
) {
  // Stop's own read, which keeps the older runs that still owe a wake or a continuation.
  const { runs, subagents } = yield* projections.getThreadRecords(threadId, ["runs", "subagents"], {
    stopRunIds: [],
    omitSettledSubagents: true,
  });
  // Also when the helper the wake tells of is gone. A queued wake is one of the queued messages.
  const queuedMessageIds = new Set(work.queuedRuns.map((run) => run.userMessageId));
  const deliveries = runs.flatMap((run) => {
    const delivery = run.delegatedCompletion?.delivery;
    return run.status === "rolled_back" ||
      delivery == null ||
      queuedMessageIds.has(delivery.messageId)
      ? []
      : [delivery];
  });
  if (deliveries.some((delivery) => delivery.taskIds.length > 0)) return "goes on";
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
  if (backgroundWorkHoldsCompletion(tasks)) return "goes on";
  const ended = runs.filter((run) => !work.runIds.has(run.id));
  if (Option.isSome(yield* Effect.findFirst(ended, orchestrator.restartContinuationOwed))) {
    return "goes on";
  }
  const latest = latestExecutedRun(runs);
  if (
    latest?.status === "failed" &&
    (yield* willResumeAfterLimit(projections, threadId, yield* limitSettings)) &&
    (yield* isProviderEnabled(work.provider))
  ) {
    return "goes on";
  }
  const queued = work.queuedRuns.filter((run) => run.queueHeld !== true);
  if (!(yield* orchestrator.mayStillStartTurn(latest, queued))) return "over";
  const expectsTurn =
    // A wake whose results were all read can still lead to a turn, or stay saved for ever.
    deliveries.length > 0 ||
    (queued.length > 0 && !(yield* orchestrator.usageLimitHoldsQueue(threadId))) ||
    (latest !== null && (yield* orchestrator.expectsTurnAfterRun(latest)));
  return expectsTurn ? "goes on" : "just ended";
});

interface WorkerState {
  /** Something works in the thread or in a helper below it. */
  readonly busy: boolean;
  readonly blocked: boolean;
  /** Nothing goes on until the user acts, in the thread itself or below it. */
  readonly stalled: boolean;
  /** Its last turn ended too long ago for its task to still get a result by itself. */
  readonly over: boolean;
}

/**
 * Run it in one read transaction: a worker that changes between two reads can look idle in both.
 * `findsRequests` also finds what an otherwise idle worker asked and nobody answered. That takes no
 * slot and keeps no run going, so only what asks who isn't done sets it.
 */
const readWorkerStates = Effect.fnUntraced(function* (
  reads: OccupiedWorkerReads,
  threadId: ThreadId,
  findsRequests = false,
) {
  const { projections } = reads;
  const visited = new Set([threadId]);
  const gone = new Set<ThreadId>();
  const readWorkers = Effect.fnUntraced(function* (
    parentId: ThreadId,
  ): Effect.fn.Return<
    ReadonlyMap<ThreadId, WorkerState>,
    Effect.Error<ReturnType<typeof readOutlook>> | OrchestratorProjectionError
  > {
    const states = new Map<ThreadId, WorkerState>();
    const childIds = yield* projections.listAppOwnedChildThreadIds(parentId);
    if (childIds.length === 0) return states;
    const idle = new Set(
      yield* projections.listIdleAppOwnedChildThreadIds(parentId, {
        owedNoTurn: true,
        asksNothing: findsRequests,
      }),
    );
    for (const childId of childIds) {
      if (idle.has(childId) || visited.has(childId)) continue;
      visited.add(childId);
      const work = yield* readOwnWork(projections, childId);
      if (work === null || work.archived) {
        gone.add(childId);
        continue;
      }
      const blocked =
        work.hasOpenRequest && (yield* isBlockedByRequest(projections, childId, work.runIds));
      const helpers = yield* readWorkers(childId);
      const helping = [...helpers.values()];
      const isHelped = helping.some((helper) => helper.busy);
      const outlook =
        isHelped || blocked || work.isRunning
          ? null
          : yield* readOutlook(reads, childId, work, (helperId) => {
              const helper = helpers.get(helperId);
              return gone.has(helperId) || helper?.stalled === true || helper?.over === true;
            });
      const busy = isHelped || (!blocked && work.isRunning) || outlook === "goes on";
      states.set(childId, {
        busy,
        blocked,
        stalled:
          !busy &&
          (work.hasOpenRequest ||
            work.queuedRuns.length > 0 ||
            backgroundWorkNeedsUserAction(work.backgroundTasks) ||
            helping.some((helper) => helper.stalled)),
        over: outlook === "over",
      });
    }
    return states;
  });
  return yield* readWorkers(threadId);
});

/**
 * The direct workers in which something goes on without the user. A question that a worker can't
 * go on without frees its slot even while its helpers run, so it doesn't stop everything else.
 * Run it in one read transaction.
 */
export const countOccupiedWorkers = Effect.fn("DelegatedWork.countOccupiedWorkers")(function* (
  reads: OccupiedWorkerReads,
  threadId: ThreadId,
  except: ThreadId | null = null,
) {
  const workers = yield* readWorkerStates(reads, threadId);
  return [...workers].filter(([id, { busy, blocked }]) => id !== except && busy && !blocked).length;
});

/**
 * The direct workers that aren't done: those in which something goes on, and those that wait for
 * the user, in themselves or below. Goes by what each thread itself records, as its parent's task
 * can say that it runs long after it stopped. Run it in one read transaction.
 */
export const readUnfinishedWorkers = Effect.fn("DelegatedWork.readUnfinishedWorkers")(function* (
  reads: OccupiedWorkerReads,
  threadId: ThreadId,
) {
  const workers = yield* readWorkerStates(reads, threadId, true);
  return [...workers].flatMap(([id, { busy, blocked, stalled }]) =>
    busy || blocked || stalled
      ? [{ id, state: busy && !blocked ? ("working" as const) : ("needs-user" as const) }]
      : [],
  );
});

/** The ids of `readUnfinishedWorkers`. Run it in one read transaction. */
export const listUnfinishedWorkers = (reads: OccupiedWorkerReads, threadId: ThreadId) =>
  Effect.map(readUnfinishedWorkers(reads, threadId), (workers) => workers.map(({ id }) => id));

/**
 * Whether the thread and all it delegated to have stopped, so that only the user can start it
 * again. Run it in one read transaction, as with `countOccupiedWorkers`.
 */
export const hasThreadStopped = Effect.fn("DelegatedWork.hasThreadStopped")(function* (
  reads: OccupiedWorkerReads,
  threadId: ThreadId,
  role: "coordinator" | "worker",
  options: {
    /** Workers that wait for the user, in themselves or below, count as stopped. */
    readonly ignoresWaiting?: boolean;
    /** Only what the thread does itself counts, also while its workers go on. */
    readonly ignoresWorkers?: boolean;
  } = {},
) {
  const { projections } = reads;
  const work = yield* readOwnWork(projections, threadId);
  if (work === null || work.inTurn || work.hasHeldMessage) return false;
  if (options.ignoresWorkers === true) {
    const shell = yield* projections.getThreadShell(threadId);
    const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const workerTasks = new Set<string>(
      subagents.flatMap((task) => (task.origin === "app_owned" ? [task.id] : [])),
    );
    const own = (shell?.pendingBackgroundTasks ?? []).filter(
      ({ taskId }) => !workerTasks.has(taskId),
    );
    if (backgroundWorkHoldsCompletion(own)) return false;
    return (yield* readOutlook(reads, threadId, work, () => true)) !== "goes on";
  }
  const workers = yield* readWorkerStates(reads, threadId);
  if ([...workers.values()].some(({ busy, blocked }) => busy && !blocked)) return false;
  const waiting = new Set(
    [...workers].flatMap(([id, { blocked, stalled }]) =>
      options.ignoresWaiting === true && (blocked || stalled) ? [id] : [],
    ),
  );
  // Unlike a worker's, a coordinator's pull request watch wakes it.
  const pending =
    role === "coordinator"
      ? ((yield* projections.getThreadShell(threadId))?.pendingBackgroundTasks ?? [])
      : work.backgroundTasks;
  const isWaiting = (task: (typeof pending)[number]) =>
    task.kind === "subagent" && task.childThreadId != null && waiting.has(task.childThreadId);
  if (backgroundWorkHoldsCompletion(pending.filter((task) => !isWaiting(task)))) return false;
  if (waiting.size === 0 && (yield* hasActiveDelegatedWork(projections, threadId))) return false;
  return (yield* readOutlook(reads, threadId, work, (id) => waiting.has(id))) !== "goes on";
});
