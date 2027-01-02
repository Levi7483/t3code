import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { controlsInForce, unliftedControls } from "./queueControls.ts";

/**
 * The accepted commands that stopped a coordinator. Only a pause's own stop is left out, because
 * resuming goes on by itself. Any other way for T3 Code itself to stop one holds the queue, as an
 * archive does even when it is refused.
 */
const stopReceipts = (sql: SqlClient.SqlClient, threadId: Statement.Fragment) => sql`
  FROM orchestration_command_receipts r
  WHERE r.aggregate_kind = 'thread' AND r.aggregate_id = ${threadId} AND r.status = 'accepted'
    AND (
      (r.command_type IN ('thread.stop', 'run.interrupt') AND r.command_id NOT GLOB 'initiative:pause*')
      OR (
        r.command_type = 'thread.background-work.settle' AND r.command_id GLOB 'server:force-stop:*'
      )
      OR r.command_type = 'thread.archive'
    )
`;

/** Whether a coordinator was stopped at or after `since`, other than by a pause. */
export const wasStoppedSince = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  since: string,
) {
  const rows = yield* sql`
    SELECT 1 ${stopReceipts(sql, sql`${threadId}`)} AND r.accepted_at >= ${since} LIMIT 1
  `;
  return rows.length > 0;
});

const HOW_TO_CONTINUE = "Queued tasks start again once you continue the queue.";

const reasonOf = ({ type, commandId }: { readonly type: string; readonly commandId: string }) => {
  if (type === "thread.archive") return `The initiative was archived. ${HOW_TO_CONTINUE}`;
  if (commandId.startsWith("initiative:archive")) {
    return `Archiving the initiative stopped its work. ${HOW_TO_CONTINUE}`;
  }
  return commandId.startsWith("command:mcp:") || commandId.startsWith("workflow:")
    ? `Another agent stopped the coordinator. ${HOW_TO_CONTINUE}`
    : `Stop was pressed on the coordinator. ${HOW_TO_CONTINUE}`;
};

/** Why a queue stopped, without what its user can do about it. */
export const stopCause = (reason: string | null) =>
  reason?.replace(HOW_TO_CONTINUE, "").trim() ?? null;

/** When a queue stops. Never the time of the stop it replaces, because the time names a stop. */
export const stopTime = (at: string, replaces: string | null) => {
  const time = DateTime.makeUnsafe(at);
  if (replaces === null) return DateTime.formatIso(time);
  const next = DateTime.add(DateTime.makeUnsafe(replaces), { milliseconds: 1 });
  return DateTime.formatIso(DateTime.max(time, next));
};

/**
 * Stops each queue whose coordinator was stopped or archived since the last look, or, when nothing
 * is approved and the coordinator held or limited nothing at the time, only closes the first turns
 * that are open. Run it before
 * every change of tasks and plans: what is approved then was approved when the stop was saved.
 */
export const saveDueStops = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const due = yield* sql<{
    readonly initiativeId: string;
    readonly stoppedAt: string | null;
    readonly count: number;
    readonly seen: number;
    readonly hasApproved: number;
  }>`
    SELECT * FROM (
      SELECT q.coordinator_thread_id AS "initiativeId", q.stopped_at AS "stoppedAt",
        q.stops_seen AS "seen",
        EXISTS (
          SELECT 1 FROM initiative_task_plans p
          WHERE p.coordinator_thread_id = q.coordinator_thread_id
            AND p.approved_fingerprint IS NOT NULL
        ) AS "hasApproved",
        (SELECT COUNT(*) ${stopReceipts(sql, sql.literal("q.coordinator_thread_id"))}) AS "count"
      FROM initiative_queues q WHERE q.stops_seen IS NOT NULL
    ) WHERE "count" > "seen"
  `;
  for (const { initiativeId, stoppedAt, count, seen, hasApproved } of due) {
    const [newest] = yield* sql<{
      readonly type: string;
      readonly commandId: string;
      readonly at: string;
    }>`
      SELECT r.command_type AS "type", r.command_id AS "commandId", r.accepted_at AS "at"
      ${stopReceipts(sql, sql`${initiativeId}`)} ORDER BY r.rowid DESC LIMIT 1
    `;
    const now = DateTime.formatIso(yield* DateTime.now);
    let isNeeded = hasApproved === 1 || stoppedAt !== null;
    if (!isNeeded) {
      // Else the coordinator could end its own hold and go on as if nobody had pressed Stop.
      const [oldest] = yield* sql<{ readonly at: string }>`
        SELECT r.accepted_at AS "at" ${stopReceipts(sql, sql`${initiativeId}`)}
        ORDER BY r.rowid LIMIT 1 OFFSET ${seen}
      `;
      isNeeded = (yield* controlsInForce(sql, initiativeId, oldest!.at)).length > 0;
    }
    if (!isNeeded) {
      // Nothing is left to hold, but the work it ended no longer counts as failed.
      yield* sql`
        UPDATE initiative_worker_starts SET first_turn = 'ended', first_turn_at = ${now}
        WHERE coordinator_thread_id = ${initiativeId} AND first_turn IS NULL
      `;
      yield* sql`
        UPDATE initiative_queues SET stops_seen = ${count}, updated_at = ${now}
        WHERE coordinator_thread_id = ${initiativeId}
      `;
      continue;
    }
    yield* sql`
      UPDATE initiative_queues SET ${sql.update({
        stops_seen: count,
        stopped_reason: reasonOf(newest!),
        stopped_at: stopTime(newest!.at, stoppedAt),
        stop_notice: null,
        updated_at: now,
      })}
      WHERE coordinator_thread_id = ${initiativeId}
    `;
  }
});

/**
 * Counts from now on the stops of each initiative that has something approved, a worker whose first
 * turn is open, a hold or limit of its coordinator, or a stopped queue, and forgets the count of the others. Run it after every change of tasks and plans.
 */
export const trackStops = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO initiative_queues (coordinator_thread_id, stops_seen, created_at, updated_at)
    SELECT tracked.id, (SELECT COUNT(*) ${stopReceipts(sql, sql.literal("tracked.id"))}),
      ${now}, ${now}
    FROM (
      SELECT coordinator_thread_id AS id FROM initiative_task_plans
      WHERE approved_fingerprint IS NOT NULL
      UNION SELECT coordinator_thread_id FROM initiative_worker_starts WHERE first_turn IS NULL
      UNION SELECT coordinator_thread_id FROM initiative_queues WHERE stopped_at IS NOT NULL
      UNION SELECT "initiativeId" FROM (${unliftedControls(sql)})
    ) tracked
    WHERE tracked.id NOT IN (
      SELECT coordinator_thread_id FROM initiative_queues WHERE stops_seen IS NOT NULL
    )
    ON CONFLICT (coordinator_thread_id)
    DO UPDATE SET stops_seen = excluded.stops_seen, updated_at = excluded.updated_at
  `;
  yield* sql`
    UPDATE initiative_queues SET stops_seen = NULL, updated_at = ${now}
    WHERE stops_seen IS NOT NULL AND stopped_at IS NULL AND coordinator_thread_id NOT IN (
      SELECT coordinator_thread_id FROM initiative_task_plans
      WHERE approved_fingerprint IS NOT NULL
      UNION SELECT coordinator_thread_id FROM initiative_worker_starts WHERE first_turn IS NULL
      UNION SELECT "initiativeId" FROM (${unliftedControls(sql)})
    )
  `;
});
