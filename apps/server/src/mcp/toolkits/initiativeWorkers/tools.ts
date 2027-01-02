import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as WorkerSetupRetry from "../../../initiatives/WorkerSetupRetry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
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
    "Retry the worktree setup of one of this initiative's workers after it failed or a server restart cut it off. The same worker goes on with its task and queued messages; no second worker starts. `worker` is its childThreadId. `reason` says why it can work now, in at most 500 characters; the user sees it in the worker's thread. First make sure the cause is gone: each failure can be retried once, and a setup at most 3 times. Setups that the user stopped or cancelled, or that a pause ended, are refused. Repeat the same clientRequestId only if you didn't get an answer.",
  parameters: Schema.Struct({
    worker: ThreadId,
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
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

const storage = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    InitiativeRunStore.InitiativeRunStore,
    StorageCleanup.StorageCleanup,
  ],
  success: Schema.Struct({
    worker: ThreadId,
    status: Schema.Literals(["preview", "kept", "removed", "failed"]),
    action: Schema.Literals(["generated", "worktree", "none"]),
    bytes: Schema.NullOr(Schema.Number),
    reason: Schema.String,
    preview: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    branch: Schema.optionalKey(Schema.String),
    folders: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
};

const Preview = Tool.make("initiative_worker_storage", {
  ...storage,
  description:
    "Preview reclaimable storage for one settled worker of this initiative by childThreadId. Returns estimated bytes, what would be lost or why it must stay. Nothing is deleted.",
  parameters: Schema.Struct({ worker: ThreadId }),
})
  .annotate(Tool.Title, "Preview worker storage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

const Cleanup = Tool.make("initiative_worker_cleanup", {
  ...storage,
  description:
    "Request the user's approval to remove exactly what initiative_worker_storage previewed for this worker. Pass its preview and explain why. Requires full access and an interactive approval in T3. Supervised runs allow approval. Unattended runs cannot remove files. Preview again before requesting a different removal.",
  parameters: Schema.Struct({
    worker: ThreadId,
    preview: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  }),
})
  .annotate(Tool.Title, "Request worker cleanup")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeWorkerToolkit = Toolkit.make(RetrySetupTool, Preview, Cleanup);
