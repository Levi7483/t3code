import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeBlockingWorker } from "@t3tools/contracts/initiative";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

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
  return {
    title: shell.title,
    active:
      runs.some((run) => !isHeld(run)) ||
      // A delegated thread's watch only waits on the host and is ended without waking it.
      backgroundWorkHoldsCompletion(
        (shell.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
      ),
    hasHeldMessage: runs.some(isHeld),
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
 * The workers, at any depth, that `hasActiveDelegatedWork` waits for. A parent that is itself busy
 * has not recorded yet that its worker stopped, so a task record alone does not name one.
 */
export const listActiveDelegatedWorkers = Effect.fn("DelegatedWork.listActiveDelegatedWorkers")(
  function* (projections: DelegatedWorkReads, threadId: ThreadId) {
    const workers: Array<InitiativeBlockingWorker> = [];
    const recordedOnly: Array<InitiativeBlockingWorker> = [];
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
        const worker = { id: childId, title: work.title, hasQueuedMessage: false };
        if (work.active) workers.push(worker);
        else if (recorded && work.hasHeldMessage) {
          workers.push({ ...worker, hasQueuedMessage: true });
        } else if (recorded) recordedOnly.push(worker);
      }
    }
    // Something still blocks, so name the best guess rather than nothing.
    return workers.length > 0 ? workers : recordedOnly;
  },
);
