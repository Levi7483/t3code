import { type ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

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

const notBuilt = new WorkerSetupRetryError({ reason: "failed", message: "Not built yet." });

export const layer = Layer.succeed(WorkerSetupRetry, {
  checkWorker: Effect.fn("WorkerSetupRetry.checkWorker")(() => Effect.void),
  retry: Effect.fn("WorkerSetupRetry.retry")(() => Effect.fail(notBuilt)),
});
