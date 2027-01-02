import type { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as InitiativeInterviewService from "../../../initiatives/InitiativeInterviewService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import { InitiativeInterviewToolkit } from "./tools.ts";

const coordinated = Effect.gen(function* () {
  const { id: initiativeId, role } = yield* callingInitiative;
  if (role !== "coordinator") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the initiative's coordinator can do this. Say in your result what is wrong.",
    });
  }
  return {
    initiativeId,
    interviews: yield* InitiativeInterviewService.InitiativeInterviewService,
  };
});

/** The agent gets only the message, so the cause of a failure is logged here. */
const logFailed = ({ reason, message, cause }: InitiativeRunError) =>
  reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void;

export const layer = McpToolAccess.toLayer(InitiativeInterviewToolkit, {
  initiative_interview_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { initiativeId, interviews } = yield* coordinated;
      const found = yield* interviews
        .diagnose(initiativeId)
        .pipe(Effect.tapError(logFailed), Effect.mapError(toFailure));
      return (
        found ??
        (yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This initiative has had no autonomous run.",
        }))
      );
    }),
  ),
  initiative_interview_recover: McpToolAccess.writes(
    // The reason is for the thread's history, which keeps the call with its outcome.
    ({ reason: _, ...input }) =>
      Effect.gen(function* () {
        const { initiativeId, interviews } = yield* coordinated;
        return yield* interviews.recover({ initiativeId, ...input }).pipe(
          Effect.map((outcome) => ({ done: true, outcome })),
          Effect.tapError(logFailed),
          // A refusal is an outcome too: of a failed call, a long thread keeps only that it failed.
          Effect.catch(({ message }) =>
            Effect.succeed({ done: false, outcome: `Not done: ${message}` }),
          ),
        );
      }),
    { linkedCallers: { refused: "change this environment's initiatives" } },
  ),
});
