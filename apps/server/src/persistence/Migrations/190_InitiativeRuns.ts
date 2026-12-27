import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_runs (
      run_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      goal TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN ('first-questions', 'running', 'ended', 'rework', 'finished', 'closed')
      ),
      round INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      active_since TEXT NOT NULL,
      questions_until TEXT,
      ends_at TEXT,
      ended_at TEXT,
      end_reason TEXT,
      end_detail TEXT,
      default_branch TEXT,
      start_commit TEXT,
      checked_commit TEXT,
      idle_asked_at TEXT,
      review_thread_id TEXT,
      review_state TEXT,
      review_tries INTEGER NOT NULL DEFAULT 0,
      review_covers TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // A closed run counts as open, so turning autonomous mode on again continues it.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_initiative_runs_open
    ON initiative_runs (coordinator_thread_id)
    WHERE state <> 'finished'
  `;
  // Null tasks were never named. An empty list was named, and touches no pull request.
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_run_decisions (
      run_id TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('decision', 'problem', 'left-for-you', 'fundamental')),
      important INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL CHECK (source IN ('agent', 'question', 'reviewer', 't3')),
      thread_id TEXT,
      worker_thread_id TEXT,
      task_ids_json TEXT,
      header TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      choice TEXT,
      reason TEXT,
      evidence TEXT,
      confidence TEXT,
      undoable INTEGER,
      request_id TEXT,
      asked_run_id TEXT,
      plain_text INTEGER,
      question_state TEXT,
      pr_key TEXT,
      answer TEXT,
      answer_text TEXT,
      answered_at TEXT,
      changed_to TEXT,
      rework_state TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, decision_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_initiative_run_decisions_initiative
    ON initiative_run_decisions (coordinator_thread_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_initiative_run_decisions_request
    ON initiative_run_decisions (run_id, request_id, decision_id)
    WHERE request_id IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS initiative_run_pull_requests (
      run_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      url TEXT NOT NULL,
      head_branch TEXT,
      base_branch TEXT,
      head_sha TEXT,
      below_number INTEGER,
      below_numbers_json TEXT NOT NULL DEFAULT '[]',
      thread_id TEXT,
      task_id TEXT,
      worker_ids_json TEXT NOT NULL DEFAULT '[]',
      task_ids_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK (state IN ('before', 'held', 'released')),
      not_draft INTEGER NOT NULL DEFAULT 0,
      user_readied INTEGER NOT NULL DEFAULT 0,
      user_merged TEXT,
      released_at TEXT,
      ready_at TEXT,
      ready_error TEXT,
      seen_state TEXT,
      seen_draft INTEGER,
      seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, host, repository, number)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_initiative_run_pull_requests_held
    ON initiative_run_pull_requests (host, repository, number)
    WHERE state = 'held'
  `;

  yield* sql`ALTER TABLE initiatives ADD COLUMN goal_check INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE initiatives ADD COLUMN goal_check_model_json TEXT`;
  for (const column of [
    "approved_by_run TEXT",
    "goal_fit TEXT",
    "goal_reason TEXT",
    "goal_fingerprint TEXT",
    "check_state TEXT",
    "check_note TEXT",
    "check_tries INTEGER NOT NULL DEFAULT 0",
    "check_retry_at TEXT",
    "check_context TEXT",
    "user_decides INTEGER NOT NULL DEFAULT 0",
    "rework_decision_id TEXT",
    "rework_pr_json TEXT",
    "rework_round INTEGER",
    "base_branch TEXT",
    "base_commit TEXT",
    "base_pr_json TEXT",
  ]) {
    yield* sql`ALTER TABLE initiative_task_plans ADD COLUMN ${sql.literal(column)}`;
  }
});
