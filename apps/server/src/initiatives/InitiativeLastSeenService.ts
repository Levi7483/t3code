import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeLastSeen,
  type InitiativeLastSeenResult,
  InitiativeLastSeenTask,
  type InitiativeMarkSeenInput,
} from "@t3tools/contracts/initiativeLastSeen";
import { InitiativeTaskError, INITIATIVE_TASKS_MAX } from "@t3tools/contracts/initiativeTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { specificDatabaseErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { INITIATIVE_HALT_MESSAGES } from "./InitiativeStore.ts";

export class InitiativeLastSeenService extends Context.Service<
  InitiativeLastSeenService,
  {
    readonly subscribe: (
      initiativeId: ThreadId,
    ) => Stream.Stream<InitiativeLastSeenResult, InitiativeTaskError>;
    /** Pass a task whose state is unknown with a null column: one left out is forgotten. */
    readonly mark: (
      input: InitiativeMarkSeenInput,
    ) => Effect.Effect<InitiativeLastSeen, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativeLastSeenService") {}

const TasksJson = Schema.fromJsonString(Schema.Array(InitiativeLastSeenTask));
const decodeTasks = Schema.decodeUnknownEffect(TasksJson);
const encodeTasks = Schema.encodeEffect(TasksJson);

const isInitiativeTaskError = Schema.is(InitiativeTaskError);

/**
 * Keeps a refusal as it is and gives any other failure `state`, followed by SQLite's reason when it
 * has its own explanation. That one is logged and sent without a cause, which marks a failure as
 * unexpected to clients.
 */
const failed =
  (state: string) =>
  (error: unknown): Effect.Effect<never, InitiativeTaskError> => {
    if (isInitiativeTaskError(error)) return Effect.fail(error);
    const explanation = specificDatabaseErrorMessage(error);
    if (explanation === undefined) {
      return Effect.fail(
        new InitiativeTaskError({ reason: "failed", message: state, cause: error }),
      );
    }
    const message = `${state} ${explanation}`;
    return Effect.logWarning("Could not read or save what the user last saw of an initiative", {
      message,
      cause: error,
    }).pipe(Effect.andThen(Effect.fail(new InitiativeTaskError({ reason: "failed", message }))));
  };
const readFailed = failed("Could not read what you last saw.");
const saveFailed = failed("Could not save what you last saw.");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  // Subscribers re-read, so a slow one needs only the newest signal, whichever initiative it is for.
  const changes = yield* PubSub.sliding<void>(1);

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly archived: number }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return (
      row ??
      (yield* new InitiativeTaskError({ reason: "not-found", message: "Initiative not found." }))
    );
  });

  const readSaved = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly at: string; readonly tasks: string }>`
      SELECT seen_at AS "at", tasks_json AS "tasks" FROM initiative_last_seen
      WHERE coordinator_thread_id = ${id}
    `;
    return row === undefined ? null : { at: row.at, tasks: yield* decodeTasks(row.tasks) };
  });

  const read = Effect.fn("InitiativeLastSeenService.read")(function* (initiativeId: ThreadId) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* readInitiative(initiativeId);
          return { lastSeen: yield* readSaved(initiativeId) };
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.catch(readFailed));
  });

  const mark: InitiativeLastSeenService["Service"]["mark"] = Effect.fn(
    "InitiativeLastSeenService.mark",
  )(function* ({ initiativeId, tasks: sent }) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const { archived } = yield* readInitiative(initiativeId);
          if (archived) {
            return yield* new InitiativeTaskError({
              reason: "wrong-status",
              message: INITIATIVE_HALT_MESSAGES.archived,
            });
          }
          if (sent.length > INITIATIVE_TASKS_MAX) {
            return yield* new InitiativeTaskError({
              reason: "invalid",
              message: "An initiative can have at most 500 tasks.",
            });
          }
          const saved = yield* readSaved(initiativeId);
          const savedColumns = new Map(saved?.tasks.map(({ id, column }) => [id, column]));
          const columns = new Map(sent.map(({ id, column }) => [id, column]));
          const tasks = [...columns].flatMap(([id, sentColumn]) => {
            const column = sentColumn ?? savedColumns.get(id);
            return column === undefined ? [] : [{ id, column }];
          });
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO initiative_last_seen (coordinator_thread_id, seen_at, tasks_json)
            VALUES (${initiativeId}, ${at}, ${yield* encodeTasks(tasks)})
            ON CONFLICT (coordinator_thread_id) DO UPDATE SET
              seen_at = excluded.seen_at, tasks_json = excluded.tasks_json
          `;
          return { at, tasks };
        }),
      )
      .pipe(
        Effect.catch(saveFailed),
        Effect.tap(PubSub.publish(changes, undefined)),
        // A client that leaves halfway must not keep a saved change from the others.
        Effect.uninterruptible,
      );
  });

  const subscribe: InitiativeLastSeenService["Service"]["subscribe"] = (initiativeId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Both start before the first read, so a change between the two is not lost.
        const marked = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.catch(readFailed));
        const deleted = eventSink
          .stream({ threadId: initiativeId, afterSequence, eventType: "thread.deleted" })
          .pipe(Stream.catch((error) => Stream.fromEffect(readFailed(error))));
        return Stream.concat(
          Stream.fromEffect(read(initiativeId)),
          Stream.merge(marked, deleted).pipe(Stream.mapEffect(() => read(initiativeId))),
        ).pipe(Stream.changes);
      }),
    );

  return InitiativeLastSeenService.of({ subscribe, mark });
});

export const layer = Layer.effect(InitiativeLastSeenService, make);
