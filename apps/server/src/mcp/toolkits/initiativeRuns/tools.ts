import {
  InitiativeRunConfidence,
  InitiativeRunDecisionId,
  InitiativeRunOption,
} from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const described = <S extends Schema.Top>(schema: S, description: string) =>
  Schema.optionalKey(schema.annotate({ description }));

const RunRecordTool = Tool.make("initiative_run_record", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeRunStore.InitiativeRunStore,
  ],
  description:
    "Save a decision you made for the user during this initiative's autonomous run, for the interview at its end. A new decision needs question, choice, reason, confidence and undoable. Saving the same question again updates it. Leave out what should stay.",
  parameters: Schema.Struct({
    id: described(InitiativeRunDecisionId, "A saved decision to change."),
    clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
    kind: described(
      Schema.Literals(["decision", "left-for-you"]),
      "left-for-you is something only the user can do; it needs only question. Defaults to decision.",
    ),
    question: described(Schema.String, "What had to be decided, at most 1,000 characters."),
    options: described(Schema.Array(InitiativeRunOption), "What you chose from, at most 10."),
    choice: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    confidence: Schema.optionalKey(InitiativeRunConfidence),
    evidence: described(Schema.String, "What you checked that supports the confidence."),
    undoable: described(Schema.Boolean, "Whether it can easily be changed later."),
    important: described(Schema.Boolean, "false for a small choice, listed apart."),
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
