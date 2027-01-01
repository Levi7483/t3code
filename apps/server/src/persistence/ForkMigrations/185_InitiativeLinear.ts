import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // No row means no linked project, and no agent may write to Linear.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_linear (
      coordinator_thread_id TEXT PRIMARY KEY,
      agent_writes INTEGER NOT NULL DEFAULT 0,
      link_id TEXT,
      project_id TEXT,
      project_name TEXT,
      project_url TEXT,
      account_id TEXT,
      repo_key TEXT,
      last_read_at TEXT,
      failed_at TEXT,
      retry_at TEXT,
      failure_kind TEXT,
      project_gone_at TEXT,
      not_added INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_linear_issues (
      coordinator_thread_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      issue_json TEXT NOT NULL,
      presence TEXT NOT NULL,
      outcome TEXT,
      task_id TEXT,
      linear_title TEXT,
      linear_description TEXT,
      follows_title INTEGER NOT NULL DEFAULT 0,
      follows_description INTEGER NOT NULL DEFAULT 0,
      reopened_at TEXT,
      PRIMARY KEY (coordinator_thread_id, issue_id)
    )
  `;
});
