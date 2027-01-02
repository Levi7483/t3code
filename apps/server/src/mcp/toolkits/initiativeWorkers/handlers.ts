import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as WorkerSetupRetry from "../../../initiatives/WorkerSetupRetry.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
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

const quote = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const storageOwner = Effect.fn("mcp.storageOwner")(function* (worker: ThreadId) {
  const { store, id, role } = yield* callingInitiative;
  const membership = yield* store.membershipOf(worker).pipe(Effect.mapError(toFailure));
  if (role !== "coordinator" || membership?.role !== "worker" || membership.initiativeId !== id)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the coordinator can inspect its own workers.",
    });
  return { store, id };
});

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
  initiative_worker_storage: McpToolAccess.writes(
    ({ worker }) =>
      Effect.gen(function* () {
        const { id } = yield* storageOwner(worker);
        const cleanup = yield* StorageCleanup.StorageCleanup;
        return { worker, ...(yield* cleanup.workerStorage(worker, id)) };
      }),
    { linkedCallers: { refused: "inspect this environment's worker storage" } },
  ),
  initiative_worker_cleanup: McpToolAccess.writesEnvironment(({ worker, preview, reason }, check) =>
    Effect.gen(function* () {
      const reply = yield* McpClientInput.answered("worker-cleanup");
      const { id, store } = yield* storageOwner(worker);
      const cleanup = yield* StorageCleanup.StorageCleanup;
      const runs = yield* InitiativeRunStore.InitiativeRunStore;
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      const input = yield* Effect.serviceOption(McpClientInput.McpClientInput);
      const sessions = Option.getOrUndefined(input)?.sessions;
      const refuse = (message: string) => ({
        worker,
        status: "kept" as const,
        action: "none" as const,
        bytes: null,
        reason: message,
      });
      if (
        !thread ||
        !sessions ||
        !(yield* sessions.areApprovalRequestsShown(thread.providerInstanceId))
      )
        return refuse("Removal requires a T3 client that shows approval requests.");
      const authorized = Effect.gen(function* () {
        const membership = yield* store.membershipOf(id);
        const current = yield* runs.current(id);
        return (
          membership?.role === "coordinator" &&
          membership.halt === null &&
          (!current || current.state === "finished" || current.supervised)
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!(yield* authorized))
        return refuse(
          "Cleanup is unavailable during an unattended run or while this initiative is paused.",
        );
      const candidate = yield* cleanup.workerStorage(worker, id);
      if (candidate.status !== "preview") return { worker, ...candidate };
      if (candidate.preview !== preview) return refuse("Preview changed. Inspect again.");
      const requestedReason = yield* quote(reason).pipe(Effect.orDie);
      const branch = yield* quote(candidate.branch ?? "").pipe(Effect.orDie);
      const folders = yield* Effect.forEach(candidate.folders ?? [], (folder) =>
        quote(folder).pipe(Effect.orDie),
      );
      const title = yield* quote(candidate.title ?? worker).pipe(Effect.orDie);
      const size = candidate.bytes === null ? "unknown" : formatBytes(candidate.bytes);
      const state = `worker-cleanup ${preview} ${requestedReason}`;
      if (reply && reply.state !== state)
        return refuse("The approval was for a different request.");
      const answer =
        reply?.answer ??
        (yield* McpClientInput.askApproval({
          key: "worker-cleanup",
          state,
          message: [
            `Remove ${candidate.action === "worktree" ? "the checkout" : "generated folders"} for ${title} on ${branch}? Estimated space: ${size}.`,
            candidate.reason,
            ...(folders.length
              ? [
                  "T3 checks file names only outside installed packages. It may miss notes saved in these folders.",
                  folders.join(", "),
                ]
              : []),
            `Coordinator's reason: ${requestedReason}`,
            `Decline to keep everything. Preview ${preview}.`,
          ].join("\n"),
        }));
      if (answer !== "accepted") return refuse(`No removal. Approval: ${answer}.`);
      const context = yield* Effect.context<Effect.Services<typeof check>>();
      const recheck = check.pipe(
        Effect.provide(context),
        Effect.andThen(authorized),
        Effect.orElseSucceed(() => false),
      );
      return {
        worker,
        ...(yield* cleanup.workerStorage(worker, id, { preview, reason, recheck })),
      };
    }),
  ),
});
