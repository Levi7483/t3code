import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Null until the user says which pull requests a changed answer holds.
  yield* sql`ALTER TABLE initiative_run_decisions ADD COLUMN pick_json TEXT`;
});
