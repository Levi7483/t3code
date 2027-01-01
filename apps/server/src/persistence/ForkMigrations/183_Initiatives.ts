import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiatives (
      coordinator_thread_id TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      paused_at TEXT,
      archive_started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_workers (
      thread_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      context TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS initiative_workers_coordinator_idx
    ON initiative_workers (coordinator_thread_id)
  `;
});
