import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The kinds of work an agent said a turn does. Two for one run mean it is mixed. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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
});
