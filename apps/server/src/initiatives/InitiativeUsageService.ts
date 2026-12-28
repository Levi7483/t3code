import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { type InitiativeUsage, InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DelegatedTaskRole } from "@t3tools/contracts/orchestrationV2";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { selectedServiceTier } from "../telemetry/ProviderUsageAnalytics.ts";
import type { UsageRates } from "../usage/UsageService.ts";
import {
  initiativeUsageTotals,
  type UsageTask,
  type UsageThread,
  type UsageTurn,
} from "./initiativeUsageTotals.ts";

export class InitiativeUsageService extends Context.Service<
  InitiativeUsageService,
  {
    /** Adds up what the initiative used so far. Nothing is kept, so call it only to show it. */
    readonly read: (
      initiativeId: ThreadId,
      rates: UsageRates,
    ) => Effect.Effect<InitiativeUsage, InitiativeError>;
  }
>()("t3/initiatives/InitiativeUsageService") {}

interface ThreadRow {
  readonly id: string;
  readonly parentId: string | null;
  readonly relation: string | null;
  readonly sideChat: number | null;
  readonly creationSource: string | null;
  readonly role: string | null;
  readonly title: string;
  readonly deleted: number;
}

interface TurnRow {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: string;
  readonly usage: string | null;
  readonly model: string | null;
  readonly driver: string | null;
  readonly lastPromptTokens: number | null;
  readonly cacheTtlMs: number | null;
  readonly selection: string | null;
}

const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));
const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const isRole = Schema.is(DelegatedTaskRole);
const isPhase = Schema.is(InitiativeWorkPhase);

const RUNNING: ReadonlySet<string> = new Set(["pending", "running"]);

const toThread = (row: ThreadRow): UsageThread => ({
  id: ThreadId.make(row.id),
  parentId: row.parentId === null ? null : ThreadId.make(row.parentId),
  relation: row.sideChat ? "side-chat" : row.relation === "subagent" ? "subagent" : null,
  native: row.creationSource === "provider",
  role: isRole(row.role) ? row.role : null,
  title: row.title,
  deleted: row.deleted === 1,
});

const toTurn = (row: TurnRow): UsageTurn => {
  const tier = Option.match(decodeSelection(row.selection), {
    onNone: () => undefined,
    onSome: selectedServiceTier,
  });
  return {
    threadId: ThreadId.make(row.threadId),
    runId: row.runId === null ? null : RunId.make(row.runId),
    ended: !RUNNING.has(row.status),
    usage: Option.getOrNull(decodeUsage(row.usage)),
    model: row.model,
    speed: tier === "fast" || tier === "ultrafast" ? tier : "standard",
    lastPromptTokens: row.lastPromptTokens,
    cacheTtlMs: row.cacheTtlMs,
    reportsHelpers: row.driver === "claudeAgent",
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read: InitiativeUsageService["Service"]["read"] = Effect.fn("InitiativeUsageService.read")(
    function* (initiativeId, rates) {
      // Written as the root thread index has it. A side chat has its source's root.
      const family = sql`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.rootThreadId') END = ${initiativeId}
      `;
      const rows = yield* sql
        .withTransaction(
          Effect.all({
            initiative: sql`
              SELECT 1 FROM initiatives i
              JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
              WHERE i.coordinator_thread_id = ${initiativeId} AND t.deleted_at IS NULL
            `,
            threads: sql<ThreadRow>`
              SELECT thread_id AS "id",
                json_extract(payload_json, '$.lineage.parentThreadId') AS "parentId",
                json_extract(payload_json, '$.lineage.relationshipToParent') AS "relation",
                json_extract(payload_json, '$.lineage.sideChat') AS "sideChat",
                json_extract(payload_json, '$.creationSource') AS "creationSource",
                json_extract(payload_json, '$.lineage.role') AS "role",
                title, deleted_at IS NOT NULL AS "deleted"
              FROM orchestration_v2_projection_threads WHERE thread_id IN (${family})
            `,
            // A provider's own helper has no attempt, so its turns belong to the run that started it.
            turns: sql<TurnRow>`
              SELECT turn.thread_id AS "threadId", turn.status,
                COALESCE(attempt.run_id, starter.run_id) AS "runId",
                json_extract(turn.payload_json, '$.turnTokenUsage') AS "usage",
                json_extract(turn.payload_json, '$.model') AS "model",
                json_extract(turn.payload_json, '$.nativeTurnRef.driver') AS "driver",
                json_extract(turn.payload_json, '$.tokenUsage.inputTokens') AS "lastPromptTokens",
                json_extract(turn.payload_json, '$.tokenUsage.promptCacheTtlMs') AS "cacheTtlMs",
                json_extract(run.payload_json, '$.modelSelection') AS "selection"
              FROM orchestration_v2_projection_provider_turns AS turn
              JOIN orchestration_v2_projection_threads AS thread
                ON thread.thread_id = turn.thread_id
              LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                ON attempt.attempt_id = turn.run_attempt_id
              LEFT JOIN orchestration_v2_projection_nodes AS starter
                ON turn.run_attempt_id IS NULL
                  AND json_extract(thread.payload_json, '$.creationSource') = 'provider'
                  AND starter.node_id = json_extract(thread.payload_json, '$.forkedFrom.nodeId')
              LEFT JOIN orchestration_v2_projection_runs AS run
                ON run.run_id = COALESCE(attempt.run_id, starter.run_id)
              WHERE turn.thread_id IN (${family}) AND turn.started_at IS NOT NULL
            `,
            marks: sql<{ readonly runId: string; readonly kind: string }>`
              SELECT run_id AS "runId", kind FROM initiative_work_marks
              WHERE coordinator_thread_id = ${initiativeId}
            `,
            tasks: sql<{ readonly id: string; readonly title: string; readonly worker: string }>`
              SELECT task_id AS "id", title, worker_thread_id AS "worker" FROM initiative_tasks
              WHERE coordinator_thread_id = ${initiativeId} AND worker_thread_id IS NOT NULL
              ORDER BY position
            `,
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            (cause) =>
              new InitiativeError({
                reason: "failed",
                message: "Could not read this initiative's tokens.",
                cause,
              }),
          ),
        );
      if (rows.initiative.length === 0) {
        return yield* new InitiativeError({
          reason: "not-found",
          message: "Initiative not found.",
        });
      }
      const marks = new Map<RunId, Set<InitiativeWorkPhase>>();
      for (const { runId, kind } of rows.marks) {
        // An older T3 Code reads a phase that a newer one added as "other".
        const phase = isPhase(kind) ? kind : "other";
        const id = RunId.make(runId);
        const saved = marks.get(id);
        if (saved === undefined) marks.set(id, new Set([phase]));
        else saved.add(phase);
      }
      return initiativeUsageTotals({
        coordinatorId: initiativeId,
        threads: rows.threads.map(toThread),
        turns: rows.turns.map(toTurn),
        marks,
        tasks: rows.tasks.map(({ id, title, worker }): UsageTask => ({
          id: InitiativeTaskId.make(id),
          title,
          workerThreadId: ThreadId.make(worker),
        })),
        rates,
      });
    },
  );

  return InitiativeUsageService.of({ read });
});

export const layer = Layer.effect(InitiativeUsageService, make);
