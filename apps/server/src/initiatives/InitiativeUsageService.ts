import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { type InitiativeUsage, InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DelegatedTaskRole } from "@t3tools/contracts/orchestrationV2";
import { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { selectedServiceTier } from "../telemetry/ProviderUsageAnalytics.ts";
import type { UsageRates } from "../usage/UsageService.ts";
import { SAVE_DECISIONS_LEAD } from "./initiativeRunRules.ts";
import { inferWorkKinds, type RunEvidence } from "./inferredWorkKinds.ts";
import {
  initiativeUsageTotals,
  ROLE_PHASES,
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
      time?: boolean,
      splitUnattributed?: boolean,
      incomplete?: boolean,
      inferKinds?: boolean,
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

interface WaitRow {
  readonly capability: string | null;
  readonly turnId: string;
  readonly start: string;
  readonly end: string | null;
}

interface EvidenceRow {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly text: string | null;
  readonly notification: string | null;
  /** The helper threads whose results the message holds. */
  readonly helpers: string | null;
  /** The helper threads that the run started. */
  readonly started: string | null;
  readonly isResult: number | null;
  readonly changedFiles: number | null;
}

interface TurnRow {
  readonly turnId: string;
  readonly started: string | null;
  readonly completed: string | null;
  readonly attempt: number | null;
  readonly queueRun: string | null;
  readonly requested: string | null;
  readonly dispatched: string | null;
  readonly threadId: string;
  readonly runId: string | null;
  readonly helper: number;
  readonly status: string;
  readonly usage: string | null;
  readonly model: string | null;
  readonly driver: string | null;
  readonly lastPromptTokens: number | null;
  readonly cacheTtlMs: number | null;
  readonly selection: string | null;
  readonly providerInstanceId: string | null;
}

const decodeThreadIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ThreadId)));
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

