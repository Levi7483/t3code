import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskIssue,
  InitiativeTaskOutcome,
} from "@t3tools/contracts/initiativeTask";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as InitiativeTaskService from "../../../initiatives/InitiativeTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    InitiativeTaskService.InitiativeTaskService,
    Digest.Digest,
    SecureRandom.SecureRandom,
  ],
};

const WORKER = "childThreadId from delegate_task. One worker can hold several tasks.";
const ISSUE = "The tracker issue this task is for. Each issue can be on one task.";
const AFTER = "Id of the task to place this one after; null for the top.";

/** A field that null clears, which the advertised schema leaves out unless told. */
const clearable = <S extends Schema.Top>(schema: S, description: string) =>
  Schema.optionalKey(Schema.NullOr(schema).annotate({ description })).annotateKey({
    advertiseNull: true,
  });

/** Agents are not shown plans. */
const { plan: _plan, ...agentTaskFields } = InitiativeTask.fields;
const AgentTask = Schema.Struct(agentTaskFields);

const TaskListTool = Tool.make("initiative_task_list", {
  ...shared,
  description:
    "List this initiative's tasks in order, each with its worker and that worker's pull requests. Descriptions are left out; read one with initiative_task_read.",
  parameters: Schema.Struct({
    offset: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: "Task to start at. Pass nextOffset to read on.",
      }),
    ),
  }),
  success: Schema.Struct({
    tasks: Schema.Array(AgentTask),
    total: Schema.Int,
    nextOffset: Schema.optionalKey(Schema.Int),
  }),
})
  .annotate(Tool.Title, "List initiative tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInInitiative);

const TaskReadTool = Tool.make("initiative_task_read", {
  ...shared,
  description: "Read one task of this initiative, with its description.",
  parameters: Schema.Struct({ id: InitiativeTaskId }),
  success: Schema.Struct({ ...agentTaskFields, description: Schema.String }),
})
  .annotate(Tool.Title, "Read initiative task")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInInitiative);

const TaskCreateTool = Tool.make("initiative_task_create", {
  ...shared,
  description:
    "Add a task to this initiative's task list. It does not start a worker: call delegate_task for that, then set the task's worker.",
  parameters: Schema.Struct({
    title: Schema.String,
    description: Schema.optionalKey(Schema.String),
    worker: Schema.optionalKey(ThreadId.annotate({ description: WORKER })),
    issue: Schema.optionalKey(InitiativeTaskIssue.annotate({ description: ISSUE })),
    after: clearable(InitiativeTaskId, `${AFTER} Left out, it goes last.`),
    clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
  }),
  success: AgentTask,
})
  .annotate(Tool.Title, "Create initiative task")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

const TaskUpdateTool = Tool.make("initiative_task_update", {
  ...shared,
  description:
    "Change a task of this initiative. Leave out what should stay. To drop a task, set resolution to canceled. This does not start, stop or message its worker.",
  parameters: Schema.Struct({
    id: InitiativeTaskId,
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    worker: clearable(ThreadId, `${WORKER} null clears it.`),
    issue: clearable(InitiativeTaskIssue, `${ISSUE} null clears it.`),
    resolution: clearable(
      InitiativeTaskOutcome,
      "done or canceled; null reopens it. Not needed when the worker's pull requests are merged.",
    ),
    after: clearable(InitiativeTaskId, AFTER),
  }),
  success: AgentTask,
})
  .annotate(Tool.Title, "Update initiative task")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeTaskToolkit = Toolkit.make(
  TaskListTool,
  TaskReadTool,
  TaskCreateTool,
  TaskUpdateTool,
);
