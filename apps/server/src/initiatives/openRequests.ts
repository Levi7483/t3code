import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** In this thread or one it delegated to, the user is asked something and can still answer. */
export const hasOpenRequest = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  Effect.map(
    sql`
      WITH RECURSIVE family(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT task.child_thread_id FROM family
        JOIN orchestration_v2_projection_subagents task ON task.thread_id = family.thread_id
        WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
      )
      SELECT 1 FROM family
      JOIN orchestration_v2_projection_threads t ON t.thread_id = family.thread_id
      JOIN orchestration_v2_projection_runtime_requests request
        ON request.thread_id = family.thread_id
      WHERE request.status = 'pending' AND request.kind <> 'auth_refresh'
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
      LIMIT 1
    `,
    (rows) => rows.length > 0,
  );
