import {
  CommandId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";

const SWEEP_INTERVAL = "1 minute";
/** Since it was asked. A coordinator that is busy for longer leaves the question to the user. */
const COORDINATOR_MINUTES = 10;
const ENDED = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/**
 * Brings a worker's question to its coordinator when it is one the coordinator can settle, and
 * shows it to the user as soon as the coordinator won't. All of that is read from what is saved,
 * so that a restart loses no question.
 */
export class CoordinatorQuestionReactor extends Context.Service<
  CoordinatorQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Looks at every question that is still the coordinator's. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/initiatives/CoordinatorQuestionReactor") {}

/** The ids of any parent's message about a question, by which a stale one is taken back. */
const noticeIds = (parentThreadId: ThreadId, requestId: RuntimeRequestId) => ({
  commandId: CommandId.make(`server:delegated-task-question:${parentThreadId}:${requestId}`),
  messageId: MessageId.make(`message:delegated-task-question:${parentThreadId}:${requestId}`),
});

export const coordinatorQuestionNotice = (input: {
  readonly childThreadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}) =>
  `A worker asked you something that the user hasn't been shown. Read it with t3_pending_request action read, threadId ${input.childThreadId}, and requestId ${input.requestId}. If it is about status, task order, overlapping files or a fact you can look up, settle it with action respond. If it needs the user's decision, approval, money or access, or you aren't sure, use action ask_user with the same ids: T3 then shows it to them, so don't ask it yourself. If you do neither before your turn ends, T3 shows it to the user. If it is no longer pending, it was answered.`;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* InitiativeStore.InitiativeStore;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const sql = yield* SqlClient.SqlClient;
  const threadLock = yield* KeyedLock.make<ThreadId>();

  /** The coordinator's turn with the message about a question, or null when it was never told. */
  const readNotice = Effect.fnUntraced(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
    const [parent] = yield* sql<{ readonly id: string | null }>`
      SELECT json_extract(payload_json, '$.lineage.parentThreadId') AS "id"
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `;
    if (parent?.id == null) return null;
    const coordinatorId = ThreadId.make(parent.id);
    const { commandId, messageId } = noticeIds(coordinatorId, requestId);
    const [notice] = yield* sql<{ readonly runId: string | null; readonly status: string | null }>`
      SELECT run.run_id AS "runId", run.status
      FROM orchestration_command_receipts receipt
      LEFT JOIN orchestration_v2_projection_messages message ON message.message_id = ${messageId}
      LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = message.run_id
      WHERE receipt.command_id = ${commandId}
    `;
    return notice === undefined ? null : { coordinatorId, ...notice };
  });

  /** The task through which the coordinator waits for this worker, if it still can be asked. */
  const readTask = Effect.fnUntraced(function* (threadId: ThreadId) {
    const membership = yield* store.membershipOf(threadId);
    if (membership?.role !== "worker" || membership.halt !== null) return null;
    const member = yield* runs.forThread(threadId);
    // T3 Code answers it, or leaves it to the user.
    if (member?.run.state === "running" && !member.run.supervised) return null;
    const { initiativeId } = membership;
    const [task] = yield* sql<{ readonly id: string; readonly title: string }>`
      SELECT task.subagent_id AS "id", COALESCE(json_extract(task.payload_json, '$.title'), '') AS "title"
      FROM orchestration_v2_projection_subagents task
      JOIN orchestration_v2_projection_threads parent ON parent.thread_id = task.thread_id
      WHERE task.thread_id = ${initiativeId} AND task.child_thread_id = ${threadId}
        AND task.origin = 'app_owned' AND parent.deleted_at IS NULL AND parent.archived_at IS NULL
      ORDER BY task.rowid DESC LIMIT 1
    `;
    return task === undefined
      ? null
      : { initiativeId, taskId: NodeId.make(task.id), title: task.title };
  });

  const cancelNotice = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const notice = yield* readNotice(threadId, requestId);
    if (notice?.status !== "queued" || notice.runId === null) return;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:coordinator-question-cancel:${requestId}`),
      threadId: notice.coordinatorId,
      runId: RunId.make(notice.runId),
    });
  });

  const tell = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    { initiativeId, taskId, title }: NonNullable<Effect.Success<ReturnType<typeof readTask>>>,
  ) {
    const label = reportLabel(title);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      ...noticeIds(initiativeId, requestId),
      threadId: initiativeId,
      text: coordinatorQuestionNotice({ childThreadId: threadId, requestId }),
      notification: {
        source: { kind: "delegated_task", taskIds: [taskId], childThreadId: threadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question for the coordinator`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const showToUser = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    reason: string,
  ) {
    yield* Effect.logInfo("A worker's question for its coordinator goes to the user", {
      threadId,
      requestId,
      reason,
    });
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* orchestrator.dispatch({
      type: "runtime-request.ask-user",
      // Of its own each time, so that one refusal isn't the answer for good.
      commandId: CommandId.make(`server:coordinator-question-to-user:${requestId}:${now}`),
      threadId,
      requestId,
    });
    yield* cancelNotice(threadId, requestId);
  });

  const isForCoordinator = (request: OrchestrationV2RuntimeRequest | undefined) =>
    request?.status === "pending" && request.askedOf === "coordinator";

  const process = Effect.fn("CoordinatorQuestionReactor.process")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const request = yield* projections.getRuntimeRequest(threadId, requestId);
    if (request === undefined || !isForCoordinator(request))
      return yield* cancelNotice(threadId, requestId);
    const toUser = (reason: string) => showToUser(threadId, requestId, reason);
    // Clients list all open requests of a thread that asks the user, so they go together.
    const { runtimeRequests } = yield* projections.getThreadRecords(threadId, ["runtimeRequests"], {
      runtimeRequestStatuses: ["pending"],
    });
    if (runtimeRequests.some(({ askedOf }) => askedOf !== "coordinator")) {
      return yield* toUser("the worker asks the user something too");
    }
    const task = yield* readTask(threadId);
    if (task === null) return yield* toUser("no coordinator can answer now");
    const until = DateTime.add(request.createdAt, { minutes: COORDINATOR_MINUTES });
    if (!DateTime.isLessThan(yield* DateTime.now, until)) return yield* toUser("no answer in time");
    if ((yield* readNotice(threadId, requestId)) === null) {
      yield* tell(threadId, requestId, task).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not tell a coordinator about a worker's question", {
                threadId,
                requestId,
                cause,
              }),
        ),
      );
    }
    // A message that is no use any more is accepted without starting a turn.
    const status = (yield* readNotice(threadId, requestId))?.status;
    if (status == null || ENDED.has(status)) {
      yield* toUser("the coordinator's turn ended without an answer, or never began");
    }
  });

  const react = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threadLock.withLock(threadId, process(threadId, requestId)).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not look at a worker's question for its coordinator", {
              threadId,
              requestId,
              cause,
            }),
      ),
    );

  const readHeld = (threadId: ThreadId | null) =>
    sql<{ readonly threadId: string; readonly requestId: string }>`
      SELECT thread_id AS "threadId", runtime_request_id AS "requestId"
      FROM orchestration_v2_projection_runtime_requests
      WHERE status = 'pending' AND kind = 'user_input' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.askedOf') = 'coordinator'
        AND ${threadId === null ? sql`1 = 1` : sql`thread_id = ${threadId}`}
    `.pipe(NodeSqliteClient.readOnly);

  const lookAt = Effect.fnUntraced(
    function* (only: ThreadId | null) {
      yield* Effect.forEach(
        yield* readHeld(only),
        ({ threadId, requestId }) =>
          react(ThreadId.make(threadId), RuntimeRequestId.make(requestId)),
        { concurrency: 8, discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not look for workers' questions for coordinators", { cause }),
    ),
  );

  const sweep: CoordinatorQuestionReactor["Service"]["sweep"] = lookAt(null).pipe(
    Effect.withSpan("CoordinatorQuestionReactor.sweep"),
  );

  const isCoordinator = (threadId: ThreadId) =>
    sql`SELECT 1 FROM initiatives WHERE coordinator_thread_id = ${threadId}`.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
      // The sweep looks again within a minute.
      Effect.orElseSucceed(() => false),
    );

  const handle: CoordinatorQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "runtime-request.updated") {
        if (event.payload.kind === "user_input") yield* react(event.threadId, event.payload.id);
        if (event.payload.status === "pending") yield* lookAt(event.threadId);
      } else if (event.type === "run.updated" && ENDED.has(event.payload.status)) {
        if (yield* isCoordinator(event.threadId)) yield* sweep;
      }
    },
  );

  const start: CoordinatorQuestionReactor["Service"]["start"] = Effect.fn(
    "CoordinatorQuestionReactor.start",
  )(function* () {
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "runtime-request.updated" || event.type === "run.updated"
          ? reactions.run(event.threadId, handle(event))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Questions for coordinators are now only looked at once a minute", {
            cause,
          }),
        ),
      ),
    );
    const sweepOn = (changes: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>) =>
      forkParked(
        Effect.scoped(Effect.flatMap(changes, (stream) => Stream.runForEach(stream, () => sweep))),
      );
    // A pause, an archive or a run can take the question from the coordinator.
    yield* sweepOn(store.subscribeChanges);
    yield* sweepOn(runs.changes);
    yield* forkParked(sweep.pipe(Effect.andThen(Effect.sleep(SWEEP_INTERVAL)), Effect.forever));
  });

  return CoordinatorQuestionReactor.of({ start, handle, sweep });
});

export const layer = Layer.effect(CoordinatorQuestionReactor, make);
