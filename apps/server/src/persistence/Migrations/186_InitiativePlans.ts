import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // No row means a task nobody proposed or approved, and no model means the coordinator's.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_task_plans (
      coordinator_thread_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      waits_for_json TEXT NOT NULL DEFAULT '[]',
      expected_files_json TEXT NOT NULL DEFAULT '[]',
      model_selection_json TEXT,
      proposed_at TEXT,
      approved_at TEXT,
      approved_fingerprint TEXT,
      decision INTEGER NOT NULL DEFAULT 0,
      sent_back_at TEXT,
      sent_back_note TEXT,
      start_attempt INTEGER NOT NULL DEFAULT 0,
      start_command_id TEXT,
      problem TEXT,
      retry_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (coordinator_thread_id, task_id)
    )
  `;
  // No row means the default limit, and a queue that isn't stopped.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_queues (
      coordinator_thread_id TEXT PRIMARY KEY,
      worker_limit INTEGER NOT NULL DEFAULT 3,
      stopped_reason TEXT,
      stopped_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
