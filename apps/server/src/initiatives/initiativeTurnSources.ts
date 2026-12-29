import type { ProviderTurnId, RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Saves which run a provider turn of an initiative worked for, and what that run had selected, which
 * tells its price. Kept from the first time both are known: a helper's records move on with its next
 * turn, and deleting a thread removes its runs.
 */
export const saveTurnSource = (
  sql: SqlClient.SqlClient,
  turn: {
    readonly id: ProviderTurnId;
    readonly threadId: ThreadId;
    readonly runAttemptId: RunAttemptId | null;
  },
) => {
  // A provider's own helper has no attempt. Its record is active only for the turn that runs now,
  // and names no run when another helper started it: then that helper's turn has the answer.
  const run =
    turn.runAttemptId === null
      ? sql`
          SELECT COALESCE(helper.run_id, (
            SELECT parent_source.run_id
            FROM orchestration_v2_projection_provider_turns AS parent_turn
            JOIN initiative_turn_sources AS parent_source USING (provider_turn_id)
            WHERE parent_turn.thread_id = helper.thread_id
              AND parent_turn.node_id = helper.parent_node_id
          )) AS run_id
          FROM orchestration_v2_projection_threads AS child
          JOIN orchestration_v2_projection_subagents AS helper
            ON helper.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
              AND helper.child_thread_id = child.thread_id
          WHERE child.thread_id = ${turn.threadId}
            AND helper.origin = 'provider_native'
            AND helper.status IN ('pending', 'starting', 'running', 'waiting')
          ORDER BY helper.started_at DESC LIMIT 1
        `
      : sql`
          SELECT run_id FROM orchestration_v2_projection_run_attempts
          WHERE attempt_id = ${turn.runAttemptId}
        `;
  return sql`
    INSERT OR IGNORE INTO initiative_turn_sources (
      provider_turn_id, coordinator_thread_id, run_id, model_selection
    )
    SELECT ${turn.id}, initiative.coordinator_thread_id, run.run_id,
      json_extract(run.payload_json, '$.modelSelection')
    FROM orchestration_v2_projection_threads AS thread
    JOIN initiatives AS initiative
      ON initiative.coordinator_thread_id = json_extract(thread.payload_json, '$.lineage.rootThreadId')
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = (${run})
    WHERE thread.thread_id = ${turn.threadId}
      AND NOT EXISTS (
        SELECT 1 FROM initiative_turn_sources WHERE provider_turn_id = ${turn.id}
      )
  `;
};
