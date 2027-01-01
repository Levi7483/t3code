import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { INITIATIVE_WORKER_LIMIT_DEFAULT } from "@t3tools/contracts/initiativePlan";
import {
  type InitiativeQueueAction,
  type InitiativeQueueHistoryResult,
  type InitiativeQueueLiftInput,
  queueLimitInEffect,
} from "@t3tools/contracts/initiativeQueue";
import {
  type InitiativeTask,
  InitiativeTaskError,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { type TaskHold, taskHolds } from "@t3tools/shared/initiativeHolds";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { InitiativeQueueService, TWO_FAILURES } from "./InitiativeQueueService.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import {
  CONTROL_REASON_MAX_CHARS,
  type ControlFacts,
  type ControlRequest,
  decideControl,
  liftStop,
  parseUntil,
  type QueueHolder,
  queueHolders,
  readControls,
  recordUserAction,
} from "./queueControls.ts";
import { stopCause } from "./queueStop.ts";
import { isRunWorking } from "./runEnd.ts";

const HISTORY_ACTIONS = 50;
/** What the coordinator reads at once, to keep a read of a long queue small. */
const READ_ACTIONS = 10;
const READ_TASKS = 50;

export const QueueControlResult = Schema.Struct({
  /** False when it was refused, and then nothing changed. */
  applied: Schema.Boolean,
  message: Schema.String,
  /** Workers that run or are being started. No control stops them. */
  running: Schema.Int,
});

/**
 * What a coordinator may do to its own queue: hold new starts, end its hold, lower how many workers
 * run, and continue once after two failures. What the user set always stays.
 */
export class InitiativeQueueControl extends Context.Service<
  InitiativeQueueControl,
  {
    /**
     * Makes the change, or says why not. Both are saved under `requestId`, and a request sent
     * again gets its first answer, marked as `replayed`, whatever has changed since.
     */
    readonly control: (
      input: ControlRequest & { readonly initiativeId: ThreadId; readonly requestId: string },
    ) => Effect.Effect<
      typeof QueueControlResult.Type & { readonly replayed?: true },
      InitiativeTaskError
    >;
    /** What holds the queue and each task in it, as the coordinator may know it. */
    readonly read: (
      initiativeId: ThreadId,
      /** The queued task to start at. */
      offset?: number,
    ) => Effect.Effect<
      {
        readonly limit: {
          readonly user: number;
          readonly coordinator: number | null;
          readonly inEffect: number;
        };
        /** Null when it could not be read. */
        readonly running: number | null;
        readonly holders: ReadonlyArray<QueueHolder>;
        /** Names the stop that holds the queue, for `continue`. */
        readonly stoppedAt: string | null;
        readonly queued: ReadonlyArray<
          Pick<InitiativeTask, "id" | "title"> &
            Pick<InitiativeTaskPlan, "problem"> & {
              readonly starting?: true;
              /** Why it hasn't started, as its card on the board says it. */
              readonly hold?: TaskHold;
            }
        >;
        readonly queuedTotal: number;
        /** Where to read on, when there are more. */
        readonly nextOffset?: number;
        readonly actions: InitiativeQueueHistoryResult["actions"];
        readonly note?: string;
      },
      InitiativeTaskError
    >;
    /** Ends the coordinator's hold and limit for the user, if they are still what the user saw. */
    readonly lift: (input: InitiativeQueueLiftInput) => Effect.Effect<void, InitiativeTaskError>;
    readonly history: (
      initiativeId: ThreadId,
    ) => Effect.Effect<InitiativeQueueHistoryResult, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativeQueueControl") {}

const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(QueueControlResult));
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(QueueControlResult));
const encodeContent = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isInitiativeTaskError = Schema.is(InitiativeTaskError);

const refuse = (reason: InitiativeTaskError["reason"], message: string) =>
  new InitiativeTaskError({ reason, message });

