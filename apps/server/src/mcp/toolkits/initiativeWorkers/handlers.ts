import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as WorkerSetupRetry from "../../../initiatives/WorkerSetupRetry.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import { InitiativeWorkerToolkit } from "./tools.ts";

/** The initiative is its coordinator's thread. */
const callingCoordinator = Effect.gen(function* () {
  const { role, threadId } = yield* callingInitiative;
  if (role === "coordinator") return threadId;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Not retried. Only the initiative's coordinator can retry a worker's setup.",
  });
});

const failureOf = (error: WorkerSetupRetry.WorkerSetupRetryError) =>
  Effect.andThen(
    error.reason === "failed"
      ? Effect.logWarning("A worker's setup could not be retried", { cause: error.cause })
      : Effect.void,
    Effect.fail(toFailure(error)),
  );

export const layer = McpToolAccess.toLayer(InitiativeWorkerToolkit, {
  initiative_worker_retry_setup: McpToolAccess.writesThreads(
    ({ worker }) => [worker],
    Effect.fnUntraced(function* (input) {
      const retries = yield* WorkerSetupRetry.WorkerSetupRetry;
      const coordinatorThreadId = yield* callingCoordinator;
      return yield* retries.retry({ coordinatorThreadId, ...input }).pipe(Effect.catch(failureOf));
    }),
    // Before the worker's modes are read, so another initiative's stay unknown.
    Effect.fnUntraced(function* (caller, { worker }) {
      yield* assertNotLinked(caller, "change this environment's initiatives");
      const retries = yield* WorkerSetupRetry.WorkerSetupRetry;
      const coordinatorThreadId = yield* callingCoordinator;
      yield* retries.checkWorker({ coordinatorThreadId, worker }).pipe(Effect.catch(failureOf));
    }),
  ),
});
