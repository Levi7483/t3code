import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeInterview,
  type InitiativeRun,
  InitiativeRunError,
  type InitiativeRunStatus,
  isFinishing,
  isPermission,
} from "@t3tools/contracts/initiativeRun";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { readInterviewFacts } from "./interviewFacts.ts";
import {
  decisionVersion,
  finishBlocker,
  interviewFingerprint,
  keepAllChoices,
  isInterviewReady,
  needsAnswer,
  needsPick,
  reviewCovers,
  wasMergedInto,
} from "./runInterview.ts";

/** The events that can change whether a worker works. */
const WORK_CHANGES = [
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "subagent.updated",
  "thread.metadata-updated",
  "thread.settled",
  "thread.unsettled",
  "runtime-request.updated",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "turn-item.updated",
  "provider-thread.updated",
] as const;

/** Leaves out the progress of a turn, which would re-read the status for every step. */
const makeChangesWork = () => {
  // Of the provider thread that spoke last, which is the one a thread's pending work is read from.
  const pending = new Map<ThreadId, string>();
  /** The threads in a turn, where the end of a tool changes nothing. */
  const inTurn = new Set<ThreadId>();
  const mayEndWork = (threadId: ThreadId, item: OrchestrationV2TurnItem) =>
    !inTurn.has(threadId) && turnItemUpdateCanEndBackgroundWork(item);
  return (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.created":
      case "run.updated":
        if (["preparing", "starting", "running"].includes(event.payload.status)) {
          inTurn.add(event.threadId);
        } else inTurn.delete(event.threadId);
        return true;
      case "subagent.updated":
        return !isOrchestrationV2WorkActive(event.payload.status);
      case "turn-item.updated":
        return (
          ["secret_request", "link_request", "run_interrupt_request"].includes(
            event.payload.type,
          ) || mayEndWork(event.threadId, event.payload)
        );
      case "provider-thread.updated": {
        const { id, appThreadId, pendingBackgroundTasks = [] } = event.payload;
        const threadId = appThreadId ?? event.threadId;
        const now = JSON.stringify([
          id,
          ...pendingBackgroundTasks.map(({ taskId, kind, awaited, needsUserAction }) => [
            taskId,
            kind,
            awaited,
            needsUserAction,
          ]),
        ]);
        if (pending.get(threadId) === now) return false;
        pending.set(threadId, now);
        return true;
      }
      default:
        return true;
    }
  };
};

type ReadUnfinished = (
  run: InitiativeRunStore.StoredRun,
) => Effect.Effect<{ readonly titles: ReadonlyArray<string> }, InitiativeRunError>;

export class InitiativeRunFeed extends Context.Service<
  InitiativeRunFeed,
  {
    /** What the initiative shows of its run at all times. */
    readonly subscribe: (
      initiativeId: ThreadId,
    ) => Stream.Stream<InitiativeRunStatus, InitiativeRunError>;
    /** Everything the interview shows. Null without a run. */
    readonly subscribeInterview: (
      initiativeId: ThreadId,
      readUnfinished: ReadUnfinished,
    ) => Stream.Stream<InitiativeInterview | null, InitiativeRunError>;
  }
>()("t3/initiatives/InitiativeRunFeed") {}

const decodeModelSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));

const isInitiativeRunError = Schema.is(InitiativeRunError);

/** Keeps a refusal as it is. */
const readFailed = (error: unknown) =>
  isInitiativeRunError(error)
    ? error
    : new InitiativeRunError({
        reason: "failed",
        message: "Could not read the autonomous run.",
        cause: error,
      });

const keyOf = ({ host, repository, number }: InitiativeRunStore.StoredRunPullRequest) => ({
  host,
  repository,
  number,
});

