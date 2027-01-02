// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import {
  CommandId,
  type NodeId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import {
  CoordinatorSetupRetry,
  retriedFailureKeys,
  type SetupFailure,
} from "../orchestration-v2/CoordinatorSetupRetryDispatch.ts";
import { DispatchCondition } from "../orchestration-v2/DispatchCondition.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { setupCutBy } from "../orchestration-v2/RestartContinuation.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as RunReworkGate from "./RunReworkGate.ts";

export class WorkerSetupRetryError extends Schema.TaggedError<WorkerSetupRetryError>()(
  "WorkerSetupRetryError",
  {
    reason: Schema.Literals(["refused", "failed"]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface WorkerSetup {
  readonly coordinatorThreadId: ThreadId;
  readonly worker: ThreadId;
}

/** Decides whether a coordinator may retry a worker's failed setup, and retries it. */
export class WorkerSetupRetry extends Context.Service<
  WorkerSetupRetry,
  {
    /** Refuses a thread that isn't a worker of this coordinator, or no longer takes work. */
    readonly checkWorker: (input: WorkerSetup) => Effect.Effect<void, WorkerSetupRetryError>;
    readonly retry: (
      input: WorkerSetup & {
        readonly reason: string;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<
      {
        readonly worker: ThreadId;
        readonly status: OrchestrationV2Run["status"];
        readonly note: string;
      },
      WorkerSetupRetryError
    >;
  }
>()("t3/initiatives/WorkerSetupRetry") {}

const MAX_RETRIES = 3;
/** A restart is a new cause each time, so this key is counted and never compared. */
const RESTART_KEY = "restart";

const ONLY_COORDINATOR = "Only the initiative's coordinator can retry a worker's setup.";
const SPENT_REQUEST =
  "This request id was refused before or belongs to another worker. Use a new clientRequestId.";
const ONLY_USER = "Only the user can retry it, with Retry in the worker's thread.";
const USER_MAY = "The user can still select Retry in the worker's thread.";
const STOPPED = `This setup was stopped, or a later Stop or pause covered it. ${ONLY_USER}`;
const UNKNOWN_ENDING =
  "T3 Code can't tell what ended this setup, so only the user can retry it, with Retry in the worker's thread.";
const PROVIDER_OFF = "This worker's provider is turned off or was removed.";

const refuse = (message: string) =>
  new WorkerSetupRetryError({ reason: "refused", message: `Not retried. ${message}` });
const unchecked = (cause?: unknown) =>
  new WorkerSetupRetryError({
    reason: "failed",
    message: "Not retried. T3 Code couldn't check this worker. Try again.",
    cause,
  });

const isRetryError = Schema.is(WorkerSetupRetryError);
/** Anything else is a read that failed, which allows nothing. */
const asRetryError = (error: unknown) => (isRetryError(error) ? error : unchecked(error));

const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

const TEMP_PATHS = new RegExp(
  `${NodeOS.tmpdir()
    .replace(/[/\\]+$/, "")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\s'")]*`,
  "g",
);

/** The same for failures that differ only in names T3 Code makes up for each try. */
export const setupFailureKey = (message: string) =>
  NodeCrypto.createHash("sha256")
    .update(
      message
        .replace(TEMP_PATHS, "<temp>")
        .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<uuid>")
        // A generated branch name after its prefix, or without one. Alone, only digits are a number.
        .replace(/(?<=[/-])[0-9a-f]{8}\b|\b(?!\d+\b)[0-9a-f]{8}\b/gi, "<branch>")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .digest("hex");

const setupError = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.find(
    (item) =>
      item.type === "error" &&
      item.status === "failed" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  );

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const initiatives = yield* InitiativeStore.InitiativeStore;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const reworks = yield* RunReworkGate.RunReworkGate;

  const findWorker = Effect.fn("WorkerSetupRetry.findWorker")(function* ({
    coordinatorThreadId,
    worker,
  }: WorkerSetup) {
    const shell = yield* projections.getThreadShell(worker);
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.lineage.relationshipToParent !== "subagent" ||
      shell.lineage.parentThreadId !== coordinatorThreadId ||
      isProviderNativeSubagentThread(shell)
    ) {
      return yield* refuse(
        "That isn't a worker of this initiative that can be retried. Use the childThreadId from delegate_task.",
      );
    }
    if (
      shell.archivedAt !== null ||
      shell.settledOverride === "settled" ||
      (shell.handoff !== undefined && shell.handoff.state !== "failed")
    ) {
      return yield* refuse("That worker is archived, settled or being moved.");
    }
    return shell;
  });

  const checkCaller = Effect.fn("WorkerSetupRetry.checkCaller")(function* (caller: ThreadId) {
    const membership = yield* initiatives.membershipOf(caller);
    if (membership?.role !== "coordinator") return yield* refuse(ONLY_COORDINATOR);
    const runId = (yield* projections.getThreadShell(caller))?.activeRunId ?? null;
    if (runId === null || (yield* projections.hasRunInterruptRequest(caller, runId))) {
      return yield* refuse("Your turn was stopped.");
    }
    return membership;
  });

  /** What ended the setup, if that leaves the coordinator a retry. */
  const findFailure = Effect.fn("WorkerSetupRetry.findFailure")(function* (
    { coordinatorThreadId, worker }: WorkerSetup,
    run: OrchestrationV2Run,
    originalTaskId: NodeId | undefined,
  ) {
    const { turnItems } = yield* projections.getThreadRecords(worker, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["error", "run_interrupt_result", "system_notice"],
    });
    const error = setupError(turnItems);
    const wasCut =
      run.status === "interrupted" &&
      run.startedAt === null &&
      run.workspacePreparation?.type === "worktree";
    if (!wasCut && (run.status !== "failed" || error === undefined)) {
      return yield* refuse(
        `This worker has no failed setup to retry. Its latest run is ${run.status}.`,
      );
    }
    const ending = wasCut
      ? turnItems.find(
          (item) => item.type === "run_interrupt_result" && item.status === "interrupted",
        )
      : error;
    const message =
      ending?.type === "error"
        ? ending.failure.message
        : ending?.type === "run_interrupt_result"
          ? (ending.message ?? "")
          : "";
    const cut = wasCut ? setupCutBy(message) : undefined;
    if (cut === "halted" || cut === "stopping") return yield* refuse(`${message} ${ONLY_USER}`);
    if (yield* projections.hasRunInterruptRequest(worker, run.id)) return yield* refuse(STOPPED);
    if (wasCut && cut === undefined) return yield* refuse(UNKNOWN_ENDING);
    if (message === ThreadLaunchService.WORKTREE_SETUP_CANCELLED_FAILURE) {
      return yield* refuse(`This setup was cancelled. ${ONLY_USER}`);
    }

    const taskId = run.delegatedTaskId ?? originalTaskId;
    const { subagents } = yield* projections.getThreadRecords(coordinatorThreadId, ["subagents"], {
      subagentIds: taskId === undefined ? [] : [taskId],
    });
    const task = subagents.find(({ id }) => id === taskId);
    if (task === undefined) return yield* refuse(UNKNOWN_ENDING);
    if (task.completionDelivery?.state === "disposed" || task.status === "cancelled") {
      return yield* refuse(STOPPED);
    }
    if (wasCut && (yield* setups.workspaceIsHeld(worker))) {
      return yield* refuse(
        "The setup that was cut off is still being cleaned up. Try again in a moment.",
      );
    }

    const key = cut === "restart" ? RESTART_KEY : setupFailureKey(message);
    const retried = retriedFailureKeys(run.id, turnItems);
    if (key !== RESTART_KEY && retried.includes(key)) {
      return yield* refuse(
        `It was already retried after this same failure: ${sentence(message)} ${USER_MAY}`,
      );
    }
    if (retried.length >= MAX_RETRIES) {
      return yield* refuse(
        `It was already retried ${MAX_RETRIES} times, which is the limit. It last ended with: ${sentence(message)} ${USER_MAY}`,
      );
    }
    return { key, message } satisfies SetupFailure;
  });

  /** Every rule but the modes, which the dispatch checks. The first one broken is what is said. */
  const check = Effect.fn("WorkerSetupRetry.check")(
    function* (input: WorkerSetup) {
      const { coordinatorThreadId, worker } = input;
      const { halt } = yield* checkCaller(coordinatorThreadId);
      const shell = yield* findWorker(input);
      if (halt !== null) {
        return yield* new WorkerSetupRetryError({
          reason: "refused",
          message: InitiativeStore.INITIATIVE_HALT_MESSAGES[halt],
        });
      }
      if (!(yield* reworks.mayMessage(worker))) {
        return yield* refuse(
          "The user changed a decision behind this worker's pull request and hasn't approved this rework. Propose it with initiative_task_propose and `reworks`.",
        );
      }
      const facts = yield* tasks.facts(coordinatorThreadId);
      if (
        !facts.some(({ task, outcome }) => outcome === null && task.worker?.threadId === worker)
      ) {
        return yield* refuse(
          "No open task names this worker. If it should still do one, set that task's worker with initiative_task_update first.",
        );
      }
      const { thread, runs } = yield* projections.getThreadRecords(worker, ["runs"]);
      const run = latestExecutedRun(runs);
      if (run === null) return yield* refuse("This worker has no failed setup to retry.");
      if (run.status === "preparing") {
        return yield* refuse("This worker is already being set up.");
      }
      const { forkedFrom } = thread;
      const failure = yield* findFailure(
        input,
        run,
        forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined,
      );
      const isEnabled = yield* threads.isProviderInstanceEnabledForProject({
        projectId: shell.projectId,
        instanceId: run.providerInstanceId,
      });
      if (!isEnabled) return yield* refuse(PROVIDER_OFF);
      // The run ends again with each try, so its end tells the tries apart.
      return { runId: run.id, endedAt: run.completedAt, failure };
    },
    Effect.catchDefect((cause) => Effect.fail(unchecked(cause))),
    Effect.mapError(asRetryError),
  );

  /** The answer to a request that was decided before, or undefined for a new one. */
  const answered = Effect.fn("WorkerSetupRetry.answered")(function* (
    commandId: CommandId,
    worker: ThreadId,
  ) {
    const receipt = Option.getOrUndefined(yield* receipts.getByCommandId(commandId));
    if (receipt === undefined) return undefined;
    if (receipt.status !== "accepted" || receipt.threadId !== worker) {
      return yield* refuse(SPENT_REQUEST);
    }
    const { runs } = yield* projections.getThreadRecords(worker, ["runs"]);
    const status = latestExecutedRun(runs)?.status ?? "cancelled";
    const note = `This request was already accepted, so nothing new was started. The worker's run is now ${status}.`;
    return { worker, status, note };
  }, Effect.mapError(asRetryError));

  const dispatchRetry = Effect.fn("WorkerSetupRetry.dispatchRetry")(function* (
    input: WorkerSetup & { readonly reason: string },
    commandId: CommandId,
    first: Effect.Success<ReturnType<typeof check>>,
  ) {
    const { runId } = first;
    const settled = yield* Ref.make<Result.Result<SetupFailure, WorkerSetupRetryError>>(
      Result.fail(unchecked()),
    );
    const holds = check(input).pipe(
      Effect.flatMap(({ runId: latest, endedAt, failure }) => {
        if (latest !== runId) return Effect.fail(unchecked());
        return Equal.equals(endedAt, first.endedAt)
          ? Effect.succeed(failure)
          : refuse(
              `It was retried in the meantime, and that try ended with: ${sentence(failure.message)} If it should be retried after that too, ask again.`,
            );
      }),
      Effect.result,
      Effect.tap((result) => Ref.set(settled, result)),
      Effect.map(Result.isSuccess),
    );
    // Only a retry whose condition held gets to read it.
    const failure = Effect.flatMap(Ref.get(settled), Effect.fromResult).pipe(Effect.orDie);
    return yield* launches.retryPreparation({ commandId, threadId: input.worker, runId }).pipe(
      Effect.provideService(CoordinatorSetupRetry, { commandId, reason: input.reason, failure }),
      Effect.provideService(DispatchCondition, { commandId, holds }),
      Effect.catch((error) =>
        Effect.gen(function* () {
          switch (error._tag) {
            case "OrchestratorDispatchConditionError":
              return yield* Effect.flatMap(Ref.get(settled), (result) =>
                Effect.fail(Result.isFailure(result) ? result.failure : unchecked(error)),
              );
            case "OrchestratorInitiativeHaltedError":
              return yield* new WorkerSetupRetryError({
                reason: "refused",
                message: error.message,
              });
            case "ThreadManagementProviderInstanceDisabledError":
              return yield* refuse(PROVIDER_OFF);
            case "OrchestratorCommandPreviouslyRejectedError":
            case "OrchestratorCommandIdConflictError":
              return yield* refuse(SPENT_REQUEST);
            default: {
              const detail = userFacingDispatchErrorMessage(error);
              return yield* new WorkerSetupRetryError({
                reason: "failed",
                message: `Not retried. ${sentence(detail ?? "T3 Code couldn't save the retry")}`,
                cause: error,
              });
            }
          }
        }),
      ),
    );
  });

  const retry: WorkerSetupRetry["Service"]["retry"] = Effect.fn("WorkerSetupRetry.retry")(
    function* (input) {
      const { coordinatorThreadId, worker, clientRequestId } = input;
      // Named by the thread, so a request stays the same one in a later session of its agent.
      const request =
        clientRequestId === undefined
          ? yield* randomUuidV4
          : NodeCrypto.createHash("sha256")
              .update(`${coordinatorThreadId}\0${clientRequestId}`)
              .digest("hex");
      const commandId = CommandId.make(`command:initiative-worker-setup-retry:${request}`);
      yield* checkCaller(coordinatorThreadId).pipe(Effect.mapError(asRetryError));
      const before = yield* answered(commandId, worker);
      if (before !== undefined) return before;
      const dispatched = yield* check(input).pipe(
        Effect.flatMap((first) => dispatchRetry(input, commandId, first)),
        Effect.result,
      );
      if (Result.isFailure(dispatched)) {
        // The same request may have been accepted while this one was being checked.
        const now = yield* answered(commandId, worker).pipe(Effect.orElseSucceed(() => undefined));
        return now ?? (yield* dispatched.failure);
      }
      const now =
        dispatched.success.replayed === true ? yield* answered(commandId, worker) : undefined;
      return (
        now ?? {
          worker,
          status: "preparing" as const,
          note: "The retry was accepted. T3 Code sets up the same worker again once there is enough disk space. You get a turn with the result, so don't wait or poll.",
        }
      );
    },
  );

  return WorkerSetupRetry.of({
    checkWorker: Effect.fn("WorkerSetupRetry.checkWorker")(function* (input) {
      yield* findWorker(input).pipe(Effect.mapError(asRetryError));
    }),
    retry,
  });
});

export const layer = Layer.effect(WorkerSetupRetry, make);
