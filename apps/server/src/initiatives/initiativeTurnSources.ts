import type { ProviderTurnId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Saves which run a provider turn of an initiative worked for, and the selection that tells its
 * price. Kept from the first time the run is known: a helper's records move on with its next turn,
 * and deleting a thread removes its runs.
 */
export const saveTurnSource = (
  sql: SqlClient.SqlClient,
  turn: {
    readonly id: ProviderTurnId;
    readonly threadId: ThreadId;
    readonly runAttemptId: RunAttemptId | null;
  },
) => {
  const helper = turn.runAttemptId === null;
  // A provider's own helper has no attempt. Its record is active only for the turn that runs now,
  // and names no run when another helper started it: then that helper's turn has the answer.
  const source = helper
    ? sql`
        SELECT COALESCE(helper.run_id, (
          SELECT parent_source.run_id
          FROM orchestration_v2_projection_provider_turns AS parent_turn
          JOIN initiative_turn_sources AS parent_source USING (provider_turn_id)
          WHERE parent_turn.thread_id = helper.thread_id
            AND parent_turn.node_id = helper.parent_node_id
        )) AS run_id, helper.payload_json
        FROM orchestration_v2_projection_threads AS child
        JOIN orchestration_v2_projection_subagents AS helper
          ON helper.thread_id = CASE WHEN json_valid(child.payload_json)
              THEN json_extract(child.payload_json, '$.lineage.parentThreadId')
            END
            AND helper.child_thread_id = child.thread_id
        WHERE child.thread_id = ${turn.threadId}
          AND helper.origin = 'provider_native'
          AND helper.status IN ('pending', 'starting', 'running', 'waiting')
        ORDER BY helper.started_at DESC LIMIT 1
      `
    : sql`
        SELECT run.run_id, run.payload_json
        FROM orchestration_v2_projection_run_attempts AS attempt
        JOIN orchestration_v2_projection_runs AS run USING (run_id)
        WHERE attempt.attempt_id = ${turn.runAttemptId}
      `;
  // A run's selection changes when steering restarts it, so its turn keeps the first. A helper's
  // may be reported only once its turn runs.
  const whenSaved = helper
    ? sql`
        DO UPDATE SET model_selection = excluded.model_selection
        WHERE run_id = excluded.run_id AND model_selection IS NOT excluded.model_selection
      `
    : sql`DO NOTHING`;
  return sql`
    INSERT INTO initiative_turn_sources (
      provider_turn_id, coordinator_thread_id, run_id, model_selection
    )
    SELECT ${turn.id}, initiative.coordinator_thread_id, source.run_id,
      CASE WHEN json_valid(source.payload_json)
        THEN json_extract(source.payload_json, '$.modelSelection')
      END
    FROM orchestration_v2_projection_threads AS thread
    JOIN initiatives AS initiative
      ON initiative.coordinator_thread_id = CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.lineage.rootThreadId')
      END
    JOIN (${source}) AS source
    WHERE thread.thread_id = ${turn.threadId} AND source.run_id IS NOT NULL
    ON CONFLICT (provider_turn_id) ${whenSaved}
  `;
};
