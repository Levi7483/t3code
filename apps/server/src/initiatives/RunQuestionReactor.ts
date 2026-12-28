import {
  type CommandId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  isPlainTextQuestionId,
  PLAIN_TEXT_QUESTION_REQUEST_PREFIX,
} from "@t3tools/shared/plainTextQuestion";
import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import { DispatchCondition } from "../orchestration-v2/DispatchCondition.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CLOSED_BY_T3, plainTextQuestionIds } from "../orchestration-v2/plainTextQuestion.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import { readDueEnd } from "./runEnd.ts";
import { decisionId, questionToSave } from "./runInterview.ts";
import {
  ANSWER_COMMAND_PREFIX,
  answerFor,
  answerMessageId,
  deliveryFailureItemId,
  runAnswerCommandId,
  waitsForUser,
} from "./runQuestions.ts";

const SWEEP_INTERVAL = "1 minute";

/** Answers the questions that agents ask during an autonomous run, so that no work waits for them. */
export class RunQuestionReactor extends Context.Service<
  RunQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Looks at every question that is open or half answered, for what no event tells. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/initiatives/RunQuestionReactor") {}

type QuestionItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>;

const PICKED_REASON =
  "This question only takes one of its options, so T3 Code picked for you: the recommended one, or else the first.";

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* InitiativeStore.InitiativeStore;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const sql = yield* SqlClient.SqlClient;
  const threadLock = yield* KeyedLock.make<ThreadId>();
  const { isIdleCompactionMessage } = ProjectionStore.shellRunSql(sql);

  /** The run that answers this thread's questions now, or null. */
  const answeringRun = Effect.fnUntraced(function* (threadId: ThreadId) {
    const member = yield* runs.forThread(threadId);
    if (member === null || member.run.state !== "running" || member.halt !== null) return null;
    return (yield* readDueEnd(runs, member.run)) === null ? member.run : null;
  });

  const hasReceipt = Effect.fnUntraced(function* (
    status: "accepted" | "rejected",
    commandIds: ReadonlyArray<CommandId>,
  ) {
    const [receipt] = yield* sql`
      SELECT 1 FROM orchestration_command_receipts
      WHERE status = ${status} AND ${sql.in("command_id", commandIds)}
    `;
    return receipt !== undefined;
  });

  /** Of a query with a `request_id`. A restart drops an answer on its way and reports no failure. */
  const deliveryFailed = (requestId: Statement.Fragment) => sql`(
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items failure
      WHERE failure.turn_item_id = ${deliveryFailureItemId("")} || ${requestId}
    )
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox effect
      WHERE effect.command_id = ${ANSWER_COMMAND_PREFIX} || ${requestId} || ':live'
        AND effect.effect_type = 'runtime-request.respond'
        AND effect.status IN ('cancelled', 'failed')
    )
  )`;

  /** Since the last message before this was asked, so that a later report can't take it from the user. */
  const countAnswered = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(DISTINCT request_id) AS "count" FROM initiative_run_decisions
      WHERE run_id = ${runId} AND thread_id = ${threadId} AND question_state = 'answered'
        AND EXISTS (
          SELECT 1 FROM orchestration_command_receipts receipt
          WHERE receipt.status = 'accepted' AND receipt.command_id IN (
            ${ANSWER_COMMAND_PREFIX} || request_id || ':live',
            ${ANSWER_COMMAND_PREFIX} || request_id || ':message'
          )
        )
        AND created_at > COALESCE((
          SELECT MAX(message.created_at) FROM orchestration_v2_projection_messages message
          WHERE message.thread_id = ${threadId} AND message.role = 'user'
            AND message.created_at <= (
              SELECT created_at FROM orchestration_v2_projection_runtime_requests
              WHERE runtime_request_id = ${requestId}
            )
            AND message.message_id NOT IN (
              SELECT ${answerMessageId("")} || request_id FROM initiative_run_decisions
              WHERE run_id = ${runId} AND thread_id = ${threadId} AND request_id IS NOT NULL
            )
        ), '')
    `;
    return row!.count;
  });

  /** Whether the two turns before this one also ended with a plain text question T3 answered. */
  const repeatsInText = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    threadId: ThreadId,
    askedRunId: RunId,
  ) {
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM (
        SELECT run.run_id FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = ${threadId} AND run.status <> 'queued'
          AND run.ordinal < (
            SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${askedRunId}
          )
          AND NOT (
            run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages prompt
            WHERE prompt.message_id = json_extract(run.payload_json, '$.userMessageId')
              AND ${isIdleCompactionMessage("prompt")}
          )
        ORDER BY run.ordinal DESC LIMIT 2
      ) earlier
      WHERE EXISTS (
        SELECT 1 FROM initiative_run_decisions decision
        WHERE decision.run_id = ${runId} AND decision.asked_run_id = earlier.run_id
          AND decision.plain_text = 1 AND decision.question_state = 'answered'
      )
    `;
    return row!.count === 2;
  });

  /** The turns before this one whose open question was joined into the one it holds. */
  const askedEarlier = Effect.fnUntraced(function* (item: QuestionItem) {
    const rows = yield* sql<{ readonly runId: RunId }>`
      -- Followed question by question: what was open beside it may have come from elsewhere.
      -- By id, because the words of a question can change.
      WITH RECURSIVE asking(run_id, question_id) AS (
        SELECT item.run_id, json_extract(asked.value, '$.id')
        FROM orchestration_v2_projection_turn_items item,
          json_each(item.payload_json, '$.questions') asked
        WHERE item.turn_item_id = ${item.id}
        UNION
        SELECT earlier.run_id, json_extract(was.value, '$.id') FROM asking
        JOIN orchestration_v2_projection_runs run ON run.run_id = asking.run_id
        JOIN orchestration_v2_projection_runs prior
          ON prior.thread_id = run.thread_id AND prior.ordinal < run.ordinal
        JOIN orchestration_v2_projection_runtime_requests request
          ON request.runtime_request_id = ${PLAIN_TEXT_QUESTION_REQUEST_PREFIX} || prior.run_id
        JOIN orchestration_v2_projection_turn_items earlier
          ON earlier.run_id = prior.run_id AND earlier.type = 'user_input_request'
          AND json_extract(earlier.payload_json, '$.requestId') = request.runtime_request_id
        JOIN json_each(earlier.payload_json, '$.questions') was
        WHERE json_extract(request.payload_json, '$.decision') = ${CLOSED_BY_T3}
          -- Closed by the check of this turn, not by that of a turn between them.
          AND request.resolved_at >= run.completed_at
          AND (
            json_extract(was.value, '$.id') = asking.question_id
            -- One that is gone may be the new one in other words, so the user decides.
            OR (
              NOT EXISTS (
                SELECT 1 FROM json_each(earlier.payload_json, '$.questions') old
                WHERE json_extract(old.value, '$.id') = asking.question_id
              )
              AND json_extract(was.value, '$.id') NOT IN (
                SELECT json_extract(now.value, '$.id')
                FROM orchestration_v2_projection_turn_items later,
                  json_each(later.payload_json, '$.questions') now
                WHERE later.run_id = asking.run_id AND later.type = 'user_input_request'
                  AND json_extract(later.payload_json, '$.requestId')
                    = ${PLAIN_TEXT_QUESTION_REQUEST_PREFIX} || asking.run_id
              )
            )
          )
      )
      SELECT DISTINCT run_id AS "runId" FROM asking WHERE run_id <> ${item.runId}
    `;
    return rows.map(({ runId }) => runId);
  });

  const requestOf = (item: QuestionItem, questionId: string) => ({
    requestId: item.requestId,
    questionId,
    runId: item.runId!,
    plainText: isPlainTextQuestionId(item.requestId),
  });

  const mark = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    item: QuestionItem,
    questionState: "answered" | "not-answered",
    /** Another agent's, when it was first. */
    answers?: Record<string, unknown>,
  ) {
    const saved = yield* runs.decisions(runId);
    const marked = item.questions.filter(({ id }) =>
      saved.some(
        (row) =>
          row.decisionId === decisionId(runId, { requestId: item.requestId, questionId: id }) &&
          // The user has decided the rest.
          row.answer === null &&
          row.questionState !== questionState,
      ),
    );
    // Every save makes the next sweep, so saving nothing has to stay quiet.
    if (marked.length === 0) return;
    yield* runs.transact(
      runId,
      Effect.forEach(
        marked,
        (question) =>
          runs.record({
            threadId: item.threadId,
            source: "question",
            request: requestOf(item, question.id),
            questionState,
            ...(answers === undefined
              ? {}
              : {
                  choice: getQuestionAnswerText(answers[question.id], question),
                  reason: "Another agent answered this question.",
                }),
          }),
        { discard: true },
      ),
    );
  });

  /** Brings the saved questions of a request that is no longer open in line with what became of it. */
  const settle = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    saved: ReadonlyArray<InitiativeRunStore.StoredDecision>,
    status: "resolved" | "expired" | "cancelled",
    item: QuestionItem,
  ) {
    const accepted = (type: "live" | "message") =>
      hasReceipt("accepted", [runAnswerCommandId({ id: item.requestId }, type)]);
    if (yield* accepted("message")) {
      yield* mark(runId, item, "answered");
    } else if (yield* accepted("live")) {
      const [failure] = yield* sql`SELECT 1 WHERE ${deliveryFailed(sql`${item.requestId}`)}`;
      // An agent that saved something about it did get the answer. A failure stays one after its
      // record is cleaned up.
      const isMissing =
        saved.every(({ confidence, kind }) => confidence === null && kind !== "left-for-you") &&
        (failure !== undefined ||
          saved.some(({ questionState }) => questionState === "not-answered"));
      yield* mark(runId, item, isMissing ? "not-answered" : "answered");
    } else if (saved.every(({ questionState }) => questionState === "answered")) {
      return;
    } else if (status !== "resolved") {
      yield* mark(runId, item, "not-answered");
    } else if (item.answeredBy === undefined) {
      yield* runs.removeQuestion(runId, item.requestId);
    } else {
      yield* mark(runId, item, "answered", item.questionAnswer?.answers ?? {});
    }
  });

  const process = Effect.fn("RunQuestionReactor.process")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const member = yield* runs.forThread(threadId);
    if (member === null || member.run.state === "finished") return;
    const { runId } = member.run;
    const { request, item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
    if (request?.kind !== "user_input" || item?.type !== "user_input_request") return;
    if (item.runId === null) return;
    const askedRunId = item.runId;
    const readSaved = Effect.map(runs.decisions(runId), (all) =>
      all.filter((decision) => decision.requestId === requestId),
    );
    const saved = yield* readSaved;
    if (request.status !== "pending") {
      if (saved.length > 0) yield* settle(runId, saved, request.status, item);
      return;
    }
    if ((yield* answeringRun(threadId))?.runId !== runId) return;
    if (saved.some(({ questionState, answer }) => questionState === "answered" || answer !== null))
      return;
    const { type } = request.responseCapability;
    const commandId = runAnswerCommandId(request, type === "live" ? "live" : "message");
    // Refused for good, unless a restart lets it be answered with a message.
    const isRefused = hasReceipt("rejected", [commandId]);
    if (saved.length > 0 && (yield* isRefused)) {
      yield* mark(runId, item, "not-answered");
      return;
    }
    if (saved.length === 0) {
      const isPlainText = isPlainTextQuestionId(requestId);
      const earlier = isPlainText ? yield* askedEarlier(item) : [];
      const reason = waitsForUser({
        request,
        questions: item.questions,
        answeredSinceMessage: Math.max(
          ...(yield* Effect.forEach(
            [requestId, ...earlier.map((asked) => plainTextQuestionIds(asked).requestId)],
            (asked) => countAnswered(runId, threadId, asked),
          )),
        ),
        repeatsInText:
          isPlainText &&
          Option.isSome(
            yield* Effect.findFirst([askedRunId, ...earlier], (asked) =>
              repeatsInText(runId, threadId, asked),
            ),
          ),
      });
      if (reason !== null) {
        yield* Effect.logInfo("A question waits for the user during an autonomous run", {
          threadId,
          requestId,
          reason,
        });
        return;
      }
    } else if (type === "not_resumable") return;

    const answers = item.questions.map((question) => {
      const id = decisionId(runId, { requestId, questionId: question.id });
      return { question, ...answerFor(question, id) };
    });
    if (saved.length === 0) {
      const isSaved = yield* runs.transact(
        runId,
        Effect.gen(function* () {
          // The run can have ended or been paused since it was read.
          if ((yield* answeringRun(threadId))?.runId !== runId) return false;
          yield* Effect.forEach(
            answers,
            ({ question, choice }) =>
              runs.record({
                threadId,
                source: "question",
                request: requestOf(item, question.id),
                questionState: "saved",
                header: question.header,
                question: questionToSave(question),
                options: question.options.map(({ label, description }) => ({ label, description })),
                ...(choice === undefined ? {} : { choice, reason: PICKED_REASON }),
              }),
            { discard: true },
          );
          return true;
        }),
      );
      if (!isSaved) return;
    }

    yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        answers: Object.fromEntries(answers.map(({ question, answer }) => [question.id, answer])),
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.provideService(DispatchCondition, {
          commandId,
          holds: answeringRun(threadId).pipe(
            Effect.map((run) => run?.runId === runId),
            Effect.orElseSucceed(() => false),
          ),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logInfo("Could not answer a question for the user", {
                threadId,
                requestId,
                cause,
              }),
        ),
      );
    // What is true now decides, because a failure can also come after the answer was saved.
    const after = yield* projections.getRuntimeResponseContext(threadId, requestId);
    if (after.request === undefined || after.item?.type !== "user_input_request") return;
    if (after.request.status !== "pending") {
      yield* settle(runId, yield* readSaved, after.request.status, after.item);
      return;
    }
    // Without a receipt nothing was decided, so the next sweep tries again.
    if (yield* isRefused) yield* mark(runId, item, "not-answered");
  });

  const react = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threadLock.withLock(threadId, process(threadId, requestId)).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not look at a question of an autonomous run", {
              threadId,
              requestId,
              cause,
            }),
      ),
    );

  /** Most agents report a request just before the questions in it. */
  const awaitQuestions = Effect.fnUntraced(
    function* (threadId: ThreadId, requestId: RuntimeRequestId) {
      if ((yield* answeringRun(threadId)) === null) return;
      yield* projections.getRuntimeResponseContext(threadId, requestId).pipe(
        Effect.repeat({
          until: ({ request, item }) => item !== undefined || request?.status !== "pending",
          schedule: Schedule.spaced("500 millis"),
          times: 10,
        }),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const handle: RunQuestionReactor["Service"]["handle"] = (event) =>
    event.type === "runtime-request.updated" && event.payload.kind === "user_input"
      ? awaitQuestions(event.threadId, event.payload.id).pipe(
          Effect.andThen(react(event.threadId, event.payload.id)),
        )
      : Effect.void;

  const candidates = sql<{ readonly threadId: string; readonly requestId: string }>`
    SELECT thread_id AS "threadId", runtime_request_id AS "requestId"
    FROM orchestration_v2_projection_runtime_requests
    WHERE status = 'pending' AND kind = 'user_input'
      AND EXISTS (SELECT 1 FROM initiative_runs WHERE state = 'running')
    UNION
    SELECT decision.thread_id, decision.request_id
    FROM initiative_runs run
    -- Keeps SQLite from starting with the decisions of every finished run.
    CROSS JOIN initiative_run_decisions decision ON decision.run_id = run.run_id
    WHERE run.state <> 'finished' AND decision.request_id IS NOT NULL AND decision.thread_id IS NOT NULL
      AND (
        decision.question_state IN ('saved', 'not-answered')
        OR ${deliveryFailed(sql`decision.request_id`)}
      )
  `.pipe(NodeSqliteClient.readOnly);

  const sweep: RunQuestionReactor["Service"]["sweep"] = Effect.gen(function* () {
    yield* Effect.forEach(
      yield* candidates,
      ({ threadId, requestId }) => react(ThreadId.make(threadId), RuntimeRequestId.make(requestId)),
      { concurrency: 8, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not look for questions of autonomous runs", { cause }),
    ),
    Effect.withSpan("RunQuestionReactor.sweep"),
  );

  const start: RunQuestionReactor["Service"]["start"] = Effect.fn("RunQuestionReactor.start")(
    function* () {
      const running = yield* FiberSet.make<void>();
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
          event.type === "runtime-request.updated"
            ? Effect.asVoid(FiberSet.run(running, handle(event)))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Questions of autonomous runs are now only looked at once a minute", {
              cause,
            }),
          ),
        ),
      );
      // A run that goes on by itself, or is resumed, can have questions from before.
      const sweepOn = (changes: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>) =>
        forkParked(
          Effect.scoped(
            Effect.flatMap(changes, (stream) => Stream.runForEach(stream, () => sweep)),
          ),
        );
      yield* sweepOn(runs.changes);
      yield* sweepOn(store.subscribeChanges);
      yield* forkParked(sweep.pipe(Effect.andThen(Effect.sleep(SWEEP_INTERVAL)), Effect.forever));
    },
  );

  return RunQuestionReactor.of({ start, handle, sweep });
});

export const layer = Layer.effect(RunQuestionReactor, make);
