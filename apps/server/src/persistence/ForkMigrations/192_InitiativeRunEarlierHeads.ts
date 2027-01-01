import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE initiative_run_pull_requests
    ADD COLUMN earlier_heads_json TEXT NOT NULL DEFAULT '[]'
  `;
  yield* sql`ALTER TABLE initiative_runs ADD COLUMN checked_local_commit TEXT`;
  yield* sql`ALTER TABLE initiative_runs ADD COLUMN checked_out_commit TEXT`;
});
