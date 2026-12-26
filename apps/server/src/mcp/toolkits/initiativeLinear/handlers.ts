import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as InitiativeLinearSuggestions from "../../../initiatives/InitiativeLinearSuggestions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import { InitiativeLinearToolkit } from "./tools.ts";

const NOTE =
  "Saved as a suggestion. Nothing was posted to Linear. Only the user can post it, in the initiative's Linear tab.";

export const layer = McpToolAccess.toLayer(InitiativeLinearToolkit, {
  initiative_linear_suggest: McpToolAccess.writes(
    ({ clientRequestId, ...suggestion }) =>
      Effect.gen(function* () {
        const { id: initiativeId, role } = yield* callingInitiative;
        if (role !== "coordinator") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Only the initiative's coordinator can suggest Linear updates. Put your suggestion in your result.",
          });
        }
        const { requestNamespace } = yield* McpInvocationContext.McpInvocationContext;
        const suggestions = yield* InitiativeLinearSuggestions.InitiativeLinearSuggestions;
        const result = yield* suggestions
          .suggest({
            initiativeId,
            ...suggestion,
            // A later session may use the same id for another suggestion.
            ...(clientRequestId === undefined
              ? {}
              : { requestKey: `${requestNamespace} ${clientRequestId}` }),
          })
          .pipe(
            Effect.tapError(({ reason, message, cause }) =>
              reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
            ),
            Effect.mapError(toFailure),
          );
        return { note: NOTE, ...result };
      }),
    { linkedCallers: { refused: "change this environment's initiatives" } },
  ),
});