/** A provider announces a finished command and the report of its own helper in the same way. */
const PROVIDER_NOTICE = /^(?:Background (?:task|command)|This agent's report was)\b/u;

const toEvidence = (row: EvidenceRow): RunEvidence => {
  const text = row.text ?? "";
  const sourceOf = (): RunEvidence["source"] => {
    if (row.isResult === 1) return "helper-result";
    if (row.notification === null) return "message";
    if (text.startsWith(SAVE_DECISIONS_LEAD)) return "record-decisions";
    return row.notification === "background_task" && !PROVIDER_NOTICE.test(text)
      ? "helper-result"
      : "continuation";
  };
  return {
    runId: RunId.make(row.runId),
    hasMessage: row.text !== null,
    threadId: ThreadId.make(row.threadId),
    ordinal: row.ordinal,
    text,
    source: sourceOf(),
    helperIds: Option.getOrElse(decodeThreadIds(row.helpers), () => []),
    startedIds: Option.getOrElse(decodeThreadIds(row.started), () => []),
    changedFiles: row.changedFiles === null ? null : row.changedFiles === 1,
  };
};

/**
 * Any other tier costs the standard price. A provider's own helper can run at another tier than its
 * run, so without a report of its own its speed is unknown.
 */
const speedOf = (selection: ModelSelection, helper: boolean): UsageSpeed | null => {
  const tier = selectedServiceTier(selection);
  if (helper && tier === undefined) return null;
  return tier === "fast" || tier === "ultrafast" ? tier : "standard";
};

const toTurn = (row: TurnRow): UsageTurn => {
  const selection = decodeSelection(row.selection);
  const selected = Option.getOrNull(selection);
  return {
    threadId: ThreadId.make(row.threadId),
    runId: row.runId === null ? null : RunId.make(row.runId),
    ended: !RUNNING.has(row.status),
    usage: Option.getOrNull(decodeUsage(row.usage)),
    model: row.model,
    requestedModel: selected?.model ?? null,
    // Deleting a thread removes its provider threads, but not the selection.
    providerInstanceId: row.providerInstanceId ?? selected?.instanceId ?? null,
    speed: Option.getOrNull(Option.map(selection, (known) => speedOf(known, row.helper === 1))),
    lastPromptTokens: row.lastPromptTokens,
    cacheTtlMs: row.cacheTtlMs,
    reportsHelpers: row.driver === "claudeAgent",
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Queued runs survive a restart. Earlier queue intervals can include server downtime.
  const boot = yield* Clock.currentTimeMillis;

  const read: InitiativeUsageService["Service"]["read"] = Effect.fn("InitiativeUsageService.read")(
    function* (
      initiativeId,
      rates,
      time = false,
      splitUnattributed = false,
      incomplete = false,
      inferKinds = false,
    ) {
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
            waits: time
              ? sql<WaitRow>`
              SELECT provider_turn_id AS "turnId", created_at AS "start", resolved_at AS "end",
                CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.responseCapability.type') END AS capability
              FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id IN (${family}) AND provider_turn_id IS NOT NULL
                AND kind NOT IN ('dynamic_tool_call', 'auth_refresh')
            `
              : Effect.succeed([]),
            turns: sql<TurnRow>`
              SELECT turn.thread_id AS "threadId", turn.status,
                turn.provider_turn_id AS "turnId", turn.started_at AS "started", turn.completed_at AS "completed",
                ${
                  time
                    ? sql`attempt.attempt_ordinal AS "attempt", attempt.run_id AS "queueRun", run.requested_at AS "requested",
                  CASE WHEN json_valid(run.payload_json) THEN json_extract(run.payload_json, '$.startedAt') END AS "dispatched",`
                    : sql``
                }
                source.run_id AS "runId", source.model_selection AS "selection",
                turn.run_attempt_id IS NULL AS "helper",
                json_extract(turn.payload_json, '$.turnTokenUsage') AS "usage",
                json_extract(turn.payload_json, '$.model') AS "model",
                json_extract(turn.payload_json, '$.nativeTurnRef.driver') AS "driver",
                json_extract(turn.payload_json, '$.tokenUsage.inputTokens') AS "lastPromptTokens",
                json_extract(turn.payload_json, '$.tokenUsage.promptCacheTtlMs') AS "cacheTtlMs",
                CASE WHEN json_valid(provider.payload_json)
                  THEN json_extract(provider.payload_json, '$.providerInstanceId') END AS "providerInstanceId"
              FROM orchestration_v2_projection_provider_turns AS turn
              LEFT JOIN initiative_turn_sources AS source USING (provider_turn_id)
              LEFT JOIN orchestration_v2_projection_provider_threads AS provider
                ON provider.provider_thread_id = turn.provider_thread_id
              ${
                time
                  ? sql`
                LEFT JOIN orchestration_v2_projection_run_attempts attempt ON attempt.attempt_id = turn.run_attempt_id
                LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = attempt.run_id
              `
                  : sql``
              }
              WHERE turn.thread_id IN (${family})
              ${time ? sql`ORDER BY turn.started_at, turn.provider_turn_id` : sql`AND turn.started_at IS NOT NULL`}
            `,
            assignments: splitUnattributed
              ? sql<{
                  readonly runId: string;
                  readonly role: string | null;
                  readonly header: string | null;
                }>`
                SELECT r.run_id AS "runId", json_extract(t.payload_json, '$.lineage.role') AS role,
                  CASE WHEN json_valid(m.payload_json) THEN
                    CASE WHEN json_extract(m.payload_json, '$.creationSource') = 'mcp'
                      AND json_extract(m.payload_json, '$.senderThreadId') =
                        json_extract(t.payload_json, '$.lineage.parentThreadId')
                    THEN substr(json_extract(m.payload_json, '$.text'), 1, 60) END
                  END AS header
                FROM orchestration_v2_projection_threads t
                JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id AND r.ordinal = 1
                LEFT JOIN orchestration_v2_projection_messages m ON m.message_id =
                  CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json, '$.userMessageId') END
                  AND m.run_id = r.run_id AND m.thread_id = t.thread_id AND m.role = 'user'
                WHERE t.thread_id IN (${family})
                  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              `
              : Effect.succeed([]),
            evidence:
              splitUnattributed && inferKinds
                ? sql<EvidenceRow>`
                SELECT r.run_id AS "runId", r.thread_id AS "threadId", r.ordinal,
                  substr(json_extract(m.payload_json, '$.text'), 1, 4000) AS text,
                  json_extract(m.payload_json, '$.notification.source.kind') AS notification,
                  (
                    SELECT json_group_array(s.child_thread_id)
                    FROM json_each(m.payload_json, '$.delegatedCompletion.taskIds') AS task
                    JOIN orchestration_v2_projection_subagents s ON s.subagent_id = task.value
                    WHERE s.child_thread_id IS NOT NULL
                  ) AS helpers,
                  started.ids AS started,
                  json_type(m.payload_json, '$.delegatedCompletion') = 'object' AS "isResult",
                  (
                    SELECT MAX(json_array_length(c.payload_json, '$.files') > 0)
                    FROM orchestration_v2_projection_checkpoints c
                    WHERE c.run_id = r.run_id AND c.status = 'ready' AND json_valid(c.payload_json)
                  ) AS "changedFiles"
                FROM orchestration_v2_projection_runs r
                LEFT JOIN orchestration_v2_projection_messages m ON m.message_id =
                  CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json, '$.userMessageId') END
                  AND m.thread_id = r.thread_id AND json_valid(m.payload_json)
                LEFT JOIN (
                  SELECT run_id, json_group_array(child_thread_id) AS ids
                  FROM orchestration_v2_projection_subagents
                  WHERE thread_id IN (${family}) AND child_thread_id IS NOT NULL
                  GROUP BY run_id
                ) AS started ON started.run_id = r.run_id
                WHERE r.thread_id IN (${family}) AND r.thread_id <> ${initiativeId}
              `
                : Effect.succeed([]),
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
      // Before lineage stored roles, taskPrompt put the assignment on the first message only.
      const roles = new Map<RunId, DelegatedTaskRole>();
      for (const { runId, role, header } of rows.assignments) {
        const assigned =
          role ?? /^Act as the (\w+) sub-agent for this task\.\n\n/u.exec(header ?? "")?.[1];
        if (isRole(assigned)) roles.set(RunId.make(runId), assigned);
      }
      const known = new Map<RunId, InitiativeWorkPhase | null>();
      for (const [runId, role] of roles) {
        const kind = role === "implementation" ? role : ROLE_PHASES[role];
        if (kind !== undefined) known.set(runId, kind);
      }
      for (const [runId, [phase = null, ...others]] of marks) {
        known.set(runId, others.length > 0 ? null : phase);
      }
      const inferred = inferWorkKinds(
        rows.evidence.map(toEvidence),
        new Map(rows.threads.map((row) => [ThreadId.make(row.id), toThread(row)])),
        known,
      );
      const waits = Map.groupBy(rows.waits, (wait) => wait.turnId);
      const queuedRuns = new Set<string>();
      const deleted = new Set(rows.threads.filter((row) => row.deleted).map((row) => row.id));
      return initiativeUsageTotals({
        time,
        incomplete,
        coordinatorId: initiativeId,
        threads: rows.threads.map(toThread),
        turns: rows.turns.map((row) => {
          const turn = toTurn(row);
          if (!time) return turn;
          const start = Date.parse(row.started ?? "");
          const requested = Date.parse(row.requested ?? "");
          const requests = waits.get(row.turnId) ?? [];
          const splitUnknown =
            deleted.has(row.threadId) ||
            requests.some(
              (request) => request.capability !== "live" && request.capability !== "message",
            );
          // Multiple provider turns can share the first attempt of a run.
          const noQueue =
            (row.queueRun !== null && queuedRuns.has(row.queueRun)) ||
            row.helper === 1 ||
            (row.attempt !== null && row.attempt > 1) ||
            (row.requested !== null && row.requested === row.dispatched);
          if (row.queueRun !== null && row.attempt === 1) queuedRuns.add(row.queueRun);
          return {
            ...turn,
            timing: {
              // Recovery can close a cancelled turn at the next server start.
              turn:
                row.status === "completed" && row.completed !== null
                  ? { start, end: Date.parse(row.completed) }
                  : null,
              queue: noQueue
                ? { start, end: start }
                : requested >= boot
                  ? { start: requested, end: Date.parse(row.dispatched ?? "") }
                  : null,
              waits: splitUnknown
                ? null
                : requests
                    .filter((request) => request.capability === "live")
                    .map((wait) => ({
                      start: Date.parse(wait.start),
                      end: Date.parse(wait.end ?? ""),
                    })),
            },
          };
        }),
        marks,
        inferred,
        roles: splitUnattributed ? roles : undefined,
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
