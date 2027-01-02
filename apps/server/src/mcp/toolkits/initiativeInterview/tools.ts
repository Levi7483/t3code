import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeRunDecisionId,
  InitiativeRunId,
  InitiativeRunReviewState,
  InitiativeRunState,
} from "@t3tools/contracts/initiativeRun";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as InitiativeInterviewService from "../../../initiatives/InitiativeInterviewService.ts";
import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Recovery = Schema.Struct({
  action: Schema.Literals(["retry-check", "resume-finish"]),
  target: Schema.String,
});

const InterviewReadTool = Tool.make("initiative_interview_read", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    InitiativeStore.InitiativeStore,
    InitiativeInterviewService.InitiativeInterviewService,
  ],
  description:
    "Read why the user can't finish the interview of this initiative's last autonomous run now. blockers is everything that Finish would be refused for, [] when nothing is in the way. check.note tells of a failed check, which doesn't block Finish. recoveries lists what initiative_interview_recover can do now.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({
    runId: InitiativeRunId,
    state: InitiativeRunState,
    round: Schema.Number,
    blockers: Schema.Array(Schema.Struct({ kind: Schema.String, message: Schema.String })),
    unanswered: Schema.Array(
      Schema.Struct({ id: InitiativeRunDecisionId, question: Schema.String }),
    ),
    workers: Schema.Array(
      Schema.Struct({
        threadId: Schema.NullOr(ThreadId),
        title: Schema.String,
        state: Schema.Literals(["starting", "working", "needs-user", "unknown"]),
      }),
    ),
    check: Schema.Struct({
      state: Schema.NullOr(InitiativeRunReviewState),
      threadId: Schema.NullOr(ThreadId),
      note: Schema.NullOr(Schema.String),
    }),
    finish: Schema.NullOr(
      Schema.Struct({
        state: Schema.Literals(["checking", "given-back"]),
        reason: Schema.NullOr(Schema.String),
      }),
    ),
    recoveries: Schema.Array(Recovery),
  }),
})
  .annotate(Tool.Title, "Read the interview's state")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

const InterviewRecoverTool = Tool.make("initiative_interview_recover", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    InitiativeInterviewService.InitiativeInterviewService,
  ],
  description:
    "Have T3 go on with something in the interview that was interrupted. Pass runId, action and target as initiative_interview_read gave them. retry-check: starts the independent check once more after it failed; Finish waits for it. resume-finish: settles a Finish that the user already gave. Calling again is safe. It can't answer, allow, finish, close or reopen anything: only the user can, so never work around a refusal.",
  parameters: Schema.Struct({
    runId: InitiativeRunId,
    ...Recovery.fields,
    reason: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({
      description: "Why this is needed, for the user, who can read it in this thread.",
    }),
  }),
  success: Schema.Struct({ done: Schema.Boolean, outcome: Schema.String }),
})
  .annotate(Tool.Title, "Recover the interview")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeInterviewToolkit = Toolkit.make(InterviewReadTool, InterviewRecoverTool);
