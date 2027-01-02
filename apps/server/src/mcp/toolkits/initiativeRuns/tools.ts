import {
  InitiativeRunConfidence,
  InitiativeRunDecisionId,
  InitiativeRunOption,
  InitiativeRunOptionChange,
  InitiativeRunOptionVerdict,
} from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as InitiativeRunService from "../../../initiatives/InitiativeRunService.ts";
import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const described = <S extends Schema.Top>(schema: S, description: string) =>
  Schema.optionalKey(schema.annotate({ description }));

/** Stricter than what is saved, since older rows and caught questions have no details. */
const JudgedOption = Schema.Struct({
  label: InitiativeRunOption.fields.label,
  description: InitiativeRunOption.fields.description,
  recommended: described(Schema.Boolean, "true for the one you advise, also if you built another."),
  change: InitiativeRunOptionChange.annotate({
    description: "How much would change compared with what is built now. none for your choice.",
  }),
  verdict: InitiativeRunOptionVerdict,
  rationale: Schema.String.annotate({ description: "One sentence: why this verdict." }),
  pros: Schema.String,
  cons: Schema.String,
  risks: Schema.String.annotate({
    description: "What could go wrong, and whether it can be undone.",
  }),
  assumptions: Schema.String.annotate({ description: "What has to be true for the verdict." }),
});
const CONTEXT =
  "For someone who hasn't followed the work: what this is about and why it came up. Explain names they may not know.";

const RunRecordTool = Tool.make("initiative_run_record", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeRunStore.InitiativeRunStore,
  ],
  description:
    "Save a decision you made for the user during this initiative's autonomous run, for the interview at its end. The user has only this text to decide by. A new decision needs question, context, choice, reason, confidence and undoable, and a one-way door also consequence. Saving the same question again updates it. Leave out what should stay.",
  parameters: Schema.Struct({
    id: described(InitiativeRunDecisionId, "A saved decision to change."),
    kind: described(
      Schema.Literals(["decision", "permission", "left-for-you"]),
      "permission is one step that can be undone, which you prepared but aren't allowed to do: the step as question, context, what is prepared and where as choice, reason, and undoable true. left-for-you is something only the user can do; it needs only question. Defaults to decision.",
    ),
    question: described(Schema.String, "What had to be decided, at most 1,000 characters."),
    context: described(Schema.String, CONTEXT),
    options: described(
      Schema.Array(JudgedOption),
      "2-4 real alternatives with your choice among them, each text at most 400 characters. Leave out only when there is no real alternative, and say why in context.",
    ),
    choice: described(Schema.String, "With options: the label of one of them, word for word."),
    reason: Schema.optionalKey(Schema.String),
    confidence: Schema.optionalKey(InitiativeRunConfidence),
    evidence: described(Schema.String, "What you checked that supports the confidence."),
    gaps: described(Schema.String, "What you don't know or didn't check."),
    undoable: described(
      Schema.Boolean,
      "true for a two-way door: reversible later at little cost. false if you can't tell.",
    ),
    consequence: described(
      Schema.String,
      "With undoable false: what exactly can't be undone later, or only at high cost, and for whom.",
    ),
    group: described(
      Schema.String,
      "permission: one name for steps that serve one purpose, at most 300 characters. The user can allow them together.",
    ),
    important: described(
      Schema.Boolean,
      "false for a small two-way door you are sure of, listed last.",
    ),
    tasks: described(
      Schema.Array(InitiativeTaskId),
      "Coordinator and reviewer only: ids of the tasks it affects. [] for none; left out, it counts for all.",
    ),
    none: described(Schema.Boolean, "true, without a question, when you decided nothing."),
  }),
  success: Schema.Struct({ id: Schema.NullOr(InitiativeRunDecisionId), note: Schema.String }),
})
  .annotate(Tool.Title, "Save a decision")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInInitiative);

export const InitiativeRunToolkit = Toolkit.make(RunRecordTool);

const RunReportTool = Tool.make("initiative_run_report", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeRunService.InitiativeRunService,
  ],
  description:
    "Tell T3 where this initiative's autonomous run stands. no-questions: you have no first questions, so the run goes on now. goal-reached: ends the run. rework-reviewed: the rework for one changed answer is built and reviewed. fundamental-problem: ends the run with one question for the user. That is a rare last resort: only when a wrong choice would make most of the remaining work useless, and the goal, earlier answers, the code and a quick test can't settle it. Being unsure isn't enough: then decide yourself and save it with initiative_run_record.",
  parameters: Schema.Struct({
    report: Schema.Literals([
      "no-questions",
      "goal-reached",
      "rework-reviewed",
      "fundamental-problem",
    ]),
    decision: described(
      InitiativeRunDecisionId,
      "rework-reviewed: the decision whose answer changed.",
    ),
    question: described(Schema.String, "fundamental-problem: what the user has to answer."),
    context: described(Schema.String, `fundamental-problem: ${CONTEXT}`),
    options: described(
      Schema.Array(JudgedOption),
      "fundamental-problem: 2-4 real ways to go on. Leave out if there are none to name.",
    ),
    reason: described(Schema.String, "fundamental-problem: why the run can't go on without it."),
    tasks: described(
      Schema.Array(InitiativeTaskId),
      "fundamental-problem: ids of all tasks that depend on the answer, [] for none. T3 stops their workers.",
    ),
  }),
  success: Schema.Struct({ note: Schema.String }),
})
  .annotate(Tool.Title, "Report on the autonomous run")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeRunReportToolkit = Toolkit.make(RunReportTool);
