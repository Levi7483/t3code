import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskIssue,
  InitiativeTaskOutcome,
  InitiativeTaskPlan,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import { InitiativeRunDecisionId } from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskProposal } from "@t3tools/contracts/initiativePlan";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import { TaskHold } from "@t3tools/shared/initiativeHolds";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as InitiativePlanService from "../../../initiatives/InitiativePlanService.ts";
import * as InitiativeQueueService from "../../../initiatives/InitiativeQueueService.ts";
import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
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

/** Without the plan, which only the list shows, and only with plan approval. */
const { plan: _plan, ...agentTaskFields } = InitiativeTask.fields;
const AgentTask = Schema.Struct(agentTaskFields);

/** Fingerprints are left out: a client approves with them. */
const PlannedAgentTask = Schema.Struct({
  ...agentTaskFields,
  plan: Schema.optionalKey(
    Schema.Struct({
      approval: InitiativeTaskPlan.fields.approval,
      waitsFor: InitiativeTaskPlan.fields.waitsFor,
      waitReasons: InitiativeTaskPlan.fields.waitReasons,
      mayBeOutOfDate: Schema.optionalKey(
        Schema.Array(InitiativeTaskId).annotate({
          description:
            "Tasks it waits for without a saved reason or shared files. Check whether it still has to.",
        }),
      ),
      expectedFiles: Schema.optionalKey(InitiativeTaskPlan.fields.expectedFiles),
      queued: InitiativeTaskPlan.fields.queued,
      starting: Schema.optionalKey(Schema.Literal(true)),
      waiting: Schema.optionalKey(InitiativeTaskWait),
      hold: Schema.optionalKey(
        TaskHold.annotate({
          description:
            "Why an approved task hasn't started, what ends that, and whether it needs the user.",
        }),
      ),
      problem: InitiativeTaskPlan.fields.problem,
      sentBack: InitiativeTaskPlan.fields.sentBack,
      onHold: InitiativeTaskPlan.fields.onHold,
      run: InitiativeTaskPlan.fields.run,
    }),
  ),
});

const UPDATE =
  "Change a task of this initiative. Leave out what should stay. To drop a task, set resolution to canceled. This does not start, stop or message its worker.";

