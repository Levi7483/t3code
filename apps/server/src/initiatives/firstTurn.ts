import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/**
 * What the stops after a run found left to end. The stop can be recorded on another run. A later
 * one finds less to end, so 'waiting' wins, which max() picks over 'leftover'.
 */
export const stopEnded = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  runId: Statement.Fragment,
) => sql`
  (
    SELECT max(json_extract(stop_request.payload_json, '$.afterTurn.ended'))
    FROM orchestration_v2_projection_turn_items stop_request
      INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
    WHERE stop_request.thread_id = ${threadId}
      AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
      AND json_extract(stop_request.payload_json, '$.afterTurn.runId') = ${runId}
  )
`;

/** Automatic continuations belong to the same turn. A later user retry does not. */
export const firstTurnRun = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const { lastTurnRunId } = ProjectionStore.shellRunSql(sql);
  const runs = yield* sql<{
    readonly id: OrchestrationV2Run["id"];
    readonly status: OrchestrationV2Run["status"];
    readonly endedAt: string | null;
    readonly isLast: number | null;
    readonly wasDone: number;
    readonly wasResumed: number;
    readonly setupFailedAt: string | null;
  }>`
      SELECT r.run_id AS "id", r.status AS "status", r.completed_at AS "endedAt",
        r.run_id = ${lastTurnRunId(sql`${threadId}`)} AS "isLast",
        -- Stopped after it had finished, before its files were saved.
        r.status = 'interrupted' AND ${stopEnded(
          sql,
          sql.literal("r.thread_id"),
          sql.literal("r.run_id"),
        )} IS NOT NULL AS "wasDone",
        r.status = 'failed' AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs next
          WHERE next.thread_id = r.thread_id AND r.run_id IN (
            json_extract(next.payload_json, '$.usageLimitContinuationOfRunId'),
            json_extract(next.payload_json, '$.restartContinuationOfRunId')
          )
        ) AS "wasResumed",
        -- Retrying a setup reuses its run and leaves only this of the failure.
        (
          SELECT MIN(json_extract(item.payload_json, '$.completedAt'))
          FROM orchestration_v2_projection_turn_items item
          WHERE item.run_id = r.run_id AND item.type = 'error' AND item.status = 'cancelled'
            AND json_extract(item.payload_json, '$.failure.code')
              = ${ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE}
        ) AS "setupFailedAt"
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = ${threadId} AND r.status <> 'rolled_back' ORDER BY r.ordinal
    `;
  for (const run of runs) {
    if (run.setupFailedAt !== null) return { ...run, succeeded: false };
    if (run.status === "completed" || run.wasDone === 1) return { ...run, succeeded: true };
    if (run.status === "failed" && run.wasResumed !== 1) return { ...run, succeeded: false };
  }
  return null;
});

/** Purging can stop between batches, leaving later runs without the first turn's evidence. */
export const saveDeletedFirstTurn = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: string,
) {
  const [open] = yield* sql`
    SELECT 1 FROM initiative_worker_starts WHERE worker_thread_id = ${threadId} AND first_turn IS NULL
  `;
  if (!open) return;
  const run = yield* firstTurnRun(sql, threadId);
  yield* sql`
    UPDATE initiative_worker_starts
    SET first_turn = ${run?.succeeded ? "succeeded" : "ended"},
        first_turn_at = ${run?.succeeded ? (run.endedAt ?? now) : now}
    WHERE worker_thread_id = ${threadId} AND first_turn IS NULL
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
      )
  `;
});
