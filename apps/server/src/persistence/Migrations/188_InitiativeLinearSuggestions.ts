import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A waiting row with a post_id may already be in Linear.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_linear_suggestions (
      suggestion_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('issue', 'project')),
      target_id TEXT NOT NULL,
      target_key TEXT,
      target_title TEXT NOT NULL,
      target_url TEXT NOT NULL,
      body TEXT NOT NULL,
      health TEXT,
      edited INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'posted', 'dismissed')),
      request_keys TEXT NOT NULL DEFAULT '[]',
      post_id TEXT,
      poster_id TEXT,
      post_url TEXT,
      problem TEXT,
      retry_at TEXT,
      suggested_at TEXT NOT NULL,
      closed_at TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_initiative_linear_suggestions_waiting
    ON initiative_linear_suggestions (coordinator_thread_id, target_kind, target_id)
    WHERE state = 'waiting'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_initiative_linear_suggestions_initiative
    ON initiative_linear_suggestions (coordinator_thread_id, state, closed_at)
  `;
});
