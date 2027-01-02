import { CommandId, MessageId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { queueLimitInEffect } from "@t3tools/contracts/initiativeQueue";
import {
  type InitiativeTask,
  InitiativeTaskError,
  type InitiativeTaskId,
  type InitiativeTaskListResult,
  type InitiativeTaskPlan,
  type InitiativeTaskPullRequest,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import { isProviderAvailable } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsData,
} from "@t3tools/contracts/settings";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { hasActiveDelegatedWork } from "../orchestration-v2/DelegatedWork.ts";
import { initiativeWorkerThreadId } from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { SaveWithCommand } from "../orchestration-v2/SaveWithCommand.ts";
import { willResumeAfterLimit } from "../orchestration-v2/usageLimitRecovery.ts";
import * as SetupDiskSpace from "../project/SetupDiskSpace.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ReadPullRequest } from "./InitiativeStackBase.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import { firstTurnRun } from "./firstTurn.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { hasOpenRequest } from "./openRequests.ts";
import { makeQueueBases } from "./queueBases.ts";
import { stopTime, trackStops } from "./queueStop.ts";
import { isRunWorking, readDueEnd } from "./runEnd.ts";
import type { StackHead } from "./stackBase.ts";
import {
  type QueueFacts,
  startBlocker,
  twoFailuresInARow,
  UNLIMITED_SPACE,
  type WorkerOutcome,
} from "./taskPlans.ts";

/** Begins the reason of the stop after two failed workers, which also ends an autonomous run. */
export const TWO_FAILURES = "Two workers in a row failed";

/** A worker that just ended can still go on by itself, so its slot is counted again after this. */
const RECOUNT_WAIT_MS = 3_000;
const RETRY_MS = 5 * 60_000;
/** For what can change without an event, and after a failure. */
const RECHECK_MS = 60_000;
const LOOKUP_MS = 5 * 60_000;
/** Backstop for anything that was missed. */
const MAX_IDLE_MS = 10 * 60_000;

interface QueueStartInput {
  /** Asks the host. Null means that it isn't known. */
  readonly readPullRequestState: (
    pullRequest: InitiativeTaskPullRequest,
  ) => Effect.Effect<PullRequestState | null>;
  readonly readPullRequest: ReadPullRequest;
}

/** Starts a worker for each approved task, as far as the user's limit allows. */
export class InitiativeQueueService extends Context.Service<
  InitiativeQueueService,
  {
    /** Does nothing while plan approval is off. */
    readonly start: (input: QueueStartInput) => Effect.Effect<void, never, Scope.Scope>;
    /** The tasks with their plans, and what a task that builds on unmerged work waits for. */
    readonly list: (
      initiativeId: ThreadId,
    ) => Effect.Effect<InitiativeTaskListResult, InitiativeTaskError>;
    /** The tasks with their plans, how many workers run, and why each queued task waits. */
    readonly listWithReasons: (
      initiativeId: ThreadId,
    ) => Effect.Effect<InitiativeTaskListResult, InitiativeTaskError>;
    /** `listWithReasons`, sent again whenever it changes. */
    readonly subscribeList: (
      initiativeId: ThreadId,
    ) => Stream.Stream<InitiativeTaskListResult, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativeQueueService") {}

type PlannedTask = InitiativeTask & { readonly plan: InitiativeTaskPlan };
type Inspection = Effect.Success<
  ReturnType<InitiativeWorkerStart.InitiativeWorkerStart["Service"]["inspect"]>
>;

interface Claim {
  readonly initiativeId: ThreadId;
  readonly id: InitiativeTaskId;
  readonly commandId: CommandId;
  readonly fingerprint: string | null;
  readonly title: string;
  readonly brief: string;
  readonly modelSelection: ModelSelection;
  /** The pull request it builds on, or null for the default branch. */
  readonly base: StackHead | null;
}

/** A worker whose first turn hasn't ended yet, as far as is saved. */
interface OpenStart {
  readonly id: string;
  readonly isGone: number;
  readonly limitedRunId: string | null;
  readonly limitResumes: number | null;
}

const isFailure = <E>(cause: Cause.Cause<E>) => !Cause.hasInterruptsOnly(cause);
/** Whether saved data was read but can't be decoded, unlike a read that failed. */
const isUndecodable = (error: unknown): boolean =>
  Schema.isSchemaError(error) ||
  (error instanceof Error && error.cause !== undefined && isUndecodable(error.cause));
const isStartError = Schema.is(InitiativeWorkerStart.InitiativeWorkerStartError);

/** Whether an event can free a slot, let a task start, or tell of a Stop. */
const affectsQueue = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "run.updated":
      return !["queued", "preparing", "starting", "running"].includes(event.payload.status);
    case "turn-item.updated":
      return event.payload.type === "run_interrupt_request";
    case "subagent.updated":
      return !["pending", "running"].includes(event.payload.status);
    case "runtime-request.updated":
    case "run.background-work-cancelled":
      return true;
    default:
      return event.type.startsWith("thread.") && event.type !== "thread.visit-recorded";
  }
};

