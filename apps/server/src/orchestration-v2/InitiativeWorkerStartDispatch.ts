import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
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

const THREAD_ID_PREFIX = derive.delegatedTaskThread({
  commandId: CommandId.make(COMMAND_ID_PREFIX),
});

/** Whether the server started this worker itself. Its ID is the only saved mark of that. */
export const isServerStartedWorker = (threadId: ThreadId) => threadId.startsWith(THREAD_ID_PREFIX);

/** The coordinator's turn that a worker started by the server belongs to, or null if none ran. */
export const serverStartedWorkerOwner = (runs: ReadonlyArray<OrchestrationV2Run>) => {
  const owner = followUpOwnerRun(
    runs.filter((run) => run.rootNodeId !== null && run.providerThreadId !== null),
  );
  return owner === null || owner.rootNodeId === null
    ? null
    : { run: owner, rootNodeId: owner.rootNodeId };
};
