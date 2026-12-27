import { CommandId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { hasPendingBackgroundSubagent } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";

import { followUpOwnerRun } from "./CommandPolicy.ts";

/** The coordinator as it was when its worker's modes and model were worked out. */
type ResolvedCoordinator = Pick<
  OrchestrationV2AppThread,
  "id" | "runtimeMode" | "interactionMode" | "modelSelection"
>;

/**
 * Set around the one dispatch that may delegate under a coordinator's last turn after that turn
 * has ended. Nothing outside the server can set it, unlike a field on the command.
 */
export const InitiativeWorkerStartDispatch = Context.Reference<ResolvedCoordinator | undefined>(
  "t3/orchestration-v2/InitiativeWorkerStartDispatch",
  { defaultValue: () => undefined },
);

const COMMAND_ID_PREFIX = "initiative-worker-start:";

export const initiativeWorkerCommandId = (commandId: CommandId) =>
  CommandId.make(`${COMMAND_ID_PREFIX}${commandId}`);

/** The thread of the worker that a start with this ID saves. */
export const initiativeWorkerThreadId = (commandId: CommandId) =>
  derive.delegatedTaskThread({ commandId: initiativeWorkerCommandId(commandId) });

const ID_SOURCE = { commandId: CommandId.make(COMMAND_ID_PREFIX) };
const THREAD_ID_PREFIX = derive.delegatedTaskThread(ID_SOURCE);
const TASK_ID_PREFIX = derive.delegatedTaskNode(ID_SOURCE);

/** Whether the server started this worker itself. Its ID is the only saved mark of that. */
export const isServerStartedWorker = (threadId: ThreadId) => threadId.startsWith(THREAD_ID_PREFIX);

/**
 * Whether this is the task such a worker was started for, not a follow-up to it. A Stop, pause or
 * archive that covers it disposes its delivery; the turn it hangs under, and that turn's cohort,
 * may have been stopped before it existed and say nothing about it. A client can give a follow-up
 * an ID like this one, but not the thread that goes with it.
 */
export const isServerStartedTask = (task: {
  readonly id: NodeId | string;
  readonly childThreadId?: ThreadId | null | undefined;
}) =>
  task.id.startsWith(TASK_ID_PREFIX) &&
  task.childThreadId === `${THREAD_ID_PREFIX}${task.id.slice(TASK_ID_PREFIX.length)}`;

/**
 * Whether a background subagent of the provider's own keeps the agent at work after its turn. A
 * worker the server started says nothing about that: its coordinator can have been idle all along.
 */
export const hasBackgroundSubagentOfItsOwn = (
  shell: Pick<OrchestrationV2ThreadShell, "pendingBackgroundTasks">,
  providerInstanceId: ProviderInstanceId | undefined,
) =>
  hasPendingBackgroundSubagent(
    shell.pendingBackgroundTasks?.filter(
      (task) =>
        task.kind !== "subagent" ||
        !isServerStartedTask({ id: task.taskId, childThreadId: task.childThreadId }),
    ),
    providerInstanceId,
  );

/**
 * A worker's base as saved: the commit it starts from and the ref that had it. This is Git's own
 * `describe` format, so Git reads it as the commit, even once the ref has moved or is gone.
 */
export const pinnedBase = (refName: string, commitSha: string) => `${refName}-0-g${commitSha}`;

export const parsePinnedBase = (baseRef: string) => {
  const [, refName, commitSha] = /^(refs\/.+)-0-g([0-9a-f]{40}|[0-9a-f]{64})$/.exec(baseRef) ?? [];
  return refName === undefined || commitSha === undefined ? null : { refName, commitSha };
};

/** The coordinator's turn that a worker started by the server belongs to, or null if none ran. */
export const serverStartedWorkerOwner = (runs: ReadonlyArray<OrchestrationV2Run>) => {
  const owner = followUpOwnerRun(
    runs.filter((run) => run.rootNodeId !== null && run.providerThreadId !== null),
  );
  return owner === null || owner.rootNodeId === null
    ? null
    : { run: owner, rootNodeId: owner.rootNodeId };
};