const briefOf = ({
  title,
  description,
  issue,
}: InitiativeTask & { readonly description: string }) =>
  [title, description, issue === null ? "" : `Issue: ${issue.key} ${issue.url}`]
    .filter((part) => part.trim() !== "")
    .join("\n\n");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* InitiativeStore.InitiativeStore;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const workerStart = yield* InitiativeWorkerStart.InitiativeWorkerStart;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const scheduler = yield* Scheduler.Scheduler;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const setupSpace = yield* SetupDiskSpace.SetupDiskSpace;
  const bases = yield* makeQueueBases;

  /** Tells the open lists that a count or a reason may be different. */
  const shown = yield* PubSub.sliding<void>(1);
  const notifyShown = PubSub.publish(shown, undefined).pipe(Effect.asVoid);
  const inspections = new Map<ThreadId, Inspection>();
  /** The claims that a start of this process is working on. */
  const ownClaims = new Set<string>();
  /** When each pull request may be asked about again. Infinity while it is being asked about. */
  const lookups = new Map<string, number>();
  /** When a coordinator may be sent its notice again after an attempt that failed. */
  const noticeRetries = new Map<ThreadId, number>();
  const passing = new Set<ThreadId>();
  const passAgain = new Set<ThreadId>();
  const dueAt = new Map<ThreadId, number>();
  let isWanted = true;
  let checkedAt = 0;
  const want = Effect.sync(() => {
    isWanted = true;
  });
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const inspect = (initiativeId: ThreadId) =>
    Effect.tap(workerStart.inspect(initiativeId), (inspection) =>
      Effect.sync(() => inspections.set(initiativeId, inspection)),
    );

  const readProjectId = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [row] = yield* sql<{ readonly projectId: ProjectId }>`
      SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
      WHERE thread_id = ${initiativeId}
    `;
    return row?.projectId ?? null;
  });

  const { isIdleCompactionMessage } = ProjectionStore.shellRunSql(sql);

  /** Whether a worker of any initiative in the project uses the folder, or is about to. */
  const isFolderInUse = Effect.fnUntraced(function* (projectId: ProjectId | null) {
    const coordinators = yield* sql<{ readonly id: string; readonly claims: number }>`
      SELECT i.coordinator_thread_id AS "id", (
        SELECT COUNT(*) FROM initiative_task_plans p
        WHERE p.coordinator_thread_id = i.coordinator_thread_id AND p.start_command_id IS NOT NULL
      ) AS "claims"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE t.project_id = ${projectId}
    `;
    if (coordinators.some(({ claims }) => claims > 0)) return true;
    // A question found in a reply comes after the worker's turn, with its changes half finished.
    const asking = yield* sql`
      WITH RECURSIVE worker(thread_id) AS (
        SELECT task.child_thread_id FROM initiatives i
        JOIN orchestration_v2_projection_threads c ON c.thread_id = i.coordinator_thread_id
        JOIN orchestration_v2_projection_subagents task ON task.thread_id = c.thread_id
        WHERE c.project_id = ${projectId} AND task.origin = 'app_owned'
          AND task.child_thread_id IS NOT NULL
          -- Nobody can answer in a paused or archived initiative.
          AND i.paused_at IS NULL AND i.archive_started_at IS NULL AND c.archived_at IS NULL
        UNION
        SELECT task.child_thread_id FROM worker
        JOIN orchestration_v2_projection_subagents task ON task.thread_id = worker.thread_id
        WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
      )
      SELECT 1 FROM worker
      JOIN orchestration_v2_projection_threads t ON t.thread_id = worker.thread_id
      JOIN orchestration_v2_projection_runtime_requests request ON request.thread_id = t.thread_id
      WHERE t.project_id = ${projectId} AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND request.status = 'pending' AND request.kind = 'user_input'
        -- One from the question tool stays open when the user answers it in the chat.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_nodes node
          JOIN orchestration_v2_projection_runs asked ON asked.run_id = node.run_id
          JOIN orchestration_v2_projection_runs later ON later.thread_id = asked.thread_id
          JOIN orchestration_v2_projection_messages message
            ON message.run_id = later.run_id AND message.role = 'user'
          WHERE node.node_id = request.node_id AND later.ordinal > asked.ordinal
            AND later.status = 'completed'
            AND json_extract(message.payload_json, '$.notification') IS NULL
            AND json_extract(message.payload_json, '$.delegatedCompletion') IS NULL
            AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
            AND NOT ${isIdleCompactionMessage("message")}
        )
      LIMIT 1
    `;
    if (asking.length > 0) return true;
    for (const { id } of coordinators) {
      const coordinatorId = ThreadId.make(id);
      if (yield* hasActiveDelegatedWork(projections, coordinatorId)) return true;
      // One that waits for its limit has left half-finished changes in the folder.
      if ((yield* workerStart.countRunning(coordinatorId, { countSwitchedOff: true })) > 0) {
        return true;
      }
    }
    return false;
  });

  /** What decides whether a task may start, apart from the task. Reads SQL and memory only. */
  const readFacts = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    list: InitiativeTaskListResult,
    { hasRun, sharesFolder }: Inspection,
    space: SetupDiskSpace.SetupSpace,
  ) {
    const running =
      (yield* workerStart.countRunning(initiativeId)) +
      list.tasks.filter(({ plan }) => plan?.starting === true).length;
    const projectId = yield* readProjectId(initiativeId);
    const folderInUse = sharesFolder && (yield* isFolderInUse(projectId));
    const providers = yield* providerRegistry.getProviders;
    const settings = yield* serverSettings.getSettings;
    const nowMs = yield* Clock.currentTimeMillis;
    const limitOf: QueueFacts["limitOf"] = ({ instanceId, model }) => {
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      // Any other trouble is for the start to refuse, with its own message.
      if (
        provider === undefined ||
        !isProviderAvailable(provider) ||
        !provider.enabled ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)
      ) {
        return null;
      }
      const at = exhaustedUsageWindow(provider, nowMs, model)?.resetsAt;
      return at === undefined || !(Date.parse(at) > nowMs)
        ? null
        : {
            at,
            message: `${InitiativeWorkerStart.providerName(provider)} has reached its usage limit, so no worker was started yet.`,
          };
    };
    return {
      hasRun,
      folderInUse,
      room: queueLimitInEffect(list.queue!) - running,
      running,
      limitOf,
      setupSpace: sharesFolder ? UNLIMITED_SPACE : space,
    };
  });

  /** Why each task can't start now, as if those before it that can had started. */
  const judge = (list: InitiativeTaskListResult, facts: QueueFacts, sharesFolder: boolean) => {
    let { room, folderInUse, setupSpace: space } = facts;
    return (list.tasks as ReadonlyArray<PlannedTask>).map((task) => {
      const blocker = startBlocker(task.plan, {
        ...facts,
        room,
        folderInUse,
        setupSpace: space,
      });
      if (blocker === null) {
        room -= 1;
        folderInUse = sharesFolder;
        space = { ...space, setups: space.setups - 1 };
      }
      return { task, blocker };
    });
  };

  /**
   * How a worker's first turn ended, or null while that is open. A Stop, pause or restart cuts a
   * turn short without ending it, and T3 Code resumes some that failed: the next run decides then.
   * A run that the user starts after a failure changes nothing.
   */
  const readFirstTurn = Effect.fnUntraced(function* (settings: ServerSettingsData, row: OpenStart) {
    const threadId = ThreadId.make(row.id);
    const now = yield* nowIso;
    const run = yield* firstTurnRun(sql, threadId);
    const gone = { outcome: "ended", at: now } as const;
    if (run === null) return row.isGone === 1 ? gone : null;
    if (run.succeeded) return { outcome: "succeeded", at: run.endedAt ?? now } as const;
    if (row.isGone === 1) return gone;
    if (
      row.limitedRunId === run.id &&
      row.limitResumes !== 1 &&
      (yield* projections.hasRunInterruptRequest(threadId, run.id))
    ) {
      return gone;
    }
    if (run.setupFailedAt === null && run.isLast === 1) {
      if (yield* willResumeAfterLimit(projections, threadId, settings)) return null;
      const last = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [run.id] });
      for (const failed of last.runs) {
        if (yield* orchestrator.restartContinuationOwed(failed)) return null;
      }
    }
    return { outcome: "failed", at: run.setupFailedAt ?? run.endedAt ?? now } as const;
  });

  const saveFirstTurns = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const open = yield* sql<OpenStart>`
      SELECT s.worker_thread_id AS "id",
        t.thread_id IS NULL OR t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL
          OR COALESCE(json_extract(t.payload_json, '$.settledOverride') = 'settled', 0) AS "isGone",
        json_extract(t.payload_json, '$.limitRecovery.runId') AS "limitedRunId",
        json_extract(t.payload_json, '$.limitRecovery.autoResume') AS "limitResumes"
      FROM initiative_worker_starts s
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.worker_thread_id
      WHERE s.coordinator_thread_id = ${initiativeId} AND s.first_turn IS NULL
    `;
    if (open.length === 0) return;
    const settings = yield* serverSettings.getSettings;
    for (const row of open) {
      const firstTurn = yield* readFirstTurn(settings, row).pipe(
        Effect.catchIf(isUndecodable, (cause) =>
          Effect.logWarning("Could not decode how a worker's first turn ended", {
            initiativeId,
            workerThreadId: row.id,
            cause,
          }).pipe(
            Effect.andThen(nowIso),
            Effect.map((at) => ({ outcome: "ended", at }) as const),
          ),
        ),
      );
      if (firstTurn === null) continue;
      yield* sql`
        UPDATE initiative_worker_starts
        SET first_turn = ${firstTurn.outcome}, first_turn_at = ${firstTurn.at}
        WHERE worker_thread_id = ${row.id} AND first_turn IS NULL
      `;
    }
  });

  const stopAfterTwoFailures = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const outcomes = yield* sql<WorkerOutcome>`
      SELECT s.worker_thread_id AS "threadId", s.first_turn AS "outcome", s.first_turn_at AS "at",
        s.created_at AS "createdAt",
        COALESCE(json_extract(t.payload_json, '$.title'), 'Deleted thread') AS "title"
      FROM initiative_worker_starts s
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = s.worker_thread_id
      WHERE s.coordinator_thread_id = ${initiativeId} AND s.first_turn IN ('succeeded', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM initiative_queues q
          WHERE q.coordinator_thread_id = ${initiativeId} AND q.stopped_at IS NOT NULL
        )
    `;
    const failures = twoFailuresInARow(outcomes);
    if (failures === null) return;
    const names = failures.map(({ title }) => `"${title}"`).join(" and ");
    const now = yield* nowIso;
    const stop = {
      stopped_reason: `${TWO_FAILURES} before finishing their first turn: ${names}. Check what went wrong before you continue.`,
      stopped_at: stopTime(failures[1].at, null),
      stop_notice: `T3 Code stopped starting approved tasks: two workers in a row failed before finishing their first turn (${names}). Find out why they failed. Once you have fixed the cause, you may continue the queue with initiative_queue_control, which says if only the user can. Otherwise tell the user what to fix; they can select Continue. Don't start workers for the queued tasks yourself.`,
      updated_at: now,
    };
    yield* sql`
      INSERT INTO initiative_queues ${sql.insert({
        coordinator_thread_id: initiativeId,
        created_at: now,
        ...stop,
      })}
      ON CONFLICT (coordinator_thread_id) DO UPDATE SET ${sql.update(stop)}
    `;
  });

  /** Saves what happened since the last pass. A due Stop comes first, as in every `transact`. */
  const catchUp = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const claimed = yield* sql<{ readonly commandId: string }>`
      SELECT start_command_id AS "commandId" FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND start_command_id IS NOT NULL
    `;
    const dead = claimed.flatMap(({ commandId }) => (ownClaims.has(commandId) ? [] : [commandId]));
    if (dead.length > 0) {
      yield* sql`
        UPDATE initiative_task_plans SET start_command_id = NULL, updated_at = ${yield* nowIso}
        WHERE coordinator_thread_id = ${initiativeId} AND start_command_id IN ${sql.in(dead)}
      `;
    }
    yield* saveFirstTurns(initiativeId);
    yield* stopAfterTwoFailures(initiativeId);
  });

  /** Tells the coordinator, once, that its queue stopped. Returns when to try again. */
  const sendNotice = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [stop] = yield* sql<{ readonly at: string; readonly notice: string }>`
      SELECT stopped_at AS "at", stop_notice AS "notice" FROM initiative_queues
      WHERE coordinator_thread_id = ${initiativeId}
        AND stopped_at IS NOT NULL AND stop_notice IS NOT NULL
    `;
    if (stop === undefined) {
      noticeRetries.delete(initiativeId);
      return Infinity;
    }
    const membership = yield* store.membershipOf(initiativeId);
    if (membership === null || membership.halt !== null) return Infinity;
    const nowMs = yield* Clock.currentTimeMillis;
    const retryAt = noticeRetries.get(initiativeId) ?? nowMs;
    if (retryAt > nowMs) return retryAt;
    const { modelSelection, projectId } = yield* projections.getThread(initiativeId);
    const settings = yield* serverSettings.getSettings;
    if (!resolveProjectProviderInstanceEnabled(settings, projectId, modelSelection.instanceId)) {
      return nowMs + RECHECK_MS;
    }
    const markSent = sql`
      UPDATE initiative_queues SET stop_notice = NULL
      WHERE coordinator_thread_id = ${initiativeId} AND stopped_at = ${stop.at}
        AND stop_notice IS NOT NULL
      RETURNING coordinator_thread_id
    `;
    // A refused command's ID stays refused. The notice is marked as sent with the message, so a new
    // ID for each attempt can't send it twice.
    const commandId = CommandId.make(
      `initiative-queue-stopped:${initiativeId}:${stop.at}:${yield* randomUuidV4}`,
    );
    return yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId,
        threadId: initiativeId,
        messageId: MessageId.make(`message:${commandId}`),
        text: stop.notice,
        notification: {
          source: { kind: "system" },
          outcome: "failed",
          summary: "The queue stopped after two failed workers",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.provideService(SaveWithCommand, {
          commandId,
          // A Stop that came after the failures drops the notice, and so the message with it.
          save: tasks.transact(
            Effect.flatMap(markSent, (sent) =>
              sent.length === 0
                ? Effect.fail(
                    new InitiativeTaskError({
                      reason: "wrong-status",
                      message: "The queue no longer stands still for these failures.",
                    }),
                  )
                : Effect.void,
            ),
          ),
        }),
        Effect.as(Infinity),
        Effect.catchCauseIf(isFailure, (cause) =>
          Effect.gen(function* () {
            // Undone with the message, so what stopped the queue instead is saved here.
            yield* tasks.transact(Effect.void);
            yield* Effect.logWarning("Could not tell a coordinator that its queue stopped", {
              initiativeId,
              cause,
            });
            const nextAttempt = (yield* Clock.currentTimeMillis) + RECHECK_MS;
            noticeRetries.set(initiativeId, nextAttempt);
            return nextAttempt;
          }),
        ),
      );
  });

  const claimWith = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    inspection: Inspection,
    space: SetupDiskSpace.SetupSpace,
  ) {
    return yield* tasks.transact(
      Effect.gen(function* () {
        yield* catchUp(initiativeId);
        const run = yield* runs.current(initiativeId);
        if (run !== null && isRunWorking(run)) {
          if ((yield* readDueEnd(runs, run)) !== null) return { claims: [], judged: [] };
        } else if (run !== null && run.endedAt !== null) {
          // Of a start that was under way when the run ended, and gave no worker.
          yield* InitiativeTaskService.endUnstarted(sql, {
            initiativeId,
            until: run.endedAt,
            now: yield* nowIso,
          });
        }
        const list = yield* bases.list(initiativeId);
        const facts = yield* readFacts(initiativeId, list, inspection, space);
        const judged = judge(list, facts, inspection.sharesFolder);
        const claims: Array<Claim> = [];
        for (const { task, blocker } of judged) {
          if (blocker !== null) continue;
          const details = yield* tasks.details({ initiativeId, id: task.id });
          const { base, addition } = yield* bases.startOf(initiativeId, task.id);
          const brief = briefOf(details);
          const commandId = CommandId.make(yield* randomUuidV4);
          yield* sql`
            UPDATE initiative_task_plans SET ${sql.update({
              start_command_id: commandId,
              problem: null,
              retry_at: null,
              updated_at: yield* nowIso,
            })}
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${task.id}
          `;
          claims.push({
            initiativeId,
            id: task.id,
            commandId,
            fingerprint: task.plan.fingerprint,
            title: task.title,
            brief: addition === null ? brief : `${brief}\n\n${addition}`,
            modelSelection: task.plan.modelSelection,
            base,
          });
        }
        return { claims, judged };
      }),
    );
  });

  const claim = (initiativeId: ThreadId, inspection: Inspection) =>
    setupSpace.reserveFor(
      (space) => claimWith(initiativeId, inspection, space),
      ({ claims }) =>
        inspection.sharesFolder
          ? []
          : claims.map(({ commandId }) => initiativeWorkerThreadId(commandId)),
    );

  const approvalExpired = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    approvedByRun: string | null,
  ) {
    if (approvedByRun === null) return false;
    const run = yield* runs.current(initiativeId);
    return (
      run?.runId !== approvedByRun || !isRunWorking(run) || (yield* readDueEnd(runs, run)) !== null
    );
  });

  /**
   * Links the task to its worker if it may still start, and is part of saving that worker. So
   * neither a Stop nor any other change can come between this check and the worker.
   */
  const saveStart =
    ({ initiativeId, id, commandId, fingerprint, base }: Claim) =>
    (started: { readonly commitsLeftOut: number; readonly sharesFolder: boolean }) =>
      tasks.transact(
        Effect.gen(function* () {
          const [released] = yield* sql<{ readonly approvedByRun: string | null }>`
            UPDATE initiative_task_plans SET start_command_id = NULL
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
              AND start_command_id = ${commandId}
            RETURNING approved_by_run AS "approvedByRun"
          `;
          if (released === undefined) return false;
          const list = yield* bases.list(initiativeId);
          const plan = list.tasks.find((task) => task.id === id)?.plan;
          if (plan === undefined || plan.fingerprint !== fingerprint) return false;
          const inspection = { hasRun: true, sharesFolder: started.sharesFolder };
          const facts = yield* readFacts(initiativeId, list, inspection, UNLIMITED_SPACE);
          if (startBlocker(plan, facts) !== null) return false;
          if (!bases.startsAt(initiativeId, id, base)) return false;
          if (yield* approvalExpired(initiativeId, released.approvedByRun)) return false;
          yield* tasks.linkStarted({
            initiativeId,
            id,
            workerThreadId: initiativeWorkerThreadId(commandId),
            commitsLeftOut: started.commitsLeftOut,
            base,
          });
          return true;
        }),
      );

  /** Ends the claim of a start that gave no worker, and saves why when that isn't seen elsewhere. */
  const release = Effect.fnUntraced(function* (claimed: Claim, cause: Cause.Cause<unknown>) {
    const error = Cause.squash(cause);
    const { reason, message, commandIdSpent } = isStartError(error)
      ? error
      : {
          reason: "failed" as const,
          message: "The worker wasn't confirmed as started. Trying again is safe.",
          commandIdSpent: false,
        };
    if (reason === "base-changed") bases.drop(claimed.initiativeId, claimed.id);
    const now = yield* DateTime.now;
    const retryAt = DateTime.formatIso(DateTime.add(now, { milliseconds: RETRY_MS }));
    const result = () => {
      switch (reason) {
        case "provider-unavailable":
        case "model-unavailable":
        case "invalid-options":
        case "workspace":
          return { problem: message, retry_at: null };
        case "fetch-failed":
          return { problem: message, retry_at: retryAt };
        case "failed":
          return { problem: message, retry_at: commandIdSpent ? null : retryAt };
        default:
          return {};
      }
    };
    // Refusing a worker rolls back saveStart, including its change to the claim.
    yield* tasks.transact(
      Effect.gen(function* () {
        const [released] = yield* sql<{ readonly approvedByRun: string | null }>`
          UPDATE initiative_task_plans SET ${sql.update({
            ...result(),
            start_command_id: null,
            updated_at: DateTime.formatIso(now),
          })}
          WHERE coordinator_thread_id = ${claimed.initiativeId} AND task_id = ${claimed.id}
            AND start_command_id = ${claimed.commandId}
          RETURNING approved_by_run AS "approvedByRun"
        `;
        if (
          released !== undefined &&
          (yield* approvalExpired(claimed.initiativeId, released.approvedByRun))
        ) {
          yield* InitiativeTaskService.endUnstarted(sql, {
            initiativeId: claimed.initiativeId,
            taskId: claimed.id,
            now: DateTime.formatIso(now),
          });
        }
      }),
    );
  });

  const startWorker = (claimed: Claim) => {
    const { initiativeId, commandId, title, brief, modelSelection, base } = claimed;
    const { instanceId, model, options = [] } = modelSelection;
    return workerStart
      .start({
        coordinatorThreadId: initiativeId,
        commandId,
        title,
        brief,
        target: { providerInstanceId: instanceId, model, options },
        base: base === null ? undefined : { branch: base.branch, commit: base.commit },
        onSave: saveStart(claimed),
      })
      .pipe(
        // A server that stops leaves the claim, which the next one clears.
        Effect.catchCauseIf(isFailure, (cause) =>
          Effect.logInfo("An approved task got no worker", {
            initiativeId,
            taskId: claimed.id,
            cause,
          }).pipe(
            Effect.andThen(setupSpace.release(initiativeWorkerThreadId(commandId))),
            Effect.andThen(release(claimed, cause)),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not end the start of an approved task", { initiativeId, cause }),
        ),
        // A claim that couldn't be released is dead from here on, and the next pass clears it.
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => ownClaims.delete(commandId)),
            want,
          ),
        ),
        Effect.withSpan("InitiativeQueueService.startWorker"),
      );
  };

  // Approvals from before it was switched on: a Stop from now on counts, an earlier one doesn't.
  // Without that count a Stop could be missed, so then nothing is started.
  const countsStops =
    store.planApproval &&
    (yield* sql.withTransaction(trackStops(sql)).pipe(
      Effect.retry({ times: 4 }),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logError(
            "Approved tasks won't start until T3 Code restarts: could not count earlier stops",
            { cause },
          ),
          false,
        ),
      ),
    ));

  const start: InitiativeQueueService["Service"]["start"] = Effect.fn(
    "InitiativeQueueService.start",
  )(function* ({ readPullRequestState, readPullRequest }) {
    if (!countsStops) return;
    const scope = yield* Effect.scope;

    const lookUp = (key: string, pullRequest: InitiativeTaskPullRequest) =>
      readPullRequestState(pullRequest).pipe(
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning("Could not read a pull request's state", { cause }), null),
        ),
        Effect.flatMap((state) =>
          state === "merged" ? tasks.noteMerged(pullRequest) : Effect.void,
        ),
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((nowMs) => Effect.sync(() => lookups.set(key, nowMs + LOOKUP_MS))),
        Effect.andThen(want),
      );

    /**
     * Asks the host about the pull requests that queued tasks wait for and that nothing else keeps
     * up to date. Returns when to ask again.
     */
    const lookUpAwaited = Effect.fnUntraced(function* (list: InitiativeTaskListResult) {
      const awaited = new Set(
        list.tasks.flatMap(({ plan }) =>
          plan?.waiting?.kind === "tasks" ? plan.waiting.taskIds : [],
        ),
      );
      const nowMs = yield* Clock.currentTimeMillis;
      let next = Infinity;
      for (const { id, worker } of list.tasks) {
        if (worker === null || !awaited.has(id)) continue;
        for (const pullRequest of worker.pullRequests) {
          const { state } = pullRequest;
          if (state === "merged" || (state === "open" && worker.gone === null)) continue;
          const key = InitiativeTaskService.pullRequestKey(pullRequest);
          const askAt = lookups.get(key) ?? nowMs;
          next = Math.min(next, askAt);
          if (askAt > nowMs) continue;
          lookups.set(key, Infinity);
          yield* Effect.forkIn(lookUp(key, pullRequest), scope);
        }
      }
      return next;
    });

    /** Returns when the initiative needs a pass again without anything telling of it. */
    const pass = Effect.fn("InitiativeQueueService.pass")(function* (initiativeId: ThreadId) {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* tasks.transact(catchUp(initiativeId));
      const sendAt = yield* sendNotice(initiativeId);
      const { next: lookAt, list } = yield* bases.look(initiativeId, {
        nowMs: startedAt,
        readPullRequest,
        scope,
        onFound: want,
      });
      const lookUpAt = yield* lookUpAwaited(list);
      const nowMs = yield* Clock.currentTimeMillis;
      const recheckAt = nowMs + RECHECK_MS;
      // From the hold itself, since a task can show another reason to wait, like an unread base.
      const holdEnd = list.queue?.coordinator?.hold?.until ?? null;
      const holdEndsAt = holdEnd === null ? Infinity : Date.parse(holdEnd);
      let next = Math.min(lookUpAt, sendAt, lookAt, holdEndsAt);
      const ready = {
        hasRun: true,
        folderInUse: false,
        room: 1,
        limitOf: () => null,
        setupSpace: UNLIMITED_SPACE,
      };
      const mayStart = list.tasks.some(({ plan }) => startBlocker(plan!, ready) === null);
      const inspection = mayStart
        ? yield* inspect(initiativeId)
        : { hasRun: true, sharesFolder: false };
      let judged = mayStart
        ? judge(
            list,
            yield* readFacts(initiativeId, list, inspection, yield* setupSpace.read),
            inspection.sharesFolder,
          )
        : judge(list, { ...ready, room: 0 }, false);
      if (judged.some(({ blocker }) => blocker === null)) {
        yield* Effect.sleep(RECOUNT_WAIT_MS);
        const claimed = yield* claim(initiativeId, inspection);
        judged = claimed.judged;
        for (const entry of claimed.claims) ownClaims.add(entry.commandId);
        for (const entry of claimed.claims) yield* Effect.forkIn(startWorker(entry), scope);
      }
      for (const { blocker } of judged) {
        if (blocker === null || blocker === "not-startable") continue;
        if (["slot", "shared-folder", "finding-base"].includes(blocker.kind)) {
          next = Math.min(next, recheckAt);
        } else if (blocker.kind === "retry") {
          // A usage limit can also end early.
          next = Math.min(next, Date.parse(blocker.at), recheckAt);
        }
      }
      return next;
    });

    const runPasses = Effect.fnUntraced(
      function* (initiativeId: ThreadId) {
        let next = Infinity;
        do {
          passAgain.delete(initiativeId);
          next = yield* pass(initiativeId).pipe(
            Effect.catchCause((cause) =>
              !isFailure(cause)
                ? Effect.succeed(Infinity)
                : Effect.logWarning("Could not go through an initiative's queue", {
                    initiativeId,
                    cause,
                  }).pipe(
                    Effect.andThen(Clock.currentTimeMillis),
                    Effect.map((nowMs) => nowMs + RECHECK_MS),
                  ),
            ),
          );
          yield* notifyShown;
        } while (passAgain.has(initiativeId));
        if (Number.isFinite(next)) dueAt.set(initiativeId, next);
      },
      (effect, initiativeId) =>
        Effect.ensuring(
          effect,
          Effect.sync(() => passing.delete(initiativeId)),
        ),
    );

    const sweep = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const forAll = isWanted || nowMs - checkedAt >= MAX_IDLE_MS;
      if (!forAll && !dueAt.values().some((at) => at <= nowMs)) return;
      isWanted = false;
      const rows = yield* sql<{ readonly id: string }>`
        SELECT i.coordinator_thread_id AS "id" FROM initiatives i
        JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
        WHERE t.deleted_at IS NULL AND i.coordinator_thread_id IN (
          SELECT coordinator_thread_id FROM initiative_task_plans
          WHERE approved_fingerprint IS NOT NULL OR start_command_id IS NOT NULL
          UNION SELECT coordinator_thread_id FROM initiative_worker_starts WHERE first_turn IS NULL
          UNION SELECT coordinator_thread_id FROM initiative_queues WHERE stopped_at IS NOT NULL
        )
      `.pipe(Effect.onError(() => want));
      if (forAll) checkedAt = nowMs;
      const ids = new Set(rows.map(({ id }) => ThreadId.make(id)));
      for (const id of dueAt.keys()) if (!ids.has(id)) dueAt.delete(id);
      for (const id of ids) {
        if (!forAll && !((dueAt.get(id) ?? Infinity) <= nowMs)) continue;
        dueAt.delete(id);
        if (passing.has(id)) {
          passAgain.add(id);
          continue;
        }
        passing.add(id);
        yield* Effect.forkIn(runPasses(id), scope);
      }
    });

    const taskChanges = yield* tasks.changes;
    const initiativeChanges = yield* store.subscribeChanges;
    yield* forkParked(Stream.runForEach(taskChanges, () => want));
    yield* forkParked(Stream.runForEach(initiativeChanges, () => want));
    const runChanges = yield* runs.changes;
    yield* forkParked(Stream.runForEach(runChanges, () => Effect.andThen(want, notifyShown)));
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
        !affectsQueue(event)
          ? Effect.void
          : event.type === "runtime-request.updated"
            ? Effect.andThen(want, notifyShown)
            : want,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The queue's event stream failed", { cause }),
        ),
      ),
    );
    yield* scheduler.register("initiative-queue", sweep);
  });

  const { lastTurnRunId } = ProjectionStore.shellRunSql(sql);
  const readWorkerState = Effect.fnUntraced(function* (
    settings: ServerSettingsData,
    threadId: ThreadId,
  ) {
    if (yield* hasOpenRequest(sql, threadId)) return { state: "asks" } as const;
    const [turn] = yield* sql<{
      readonly status: OrchestrationV2Run["status"];
      readonly isSetupFailure: number;
    }>`
      SELECT r.status AS "status", EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = r.run_id AND item.type = 'error' AND item.status = 'failed'
          AND json_extract(item.payload_json, '$.failure.code')
            = ${ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE}
      ) AS "isSetupFailure"
      FROM orchestration_v2_projection_runs r WHERE r.run_id = ${lastTurnRunId(sql`${threadId}`)}
    `;
    switch (turn?.status) {
      case "preparing":
      case "starting":
      case "running":
      case "waiting":
        return { state: "working" } as const;
      case "completed":
        return { state: "finished" } as const;
      case "cancelled":
      case "interrupted":
      case "rolled_back":
        return { state: "stopped" } as const;
      case "failed": {
        if (turn.isSetupFailure !== 1) {
          const resumes = yield* willResumeAfterLimit(projections, threadId, settings);
          return { state: resumes ? "limited" : "failed" } as const;
        }
        const [held] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'queued'
        `;
        const heldMessages = held!.count;
        return { state: "setup-failed", ...(heldMessages > 0 ? { heldMessages } : {}) } as const;
      }
      default:
        return {};
    }
  });

  /** Says what the workers do that failed, or that an unfinished task waits for. */
  const withWorkerStates = Effect.fnUntraced(function* (tasks: ReadonlyArray<PlannedTask>) {
    const awaited = new Set(
      tasks.flatMap(({ plan }) => (plan.fingerprint === null ? [] : (plan.openWaits ?? []))),
    );
    const settings = yield* serverSettings.getSettings;
    return yield* Effect.forEach(tasks, (task) => {
      const { id, worker, resolution } = task;
      if (
        worker === null ||
        worker.gone === "deleted" ||
        resolution !== null ||
        !(awaited.has(id) || worker.lastTurnFailed === true)
      ) {
        return Effect.succeed(task);
      }
      return readWorkerState(settings, worker.threadId).pipe(
        Effect.map((state) => ({ ...task, worker: { ...worker, ...state } })),
        Effect.catchCauseIf(isFailure, (cause) =>
          Effect.as(
            Effect.logWarning("Could not read what a worker does", {
              workerThreadId: worker.threadId,
              cause,
            }),
            task,
          ),
        ),
      );
    });
  });

  const listWithReasons: InitiativeQueueService["Service"]["listWithReasons"] = Effect.fn(
    "InitiativeQueueService.listWithReasons",
  )(
    function* (initiativeId) {
      const inspection = inspections.get(initiativeId) ?? (yield* inspect(initiativeId));
      const space = yield* setupSpace.read;
      /** The list and the count from one view of the database, so a start isn't counted twice. */
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const list = yield* bases.list(initiativeId);
            const facts = yield* readFacts(initiativeId, list, inspection, space);
            const judged = judge(list, facts, inspection.sharesFolder);
            return {
              tasks: yield* withWorkerStates(
                judged.map(({ task, blocker }) =>
                  blocker === null || blocker === "not-startable"
                    ? task
                    : { ...task, plan: { ...task.plan, waiting: blocker } },
                ),
              ),
              queue: { ...list.queue!, running: facts.running },
            };
          }),
        )
        .pipe(NodeSqliteClient.readOnly);
    },
    (read, initiativeId) => {
      const list = tasks.list(initiativeId, { plans: true });
      if (!store.planApproval) return list;
      return Effect.catchCause(read, (cause) =>
        Effect.andThen(
          Effect.logWarning("Could not read what an initiative's queue waits for", {
            initiativeId,
            cause,
          }),
          list,
        ),
      );
    },
  );

  const subscribeList: InitiativeQueueService["Service"]["subscribeList"] = (initiativeId) => {
    const lists = tasks.subscribeList(initiativeId, { plans: true });
    if (!store.planApproval) return lists;
    return Stream.unwrap(
      Effect.map(PubSub.subscribe(shown), (signals) =>
        Stream.merge(lists, Stream.fromSubscription(signals)).pipe(
          Stream.mapEffect(() => listWithReasons(initiativeId)),
          Stream.changes,
        ),
      ),
    );
  };

  return InitiativeQueueService.of({
    start,
    list: bases.list,
    listWithReasons,
    subscribeList,
  });
});

export const layer = Layer.effect(InitiativeQueueService, make);
