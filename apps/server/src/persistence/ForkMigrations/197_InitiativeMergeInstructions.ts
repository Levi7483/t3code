import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE initiative_merge_instructions (
   thread TEXT NOT NULL, message TEXT NOT NULL, number INTEGER NOT NULL,
   project TEXT NOT NULL, origin TEXT NOT NULL, digest TEXT NOT NULL,
   target TEXT NOT NULL, base TEXT NOT NULL, head TEXT NOT NULL, opened TEXT NOT NULL,
   dependencies TEXT NOT NULL, model TEXT, checked INTEGER NOT NULL,
   state TEXT NOT NULL, reason TEXT, updated INTEGER NOT NULL,
   PRIMARY KEY(thread,message,number)
 )`;
  // A lost reply also fences later instructions, even from another initiative.
  yield* sql`CREATE UNIQUE INDEX initiative_merge_claim ON initiative_merge_instructions(origin,number) WHERE state='claimed'`;
});
