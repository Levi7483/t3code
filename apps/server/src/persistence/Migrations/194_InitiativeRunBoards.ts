import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The open tasks of an initiative, as they were when the user gave its run the goal. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_run_board_tasks (
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      PRIMARY KEY (run_id, task_id)
    )
  `;
});
