import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** What the token view needs of a turn and can't look up later. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The kinds of work an agent said a turn does. Two for one run mean it is mixed.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_work_marks (
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, kind)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_initiative_work_marks_initiative
    ON initiative_work_marks (coordinator_thread_id)
  `;
  // The run a provider turn worked for, saved when the turn starts and never changed, and the
  // selection that tells its price, if that is certain.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_turn_sources (
      provider_turn_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      model_selection TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_initiative_turn_sources_initiative
    ON initiative_turn_sources (coordinator_thread_id)
  `;
  // Earlier turns, where the run is certain: those with an attempt, and the only turn of a
  // provider's own helper. Later turns of a helper replaced what its earlier ones belonged to.
  // A restarted run has only its last attempt's selection, and a helper has its own. A damaged
  // record must not keep the app from starting, so no JSON is read unchecked.
  yield* sql`
    INSERT OR IGNORE INTO initiative_turn_sources (
      provider_turn_id, coordinator_thread_id, run_id, model_selection
    )
    SELECT turn.provider_turn_id, initiative.coordinator_thread_id,
      COALESCE(attempt.run_id, helper.run_id),
      CASE
        WHEN attempt.run_id IS NULL THEN CASE WHEN json_valid(helper.payload_json)
          THEN json_extract(helper.payload_json, '$.modelSelection')
        END
        WHEN json_valid(run.payload_json) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts AS later
          WHERE later.run_id = attempt.run_id AND later.attempt_ordinal > attempt.attempt_ordinal
        ) THEN json_extract(run.payload_json, '$.modelSelection')
      END
    FROM initiatives AS initiative
    JOIN orchestration_v2_projection_threads AS thread
      ON CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.lineage.rootThreadId')
      END = initiative.coordinator_thread_id
    JOIN orchestration_v2_projection_provider_turns AS turn ON turn.thread_id = thread.thread_id
    LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
      ON attempt.attempt_id = turn.run_attempt_id
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
    LEFT JOIN orchestration_v2_projection_subagents AS helper
      ON turn.run_attempt_id IS NULL
        AND helper.origin = 'provider_native'
        AND helper.thread_id = CASE WHEN json_valid(thread.payload_json)
          THEN json_extract(thread.payload_json, '$.lineage.parentThreadId')
        END
        AND helper.child_thread_id = thread.thread_id
        AND (
          SELECT COUNT(*) FROM orchestration_v2_projection_provider_turns AS any_turn
          WHERE any_turn.thread_id = thread.thread_id
        ) = 1
        AND (
          SELECT COUNT(*) FROM orchestration_v2_projection_subagents AS any_helper
          WHERE any_helper.thread_id = helper.thread_id
            AND any_helper.child_thread_id = thread.thread_id
        ) = 1
    WHERE COALESCE(attempt.run_id, helper.run_id) IS NOT NULL
  `;
});