/** Keeps a refusal as it is and gives any other failure `message`. */
const orFailed =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      // SQLite can end the whole transaction itself, as on a full disk, which Effect reports so.
      Effect.catchDefect((defect) =>
        SqlError.isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect),
      ),
      Effect.mapError((error) =>
        isInitiativeTaskError(error) && error.reason !== "failed"
          ? error
          : new InitiativeTaskError({ reason: "failed", message, cause: error }),
      ),
    );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const workerStart = yield* InitiativeWorkerStart.InitiativeWorkerStart;
  const queue = yield* InitiativeQueueService;

  const readFacts = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [row] = yield* sql<{
      readonly archived: number;
      readonly paused: number;
      readonly userLimit: number;
      readonly stoppedAt: string | null;
      readonly stoppedReason: string | null;
      readonly isContinueUsed: number;
    }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived",
        i.paused_at IS NOT NULL AS "paused",
        COALESCE(q.worker_limit, ${INITIATIVE_WORKER_LIMIT_DEFAULT}) AS "userLimit",
        q.stopped_at AS "stoppedAt", q.stopped_reason AS "stoppedReason",
        EXISTS (
          SELECT 1 FROM initiative_queue_actions a
          WHERE a.coordinator_thread_id = ${initiativeId} AND a.actor = 'coordinator'
            AND a.action = 'continue' AND a.refusal IS NULL AND NOT EXISTS (
              SELECT 1 FROM initiative_queue_actions later
              WHERE later.coordinator_thread_id = ${initiativeId} AND later.seq > a.seq
                AND later.actor = 'user' AND later.action = 'continue'
            )
        ) AS "isContinueUsed"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      LEFT JOIN initiative_queues q ON q.coordinator_thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${initiativeId} AND t.deleted_at IS NULL
    `;
    if (row === undefined) return yield* refuse("not-found", "Initiative not found.");
    const now = DateTime.formatIso(yield* DateTime.now);
    const run = yield* runs.current(initiativeId);
    const facts: ControlFacts = {
      halt: row.archived === 1 ? "archived" : row.paused === 1 ? "paused" : null,
      stop:
        row.stoppedAt === null
          ? null
          : row.stoppedReason?.startsWith(TWO_FAILURES)
            ? { kind: "two-failures", reason: row.stoppedReason, at: row.stoppedAt }
            : { kind: "user", reason: stopCause(row.stoppedReason), at: row.stoppedAt },
      userLimit: row.userLimit,
      controls: (yield* readControls(sql, initiativeId, now)) ?? { limit: null, hold: null },
      isContinueUsed: row.isContinueUsed === 1,
      isRunWorking: run !== null && isRunWorking(run),
      isAtFirstQuestions: run?.state === "first-questions",
      now,
    };
    return facts;
  });

  const countRunning = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [starting] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND start_command_id IS NOT NULL
    `;
    return (yield* workerStart.countRunning(initiativeId)) + starting!.count;
  });

  /** What the coordinator is told once its change is saved. */
  const appliedMessage = (
    action: ControlRequest["action"],
    facts: ControlFacts,
    running: number,
  ) => {
    const { limit, hold } = facts.controls;
    const inEffect = queueLimitInEffect({
      limit: facts.userLimit,
      coordinator: { seq: 0, limit, hold },
    });
    const goOn = running === 0 ? [] : [`${running} running or starting now, which go on.`];
    const done = {
      hold: [
        hold?.until == null
          ? "No new worker starts until you resume."
          : `No new worker starts until ${hold.until}.`,
        ...goOn,
      ],
      "set-limit": [
        limit === null
          ? `At most ${inEffect} workers run at once: the user's own limit, so yours is off.`
          : `At most ${inEffect} run at once. The user's limit stays ${facts.userLimit}.`,
        ...goOn,
      ],
      resume: ["Your hold is over."],
      continue: [
        "The queue goes on. If two workers in a row fail again, only the user can continue it.",
      ],
    }[action];
    const others = queueHolders(facts).filter(
      ({ kind }) => action !== "hold" || kind !== "coordinator-hold",
    );
    return [
      ...done,
      ...(others.length === 0
        ? []
        : [`Still holding the queue: ${others.map(({ reason }) => reason).join(" ")}`]),
    ].join(" ");
  };

  const control: InitiativeQueueControl["Service"]["control"] = Effect.fn(
    "InitiativeQueueControl.control",
  )(function* ({ initiativeId, requestId, ...request }) {
    const { action, limit, until, stoppedAt } = request;
    // A refusal is saved like any other answer, so it isn't a failure, which would undo its row.
    return yield* tasks
      .transact(
        Effect.gen(function* () {
          // In a fixed order, so the same request always reads the same.
          const content = yield* encodeContent([
            action,
            request.reason,
            limit ?? null,
            until ?? null,
            stoppedAt ?? null,
          ]);
          const [saved] = yield* sql<{ readonly content: string; readonly result: string }>`
            SELECT request_json AS "content", result FROM initiative_queue_actions
            WHERE coordinator_thread_id = ${initiativeId} AND request_id = ${requestId}
          `;
          if (saved !== undefined) {
            if (saved.content !== content) {
              return yield* refuse(
                "invalid",
                "You used this requestId for another request. Nothing was changed. Pass a new requestId.",
              );
            }
            return { ...(yield* decodeResult(saved.result)), replayed: true as const };
          }
          const facts = yield* readFacts(initiativeId);
          const refusal = decideControl(facts, request);
          const running = yield* countRunning(initiativeId);
          yield* sql`INSERT INTO initiative_queue_actions ${sql.insert({
            coordinator_thread_id: initiativeId,
            request_id: requestId,
            request_json: content,
            actor: "coordinator",
            action,
            worker_limit: action === "set-limit" ? (limit ?? null) : null,
            hold_until:
              action === "hold" && until !== undefined
                ? (parseUntil(until) ?? until.slice(0, 100))
                : null,
            stopped_at: action === "continue" ? (stoppedAt ?? null) : null,
            reason: request.reason.trim().slice(0, CONTROL_REASON_MAX_CHARS),
            refusal,
            created_at: facts.now,
          })}`;
          if (refusal === null && action === "continue") yield* liftStop(sql, initiativeId);
          const message =
            refusal ?? appliedMessage(action, yield* readFacts(initiativeId), running);
          const result = { applied: refusal === null, message, running };
          yield* sql`
            UPDATE initiative_queue_actions SET result = ${yield* encodeResult(result)}
            WHERE coordinator_thread_id = ${initiativeId} AND request_id = ${requestId}
          `;
          return result;
        }),
      )
      .pipe(orFailed("Nothing was changed. Try again with the same requestId."));
  });

  const lift: InitiativeQueueControl["Service"]["lift"] = Effect.fn("InitiativeQueueControl.lift")(
    function* ({ initiativeId, seq }) {
      yield* tasks
        .transact(
          Effect.gen(function* () {
            const { halt, now } = yield* readFacts(initiativeId);
            if (halt === "archived") {
              return yield* refuse(
                "wrong-status",
                InitiativeStore.INITIATIVE_HALT_MESSAGES.archived,
              );
            }
            const controls = yield* readControls(sql, initiativeId, now);
            if (controls?.seq !== seq) {
              return yield* refuse(
                "wrong-status",
                "The queue's controls changed since you last looked. Check them, then try again.",
              );
            }
            yield* recordUserAction(sql, { initiativeId, action: "lift" });
          }),
        )
        .pipe(orFailed("T3 Code couldn't lift the coordinator's controls. Try again."));
    },
  );

  const readActions = (initiativeId: ThreadId, count: number) =>
    sql<InitiativeQueueAction>`
      SELECT seq, actor, action, worker_limit AS "limit", hold_until AS "until", reason, refusal,
        created_at AS "at"
      FROM initiative_queue_actions WHERE coordinator_thread_id = ${initiativeId}
      ORDER BY seq DESC LIMIT ${count}
    `.pipe(NodeSqliteClient.readOnly);

  const history: InitiativeQueueControl["Service"]["history"] = Effect.fn(
    "InitiativeQueueControl.history",
  )((initiativeId) =>
    readActions(initiativeId, HISTORY_ACTIONS).pipe(
      Effect.map((actions) => ({ actions })),
      orFailed("Could not read the queue's history."),
    ),
  );

  const read: InitiativeQueueControl["Service"]["read"] = Effect.fn("InitiativeQueueControl.read")(
    function* (initiativeId, offset = 0) {
      // Saves a Stop that was pressed since the last look, so that it is among the holders.
      yield* tasks.transact(Effect.void);
      const facts = yield* readFacts(initiativeId);
      const list = yield* queue.listWithReasons(initiativeId);
      const holds = taskHolds(list);
      const { limit, hold } = facts.controls;
      const queued = list.tasks.filter(({ plan }) => plan?.queued || plan?.starting);
      const end = offset + READ_TASKS;
      const running = list.queue?.running ?? null;
      return {
        limit: {
          user: facts.userLimit,
          coordinator: limit?.value ?? null,
          inEffect: queueLimitInEffect({
            limit: facts.userLimit,
            coordinator: { seq: 0, limit, hold },
          }),
        },
        running,
        holders: queueHolders(facts),
        stoppedAt: facts.stop?.at ?? null,
        queued: queued.slice(offset, end).map(({ id, title, plan }) => {
          const taskHold = holds.get(id);
          return {
            id,
            title,
            ...(plan?.starting ? { starting: true as const } : {}),
            ...(taskHold === undefined ? {} : { hold: taskHold }),
            ...(plan?.problem === undefined ? {} : { problem: plan.problem }),
          };
        }),
        queuedTotal: queued.length,
        ...(end < queued.length ? { nextOffset: end } : {}),
        actions: yield* readActions(initiativeId, READ_ACTIONS),
        ...(running === null
          ? {
              note: "T3 Code couldn't read how many workers run, so a task whose cause is unknown may still wait for one. Read again before you say why it waits.",
            }
          : {}),
      };
    },
    orFailed("Could not read the queue. Try again."),
  );

  return InitiativeQueueControl.of({ control, read, lift, history });
});

export const layer = Layer.effect(InitiativeQueueControl, make);
