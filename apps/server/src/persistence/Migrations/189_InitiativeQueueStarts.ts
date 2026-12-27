import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_worker_starts (
      worker_thread_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      commits_left_out INTEGER NOT NULL,
      first_turn TEXT,
      first_turn_at TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS initiative_worker_starts_coordinator_idx
    ON initiative_worker_starts (coordinator_thread_id)
  `;
  yield* sql`ALTER TABLE initiative_queues ADD COLUMN stops_seen INTEGER`;
  yield* sql`ALTER TABLE initiative_queues ADD COLUMN stop_notice TEXT`;
});
