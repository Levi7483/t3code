import {
  type ProjectId,
  RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2Run,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  isPlainTextQuestionId,
  PLAIN_TEXT_QUESTION_REQUEST_PREFIX,
} from "@t3tools/shared/plainTextQuestion";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { isFundamentalProblem } from "../initiatives/initiativeRunRules.ts";
import * as InitiativeStore from "../initiatives/InitiativeStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "./delegatedTaskMessage.ts";
import { hasThreadStopped } from "./DelegatedWork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  isOvertaken,
  lastWrittenAt,
  latestRealRun,
  mayContainQuestion,
  PLAIN_TEXT_QUESTION_COMMAND_PREFIX,
  plainTextQuestionClearId,
  plainTextQuestionIds,
  repliesToRead,
  runsToRead,
  unreadReplies,
} from "./plainTextQuestion.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { linkTerminalAtMs } from "./ThreadSettlementService.ts";

const SWEEP_INTERVAL = "1 minute";
const CHECK_TIMEOUT = "45 seconds";
const MAX_CHECKS_AT_ONCE = 2;
const MAX_ATTEMPTS = 2;
const MAX_REASON_LINE_LENGTH = 200;
const RETRY_AFTER_MS = 5 * 60_000;
/** Idle compactions and removed messages can lie between the turns that are read. */
const RECENT_RUN_LIMIT = 50;

export class PlainTextQuestionReactor extends Context.Service<
  PlainTextQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Clears an outdated question of this thread, then looks for a new one if it has stopped. */
    readonly react: (threadId: ThreadId) => Effect.Effect<void>;
    /** Reacts for every thread that may need it, for what no run event tells. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PlainTextQuestionReactor") {}

interface Attempts {
  readonly runId: RunId;
  readonly byModel: Map<string, { readonly count: number; readonly lastAt: number }>;
}

type FoundQuestion = Pick<OrchestrationV2UserInputQuestion, "header" | "question" | "options">;

/** Whether to leave a turn alone for now because looking at it has failed. */
type IsHeldBack = (runId: RunId, projectId: ProjectId) => boolean;

const tidyLine = (line: string) =>
  line.length <= MAX_REASON_LINE_LENGTH
    ? line
    : `${graphemePrefix(line, MAX_REASON_LINE_LENGTH - 1)}…`;

/**
 * What went wrong at the bottom, such as "database or disk is full". Stops above errors that quote
 * the data they failed on.
 */
const messageOf = (error: unknown): string => {
  if (Predicate.hasProperty(error, "detail") && typeof error.detail === "string") {
    return error.detail;
  }
  if (!(error instanceof Error)) return "";
  const inner = error.cause ?? (Predicate.hasProperty(error, "reason") ? error.reason : undefined);
  const quotesData = Predicate.isTagged(inner, "SchemaError") || inner instanceof SyntaxError;
  return (quotesData ? "" : messageOf(inner)) || error.message;
};

/**
 * The ends of the message alone. Codex repeats the prompt, and so the agent's reply, in its output
 * before the error.
 */
const reasonOf = (cause: Cause.Cause<unknown>) => {
  const message = messageOf(Cause.squash(cause));
  const lines = message
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
  const ends = lines.length > 1 ? [lines[0]!, lines.at(-1)!] : lines;
  return ends.map(tidyLine).join(" … ") || "Unknown error";
};

/** The command gives its own refusals as text; the same error around another one is a failure. */
const isRefusal = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return (
    (Predicate.isTagged(error, "OrchestratorDispatchError") &&
      Predicate.hasProperty(error, "cause") &&
      typeof error.cause === "string") ||
    Predicate.isTagged(error, "OrchestratorInitiativeHaltedError") ||
    Predicate.isTagged(error, "OrchestratorThreadMovedError")
  );
};

const catchFailure =
  <R2>(handle: (cause: Cause.Cause<unknown>) => Effect.Effect<void, never, R2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : handle(cause),
    );

