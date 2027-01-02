import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { pullRequestRow, runRow } from "../../testkit/InitiativeRunRows.ts";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { inconsistentSchema } from "./migrationSchema.ts";
import {
  classifyMigrations,
  readMigrationSnapshot,
  BUILD_MIGRATION_HEAD,
  forkMigrationManifest,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = [...migrationManifest.filter(([id]) => id >= 55), ...forkMigrationManifest];
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("checks every schema change in the overlapping histories against SQLite", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Compare real migrations independently of the production query's table selection.
      const inventory = sql<{ name: string; definition: string | null }>`
        SELECT name, CASE WHEN type='index' THEN sql END AS definition
        FROM sqlite_schema WHERE type='table' OR (type='index' AND sql IS NOT NULL)
        UNION ALL
        SELECT s.name || '.' || c.name, NULL
        FROM sqlite_schema s, pragma_table_info(s.name) c WHERE s.type='table'
      `.pipe(Effect.map((rows) => new Map(rows.map((row) => [row.name, row.definition]))));
      const replacements = new Map([
        ["idx_orch_events_command_id", "partial-command-index"],
        ["orchestration_v2_projection_provider_threads_session_idx", "session-provider-index"],
        ["orchestration_v2_projection_subagents_provider_thread_idx", "provider-thread-index"],
        ["orchestration_v2_projection_runs_thread_instance_idx", "run-execution-order"],
      ]);
      yield* runMigrations({ toMigrationInclusive: 182 });
      let previous = yield* inventory;
      let before = yield* readMigrationSnapshot();
      assert.isUndefined(classifyMigrations(before).reason);
      const check = Effect.fn("check")(function* (u: number, f: number) {
        const current = yield* inventory;
        const snapshot = yield* readMigrationSnapshot();
        const state = classifyMigrations(snapshot);
        assert.isUndefined(state.reason);
        assert.strictEqual(state.latest, u);
        assert.strictEqual(state.forkLatest, f);
        for (const [name, definition] of current) {
          if (previous.get(name) === definition) continue;
          const marker = previous.has(name) ? replacements.get(name) : name;
          assert.isDefined(marker, name);
          assert.isFalse(before.schema.has(marker), marker);
          const missing = new Set(snapshot.schema);
          assert.isTrue(missing.delete(marker), marker);
          assert.strictEqual(inconsistentSchema(missing, u, f), marker);
          replacements.delete(name);
        }
        previous = current;
        before = snapshot;
      });
      for (let u = 183; u <= 192; u++) {
        yield* runMigrations({ toMigrationInclusive: u });
        yield* check(u, 0);
      }
      assert.isEmpty([...replacements]);
      yield* Migrator.make({})({ table: "fork_sql_migrations", loader: Effect.succeed([]) });
      before = yield* readMigrationSnapshot();
      assert.isTrue(before.schema.has("fork_sql_migrations"));
      assert.isUndefined(classifyMigrations(before).reason);
      previous = yield* inventory;
      for (const [f] of forkMigrationManifest) {
        yield* runMigrations({ toForkMigrationInclusive: f });
        yield* check(192, f);
      }
      yield* sql`CREATE TABLE initiative_extra (value TEXT)`;
      yield* sql`ALTER TABLE launch_notices ADD COLUMN extra TEXT`;
      assert.isUndefined(classifyMigrations(yield* readMigrationSnapshot()).reason);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
      assert.equal(CliError.getUserMessage(failure), failure.message);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 183 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 186 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 187 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 188 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds empty initiative tables and keeps what older versions saved", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 182 });
      yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: "thread-1",
        project_id: "project-1",
        title: "Todo cleanup",
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
        payload_json: '{"id":"thread-1","title":"Todo cleanup"}',
      })}`;
      yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: "task-1",
        title: "Morning check",
        prompt: "Check the open work",
        enabled: 1,
        schedule_json: '{"type":"fixed_time","hour":9,"minute":0}',
        project_id: "project-1",
        thread_id: "thread-1",
        workspace_strategy_json: '{"type":"root"}',
        model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "user",
        creation_source: "web",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
        next_run_at: "2026-12-02T09:00:00.000Z",
        last_run_status: "never",
        run_count: 0,
      })}`;
      const threads = sql`SELECT * FROM orchestration_v2_projection_threads`;
      const tasks = sql`SELECT * FROM scheduled_tasks`;
      const before = [yield* threads, yield* tasks];

      yield* runMigrations({ toForkMigrationInclusive: 183 });

      assert.deepStrictEqual([yield* threads, yield* tasks], before);
      assert.deepStrictEqual(
        before.map((rows) => rows.length),
        [1, 1],
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiatives`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_workers`, []);

      yield* sql`INSERT INTO initiatives ${sql.insert({
        coordinator_thread_id: "thread-1",
        goal: "Clean up the todo app",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      })}`;
      yield* sql`INSERT INTO initiative_workers ${sql.insert({
        thread_id: "thread-2",
        coordinator_thread_id: "thread-1",
        context: "Write tests",
        created_at: "2026-12-01T00:00:00.000Z",
      })}`;
      const initiatives = sql`SELECT * FROM initiatives JOIN initiative_workers
        USING (coordinator_thread_id)`;
      const savedInitiatives = yield* initiatives;
      assert.lengthOf(savedInitiatives, 1);

      yield* runMigrations({ toForkMigrationInclusive: 184 });

      assert.deepStrictEqual([yield* threads, yield* tasks], before);
      assert.deepStrictEqual(yield* initiatives, savedInitiatives);
      const initiativeTasks = sql`SELECT * FROM initiative_tasks`;
      assert.deepStrictEqual(yield* initiativeTasks, []);

      yield* sql`INSERT INTO initiative_tasks ${sql.insert({
        coordinator_thread_id: "thread-1",
        task_id: "task-1",
        position: 1,
        title: "Fix sorting",
        description: "By date",
        worker_thread_id: "thread-2",
        issue_json:
          '{"tracker":"linear","key":"ENG-1","url":"https://linear.app/acme/issue/ENG-1"}',
        resolution: "done",
        resolved_at: "2026-12-02T00:00:00.000Z",
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-02T00:00:00.000Z",
      })}`;
      const savedTasks = yield* initiativeTasks;
      assert.lengthOf(savedTasks, 1);

      yield* runMigrations({ toForkMigrationInclusive: 186 });

      assert.deepStrictEqual([yield* threads, yield* tasks], before);
      assert.deepStrictEqual(yield* initiatives, savedInitiatives);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_last_seen`, []);
      assert.deepStrictEqual(yield* initiativeTasks, savedTasks);
      // No row is an initiative without a link whose agents may not write to Linear.
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_linear`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_linear_issues`, []);
      yield* sql`INSERT INTO initiative_linear ${sql.insert({
        coordinator_thread_id: "thread-1",
        created_at: "2026-12-03T00:00:00.000Z",
        updated_at: "2026-12-03T00:00:00.000Z",
      })}`;
      assert.deepStrictEqual(
        yield* sql`SELECT agent_writes, link_id, not_added FROM initiative_linear`,
        [{ agent_writes: 0, link_id: null, not_added: 0 }],
      );
      yield* sql`INSERT INTO initiative_linear_issues ${sql.insert({
        coordinator_thread_id: "thread-1",
        issue_id: "issue-1",
        issue_json: "{}",
        presence: "in-project",
      })}`;
      const linear = Effect.all([
        sql`SELECT * FROM initiative_linear`,
        sql`SELECT * FROM initiative_linear_issues`,
      ]);
      const savedLinear = yield* linear;

      yield* runMigrations({ toForkMigrationInclusive: 188 });

      assert.deepStrictEqual([yield* threads, yield* tasks], before);
      assert.deepStrictEqual(yield* initiatives, savedInitiatives);
      assert.deepStrictEqual(yield* initiativeTasks, savedTasks);
      assert.deepStrictEqual(yield* linear, savedLinear);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_linear_suggestions`, []);
      // No row is a task nobody proposed or approved, and an initiative with the default limit.
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_task_plans`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_queues`, []);
      const saved = {
        coordinator_thread_id: "thread-1",
        created_at: "2026-12-04T00:00:00.000Z",
        updated_at: "2026-12-04T00:00:00.000Z",
      };
      yield* sql`INSERT INTO initiative_task_plans ${sql.insert({
        ...saved,
        task_id: "task-1",
        model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      })}`;
      yield* sql`INSERT INTO initiative_queues ${sql.insert(saved)}`;
      assert.deepStrictEqual(
        yield* sql`SELECT proposed_at, approved_at, start_command_id, worker_limit, stopped_reason
          FROM initiative_task_plans JOIN initiative_queues USING (coordinator_thread_id)`,
        [
          {
            proposed_at: null,
            approved_at: null,
            start_command_id: null,
            worker_limit: 3,
            stopped_reason: null,
          },
        ],
      );
      yield* sql`UPDATE initiatives SET ${sql.update({
        instructions: "Write tests",
        paused_at: "2026-12-05T00:00:00.000Z",
      })}`;
      yield* sql`UPDATE initiative_task_plans SET ${sql.update({
        waits_for_json: '["task-0"]',
        expected_files_json: '["src/dates.ts"]',
        proposed_at: "2026-12-05T00:00:00.000Z",
        approved_at: "2026-12-06T00:00:00.000Z",
        approved_fingerprint: "fingerprint",
        decision: 1,
        sent_back_at: "2026-12-05T01:00:00.000Z",
        sent_back_note: "Smaller",
        start_attempt: 2,
        start_command_id: "command-1",
        problem: "No provider",
        retry_at: "2026-12-07T00:00:00.000Z",
      })}`;
      const [savedInitiative] = yield* sql`SELECT * FROM initiatives`;
      const [savedPlan] = yield* sql`SELECT * FROM initiative_task_plans`;
      const savedQueues = yield* sql`SELECT * FROM initiative_queues`;

      yield* runMigrations({ toForkMigrationInclusive: 190 });

      assert.deepStrictEqual([yield* threads, yield* tasks], before);
      assert.deepStrictEqual(yield* initiativeTasks, savedTasks);
      assert.deepStrictEqual(yield* linear, savedLinear);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM initiative_queues`,
        savedQueues.map((queue) => ({ ...queue, stops_seen: null, stop_notice: null })),
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_worker_starts`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiatives`, [
        { ...savedInitiative, goal_check: 0, goal_check_model_json: null },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_task_plans`, [
        {
          ...savedPlan,
          approved_by_run: null,
          goal_fit: null,
          goal_reason: null,
          goal_fingerprint: null,
          check_state: null,
          check_note: null,
          check_tries: 0,
          check_retry_at: null,
          check_context: null,
          user_decides: 0,
          rework_decision_id: null,
          rework_pr_json: null,
          rework_round: null,
          base_branch: null,
          base_commit: null,
          base_pr_json: null,
        },
      ]);
      const runs = sql`SELECT run_id, round, revision, review_tries FROM initiative_runs ORDER BY run_id`;
      assert.deepStrictEqual(
        [
          yield* runs,
          yield* sql`SELECT * FROM initiative_run_decisions`,
          yield* sql`SELECT * FROM initiative_run_pull_requests`,
        ],
        [[], [], []],
      );
      const addRun = (runId: string, state: string) =>
        sql`INSERT INTO initiative_runs ${sql.insert(
          runRow({ runId, initiativeId: "thread-1", at: saved.created_at }, state),
        )}`;
      yield* addRun("run-1", "finished");
      yield* addRun("run-2", "finished");
      yield* addRun("run-3", "closed");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(addRun("run-4", "first-questions"))));
      assert.deepStrictEqual(
        yield* runs,
        ["run-1", "run-2", "run-3"].map((run_id) => ({
          run_id,
          round: 1,
          revision: 0,
          review_tries: 0,
        })),
      );
      const joined = pullRequestRow(
        { runId: "run-3", initiativeId: "thread-1", at: saved.created_at },
        1,
      );
      yield* sql`INSERT INTO initiative_run_pull_requests ${sql.insert(joined)}`;
      assert.deepStrictEqual(
        yield* sql`SELECT worker_ids_json, task_ids_json, below_numbers_json FROM initiative_run_pull_requests`,
        [{ worker_ids_json: "[]", task_ids_json: "[]", below_numbers_json: "[]" }],
      );

      // A server that is updated while a run is going.
      yield* runMigrations({ toForkMigrationInclusive: 191 });
      const going = sql`SELECT * FROM initiative_runs WHERE run_id = 'run-3'`;
      const held = sql`SELECT * FROM initiative_run_pull_requests`;
      const [[run], [pullRequest]] = [yield* going, yield* held];
      yield* runMigrations();
      assert.deepStrictEqual(yield* going, [
        {
          ...run,
          checked_local_commit: null,
          checked_out_commit: null,
          supervised: 0,
          finish_json: null,
        },
      ]);
      assert.deepStrictEqual(yield* held, [{ ...pullRequest, earlier_heads_json: "[]" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("an approval from before reasons were saved stays as it is", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toForkMigrationInclusive: 197 });
      yield* sql`INSERT INTO initiative_task_plans ${sql.insert({
        coordinator_thread_id: "thread-1",
        task_id: "task-1",
        waits_for_json: '["task-2"]',
        approved_at: "2026-06-20T00:00:00.000Z",
        approved_fingerprint: "fingerprint-1",
        created_at: "2026-06-20T00:00:00.000Z",
        updated_at: "2026-06-20T00:00:00.000Z",
      })}`;
      const [before] = yield* sql`SELECT * FROM initiative_task_plans`;
      yield* runMigrations({ toForkMigrationInclusive: 198 });
      assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_task_plans`, [
        { ...before, wait_details_json: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "a database that has the reasons gets the coordinator's queue actions, and keeps them",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toForkMigrationInclusive: 198 });
        yield* sql`INSERT INTO initiative_task_plans ${sql.insert({
          coordinator_thread_id: "thread-1",
          task_id: "task-1",
          waits_for_json: '["task-2"]',
          wait_details_json: '{"task-2":{"kind":"needs-code","why":"Its API"}}',
          approved_at: "2026-06-20T00:00:00.000Z",
          approved_fingerprint: "fingerprint-1",
          created_at: "2026-06-20T00:00:00.000Z",
          updated_at: "2026-06-20T00:00:00.000Z",
        })}`;
        const before = yield* sql`SELECT * FROM initiative_task_plans`;
        assert.deepStrictEqual(yield* runMigrations({ toForkMigrationInclusive: 199 }), [
          [199, "InitiativeQueueActions"],
        ]);
        assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_task_plans`, before);
        assert.deepStrictEqual(yield* sql`SELECT * FROM initiative_queue_actions`, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
