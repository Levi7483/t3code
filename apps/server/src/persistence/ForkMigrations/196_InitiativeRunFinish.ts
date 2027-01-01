import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Null unless the user finished the interview and T3 still checks it, or gave it back.
  yield* sql`ALTER TABLE initiative_runs ADD COLUMN finish_json TEXT`;
});