/** Whether all of a worker's pull requests were merged or closed, the last one after this turn. */
const pullRequestsFinishedSince = (
  { completedAt }: OrchestrationV2Run,
  role: InitiativeStore.InitiativeMembership["role"],
  pullRequests: ReadonlyArray<ThreadPullRequestLink> = [],
) => {
  const links = visibleThreadPullRequests(pullRequests);
  return (
    role === "worker" &&
    completedAt !== null &&
    links.length > 0 &&
    links.every(({ snapshot }) => snapshot !== null && snapshot.state !== "open") &&
    Math.max(...links.map(linkTerminalAtMs)) > DateTime.toEpochMillis(completedAt)
  );
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receiptStore = yield* CommandReceiptStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const initiatives = yield* InitiativeStore.InitiativeStore;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const floor = DateTime.subtract(yield* DateTime.now, { hours: 24 });
  const threadLock = yield* KeyedLock.make<ThreadId>();
  const nextInLine = new Set<ThreadId>();
  const checks = yield* Semaphore.make(MAX_CHECKS_AT_ONCE);
  const failedAttempts = new Map<ThreadId, Attempts>();

  const clear = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    orchestrator.dispatch({
      type: "thread.user-input.dismiss",
      commandId: plainTextQuestionClearId(requestId),
      threadId,
      requestId,
    });

  const { isIdleCompactionMessage } = ProjectionStore.shellRunSql(sql);
  const parentDisposition = Effect.fnUntraced(function* (
    report: OrchestrationV2Run,
    initiativeId: ThreadId,
    { runs, messages }: Pick<Parameters<typeof unreadReplies>[0], "runs" | "messages">,
  ) {
    // Automatic continuations are agent messages, even when resuming a user's steer.
    let source = report;
    for (let depth = 0; ; depth++) {
      const inputs = messages.filter((message) => message.runId === source.id);
      if (inputs.length === 0 || inputs.some((message) => message.createdBy === "user")) return;
      const previous = source.usageLimitContinuationOfRunId ?? source.restartContinuationOfRunId;
      if (previous === undefined) break;
      const prior = runs.find((run) => run.id === previous);
      if (prior === undefined || depth >= RECENT_RUN_LIMIT) return;
      source = prior;
    }
    const [row] = yield* sql<{ readonly closed: number }>`
      SELECT (parent.deleted_at IS NOT NULL OR parent.archived_at IS NOT NULL
          OR json_extract(parent.payload_json, '$.settledAt') IS NOT NULL
          OR json_extract(parent.payload_json, '$.settledOverride') IS 'settled') AS closed
      FROM orchestration_v2_projection_threads child
      JOIN orchestration_v2_projection_threads parent
        ON parent.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
      JOIN orchestration_v2_projection_runs report ON report.run_id = ${report.id}
        AND report.thread_id = child.thread_id
      JOIN orchestration_v2_projection_subagents task ON task.subagent_id = COALESCE(
        json_extract(report.payload_json, '$.delegatedTaskId'),
        json_extract(child.payload_json, '$.forkedFrom.nodeId')
      ) AND task.thread_id = parent.thread_id AND task.child_thread_id = child.thread_id
        AND task.origin = 'app_owned'
      WHERE child.thread_id = ${report.threadId}
        AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND parent.thread_id <> ${initiativeId} AND child.thread_id <> ${initiativeId}
        AND json_extract(task.payload_json, '$.createdBy') <> 'user'
        -- A first task can span several turns. Only its result transfer identifies the final one.
        AND (report.ordinal = 1 OR json_extract(report.payload_json, '$.delegatedTaskId') IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM (
              SELECT target_run_id, payload_json FROM orchestration_v2_projection_context_transfers
              WHERE source_thread_id = child.thread_id AND target_thread_id = parent.thread_id
                AND type = 'subagent_result' LIMIT ${RECENT_RUN_LIMIT}
            ) transfer
            WHERE transfer.target_run_id = task.run_id
              AND json_extract(transfer.payload_json, '$.sourcePoint.runId') = report.run_id
          )
        )
        AND (
          closed
          OR (
            task.status = 'completed' AND task.completed_at >= report.completed_at
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs received
              WHERE received.thread_id = parent.thread_id AND received.status = 'completed'
                AND received.run_id = CASE json_extract(task.payload_json, '$.completionDelivery.state')
                  WHEN 'acknowledged' THEN json_extract(task.payload_json, '$.completionDelivery.observedByRunId')
                  WHEN 'delivered' THEN (
                    SELECT message.run_id FROM (
                      SELECT run_id, payload_json FROM orchestration_v2_projection_messages
                      WHERE thread_id = parent.thread_id AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}
                      ORDER BY created_at DESC, message_id DESC LIMIT ${RECENT_RUN_LIMIT}
                    ) message
                    WHERE EXISTS (
                      SELECT 1 FROM json_each(message.payload_json, '$.delegatedCompletion.taskIds')
                      WHERE value = task.subagent_id
                    )
                    ORDER BY json_extract(message.payload_json, '$.delegatedCompletion.generation') DESC
                    LIMIT 1
                  )
                END
                AND EXISTS (
                    SELECT 1 FROM orchestration_command_receipts
                    WHERE command_id = ${PLAIN_TEXT_QUESTION_COMMAND_PREFIX} || received.run_id
                      AND status = 'accepted'
                )
            )
          )
        )
    `.pipe(NodeSqliteClient.readOnly);
    if (row) return row.closed ? "closed" : "handled";
  });

  const clearOvertaken = Effect.fn("PlainTextQuestionReactor.clearOvertaken")(function* (
    threadId: ThreadId,
    { role, initiativeId }: InitiativeStore.InitiativeMembership,
  ) {
    const { thread, runtimeRequests } = yield* projections.getThreadRecords(
      threadId,
      ["runtimeRequests"],
      {
        runtimeRequestStatuses: ["pending"],
      },
    );
    const found = runtimeRequests.filter((request) => isPlainTextQuestionId(request.id));
    if (found.length === 0) return;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: RECENT_RUN_LIMIT,
    });
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: runs.map((run) => run.id),
    });
    for (const { id: requestId } of found) {
      const askingId = RunId.make(requestId.slice(PLAIN_TEXT_QUESTION_REQUEST_PREFIX.length));
      const asking =
        runs.find((run) => run.id === askingId) ??
        (yield* projections.getRun(threadId, askingId)) ??
        null;
      if (
        !isOvertaken(asking, runs, messages, role) &&
        !(asking && pullRequestsFinishedSince(asking, role, thread.pullRequests)) &&
        !(
          role === "worker" &&
          asking &&
          (yield* parentDisposition(asking, initiativeId, { runs, messages }))
        )
      ) {
        continue;
      }
      yield* clear(threadId, requestId).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const request = yield* projections.getRuntimeRequest(threadId, requestId);
            const details = { threadId, requestId, reason: reasonOf(Cause.fail(error)) };
            yield* request?.status === "pending"
              ? Effect.logWarning("Could not clear an outdated plain text question", details)
              : Effect.logDebug("An outdated plain text question was already closed", details);
          }),
        ),
      );
    }
  });

  const acceptedReceipts = Effect.fnUntraced(function* (runIds: ReadonlyArray<RunId>) {
    const commandIds = runIds.flatMap((runId) => {
      const { commandId, requestId } = plainTextQuestionIds(runId);
      return [commandId, plainTextQuestionClearId(requestId)];
    });
    const rows = yield* sql<{ readonly id: string }>`
      SELECT command_id AS "id" FROM orchestration_command_receipts
      WHERE ${sql.in("command_id", commandIds)} AND status = 'accepted'
    `;
    return new Set(rows.map((row) => row.id));
  });

  /** The threads below this one in its initiative, and the questions its family has open. */
  const readFamily = Effect.fn("PlainTextQuestionReactor.readFamily")(function* (
    threadId: ThreadId,
    initiativeId: ThreadId,
  ) {
    const relatives = yield* sql<{ readonly id: ThreadId; readonly isBelow: 0 | 1 }>`
      WITH RECURSIVE below(id) AS (
        SELECT ${threadId}
        UNION
        SELECT task.child_thread_id FROM below
        JOIN orchestration_v2_projection_subagents task ON task.thread_id = below.id
        WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
      ), above(id) AS (
        SELECT ${threadId}
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId') FROM above
        JOIN orchestration_v2_projection_threads t ON t.thread_id = above.id
        WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT id AS "id", 1 AS "isBelow" FROM below WHERE id <> ${threadId}
      UNION ALL
      SELECT id, 0 FROM above WHERE id <> ${threadId}
    `;
    const requests = yield* sql<{ readonly id: RuntimeRequestId; readonly threadId: ThreadId }>`
      SELECT runtime_request_id AS "id", request.thread_id AS "threadId"
      FROM orchestration_v2_projection_runtime_requests request
      JOIN orchestration_v2_projection_threads t ON t.thread_id = request.thread_id
      WHERE ${sql.in(
        "request.thread_id",
        relatives.map(({ id }) => id),
      )}
        AND request.status = 'pending' AND request.kind = 'user_input' AND t.deleted_at IS NULL
        -- A helper's copy can disappear in the next sweep, even several levels down.
        AND (
          request.runtime_request_id NOT GLOB ${`${PLAIN_TEXT_QUESTION_REQUEST_PREFIX}*`}
          OR request.thread_id = ${initiativeId}
          OR json_extract(t.payload_json, '$.lineage.parentThreadId') = ${initiativeId}
        )
      ORDER BY request.created_at DESC
    `;
    const openQuestions = yield* Effect.forEach(requests, (request) =>
      Effect.map(
        projections.getThreadRecords(request.threadId, ["turnItems"], {
          turnItemRequestIds: [request.id],
          turnItemTypes: ["user_input_request"],
        }),
        ({ turnItems }) => ({
          requestId: request.id,
          texts: turnItems.flatMap((item) =>
            item.type === "user_input_request"
              ? item.questions.map(({ question }) => question)
              : [],
          ),
        }),
      ),
    );
    return {
      below: relatives.flatMap(({ id, isBelow }) => (isBelow === 1 ? [id] : [])),
      openQuestions: openQuestions.filter(({ texts }) => texts.length > 0),
    };
  });

  const isProviderEnabled: Parameters<typeof hasThreadStopped>[0]["isProviderEnabled"] = ({
    projectId,
    instanceId,
  }) =>
    Effect.map(serverSettings.getSettings, (settings) =>
      resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
    );

  /** Whether the app shows an Approve or Continue button, or did at some time since then. */
  const hasButton = Effect.fnUntraced(function* (threadId: ThreadId, since: DateTime.Utc) {
    const rows = yield* sql`
      SELECT 1 FROM initiative_task_plans
      WHERE coordinator_thread_id = ${threadId} AND (
        (proposed_at IS NOT NULL AND approved_at IS NULL)
        OR approved_at > ${DateTime.formatIso(since)}
        OR sent_back_at > ${DateTime.formatIso(since)}
      )
      UNION ALL
      SELECT 1 FROM initiative_queues
      WHERE coordinator_thread_id = ${threadId} AND stopped_at IS NOT NULL
      LIMIT 1
    `;
    return rows.length > 0;
  });

  /** The questions found in this coordinator's earlier replies that still wait. */
  const readShown = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    if (requestIds.length === 0) return [];
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [...requestIds],
      turnItemTypes: ["user_input_request"],
    });
    return turnItems.flatMap((item) =>
      item.type === "user_input_request"
        ? [{ requestId: item.requestId, questions: item.questions }]
        : [],
    );
  });

  /** The questions of this coordinator the user has dismissed since they last wrote to it. */
  const readDismissed = Effect.fnUntraced(function* (threadId: ThreadId, lastWritten: number) {
    const requests = yield* sql<{ readonly id: RuntimeRequestId; readonly createdAt: string }>`
      SELECT runtime_request_id AS "id", created_at AS "createdAt"
      FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId} AND status = 'resolved'
        AND runtime_request_id GLOB ${`${PLAIN_TEXT_QUESTION_REQUEST_PREFIX}*`}
        AND json_extract(payload_json, '$.decision') = 'cancel'
      ORDER BY created_at DESC
    `;
    const shown = yield* readShown(
      threadId,
      requests.flatMap(({ id, createdAt }) => (Date.parse(createdAt) > lastWritten ? [id] : [])),
    );
    return shown.flatMap(({ questions }) => questions.map(({ question }) => question));
  });

  /** The unread replies of a thread that has stopped, or null when it isn't to be checked now. */
  const readStopped = Effect.fn("PlainTextQuestionReactor.readStopped")(function* (
    threadId: ThreadId,
    limitSettings: Parameters<typeof hasThreadStopped>[0]["limitSettings"],
    isHeldBack: IsHeldBack,
  ) {
    const membership = yield* initiatives.membershipOf(threadId);
    if (membership === null || membership.halt !== null) return null;
    const { role } = membership;
    const holdsBack = ({
      kind,
      id,
    }: Pick<OrchestrationV2PendingRuntimeRequestSummary, "kind" | "id">) =>
      kind !== "auth_refresh" && !(role === "coordinator" && isPlainTextQuestionId(id));
    const shell = yield* projections.getThreadShell(threadId);
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.settledOverride === "settled" ||
      shell.settledAt !== null ||
      shell.handoff?.state === "departing" ||
      shell.handoff?.state === "departed" ||
      (shell.pendingRuntimeRequest !== null && holdsBack(shell.pendingRuntimeRequest)) ||
      backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? []) ||
      (shell.pendingGuestMessageCount ?? 0) > 0 ||
      (shell.interactionMode === "plan" && shell.hasActionableProposedPlan)
    ) {
      return null;
    }
    if (role === "worker") {
      const tasks = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_subagents
        WHERE child_thread_id = ${threadId} AND origin = 'app_owned' LIMIT 1
      `;
      if (tasks.length === 0) return null;
    }
    const { runs, runtimeRequests } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests"],
      {
        latestRunLimit: RECENT_RUN_LIMIT,
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        runtimeRequestStatuses: ["pending"],
      },
    );
    if (
      runtimeRequests.some(holdsBack) ||
      runs.some((run) =>
        ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
      )
    ) {
      return null;
    }
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: runs.map((run) => run.id),
    });
    const run = latestRealRun(runs, messages);
    if (
      run?.status !== "completed" ||
      run.completedAt === null ||
      // The save would be refused every time.
      run.rootNodeId === null ||
      !DateTime.isGreaterThan(run.completedAt, floor) ||
      isHeldBack(run.id, shell.projectId)
    ) {
      return null;
    }
    const candidates = runsToRead(runs, messages);
    const receipts = yield* acceptedReceipts(candidates.map((candidate) => candidate.id));
    if (receipts.has(plainTextQuestionIds(run.id).commandId)) return null;
    const hasStopped = yield* hasThreadStopped(
      { projections, orchestrator, limitSettings, isProviderEnabled },
      threadId,
      role,
      { ignoresWorkers: role === "coordinator" },
    );
    if (!hasStopped) return null;

    const handled =
      role === "worker" &&
      (yield* parentDisposition(run, membership.initiativeId, { runs, messages }));
    if (handled === "closed") return null;
    const runIds = candidates.map((candidate) => candidate.id);
    const spoken = {
      ...(yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        messageRunIds: runIds,
      })),
      ...(yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: runIds,
        turnItemTypes: ["assistant_message"],
      })),
      providerTurns: [],
    };
    const replies = new Map(
      candidates.flatMap((candidate) => {
        const { messageId, text } = subagentResultForRun(spoken, candidate);
        return messageId === null ? [] : [[candidate.id, text] as const];
      }),
    );
    const checked = new Map(
      candidates.map((candidate) => {
        const { id: runId } = candidate;
        if (handled || pullRequestsFinishedSince(candidate, role, shell.pullRequests)) {
          return [runId, "done"] as const;
        }
        const { commandId, requestId } = plainTextQuestionIds(runId);
        if (!receipts.has(commandId)) return [runId, "no"] as const;
        const cleared = receipts.has(plainTextQuestionClearId(requestId));
        return [runId, cleared ? "cleared" : "done"] as const;
      }),
    );
    const turns = { runs, messages, replies, checked, role };
    const oldestRead = unreadReplies(turns).at(-1)?.run ?? run;
    return {
      runId: run.id,
      latestRunId: runs.reduce((latest, next) => (next.ordinal > latest.ordinal ? next : latest))
        .id,
      projectId: shell.projectId,
      role,
      shown: yield* readShown(
        threadId,
        runtimeRequests.flatMap(({ id }) => (isPlainTextQuestionId(id) ? [id] : [])),
      ),
      dismissed:
        role === "coordinator"
          ? yield* readDismissed(threadId, lastWrittenAt(runs, messages, role))
          : [],
      approvesTasksInApp:
        initiatives.planApproval &&
        role === "coordinator" &&
        (yield* hasButton(threadId, oldestRead.startedAt ?? oldestRead.requestedAt)),
      worktreePath: shell.worktreePath,
      ...repliesToRead(turns),
      ...(handled
        ? { below: [], openQuestions: [] }
        : yield* readFamily(threadId, membership.initiativeId)),
    };
  });

  const readForCheck = Effect.fn("PlainTextQuestionReactor.readForCheck")(function* (
    threadId: ThreadId,
    isHeldBack: IsHeldBack = () => false,
  ) {
    const before = yield* serverSettings.getSettings;
    // As in InitiativeWorkerStart.countRunning: a limit resumes if the setting was on at either read.
    const limitSettings = Effect.map(serverSettings.getSettings, (after) => ({
      snoozeLimitedThreads: after.snoozeLimitedThreads,
      autoResumeLimitedThreads: before.autoResumeLimitedThreads || after.autoResumeLimitedThreads,
    }));
    return yield* sql
      .withTransaction(readStopped(threadId, limitSettings, isHeldBack))
      .pipe(NodeSqliteClient.readOnly);
  });

  type Stopped = NonNullable<Effect.Success<ReturnType<typeof readForCheck>>>;
  type FoundQuestions = ReadonlyArray<FoundQuestion>;

  const record = (
    threadId: ThreadId,
    {
      runId,
      latestRunId,
      role,
      shown,
      covered,
    }: Pick<Stopped, "runId" | "latestRunId" | "role" | "shown" | "covered">,
    questions: FoundQuestions,
    change: { readonly closesAll?: true; readonly keeps?: ReadonlyArray<string> } = {},
  ) =>
    orchestrator
      .dispatch({
        type: "plain_text_question.record",
        commandId: plainTextQuestionIds(runId).commandId,
        threadId,
        runId,
        expectedLatestRunId: latestRunId,
        whileWorkersRun: role === "coordinator",
        openRequestIds: shown.map(({ requestId }) => requestId),
        closesOpenRequests: change.closesAll === true,
        ...(change.keeps === undefined ? {} : { keptQuestionIds: change.keeps }),
        questions: questions.map(({ header, question, options }, index) => ({
          id: `question-${index + 1}`,
          header,
          question,
          options,
          allowCustomAnswer: true,
        })),
      })
      .pipe(
        Effect.tap(({ sequence }) =>
          Effect.gen(function* () {
            // Save coverage only after the worker's own question is durable. A crash here can
            // leave a duplicate, but cannot clear the only copy.
            if (role !== "worker" || covered.length === 0) return;
            const acceptedAt = yield* DateTime.now;
            for (const id of covered) {
              yield* receiptStore.insertIfAbsent({
                commandId: plainTextQuestionIds(id).commandId,
                threadId,
                commandType: "plain_text_question.record",
                acceptedAt,
                resultSequence: sequence,
                status: "accepted",
                error: null,
              });
            }
          }),
        ),
        Effect.andThen(Effect.sync(() => failedAttempts.delete(threadId))),
      );

  const logFailure = (threadId: ThreadId, runId: RunId, cause: Cause.Cause<unknown>) => {
    const details = { threadId, runId, reason: reasonOf(cause) };
    return isRefusal(cause)
      ? Effect.logDebug("The thread moved on before its plain text question was saved", details)
      : Effect.logWarning("Looking for a plain text question failed", details);
  };

  const workingDirectory = Effect.fnUntraced(function* ({ projectId, worktreePath }: Stopped) {
    if (
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return worktreePath;
    }
    return Option.getOrNull(yield* projects.getById(projectId))?.workspaceRoot ?? null;
  });

  const check = Effect.fn("PlainTextQuestionReactor.check")(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings;
    const modelFor = (projectId: ProjectId) =>
      resolveProjectSettings(settings, projectId).settings.textGenerationModelSelection;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const known = failedAttempts.get(threadId);
    const stopped = yield* readForCheck(threadId, (runId, projectId) => {
      if (known?.runId !== runId) return false;
      const { instanceId, model } = modelFor(projectId);
      const previous = known.byModel.get(`${instanceId}:${model}`);
      return (
        previous !== undefined &&
        (previous.count >= MAX_ATTEMPTS || now - previous.lastAt < RETRY_AFTER_MS)
      );
    });
    if (stopped === null) return;
    const { runId, replies } = stopped;
    const fundamental = replies !== null && isFundamentalProblem(replies.finalReply);
    if (
      replies === null ||
      fundamental ||
      // Any reply can settle a question that is already shown.
      (stopped.shown.length === 0 &&
        ![replies.finalReply, ...replies.earlierReplies].some(mayContainQuestion))
    ) {
      yield* record(threadId, fundamental ? { ...stopped, covered: [] } : stopped, []).pipe(
        catchFailure((cause) => logFailure(threadId, runId, cause)),
      );
      return;
    }

    const modelSelection = modelFor(stopped.projectId);
    const modelKey = `${modelSelection.instanceId}:${modelSelection.model}`;
    const attempts: Attempts =
      known?.runId === runId ? known : { runId, byModel: new Map<string, never>() };
    const cwd = yield* workingDirectory(stopped);
    if (cwd === null) return;

    let asked = false;
    let below = stopped.below;
    const askModel = Effect.gen(function* () {
      // The thread can have moved on while this waited for its place.
      const current = yield* readForCheck(threadId);
      if (current?.runId !== runId) return null;
      const { projectId, openQuestions, approvesTasksInApp, shown, dismissed } = current;
      below = current.below;
      if (current.replies === null)
        return { questions: [], settled: [], openQuestions, shown, covered: [] };
      const busy = new Set(yield* threadLock.activeKeys);
      if (below.some((id) => busy.has(id))) return "wait";
      asked = true;
      const { questions, settled } = yield* textGeneration
        .findWaitingQuestions({
          cwd,
          ...current.replies,
          openQuestions: openQuestions.flatMap(({ texts }) => texts),
          // A dismissed one must not come back either when a later reply repeats it.
          shownQuestions: [
            ...shown.flatMap(({ questions }) => questions.map(({ question }) => question)),
            ...dismissed,
          ],
          approvesTasksInApp,
          modelSelection,
          projectId,
        })
        .pipe(
          timeoutResponse({ operation: "findWaitingQuestions", responseTimeout: CHECK_TIMEOUT }),
        );
      return { questions, settled, openQuestions, shown, covered: current.covered };
    });
    // The user is asked once, so the threads below go first: what they ask is then known to be open.
    // This only waits downwards and without one of the places, so two checks can't block each other.
    const askAfterThreadsBelow = Effect.gen(function* () {
      while (true) {
        yield* Effect.forEach(below, (id) => threadLock.withLock(id, Effect.void), {
          concurrency: "unbounded",
          discard: true,
        });
        const answer = yield* checks.withPermits(1)(askModel);
        if (answer !== "wait") return answer;
      }
    });
    const checkOnce = Effect.fnUntraced(function* (mayRepeat: boolean) {
      const answer = yield* askAfterThreadsBelow;
      const still = answer === null ? null : yield* readForCheck(threadId);
      const idsOf = (shown: Stopped["shown"]) => shown.map(({ requestId }) => requestId).join();
      if (
        answer === null ||
        still?.runId !== runId ||
        // The user has dismissed one, and it must not come back.
        idsOf(still.shown) !== idsOf(answer.shown)
      ) {
        yield* Effect.logDebug("The thread moved on while it was checked for a question", {
          threadId,
          runId,
        });
        return true;
      }
      const questions = still.replies === null ? [] : answer.questions;
      const known = new Set(answer.openQuestions.map(({ requestId }) => requestId));
      if (
        mayRepeat &&
        questions.length > 0 &&
        still.openQuestions.some(({ requestId }) => !known.has(requestId))
      ) {
        return false;
      }
      const checked = { ...still, covered: answer.covered };
      const shown = still.shown.flatMap((request) => request.questions);
      const waiting = shown.filter((_, index) => !answer.settled.includes(index));
      const keepsRequest = waiting.length > 0 && still.shown.length === 1;
      if (questions.length === 0 && (keepsRequest || shown.length === 0)) {
        // The same request stays, so the user isn't alerted again and keeps a started answer.
        const keeps = waiting.map(({ id }) => id);
        yield* record(threadId, checked, [], waiting.length < shown.length ? { keeps } : {});
        return true;
      }
      yield* record(threadId, checked, [...waiting, ...questions], { closesAll: true });
      return true;
    });
    yield* Effect.gen(function* () {
      if (!(yield* checkOnce(true))) yield* checkOnce(false);
    }).pipe(
      catchFailure(
        Effect.fnUntraced(function* (cause) {
          if (asked && !isRefusal(cause)) {
            attempts.byModel.set(modelKey, {
              count: (attempts.byModel.get(modelKey)?.count ?? 0) + 1,
              lastAt: DateTime.toEpochMillis(yield* DateTime.now),
            });
            failedAttempts.set(threadId, attempts);
          }
          yield* logFailure(threadId, runId, cause);
        }),
      ),
    );
  });

  // Every run event of every thread comes here, and most threads belong to no initiative.
  const react: PlainTextQuestionReactor["Service"]["react"] = Effect.fnUntraced(
    function* (threadId) {
      const membership = yield* initiatives.membershipOf(threadId);
      if (membership === null) return;
      // Not behind a check, which can wait for its model for a long time.
      yield* clearOvertaken(threadId, membership);
      if (nextInLine.has(threadId)) return;
      nextInLine.add(threadId);
      let started = false;
      yield* threadLock
        .withLock(
          threadId,
          Effect.gen(function* () {
            started = true;
            nextInLine.delete(threadId);
            yield* clearOvertaken(threadId, membership);
            yield* check(threadId);
          }),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!started) nextInLine.delete(threadId);
            }),
          ),
        );
    },
    (effect, threadId) =>
      effect.pipe(
        catchFailure((cause) =>
          Effect.logWarning("Could not check a thread for a plain text question", {
            threadId,
            reason: reasonOf(cause),
          }),
        ),
      ),
  );

  const candidates = sql<{ readonly threadId: ThreadId }>`
    WITH RECURSIVE family(thread_id, halted) AS (
      SELECT i.coordinator_thread_id,
        i.paused_at IS NOT NULL OR i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      UNION
      SELECT task.child_thread_id, family.halted
      FROM family
      JOIN orchestration_v2_projection_subagents task ON task.thread_id = family.thread_id
      WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
    )
    SELECT family.thread_id AS "threadId"
    FROM family
    JOIN orchestration_v2_projection_threads t ON t.thread_id = family.thread_id
    WHERE t.deleted_at IS NULL AND (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests request
        WHERE request.thread_id = t.thread_id AND request.status = 'pending'
          AND request.runtime_request_id GLOB ${`${PLAIN_TEXT_QUESTION_REQUEST_PREFIX}*`}
      )
      OR (
        NOT family.halted AND t.archived_at IS NULL
        AND json_extract(t.payload_json, '$.settledAt') IS NULL
        AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs run
          -- As latestRealRun picks it.
          WHERE run.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_messages prompt
                WHERE prompt.message_id = json_extract(latest.payload_json, '$.userMessageId')
                  AND ${isIdleCompactionMessage("prompt")}
              )
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          )
            AND run.status = 'completed'
            AND run.completed_at > ${DateTime.formatIso(floor)}
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_command_receipts receipt
              WHERE receipt.command_id = ${PLAIN_TEXT_QUESTION_COMMAND_PREFIX} || run.run_id
                AND receipt.status = 'accepted'
            )
        )
      )
    )
  `.pipe(NodeSqliteClient.readOnly);

  const sweep: PlainTextQuestionReactor["Service"]["sweep"] = Effect.gen(function* () {
    const threads = yield* candidates;
    yield* Effect.forEach(threads, ({ threadId }) => react(threadId), {
      concurrency: "unbounded",
      discard: true,
    });
  }).pipe(
    catchFailure((cause) =>
      Effect.logWarning("Could not look for threads with plain text questions", {
        reason: reasonOf(cause),
      }),
    ),
    Effect.withSpan("PlainTextQuestionReactor.sweep"),
  );

  const start: PlainTextQuestionReactor["Service"]["start"] = Effect.fn(
    "PlainTextQuestionReactor.start",
  )(function* () {
    const running = yield* FiberSet.make<void>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
        event.type === "run.created" ||
        event.type === "run.updated" ||
        // A message sent into a running turn changes no run.
        (event.type === "turn-item.updated" && event.payload.type === "user_message")
          ? Effect.asVoid(FiberSet.run(running, react(event.threadId)))
          : Effect.void,
      ).pipe(
        catchFailure((cause) =>
          Effect.logWarning("Plain text questions are now only looked for once a minute", {
            reason: reasonOf(cause),
          }),
        ),
      ),
    );
    yield* forkParked(
      FiberSet.run(running, sweep).pipe(
        Effect.andThen(Effect.sleep(SWEEP_INTERVAL)),
        Effect.forever,
      ),
    );
  });

  return PlainTextQuestionReactor.of({ start, react, sweep });
});

export const layer = Layer.effect(PlainTextQuestionReactor, make);
