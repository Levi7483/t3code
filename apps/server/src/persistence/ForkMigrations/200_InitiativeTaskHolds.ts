import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Null unless the user put the proposed task on hold. `sent_back_note` then has their note.
  yield* sql`ALTER TABLE initiative_task_plans ADD COLUMN on_hold_at TEXT`;
});
