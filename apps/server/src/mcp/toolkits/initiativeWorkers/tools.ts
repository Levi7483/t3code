import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as WorkerSetupRetry from "../../../initiatives/WorkerSetupRetry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const RetrySetupTool = Tool.make("initiative_worker_retry_setup", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    WorkerSetupRetry.WorkerSetupRetry,
  ],
  description:
    "Retry the worktree setup of one of this initiative's workers after it failed or a server restart cut it off. The same worker goes on with its task and queued messages; no second worker starts. First make sure the cause is gone: each failure can be retried once, and a setup at most 3 times. Setups that the user stopped or cancelled, or that a pause ended, are refused. Repeat the same clientRequestId only if you didn't get an answer.",
  parameters: Schema.Struct({
    worker: ThreadId.annotate({ description: "childThreadId from delegate_task." }),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "Why it can work now. Shown to the user in the worker's thread.",
    }),
    clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    worker: ThreadId,
    status: Schema.String,
    note: Schema.String,
  }),
})
  .annotate(Tool.Title, "Retry a worker's setup")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeWorkerToolkit = Toolkit.make(RetrySetupTool);