const toRun = (run: InitiativeRunStore.StoredRun): InitiativeRun => ({
  id: run.runId,
  initiativeId: run.coordinatorThreadId,
  goal: run.goal,
  supervised: run.supervised,
  state: run.state,
  round: run.round,
  revision: run.revision,
  startedAt: run.startedAt,
  questionsUntil: run.questionsUntil,
  endsAt: run.endsAt,
  ended:
    run.endedAt === null ? null : { at: run.endedAt, reason: run.endReason, detail: run.endDetail },
  review:
    run.reviewThreadId === null && run.reviewState === null
      ? null
      : { threadId: run.reviewThreadId, state: run.reviewState },
  finish:
    run.finish === null
      ? null
      : {
          state: run.finish.state,
          reason: run.finish.state === "given-back" ? run.finish.reason : null,
        },
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const store = yield* InitiativeStore.InitiativeStore;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const workers = yield* InitiativeWorkerStart.InitiativeWorkerStart;

  /** One view of the database for all of a read's statements. */
  const reading = <A, E>(read: Effect.Effect<A, E>) =>
    sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));

  const readGoalCheck = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [row] = yield* sql<{ readonly enabled: number; readonly model: string | null }>`
      SELECT i.goal_check AS "enabled", i.goal_check_model_json AS "model"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${initiativeId} AND t.deleted_at IS NULL
    `;
    if (row === undefined) {
      return yield* new InitiativeRunError({
        reason: "not-found",
        message: "Initiative not found.",
      });
    }
    return {
      enabled: row.enabled === 1,
      modelSelection: row.model === null ? null : yield* decodeModelSelection(row.model),
    };
  });

  const readStatus = Effect.fn("InitiativeRunFeed.readStatus")(function* (initiativeId: ThreadId) {
    const saved = yield* reading(
      Effect.gen(function* () {
        const goalCheck = yield* readGoalCheck(initiativeId);
        const run = yield* runs.current(initiativeId);
        if (run === null)
          return {
            run,
            goalCheck,
            heldPullRequests: 0,
            notReadied: 0,
            unanswered: 0,
            awaitingRework: 0,
            interviewReady: false,
          };
        const [counts] = yield* sql<{
          readonly held: number;
          readonly notReadied: number;
          readonly awaitingRework: number;
        }>`
          SELECT
            (
              SELECT COUNT(*) FROM initiative_run_pull_requests
              WHERE run_id = ${run.runId} AND state = 'held'
                AND not_draft = 0 AND user_readied = 0 AND COALESCE(seen_draft, 1) = 1
                AND COALESCE(seen_state, 'open') = 'open'
            ) AS "held",
            (
              SELECT COUNT(*) FROM initiative_run_pull_requests
              WHERE run_id = ${run.runId} AND state = 'released' AND ready_error IS NOT NULL
                AND COALESCE(seen_state, 'open') = 'open'
            ) AS "notReadied",
            (
              SELECT COUNT(*) FROM initiative_run_decisions
              WHERE run_id = ${run.runId} AND rework_state = 'waiting'
            ) AS "awaitingRework"
        `;
        const decisions = yield* runs.decisions(run.runId);
        const interviewReady = isFinishing(run)
          ? false
          : run.state === "rework"
            ? yield* Effect.map(readInterviewFacts(sql, runs, run), (facts) =>
                isInterviewReady(run, facts.decisions, facts.pullRequests),
              )
            : run.state === "ended";
        return {
          run: toRun(run),
          goalCheck,
          heldPullRequests: counts!.held,
          notReadied: counts!.notReadied,
          unanswered: decisions.filter((decision) => needsAnswer(decision, run.round)).length,
          awaitingRework: counts!.awaitingRework,
          interviewReady,
        };
      }),
    );
    const isOpen = saved.run !== null && saved.run.state !== "finished";
    return {
      ...saved,
      workersWorking: isOpen
        ? // The independent check has a line of its own.
          yield* workers
            .countRunning(initiativeId, { except: saved.run?.review?.threadId ?? null })
            .pipe(Effect.mapError(readFailed))
        : 0,
    };
  });

  const readInterview = Effect.fn("InitiativeRunFeed.readInterview")(function* (
    initiativeId: ThreadId,
    readUnfinished: ReadUnfinished,
  ) {
    return yield* reading(
      Effect.gen(function* () {
        yield* readGoalCheck(initiativeId);
        const run = yield* runs.current(initiativeId);
        if (run === null) return null;
        const { pullRequests, tasks, ...facts } = yield* readInterviewFacts(sql, runs, run);
        const answersComplete =
          (run.state === "ended" || run.state === "rework") &&
          !isFinishing(run) &&
          !facts.decisions.some((d) => needsAnswer(d, run.round) || needsPick(d, run.round));
        const blocker = answersComplete
          ? finishBlocker({
              run,
              decisions: facts.decisions,
              pullRequests,
              covers: reviewCovers(pullRequests, facts.decisions),
              unfinishedWorkers: [...new Set((yield* readUnfinished(run)).titles)],
            })
          : null;
        const decisions = facts.decisions.map((decision) => ({
          id: decision.decisionId,
          round: decision.round,
          kind: decision.kind,
          important: decision.important,
          ...(isPermission(decision) ? { awaitsPermission: true } : {}),
          source: decision.source,
          threadId: decision.threadId,
          taskIds: decision.taskIds,
          header: isPermission(decision) ? decision.header.trim() : decision.header,
          question: decision.question,
          options: decision.options,
          choice: decision.choice,
          reason: decision.reason,
          evidence: decision.evidence,
          confidence: decision.confidence,
          undoable: decision.undoable,
          answer: decision.answer,
          answerText: decision.answerText,
          answeredAt: decision.answeredAt,
          changedTo: decision.changedTo,
          reworkState: decision.reworkState,
          reworkTaskIds: decision.reworkTaskIds,
          pullRequests: decision.pullRequests.map(keyOf),
          pick:
            decision.pick === null
              ? null
              : {
                  hold: decision.pick.hold.map(keyOf),
                  letGo: decision.pick.letGo.map(keyOf),
                  undecided: decision.pick.undecided.map(keyOf),
                },
          version: decisionVersion(decision),
          createdAt: decision.createdAt,
          updatedAt: decision.updatedAt,
        }));
        return {
          run: toRun(run),
          ...(answersComplete ? { finishBlocker: blocker } : {}),
          fingerprint: interviewFingerprint(run.revision, facts.decisions),
          keepAllCount: keepAllChoices(run, facts.decisions).length,
          decisions,
          pullRequests: pullRequests.map((pr) => ({
            host: pr.host,
            repository: pr.repository,
            number: pr.number,
            url: pr.url,
            projectId: pr.projectId,
            taskId: pr.taskId,
            threadId: pr.threadId,
            belowNumber: pr.belowNumber,
            belowNumbers: pr.belowNumbers,
            mergedIntoNumber:
              pullRequests.find((lower) => wasMergedInto(pr, lower))?.number ?? null,
            state: pr.state,
            headSha: pr.headSha,
            notDraft: pr.notDraft,
            userReadied: pr.userReadied,
            userMerged: pr.userMerged,
            readyAt: pr.readyAt,
            readyError: pr.readyError,
            seenState: pr.seenState,
            seenDraft: pr.seenDraft,
          })),
          approvedTasks: tasks.flatMap(({ id, title, approvedByRun, reason }) =>
            approvedByRun === run.runId ? { taskId: id, title, reason } : [],
          ),
        };
      }),
    );
  });

  /**
   * Emits `readValue` now, after each saved change, and after the deletion of the initiative, leaving
   * out repeats. With `countsWorkers`, also after what a thread of the initiative does while that
   * says so.
   */
  const follow = <A>(
    initiativeId: ThreadId,
    readValue: Effect.Effect<A, InitiativeRunError>,
    countsWorkers: (value: A) => boolean,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // All start before the first read, so a change between the two is not lost.
        const saved = Stream.mergeAll(
          [yield* runs.changes, yield* store.subscribeChanges, yield* tasks.changes],
          { concurrency: "unbounded" },
        );
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.mapError(readFailed));
        const deleted = eventSink
          .stream({ threadId: initiativeId, afterSequence, eventType: "thread.deleted" })
          .pipe(Stream.map(() => undefined));
        const work = Stream.mergeAll(
          WORK_CHANGES.map((eventType) => eventSink.stream({ afterSequence, eventType })),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.map(({ event }) => event),
          Stream.filter(makeChangesWork()),
        );
        let watching = false;
        const read = Effect.tap(readValue, (value) =>
          Effect.sync(() => {
            watching = countsWorkers(value);
          }),
        );
        // Asked here and not in a filter before it, which could run ahead of the read that first
        // shows an open run.
        const readIfShown = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent | void) {
          if (event !== undefined) {
            if (!watching) return [];
            const membership = yield* store
              .membershipOf(event.threadId)
              .pipe(Effect.mapError(readFailed));
            // A deleted worker may no longer be known as this initiative's.
            const isUnknown = membership === null && event.type === "thread.deleted";
            if (membership?.initiativeId !== initiativeId && !isUnknown) return [];
          }
          return [yield* read];
        });
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.merge(saved, Stream.merge(deleted, work).pipe(Stream.mapError(readFailed))).pipe(
            Stream.mapEffect(readIfShown),
            Stream.flattenIterable,
          ),
        ).pipe(Stream.changes);
      }),
    );

  const subscribe: InitiativeRunFeed["Service"]["subscribe"] = (initiativeId) =>
    follow(
      initiativeId,
      readStatus(initiativeId),
      ({ run }) => run !== null && run.state !== "finished",
    );

  const subscribeInterview: InitiativeRunFeed["Service"]["subscribeInterview"] = (
    initiativeId,
    readUnfinished,
  ) =>
    follow(
      initiativeId,
      readInterview(initiativeId, readUnfinished),
      (interview) => interview?.finishBlocker !== undefined,
    );

  return InitiativeRunFeed.of({ subscribe, subscribeInterview });
});

export const layer = Layer.effect(InitiativeRunFeed, make);
