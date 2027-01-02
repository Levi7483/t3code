import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The coordinator's hold and limit are worked out from these rows; nothing else saves them.
  yield* sql`
    CREATE TABLE initiative_queue_actions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      coordinator_thread_id TEXT NOT NULL,
      request_id TEXT,
      request_json TEXT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      worker_limit REAL,
      hold_until TEXT,
      stopped_at TEXT,
      reason TEXT,
      refusal TEXT,
      result TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_initiative_queue_actions_request
    ON initiative_queue_actions (coordinator_thread_id, request_id)
  `;
});
