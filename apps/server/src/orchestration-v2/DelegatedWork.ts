import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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

/**
 * Whether any thread this one delegated to, at any depth, is working. Unlike the task records,
 * this also sees a worker that is busy with a message of its own.
 */
export const hasActiveDelegatedWork = Effect.fn("DelegatedWork.hasActiveDelegatedWork")(function* (
  projections: Pick<
    ProjectionStoreV2Shape,
    | "getThreadRecords"
    | "getThreadShell"
    | "listAppOwnedChildThreadIds"
    | "listIdleAppOwnedChildThreadIds"
  >,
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
      const shell = yield* projections.getThreadShell(childId);
      if (shell === null || shell.deletedAt !== null) continue;
      const { runs } = yield* projections.getThreadRecords(childId, ["runs"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      });
      if (
        runs.some((run) => run.status !== "queued" || run.queueHeld !== true) ||
        // A delegated thread's watch only waits on the host and is ended without waking it.
        backgroundWorkHoldsCompletion(
          (shell.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
        )
      ) {
        return true;
      }
      visited.add(childId);
    }
  }
  return false;
});
