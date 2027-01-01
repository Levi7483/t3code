import type { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as InitiativeQueueControl from "../../../initiatives/InitiativeQueueControl.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import { InitiativeQueueToolkit } from "./tools.ts";

/** The agent gets only the message, so the cause of a failure is logged here. */
const orFailure = <A, R>(effect: Effect.Effect<A, InitiativeTaskError, R>) =>
  effect.pipe(
    Effect.tapError(({ reason, message, cause }) =>
      reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
    ),
    Effect.mapError(toFailure),
  );

const coordinating = Effect.gen(function* () {
  const { id: initiativeId, role } = yield* callingInitiative;
  if (role !== "coordinator") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Only the initiative's coordinator can read or change its queue. Say in your result what should change.",
    });
  }
  return { initiativeId, queue: yield* InitiativeQueueControl.InitiativeQueueControl };
});

export const layer = McpToolAccess.toLayer(InitiativeQueueToolkit, {
  initiative_queue_read: McpToolAccess.reads(({ offset }) =>
    Effect.flatMap(coordinating, ({ queue, initiativeId }) =>
      orFailure(queue.read(initiativeId, offset)),
    ),
  ),
  initiative_queue_control: McpToolAccess.writes(
    (request) =>
      Effect.flatMap(coordinating, ({ queue, initiativeId }) =>
        orFailure(queue.control({ ...request, initiativeId })),
      ),
    { linkedCallers: { refused: "change this environment's initiatives" } },
  ),
});
