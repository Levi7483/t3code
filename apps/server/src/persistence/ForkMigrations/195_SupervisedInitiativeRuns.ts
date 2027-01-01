import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Earlier runs decided for the user.
  yield* sql`ALTER TABLE initiative_runs ADD COLUMN supervised INTEGER NOT NULL DEFAULT 0`;
});