const taskListTool = <Task extends typeof AgentTask | typeof PlannedAgentTask>(
  task: Task,
  description: string,
) =>
  Tool.make("initiative_task_list", {
    ...shared,
    description,
    parameters: Schema.Struct({
      offset: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Task to start at. Pass nextOffset to read on.",
        }),
      ),
    }),
    success: Schema.Struct({
      tasks: Schema.Array(task),
      total: Schema.Int,
      nextOffset: Schema.optionalKey(Schema.Int),
      workers: Schema.optionalKey(
        Schema.Struct({ limit: Schema.Int, running: Schema.Int, free: Schema.Int }),
      ),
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

const taskCreateTool = (description: string) =>
  Tool.make("initiative_task_create", {
    ...shared,
    description,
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

const taskUpdateTool = (description: string) =>
  Tool.make("initiative_task_update", {
    ...shared,
    description,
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
  taskListTool(
    AgentTask,
    "List this initiative's tasks in order, each with its worker and that worker's pull requests. Descriptions are left out; read one with initiative_task_read.",
  ),
  TaskReadTool,
  taskCreateTool(
    "Add a task to this initiative's task list. It does not start a worker: call delegate_task for that, then set the task's worker.",
  ),
  taskUpdateTool(UPDATE),
);

export const PROPOSED_NOTE =
  "Saved, and waiting for the user's approval in the app. Nothing has started. Tell the user what waits for them, then end your turn.";

/** What T3 and the user each decide during an autonomous run. */
export const runNote = (
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly approval: string;
    readonly isJudged: boolean;
  }>,
  isSupervised = false,
) => {
  const list = (some: typeof tasks) => some.map(({ id }) => id).join(", ");
  const judged = tasks.filter(({ approval, isJudged }) => approval === "approved" || isJudged);
  const waiting = tasks.filter((task) => !judged.includes(task));
  return [
    "Saved.",
    ...(judged.length === 0
      ? []
      : [
          `T3 approves these itself, unless a second model finds them outside the goal, and starts each one when its turn comes: ${list(judged)}.`,
        ]),
    ...(waiting.length === 0
      ? []
      : [
          isSupervised
            ? `These wait for the user's approval in the app: ${list(waiting)}.`
            : `These wait until the user is back: ${list(waiting)}.`,
        ]),
    "Don't wait for the user. Go on with what else the goal needs, or end your turn.",
  ].join(" ");
};

const TaskProposeTool = Tool.make("initiative_task_propose", {
  ...shared,
  description:
    "Propose tasks for the user to approve in the app. All are saved together or none is, and nothing starts yet: T3 starts each one after the user approves it. Use a new id for new work; an existing id changes that task and proposes it again. The description is the worker's whole brief.",
  parameters: Schema.Struct({
    tasks: Schema.Array(
      Schema.Struct({
        ...InitiativeTaskProposal.fields,
        waitsFor: Schema.optionalKey(
          Schema.Array(InitiativeTaskId).annotate({
            description: "Ids of tasks, here or in this call, that must be done first.",
          }),
        ),
        waitReasons: Schema.optionalKey(
          InitiativeTaskProposal.fields.waitReasons.schema.annotate({
            description:
              "Why it waits for each task in waitsFor: needs-code with one sentence, or same-files with the files.",
          }),
        ),
        expectedFiles: Schema.optionalKey(
          Schema.Array(Schema.String).annotate({
            description:
              "Files or folders the worker will probably change. If two tasks share files, make one wait for the other.",
          }),
        ),
        modelSelection: Schema.optionalKey(
          OrchestratorMcpModelSelection.annotate({
            description: "Leave out to use your own model.",
          }),
        ),
        insideGoal: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "Only in an autonomous run, for every task: whether the run's goal covers it. T3 approves those inside. When unsure, false.",
          }),
        ),
        goalReason: Schema.optionalKey(
          Schema.String.annotate({ description: "Why, in one or two sentences." }),
        ),
        reworks: Schema.optionalKey(
          InitiativeRunDecisionId.annotate({
            description:
              "Only for rework: the decision whose answer the user changed. The user approves it.",
          }),
        ),
        reworksPullRequest: Schema.optionalKey(
          InitiativeTaskProposal.fields.reworksPullRequest.schema.annotate({
            description: "The run's pull request this rework updates. Leave out to open a new one.",
          }),
        ),
        userRaised: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "Only for a task the user put on hold: true if they have brought it up here since.",
          }),
        ),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  success: Schema.Struct({
    tasks: Schema.Array(
      Schema.Struct({
        id: InitiativeTaskId,
        title: Schema.String,
        approval: InitiativeTaskPlan.fields.approval,
        waitsFor: Schema.Array(InitiativeTaskId),
      }),
    ),
    note: Schema.String,
  }),
  dependencies: [
    ...shared.dependencies,
    InitiativePlanService.InitiativePlanService,
    InitiativeRunStore.InitiativeRunStore,
  ],
})
  .annotate(Tool.Title, "Propose initiative tasks")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

/** The tools while the user approves new work. No tool decides about a proposal or the queue. */
export const InitiativePlannedTaskToolkit = Toolkit.make(
  taskListTool(
    PlannedAgentTask,
    "List this initiative's tasks in order, each with its worker, that worker's pull requests, and where it stands: its approval, what it waits for, why it hasn't started, and any note from the user sending it back or putting it on hold. Descriptions are left out; read one with initiative_task_read.",
  ).addDependency(InitiativeQueueService.InitiativeQueueService),
  TaskReadTool,
  taskCreateTool(
    "Add a task to this initiative's task list without proposing it, for work to do later. It starts nothing. To get work started, use initiative_task_propose.",
  ),
  taskUpdateTool(`${UPDATE} T3 sets the worker of an approved task itself.`),
  TaskProposeTool,
);
