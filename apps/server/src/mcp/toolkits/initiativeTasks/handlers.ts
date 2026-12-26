import { type InitiativeTaskError, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import * as InitiativeTaskService from "../../../initiatives/InitiativeTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import { InitiativeTaskToolkit } from "./tools.ts";

const PAGE_TASKS = 100;

/** The agent gets only the message, so the cause of a failure is logged here. */
const orFailure = <A, R>(effect: Effect.Effect<A, InitiativeTaskError, R>) =>
  effect.pipe(
    Effect.tapError(({ reason, message, cause }) =>
      reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
    ),
    Effect.mapError(toFailure),
  );

const readable = Effect.gen(function* () {
  const { id: initiativeId, role } = yield* callingInitiative;
  return { tasks: yield* InitiativeTaskService.InitiativeTaskService, initiativeId, role };
});

const writable = Effect.gen(function* () {
  const initiative = yield* readable;
  if (initiative.role !== "coordinator") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Only the initiative's coordinator can change its tasks. Say in your result what should change.",
    });
  }
  return initiative;
});

/** The same id for a retry in this session. A later session may reuse the key for another task. */
const newTaskId = Effect.fn("mcp.initiativeTaskId")(function* (clientRequestId?: string) {
  if (clientRequestId === undefined) {
    const random = yield* SecureRandom.SecureRandom;
    return InitiativeTaskId.make(yield* random.uuidV4());
  }
  const { requestNamespace } = yield* McpInvocationContext.McpInvocationContext;
  const digest = yield* Digest.Digest;
  const hash = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`${requestNamespace}\0${clientRequestId}`))
    .pipe(Effect.mapError(unavailable));
  return InitiativeTaskId.make(Hex.encode(hash).slice(0, 32));
});

const linkedCallers = { refused: "change this environment's initiatives" };

export const layer = McpToolAccess.toLayer(InitiativeTaskToolkit, {
  initiative_task_list: McpToolAccess.reads(({ offset = 0 }) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* readable;
      const all = (yield* orFailure(tasks.list(initiativeId))).tasks;
      const end = offset + PAGE_TASKS;
      return {
        tasks: all.slice(offset, end),
        total: all.length,
        ...(end < all.length ? { nextOffset: end } : {}),
      };
    }),
  ),
  initiative_task_read: McpToolAccess.reads(({ id }) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* readable;
      return yield* orFailure(tasks.details({ initiativeId, id }));
    }),
  ),
  initiative_task_create: McpToolAccess.writes(
    ({ clientRequestId, ...task }) =>
      Effect.gen(function* () {
        const { tasks, initiativeId } = yield* writable;
        const id = yield* newTaskId(clientRequestId);
        return yield* orFailure(tasks.create({ initiativeId, id, ...task }));
      }),
    { linkedCallers },
  ),
  initiative_task_update: McpToolAccess.writes(
    (change) =>
      Effect.gen(function* () {
        const { tasks, initiativeId } = yield* writable;
        return yield* orFailure(tasks.update({ initiativeId, ...change }));
      }),
    { linkedCallers },
  ),
});
