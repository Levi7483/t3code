import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";

import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { InitiativeToolkit } from "./tools.ts";

const PAGE_CHARS = 20_000;

export const toFailure = (error: { readonly reason: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: error.reason === "failed" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

/** The calling thread's own initiative. No tool takes an id, so none can reach another one. */
export const callingInitiative = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const store = yield* InitiativeStore.InitiativeStore;
  const membership =
    thread === undefined
      ? null
      : yield* store.membershipOf(thread.threadId).pipe(Effect.mapError(toFailure));
  if (thread === undefined || membership === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This thread is not part of an initiative.",
    });
  }
  return {
    store,
    id: membership.initiativeId,
    role: membership.role,
    threadId: thread.threadId,
  };
});

export const layer = McpToolAccess.toLayer(InitiativeToolkit, {
  initiative_memory_read: McpToolAccess.reads(({ offset = 0 }) =>
    Effect.gen(function* () {
      const { store, id } = yield* callingInitiative;
      const { memory } = yield* store.details(id).pipe(Effect.mapError(toFailure));
      const limit = offset + PAGE_CHARS;
      const end = splitsSurrogatePair(memory, limit) ? limit - 1 : limit;
      return {
        text: memory.slice(offset, end),
        totalCharacters: memory.length,
        ...(end < memory.length ? { nextOffset: end } : {}),
      };
    }),
  ),
  initiative_memory_write: McpToolAccess.writes(
    ({ text, replaces }) =>
      Effect.gen(function* () {
        const { store, id } = yield* callingInitiative;
        return yield* store.writeMemory({ id, text, replaces }).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers: { refused: "change this environment's initiatives" } },
  ),
  initiative_phase: McpToolAccess.actsAsCaller(({ phase }, runId) =>
    Effect.gen(function* () {
      const { store, id, role, threadId } = yield* callingInitiative;
      if (role === "coordinator" || runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            role === "coordinator"
              ? "The coordinator's own turns always count as coordination."
              : "This thread has no turn running, so nothing was saved.",
        });
      }
      yield* store
        .markWork({ id, workerId: threadId, runId, phase })
        .pipe(Effect.mapError(toFailure));
      return { saved: true as const };
    }),
  ),
});
