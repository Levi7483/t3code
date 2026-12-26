import { InitiativeLinearHealth } from "@t3tools/contracts/initiativeLinearSuggestion";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as InitiativeLinearSuggestions from "../../../initiatives/InitiativeLinearSuggestions.ts";
import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const LinearSuggestTool = Tool.make("initiative_linear_suggest", {
  description:
    "Suggest a comment on an issue of this initiative's linked Linear project, or an update on the project. This posts nothing: the user reads, edits and posts it in the initiative's Linear tab. Use it instead of commenting directly, unless the user asked you to post. Write what readers in Linear need, in Markdown. Leave out local paths, secrets and private details. A new suggestion replaces the waiting one for the same issue.",
  parameters: Schema.Struct({
    issue: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Key of an issue in the linked project, such as ENG-14. Leave out to suggest an update on the project itself.",
      }),
    ),
    text: Schema.String,
    health: Schema.optionalKey(
      InitiativeLinearHealth.annotate({ description: "For project updates only." }),
    ),
    clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    note: Schema.String,
    replaced: Schema.Boolean,
    /** What the user did with the last one for the same issue or project. */
    lastSuggestion: Schema.optionalKey(
      Schema.Struct({
        outcome: Schema.Literals(["posted", "dismissed"]),
        at: Schema.String,
        url: Schema.optionalKey(Schema.String),
        mayBePosted: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    InitiativeLinearSuggestions.InitiativeLinearSuggestions,
  ],
})
  .annotate(Tool.Title, "Suggest Linear update")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

export const InitiativeLinearToolkit = Toolkit.make(LinearSuggestTool);
