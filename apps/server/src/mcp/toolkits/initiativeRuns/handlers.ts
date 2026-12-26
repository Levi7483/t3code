import type { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { toFailure } from "../initiative/handlers.ts";
import { InitiativeRunToolkit } from "./tools.ts";

/** The agent gets only the message, so the cause of a failure is logged here. */
const orFailure = <A, R>(effect: Effect.Effect<A, InitiativeRunError, R>) =>
  effect.pipe(
    Effect.tapError(({ reason, message, cause }) =>
      reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
    ),
    Effect.mapError(({ reason, message }) =>
      toFailure({ reason, message: reason === "failed" ? "Not saved. Try again." : message }),
    ),
  );

export const layer = McpToolAccess.toLayer(InitiativeRunToolkit, {
  initiative_run_record: McpToolAccess.writes(
    ({ none, clientRequestId, tasks, ...decision }) =>
      Effect.gen(function* () {
        const { thread, requestNamespace } = yield* McpInvocationContext.McpInvocationContext;
        const runs = yield* InitiativeRunStore.InitiativeRunStore;
        if (thread === undefined) return yield* toFailure(InitiativeRunStore.noOpenRun());
        const { threadId } = thread;
        if (none === true) {
          if (decision.question !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass either a question or none, not both. Nothing was saved.",
            });
          }
          const current = yield* orFailure(runs.forThread(threadId));
          if (current === null || current.run.state === "finished") {
            return yield* toFailure(InitiativeRunStore.noOpenRun());
          }
          return { id: null, note: "Nothing was saved." };
        }
        const { outcome, decision: saved } = yield* orFailure(
          runs.record({
            threadId,
            source: "agent",
            ...decision,
            taskIds: tasks,
            // A later session may use the same key for another decision.
            ...(clientRequestId === undefined
              ? {}
              : { clientRequestId: `${requestNamespace}\0${clientRequestId}` }),
          }),
        );
        if (outcome !== "answered") return { id: saved.decisionId, note: "Saved." };
        const answer =
          saved.answer === "keep" ? "keep your choice." : (saved.answerText ?? "change it.");
        return { id: saved.decisionId, note: `The user has already answered this: ${answer}` };
      }),
    { linkedCallers: { refused: "change this environment's initiatives" } },
  ),
});
