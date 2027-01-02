import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { INITIATIVE_WORKER_LIMIT_DEFAULT } from "@t3tools/contracts/initiativePlan";
import {
  type InitiativeTask,
  type InitiativeTaskCreateInput,
  type InitiativeTaskDetails,
  type InitiativeTaskDetailsInput,
  InitiativeTaskError,
  InitiativeTaskId,
  InitiativeTaskIssue,
  type InitiativeQueue,
  type InitiativeTaskLinearMark,
  type InitiativeTaskListResult,
  type InitiativeTaskOutcome,
  type InitiativeTaskPlan,
  type InitiativeTaskPullRequest,
  type InitiativeTaskUpdateInput,
  type InitiativeTaskWorker,
  INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
  INITIATIVE_TASK_TITLE_MAX_CHARS,
  INITIATIVE_TASKS_MAX,
  InitiativeWaitReason,
  initiativeIssueAddress,
  isSameInitiativeIssue,
} from "@t3tools/contracts/initiativeTask";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderNativeSubagentThread,
  OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isOnlyInStack } from "@t3tools/shared/threadPullRequests";
import { isWebUrl } from "@t3tools/shared/url";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { LAST_TURN_STATUS_AT_DELETION, shellRunSql } from "../orchestration-v2/ProjectionStore.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { stopEnded } from "./firstTurn.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import { readControls } from "./queueControls.ts";
import { saveDueStops, trackStops } from "./queueStop.ts";
import type { StackHead } from "./stackBase.ts";
import {
  approvalOf,
  fingerprintOf,
  isLeftToUser,
  needsFingerprint,
  type PlannedTask,
  planTasks,
  shownFingerprint,
  type TaskBases,
  type TaskFacts,
  taskOutcome,
  taskOutcomeForWaiting,
  type TaskPlanRow,
} from "./taskPlans.ts";

/** The events that can change what the list shows of a worker, or end the list. */
const THREAD_CHANGES = [
  "thread.metadata-updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.settled",
  "thread.unsettled",
  // Pinning a resolved thread reopens it.
  "thread.pinned",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "turn-item.updated",
  "run.created",
  "run.updated",
] as const;

/** The events that change the coordinator's model, which its tasks get unless told otherwise. */
const MODEL_CHANGES = ["thread.model-selection-updated", "thread.provider-switched"] as const;

/** Leaves out progress, which would re-read the list for every step a worker takes. */
const changesList = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "turn-item.updated":
      return event.payload.type === "run_interrupt_request";
    case "run.updated":
      return !["queued", "running", "waiting"].includes(event.payload.status);
    default:
      return true;
  }
};

interface ReadOptions {
  /** Adds what was proposed and approved. Agents are not shown it. */
  readonly plans?: boolean;
}

/** What decides which branch a task, or one that waits for it, starts from. */
export interface StackTask extends TaskFacts {
  /** Approved, without a worker, and not finished. */
  readonly isQueued: boolean;
  readonly waitsFor: ReadonlyArray<InitiativeTaskId>;
  readonly reworkDecisionId: string | null;
  /** The pull request it updates, as saved. */
  readonly reworkPullRequest: string | null;
  readonly reworkRound: number | null;
  /** No autonomous run may approve it, by `isLeftToUser`. */
  readonly userDecides: boolean;
}

export class InitiativeTaskService extends Context.Service<
  InitiativeTaskService,
  {
    readonly subscribeList: (
      initiativeId: ThreadId,
      options?: ReadOptions,
    ) => Stream.Stream<InitiativeTaskListResult, InitiativeTaskError>;
    readonly subscribeDetails: (
      input: InitiativeTaskDetailsInput,
      options?: ReadOptions,
    ) => Stream.Stream<InitiativeTaskDetails, InitiativeTaskError>;
    readonly list: (
      initiativeId: ThreadId,
      options?: ReadOptions & { readonly bases?: TaskBases },
    ) => Effect.Effect<InitiativeTaskListResult, InitiativeTaskError>;
    /** In the same order as `list`. */
    readonly facts: (
      initiativeId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<StackTask>, InitiativeTaskError>;
    readonly details: (
      input: InitiativeTaskDetailsInput,
    ) => Effect.Effect<InitiativeTask & { readonly description: string }, InitiativeTaskError>;
    /** Returns the task as it is now when the id is already used in this initiative. */
    readonly create: (
      input: InitiativeTaskCreateInput,
    ) => Effect.Effect<InitiativeTask, InitiativeTaskError>;
    /** An approval survives the user's own edits, but not those of an agent, the default. */
    readonly update: (
      input: InitiativeTaskUpdateInput,
      by?: "user" | "agent",
    ) => Effect.Effect<InitiativeTask, InitiativeTaskError>;
    /**
     * Saves a change that others make to tasks, or to what is shown with them: all or nothing,
     * also when the caller leaves halfway. Every subscriber then reads again if a row changed.
     * With plan approval, this is also where a Stop on a coordinator is found.
     */
    readonly transact: <A, E>(
      change: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | SqlError.SqlError>;
    /**
     * Ends the approvals that only the link to Linear keeps from starting work. Call it in the
     * transaction that unlinks, while the issues are still linked.
     */
    readonly endApprovalsHeldByLinear: (
      initiativeId: ThreadId,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /**
     * Gives the task the worker that is being started for it, which uses up the approval. Call it
     * in the transaction that saves the worker, before the worker's own rows exist.
     */
    readonly linkStarted: (input: {
      readonly initiativeId: ThreadId;
      readonly id: InitiativeTaskId;
      readonly workerThreadId: ThreadId;
      readonly commitsLeftOut: number;
      /** The pull request it builds on, or null when it starts from the default branch. */
      readonly base: StackHead | null;
    }) => Effect.Effect<void, InitiativeTaskError>;
    /** The host said that this pull request is merged. Remembered until the server stops. */
    readonly noteMerged: (pullRequest: InitiativeTaskPullRequest) => Effect.Effect<void>;
    /** Emits after each saved change from now on. */
    readonly changes: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/initiatives/InitiativeTaskService") {}

interface StoredTask {
  readonly id: string;
  readonly title: string;
  readonly workerId: string | null;
  readonly issue: string | null;
  readonly resolution: InitiativeTaskOutcome | null;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly linearPresence: LinearPresence | null;
  readonly linearStateName: string;
  readonly linearStateType: string;
  readonly linearTrashed: number;
  readonly linearArchivedAt: string | null;
  readonly linearOutcome: InitiativeTaskOutcome | null;
  readonly isRework: number;
  readonly reworkState: string | null;
}

interface StoredPlan {
  readonly id: string;
  readonly waitsFor: string;
  readonly expectedFiles: string;
  readonly waitDetails: string | null;
  readonly modelSelection: string | null;
  readonly proposedAt: string | null;
  readonly approvedAt: string | null;
  readonly approvedFingerprint: string | null;
  readonly decision: number;
  readonly sentBackAt: string | null;
  readonly sentBackNote: string | null;
  readonly onHoldAt: string | null;
  readonly startCommandId: string | null;
  readonly problem: string | null;
  readonly retryAt: string | null;
  readonly commitsLeftOut: number | null;
  readonly reworkDecisionId: string | null;
  readonly reworkPullRequest: string | null;
  readonly reworkRound: number | null;
  readonly approvedByRun: string | null;
  readonly goalFit: "inside" | "outside" | null;
  readonly goalReason: string | null;
  readonly checkState: "agreed" | "outside" | "failed" | null;
  readonly checkNote: string | null;
  readonly userDecides: number;
}

const runInfoOf = (
  row: Omit<StoredPlan, "id" | "waitsFor" | "waitDetails">,
  decoded: Pick<TaskPlanRow, "waitsFor" | "approvedWaits">,
): { readonly run: NonNullable<InitiativeTaskPlan["run"]> } | undefined =>
  row.approvedByRun === null && row.goalFit === null && row.reworkDecisionId === null
    ? undefined
    : {
        run: {
          approved: row.approvedByRun !== null,
          fit: row.goalFit,
          reason: row.goalReason,
          check: row.checkState,
          checkNote: row.checkNote,
          userDecides: isLeftToUser({ ...row, ...decoded }),
          reworks: row.reworkDecisionId !== null,
        },
      };

/** Whether the last read found the issue in the linked project. */
export type LinearPresence = "in-project" | "moved" | "not-visible";

interface WorkerFacts {
  readonly worker: InitiativeTaskWorker | null;
  readonly lastTurnId: LastTurn["lastTurnId"];
  readonly lastTurnStatus: LastTurn["lastTurnStatus"];
  readonly settledOverride: OrchestrationV2AppThread["settledOverride"];
}

interface LastTurn {
  readonly lastTurnId: OrchestrationV2Run["id"] | null;
  readonly lastTurnStatus: OrchestrationV2Run["status"] | null;
  /** What stops after that turn ended. */
  readonly stopEnded: "waiting" | "leftover" | null;
}

const { fields } = OrchestrationV2AppThread;
const WorkerThread = Schema.Struct({
  projectId: fields.projectId,
  creationSource: fields.creationSource,
  lineage: fields.lineage,
  linkedPullRequest: fields.linkedPullRequest,
  pullRequests: fields.pullRequests,
  branchPullRequest: fields.branchPullRequest,
  settledOverride: fields.settledOverride,
  branch: fields.branch,
});
const decodeWorkerThread = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerThread));

const IssueJson = Schema.fromJsonString(InitiativeTaskIssue);
const decodeIssue = Schema.decodeUnknownEffect(IssueJson);
const encodeIssue = Schema.encodeEffect(IssueJson);

const isInitiativeTaskError = Schema.is(InitiativeTaskError);

const decodeWaitsFor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(InitiativeTaskId)),
);
const WaitDetailsJson = Schema.fromJsonString(
  Schema.Struct({
    reasons: Schema.Array(InitiativeWaitReason),
    /** What the task waited for when it was last approved. Absent when that isn't known. */
    approvedWaits: Schema.optionalKey(Schema.Array(InitiativeTaskId)),
  }),
);
export const decodeWaitDetails = Schema.decodeUnknownEffect(WaitDetailsJson);
export const encodeWaitDetails = Schema.encodeEffect(WaitDetailsJson);
/** Of a task that was never approved. Every new row of `initiative_task_plans` has to say so. */
export const NO_WAIT_DETAILS = '{"reasons":[],"approvedWaits":[]}';
const decodeExpectedFiles = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeModelSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));

/** Where a task's worker started, as `pull_request_create` reads it. */
const baseValues = (base: StackHead | null) => {
  const { host, repository, number } = base?.pullRequest ?? {};
  return {
    base_branch: base?.branch ?? null,
    base_commit: base?.commit ?? null,
    base_pr_json: base === null ? null : JSON.stringify({ host, repository, number }),
  };
};

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeTaskError(error)
    ? error
    : new InitiativeTaskError({ reason: "failed", message, cause: error });
const readFailed = failed("Could not read the tasks.");
const saveFailed = failed("Could not save the task.");

const refuse = (reason: InitiativeTaskError["reason"], message: string) =>
  new InitiativeTaskError({ reason, message });

const taskNotFound = () => refuse("not-found", "Task not found.");

const checkTitle = Effect.fnUntraced(function* (input: string) {
  const title = input.trim();
  if (title === "") return yield* refuse("invalid", "Enter a title for the task.");
  if (title.length > INITIATIVE_TASK_TITLE_MAX_CHARS) {
    return yield* refuse("too-long", "The title can be at most 200 characters.");
  }
  return title;
});

const checkDescription = Effect.fnUntraced(function* (description: string) {
  if (description.length > INITIATIVE_TASK_DESCRIPTION_MAX_CHARS) {
    return yield* refuse("too-long", "The description can be at most 16,000 characters.");
  }
  return description;
});

const fingerprintOfTask = (
  {
    createdAt,
    title,
    description,
    issue,
  }: Pick<InitiativeTask, "createdAt" | "title" | "issue"> & { readonly description: string },
  row:
    | Pick<TaskPlanRow, "waitsFor" | "decision" | "reworkDecisionId" | "reworkPullRequest">
    | undefined,
  modelSelection: ModelSelection,
) =>
  fingerprintOf({
    createdAt,
    title,
    description,
    issue:
      issue === null
        ? null
        : [issue.tracker, issue.key.toLowerCase(), initiativeIssueAddress(issue)],
    waitsFor: row?.waitsFor ?? [],
    modelSelection,
    decision: row?.decision ?? 0,
    reworkDecisionId: row?.reworkDecisionId ?? null,
    reworkPullRequest: row?.reworkPullRequest ?? null,
  });

/** Whether a task now names another issue, also when only the permanent id says so. */
const changesIssue = (from: InitiativeTaskIssue | null, to: InitiativeTaskIssue | null) =>
  from === null || to === null
    ? from !== to
    : from.externalId !== to.externalId || !isSameInitiativeIssue(from, to);

export const linearMark = (issue: {
  readonly presence: LinearPresence;
  readonly trashed: boolean;
  readonly archivedAt: string | null;
}): InitiativeTaskLinearMark | null => {
  if (issue.presence !== "in-project") return issue.presence;
  if (issue.trashed) return "deleted";
  return issue.archivedAt === null ? null : "archived";
};

/** Whether a linked issue keeps its task from starting: it is closed, or no longer to be found. */
const holdsBack = (linear: InitiativeTask["linear"]) =>
  linear !== undefined && (linear.outcome !== null || linear.mark !== null);

/** Names a pull request across hosts, whichever task it belongs to. */
export const pullRequestKey = ({
  url,
  repository,
  number,
}: Pick<InitiativeTaskPullRequest, "url" | "repository" | "number">) =>
  `${URL.parse(url)?.host ?? ""}/${repository}#${number}`.toLowerCase();

const workerPullRequests = (
  thread: typeof WorkerThread.Type,
): ReadonlyArray<InitiativeTaskPullRequest> => {
  const links = threadPullRequestsOf(thread);
  const branch = thread.branchPullRequest;
  const key = branch == null ? null : legacyThreadPullRequestKey(branch);
  const isOnBranch = (link: (typeof links)[number]) =>
    key !== null && threadPullRequestKeysEqual(link, key);
  const shown = visibleThreadPullRequests(links).map((link) => ({
    projectId: thread.projectId,
    repository: link.repository,
    number: link.number,
    url: link.url,
    state: link.snapshot?.state ?? null,
    ...(isOnlyInStack(link, thread.branch) && !isOnBranch(link) ? { stacked: true } : {}),
  }));
  // Compared with hidden links too, so a pull request the user unlinked stays out.
  return branch == null || links.some(isOnBranch) ? shown : [...shown, { ...branch, state: null }];
};

/**
 * Joins saved Linear issues `l` to the tasks `t` that show them. An issue kept after
 * unlinking, or whose task now names another issue, joins none.
 */
export const isLinearIssueOf = (sql: SqlClient.SqlClient) => sql`
  l.coordinator_thread_id = t.coordinator_thread_id
    AND l.issue_id = json_extract(t.issue_json, '$.externalId')
    AND l.task_id = t.task_id AND l.presence <> 'unlinked'
`;

/**
 * `wait_details_json`, or what a row from before that column still proves of its approval. Save it
 * in every statement that ends an approval or raises `decision`, since that proof goes with it.
 */
export const keptWaitDetails = (sql: SqlClient.SqlClient) => sql`
  CASE
    WHEN json_valid(wait_details_json) THEN wait_details_json
    WHEN approved_at IS NOT NULL AND approved_fingerprint IS NOT NULL
      THEN json_object('reasons', json('[]'), 'approvedWaits', json(waits_for_json))
    WHEN approved_at IS NULL AND decision = 0 THEN ${NO_WAIT_DETAILS}
  END
`;

/**
 * What else to set in `initiative_task_plans` when a proposal or an approval ends. The model of a
 * task that was approved without a proposal is the coordinator's again, unless `keepsModel`.
 */
export const endDecision = (sql: SqlClient.SqlClient, { keepsModel = false } = {}) => sql`
  decision = decision + 1,
  wait_details_json = ${keptWaitDetails(sql)},
  model_selection_json = CASE
    WHEN ${keepsModel ? 1 : 0} OR proposed_at IS NOT NULL OR approved_at IS NULL
      THEN model_selection_json
  END
`;

/** Return unstarted approvals to the user at run end or when a late claim is released. */
export const endUnstarted = (
  sql: SqlClient.SqlClient,
  {
    initiativeId,
    now,
    ...target
  }: Record<"initiativeId" | "now", string> & ({ until: string } | { taskId: InitiativeTaskId }),
) => sql`
  UPDATE initiative_task_plans SET ${sql.update({
    approved_at: null,
    approved_fingerprint: null,
    approved_by_run: null,
    problem: null,
    retry_at: null,
    updated_at: now,
  })}, proposed_at = COALESCE(proposed_at, ${now}), ${endDecision(sql)}
  WHERE coordinator_thread_id = ${initiativeId} AND start_command_id IS NULL
    AND ${"until" in target ? sql`approved_at <= ${target.until}` : sql`task_id = ${target.taskId} AND approved_by_run IS NOT NULL`}
`;

/** Its last turn was cut short, or it has not run one. */
const isUnfinished = ({
  lastTurnStatus,
  stopEnded,
}: Pick<LastTurn, "lastTurnStatus" | "stopEnded">) => {
  switch (lastTurnStatus) {
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return false;
    case "completed":
      return stopEnded === "waiting";
    case "interrupted":
      // A stop between a turn's end and its checkpoint marks the finished turn interrupted.
      return stopEnded !== "leftover";
    default:
      return true;
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { lastTurnRunId } = shellRunSql(sql);
  const eventSink = yield* EventSink.EventSinkV2;
  const store = yield* InitiativeStore.InitiativeStore;
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const mergedPullRequests = new Set<string>();

  /** One view of the database for all of a read's statements. */
  const reading = <A, E>(read: Effect.Effect<A, E>) =>
    sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));

  /** The approval reads `changed` from now on, also if the task becomes what it was. */
  const voidApproval = Effect.fnUntraced(function* (initiativeId: string, id: string) {
    yield* sql`
      UPDATE initiative_task_plans
      SET approved_fingerprint = NULL, approved_by_run = NULL, decision = decision + 1,
        wait_details_json = ${keptWaitDetails(sql)},
        updated_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
        AND approved_fingerprint IS NOT NULL
    `;
  });

  /** Ends the approval and the proposal, and makes fingerprints from before this useless. */
  const useUpApproval = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    id: InitiativeTaskId,
    values: Record<string, string | null> = {},
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    // `start_attempt` stays, so a later start is never taken for an earlier one.
    yield* sql`
      INSERT INTO initiative_task_plans ${sql.insert({
        coordinator_thread_id: initiativeId,
        task_id: id,
        decision: 1,
        wait_details_json: NO_WAIT_DETAILS,
        created_at: now,
        updated_at: now,
      })}
      ON CONFLICT (coordinator_thread_id, task_id) DO UPDATE SET ${sql.update({
        proposed_at: null,
        approved_at: null,
        approved_fingerprint: null,
        start_command_id: null,
        problem: null,
        retry_at: null,
        ...values,
        updated_at: now,
      })}, ${endDecision(sql)}
    `;
  });

  /** Whether the task carries out an answer that the user changed after a run. */
  const isRework = (initiativeId: ThreadId, id: InitiativeTaskId) =>
    Effect.map(
      sql`
        SELECT 1 FROM initiative_task_plans
        WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
          AND rework_decision_id IS NOT NULL
      `,
      (rows) => rows.length > 0,
    );

  /** Voids each approval whose task is no longer what was approved. */
  const voidChanged = Effect.gen(function* () {
    const approved = yield* sql<{
      readonly initiativeId: string;
      readonly id: string;
      readonly createdAt: string;
      readonly title: string;
      readonly description: string;
      readonly issue: string | null;
      readonly waitsFor: string;
      readonly modelSelection: string | null;
      readonly fingerprint: string;
      readonly decision: number;
      readonly reworkDecisionId: string | null;
      readonly reworkPullRequest: string | null;
    }>`
      SELECT t.coordinator_thread_id AS "initiativeId", t.task_id AS "id",
        t.created_at AS "createdAt", t.title, t.description, t.issue_json AS "issue",
        p.waits_for_json AS "waitsFor",
        p.model_selection_json AS "modelSelection", p.approved_fingerprint AS "fingerprint",
        p.decision, p.rework_decision_id AS "reworkDecisionId",
        p.rework_pr_json AS "reworkPullRequest"
      FROM initiative_task_plans p
      JOIN initiative_tasks t
        ON t.coordinator_thread_id = p.coordinator_thread_id AND t.task_id = p.task_id
      WHERE p.approved_fingerprint IS NOT NULL
    `;
    for (const row of approved) {
      const current = yield* Effect.all({
        issue: row.issue === null ? Effect.succeed(null) : decodeIssue(row.issue),
        waitsFor: decodeWaitsFor(row.waitsFor),
        modelSelection: decodeModelSelection(row.modelSelection),
      }).pipe(
        Effect.map(({ issue, waitsFor, modelSelection }) =>
          fingerprintOfTask({ ...row, issue }, { ...row, waitsFor }, modelSelection),
        ),
        // What can't be read can't be what the user approved.
        Effect.orElseSucceed(() => null),
      );
      if (current !== row.fingerprint) yield* voidApproval(row.initiativeId, row.id);
    }
  });

  const countChanges = Effect.map(
    sql<{ readonly count: number }>`SELECT total_changes() AS "count"`,
    ([row]) => row!.count,
  );

  // SQLite has one writer, so what the change checks cannot change before it is saved.
  const transact: InitiativeTaskService["Service"]["transact"] = (change) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* countChanges;
          if (store.planApproval) yield* saveDueStops(sql);
          const result = yield* change;
          yield* voidChanged;
          if (store.planApproval) yield* trackStops(sql);
          return { result, isChanged: (yield* countChanges) !== before };
        }),
      )
      .pipe(
        // Inside a larger transaction, the signal waits until that one is saved.
        Effect.tap(({ isChanged }) => (isChanged ? sql.afterCommit(notifyChanged) : Effect.void)),
        Effect.map(({ result }) => result),
        Effect.uninterruptible,
      );

  const changing = <A, E>(change: Effect.Effect<A, E>) =>
    transact(change).pipe(Effect.mapError(saveFailed));

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{
      readonly archived: number;
      readonly paused: number;
      readonly linearProjectGone: number;
      readonly firstQuestions: number;
      readonly modelSelection: string;
    }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived",
        i.paused_at IS NOT NULL AS "paused",
        EXISTS (
          SELECT 1 FROM initiative_linear link
          WHERE link.coordinator_thread_id = ${id} AND link.project_gone_at IS NOT NULL
        ) AS "linearProjectGone",
        EXISTS (
          SELECT 1 FROM initiative_runs run
          WHERE run.coordinator_thread_id = ${id} AND run.state = 'first-questions'
        ) AS "firstQuestions",
        json_extract(t.payload_json, '$.modelSelection') AS "modelSelection"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return row ?? (yield* refuse("not-found", "Initiative not found."));
  });

  const requireOpen = (initiative: { readonly archived: number }) =>
    initiative.archived
      ? Effect.fail(refuse("wrong-status", InitiativeStore.INITIATIVE_HALT_MESSAGES.archived))
      : Effect.void;

  const readThreads = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    if (ids.length === 0) return [];
    const rows = yield* sql<
      LastTurn & {
        readonly id: string;
        readonly archivedAt: string | null;
        readonly deletedAt: string | null;
        readonly payload: string;
      }
    >`
      SELECT t.thread_id AS "id", t.archived_at AS "archivedAt", t.deleted_at AS "deletedAt",
        t.payload_json AS "payload",
        last_turn.run_id AS "lastTurnId",
        CASE WHEN t.deleted_at IS NULL THEN last_turn.status
          ELSE json_extract(t.payload_json, ${LAST_TURN_STATUS_AT_DELETION})
        END AS "lastTurnStatus",
        ${stopEnded(sql, sql.literal("t.thread_id"), sql.literal("last_turn.run_id"))} AS "stopEnded"
      FROM orchestration_v2_projection_threads t
      -- A purge may have left a deleted thread any of its runs, so none of them count.
      LEFT JOIN orchestration_v2_projection_runs last_turn ON t.deleted_at IS NULL
        AND last_turn.run_id = ${lastTurnRunId(sql.literal("t.thread_id"))}
      WHERE t.thread_id IN ${sql.in(ids)}
    `;
    return yield* Effect.forEach(rows, ({ payload, ...row }) =>
      Effect.map(decodeWorkerThread(payload), (thread) => ({ ...row, thread })),
    );
  });

  /** The initiative's tasks in order, or only task `id`. */
  const readFacts = Effect.fnUntraced(function* (initiativeId: ThreadId, id?: InitiativeTaskId) {
    const rows = yield* sql<StoredTask>`
      SELECT t.task_id AS "id", t.title, t.worker_thread_id AS "workerId", t.issue_json AS "issue",
        t.resolution, t.resolved_at AS "resolvedAt", t.created_at AS "createdAt",
        t.updated_at AS "updatedAt",
        l.presence AS "linearPresence",
        json_extract(l.issue_json, '$.state.name') AS "linearStateName",
        json_extract(l.issue_json, '$.state.type') AS "linearStateType",
        json_extract(l.issue_json, '$.trashed') AS "linearTrashed",
        json_extract(l.issue_json, '$.archivedAt') AS "linearArchivedAt",
        CASE WHEN l.reopened_at IS NULL THEN l.outcome END AS "linearOutcome",
        p.rework_decision_id IS NOT NULL AS "isRework",
        (
          SELECT d.rework_state FROM initiative_run_decisions d
          WHERE d.coordinator_thread_id = t.coordinator_thread_id
            AND d.decision_id = p.rework_decision_id
          ORDER BY d.created_at DESC LIMIT 1
        ) AS "reworkState"
      FROM initiative_tasks t
      LEFT JOIN initiative_task_plans p
        ON p.coordinator_thread_id = t.coordinator_thread_id AND p.task_id = t.task_id
      LEFT JOIN initiative_linear_issues l ON ${isLinearIssueOf(sql)}
      WHERE t.coordinator_thread_id = ${initiativeId}
        ${id === undefined ? sql`` : sql`AND t.task_id = ${id}`}
      ORDER BY t.position, t.created_at, t.task_id
    `;
    const workerIds = new Set(rows.flatMap(({ workerId }) => workerId ?? []));
    const workers = new Map(
      (yield* readThreads([...workerIds])).map(
        ({ id, archivedAt, deletedAt, thread, ...lastTurn }): [string, WorkerFacts] => [
          id,
          {
            worker: {
              threadId: ThreadId.make(id),
              gone: deletedAt !== null ? "deleted" : archivedAt !== null ? "archived" : null,
              resolved: thread.settledOverride === "settled",
              unfinished: isUnfinished(lastTurn),
              ...(lastTurn.lastTurnStatus === "failed" ? { lastTurnFailed: true } : {}),
              pullRequests: workerPullRequests(thread).map((pullRequest) =>
                mergedPullRequests.has(pullRequestKey(pullRequest))
                  ? { ...pullRequest, state: "merged" }
                  : pullRequest,
              ),
            },
            lastTurnId: lastTurn.lastTurnId,
            lastTurnStatus: lastTurn.lastTurnStatus,
            settledOverride: thread.settledOverride,
          },
        ],
      ),
    );
    const workerOf = (threadId: string | null): WorkerFacts =>
      (threadId === null ? undefined : workers.get(threadId)) ?? {
        worker:
          threadId === null
            ? null
            : {
                threadId: ThreadId.make(threadId),
                gone: "deleted",
                resolved: false,
                unfinished: true,
                pullRequests: [],
              },
        lastTurnId: null,
        lastTurnStatus: null,
        settledOverride: null,
      };
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(
        row.issue === null ? Effect.succeed(null) : decodeIssue(row.issue),
        (issue): TaskFacts => {
          const workerFacts = workerOf(row.workerId);
          const task: InitiativeTask = {
            id: InitiativeTaskId.make(row.id),
            title: row.title,
            worker: workerFacts.worker,
            issue,
            resolution:
              row.resolution === null || row.resolvedAt === null
                ? null
                : { outcome: row.resolution, at: row.resolvedAt },
            ...(row.linearPresence === null
              ? {}
              : {
                  linear: {
                    state: { name: row.linearStateName, type: row.linearStateType },
                    mark: linearMark({
                      presence: row.linearPresence,
                      trashed: row.linearTrashed === 1,
                      archivedAt: row.linearArchivedAt,
                    }),
                    outcome: row.linearOutcome,
                  },
                }),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };
          const { resolution, linearOutcome } = row;
          const reworkState = row.isRework === 1 ? row.reworkState : undefined;
          const { lastTurnId, lastTurnStatus } = workerFacts;
          const outcomeFacts = { ...workerFacts, resolution, linearOutcome, reworkState };
          return {
            task,
            outcome: taskOutcome(outcomeFacts),
            outcomeForWaiting: taskOutcomeForWaiting(outcomeFacts),
            lastTurn:
              lastTurnId === null || lastTurnStatus === null
                ? null
                : { id: lastTurnId, status: lastTurnStatus },
          };
        },
      ),
    );
  });

  const readTasks = (initiativeId: ThreadId, id?: InitiativeTaskId) =>
    Effect.map(readFacts(initiativeId, id), (facts) => facts.map(({ task }) => task));

  /** The tasks, or only task `id`, with what was proposed and approved for each. */
  const readPlanned = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    initiative: { readonly modelSelection: string },
    id?: InitiativeTaskId,
  ) {
    const facts = yield* readFacts(initiativeId, id);
    const coordinators = yield* decodeModelSelection(initiative.modelSelection);
    const stored = yield* sql<StoredPlan>`
      SELECT task_id AS "id", waits_for_json AS "waitsFor", expected_files_json AS "expectedFiles",
        ${keptWaitDetails(sql)} AS "waitDetails",
        model_selection_json AS "modelSelection", proposed_at AS "proposedAt",
        approved_at AS "approvedAt", approved_fingerprint AS "approvedFingerprint", decision,
        sent_back_at AS "sentBackAt", sent_back_note AS "sentBackNote",
        on_hold_at AS "onHoldAt",
        start_command_id AS "startCommandId", problem, retry_at AS "retryAt",
        rework_decision_id AS "reworkDecisionId", rework_pr_json AS "reworkPullRequest",
        rework_round AS "reworkRound", approved_by_run AS "approvedByRun", goal_fit AS "goalFit",
        goal_reason AS "goalReason", check_state AS "checkState", check_note AS "checkNote",
        user_decides AS "userDecides",
        (
          SELECT started.commits_left_out FROM initiative_tasks t
          JOIN initiative_worker_starts started ON started.worker_thread_id = t.worker_thread_id
          WHERE t.coordinator_thread_id = p.coordinator_thread_id AND t.task_id = p.task_id
        ) AS "commitsLeftOut"
      FROM initiative_task_plans p
      WHERE coordinator_thread_id = ${initiativeId}
        ${id === undefined ? sql`` : sql`AND task_id = ${id}`}
    `;
    const rows = new Map(
      yield* Effect.forEach(stored, ({ id: taskId, waitDetails, ...row }) =>
        Effect.all({
          waitsFor: decodeWaitsFor(row.waitsFor),
          expectedFiles: decodeExpectedFiles(row.expectedFiles),
          // Unreadable ones don't take the list with them, and only the user approves without them.
          details: Effect.orElseSucceed(decodeWaitDetails(waitDetails), () => null),
          modelSelection:
            row.modelSelection === null
              ? Effect.succeed(null)
              : decodeModelSelection(row.modelSelection),
        }).pipe(
          Effect.map(({ details, ...decoded }) => {
            const waitReasons = details?.reasons ?? [];
            const approvedWaits = details?.approvedWaits ?? null;
            const read = { ...decoded, waitReasons, approvedWaits };
            return [taskId, { ...row, ...read, ...runInfoOf(row, read) }] as const;
          }),
        ),
      ),
    );
    const compared = facts.flatMap((fact) =>
      needsFingerprint(fact, rows.get(fact.task.id)) ? [fact.task.id] : [],
    );
    const saved =
      compared.length === 0
        ? []
        : yield* sql<{ readonly id: string; readonly description: string }>`
            SELECT task_id AS "id", description FROM initiative_tasks
            WHERE coordinator_thread_id = ${initiativeId} AND task_id IN ${sql.in(compared)}
          `;
    const descriptions = new Map(saved.map(({ id: taskId, description }) => [taskId, description]));
    return facts.map(({ task, outcome, outcomeForWaiting, lastTurn }): PlannedTask => {
      const row = rows.get(task.id);
      const modelSelection = row?.modelSelection ?? coordinators;
      const description = descriptions.get(task.id);
      return {
        task,
        outcome,
        outcomeForWaiting,
        lastTurn,
        row,
        modelSelection,
        fingerprint:
          description === undefined
            ? null
            : fingerprintOfTask({ ...task, description }, row, modelSelection),
      };
    });
  });

  const readQueue = Effect.fnUntraced(function* (initiativeId: ThreadId, now: string) {
    const [row] = yield* sql<{
      readonly limit: number;
      readonly reason: string | null;
      readonly at: string | null;
    }>`
      SELECT worker_limit AS "limit", stopped_reason AS "reason", stopped_at AS "at"
      FROM initiative_queues WHERE coordinator_thread_id = ${initiativeId}
    `;
    const coordinator = yield* readControls(sql, initiativeId, now);
    const { limit, reason, at } = row ?? {
      limit: INITIATIVE_WORKER_LIMIT_DEFAULT,
      reason: null,
      at: null,
    };
    return {
      limit,
      stopped: at === null ? null : { reason: reason ?? "The queue was stopped.", at },
      ...(coordinator === undefined ? {} : { coordinator }),
    };
  });

  const readTask = Effect.fnUntraced(function* (initiativeId: ThreadId, id: InitiativeTaskId) {
    const [task] = yield* readTasks(initiativeId, id);
    return task ?? (yield* taskNotFound());
  });

  const checkWorker = Effect.fnUntraced(function* (initiativeId: ThreadId, workerId: ThreadId) {
    if (workerId === initiativeId) {
      return yield* refuse(
        "invalid",
        "The coordinator can't be a task's worker. Choose a thread it delegated to.",
      );
    }
    const [worker] = yield* readThreads([workerId]);
    if (worker === undefined || worker.deletedAt !== null) {
      return yield* refuse("invalid", "That worker thread doesn't exist or was deleted.");
    }
    const { lineage } = worker.thread;
    if (
      lineage.parentThreadId !== initiativeId ||
      lineage.relationshipToParent !== "subagent" ||
      isProviderNativeSubagentThread(worker.thread)
    ) {
      // The same for a worker of another initiative, which an agent must not learn about.
      return yield* refuse(
        "invalid",
        "Only a thread that this initiative's coordinator delegated to can be a task's worker.",
      );
    }
    return workerId;
  });

  /** Checks that no other task has the issue, and returns the one to save. */
  const checkIssue = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    id: InitiativeTaskId,
    input: InitiativeTaskIssue,
    current: InitiativeTaskIssue | null,
  ) {
    if (!isWebUrl(input.url)) {
      return yield* refuse("invalid", "Enter the issue's full web address.");
    }
    // Naming the same issue again without its permanent id keeps the known id.
    const issue =
      current?.externalId !== undefined &&
      input.externalId === undefined &&
      isSameInitiativeIssue(current, input)
        ? { ...input, externalId: current.externalId }
        : input;
    const others = yield* sql<{ readonly title: string; readonly issue: string }>`
      SELECT title, issue_json AS "issue" FROM initiative_tasks
      WHERE coordinator_thread_id = ${initiativeId} AND task_id <> ${id}
        AND issue_json IS NOT NULL
    `;
    for (const other of others) {
      if (isSameInitiativeIssue(yield* decodeIssue(other.issue), issue)) {
        return yield* refuse("invalid", `${issue.key} is already on the task "${other.title}".`);
      }
    }
    return issue;
  });

  /**
   * Saves whether the user reopened a task that its closed Linear issue would show as finished,
   * and returns whether that changed.
   */
  const saveReopened = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    id: InitiativeTaskId,
    resolution: InitiativeTaskOutcome | null,
    now: string,
  ) {
    const changed =
      resolution === null
        ? yield* sql`
            UPDATE initiative_linear_issues SET reopened_at = ${now}
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
              AND outcome IS NOT NULL AND reopened_at IS NULL
            RETURNING issue_id
          `
        : yield* sql`
            UPDATE initiative_linear_issues SET reopened_at = NULL
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
              AND reopened_at IS NOT NULL
            RETURNING issue_id
          `;
    return changed.length > 0;
  });

  /** Makes room after task `after`, or at the top for null, and returns that position. */
  const openPosition = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    after: InitiativeTaskId | null,
  ) {
    if (after === null) {
      const [first] = yield* sql<{ readonly position: number }>`
        SELECT COALESCE(MIN(position), 1) - 1 AS "position" FROM initiative_tasks
        WHERE coordinator_thread_id = ${initiativeId}
      `;
      return first!.position;
    }
    const [previous] = yield* sql<{ readonly position: number }>`
      SELECT position FROM initiative_tasks
      WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${after}
    `;
    if (previous === undefined) {
      return yield* refuse("not-found", "The task to place this one after was not found.");
    }
    yield* sql`
      UPDATE initiative_tasks SET position = position + 1
      WHERE coordinator_thread_id = ${initiativeId} AND position > ${previous.position}
    `;
    return previous.position + 1;
  });

  const list: InitiativeTaskService["Service"]["list"] = Effect.fn("InitiativeTaskService.list")(
    function* (initiativeId, options) {
      return yield* reading(
        Effect.gen(function* () {
          const initiative = yield* readInitiative(initiativeId);
          if (!options?.plans) return { tasks: yield* readTasks(initiativeId) };
          const tasks = yield* readPlanned(initiativeId, initiative);
          const now = DateTime.formatIso(yield* DateTime.now);
          const queue = yield* readQueue(initiativeId, now);
          const halted: InitiativeQueue["halted"] =
            initiative.archived === 1
              ? "archived"
              : initiative.paused === 1
                ? "paused"
                : initiative.firstQuestions === 1
                  ? "first-questions"
                  : undefined;
          const plans = planTasks({
            tasks,
            initiative: {
              archived: initiative.archived === 1,
              paused: initiative.paused === 1,
              queueStopped: queue.stopped !== null,
              hold: queue.coordinator?.hold ?? null,
              firstQuestions: initiative.firstQuestions === 1,
              linearProjectGone: initiative.linearProjectGone === 1,
            },
            bases: options.bases,
            now,
          });
          return {
            tasks: tasks.map(({ task }) => ({ ...task, plan: plans.get(task.id)! })),
            queue: { ...queue, ...(halted === undefined ? {} : { halted }) },
          };
        }),
      );
    },
  );

  const facts: InitiativeTaskService["Service"]["facts"] = Effect.fn("InitiativeTaskService.facts")(
    function* (initiativeId) {
      return yield* reading(
        Effect.gen(function* () {
          const planned = yield* readPlanned(initiativeId, yield* readInitiative(initiativeId));
          return planned.map((entry) => ({
            task: entry.task,
            outcome: entry.outcome,
            outcomeForWaiting: entry.outcomeForWaiting,
            lastTurn: entry.lastTurn,
            isQueued: approvalOf(entry) === "approved" && entry.outcome === null,
            waitsFor: entry.row?.waitsFor ?? [],
            reworkDecisionId: entry.row?.reworkDecisionId ?? null,
            reworkPullRequest: entry.row?.reworkPullRequest ?? null,
            reworkRound: entry.row?.reworkRound ?? null,
            userDecides: entry.row !== undefined && isLeftToUser(entry.row),
          }));
        }),
      );
    },
  );

  const details: InitiativeTaskService["Service"]["details"] = Effect.fn(
    "InitiativeTaskService.details",
  )(function* ({ initiativeId, id }) {
    return yield* reading(
      Effect.gen(function* () {
        yield* readInitiative(initiativeId);
        const task = yield* readTask(initiativeId, id);
        const [saved] = yield* sql<{ readonly description: string }>`
          SELECT description FROM initiative_tasks
          WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
        `;
        return { ...task, description: saved!.description };
      }),
    );
  });

  const create: InitiativeTaskService["Service"]["create"] = Effect.fn(
    "InitiativeTaskService.create",
  )(function* (input) {
    const { initiativeId, id } = input;
    return yield* changing(
      Effect.gen(function* () {
        const initiative = yield* readInitiative(initiativeId);
        const [existing] = yield* readTasks(initiativeId, id);
        if (existing !== undefined) return existing;
        yield* requireOpen(initiative);
        const title = yield* checkTitle(input.title);
        const description = yield* checkDescription(input.description ?? "");
        const [saved] = yield* sql<{ readonly count: number; readonly last: number }>`
          SELECT COUNT(*) AS "count", COALESCE(MAX(position), 0) AS "last" FROM initiative_tasks
          WHERE coordinator_thread_id = ${initiativeId}
        `;
        if (saved!.count >= INITIATIVE_TASKS_MAX) {
          return yield* refuse("invalid", "An initiative can have at most 500 tasks.");
        }
        const worker =
          input.worker === undefined ? null : yield* checkWorker(initiativeId, input.worker);
        const issue =
          input.issue === undefined
            ? null
            : yield* encodeIssue(yield* checkIssue(initiativeId, id, input.issue, null));
        const position =
          input.after === undefined
            ? saved!.last + 1
            : yield* openPosition(initiativeId, input.after);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO initiative_tasks ${sql.insert({
          coordinator_thread_id: initiativeId,
          task_id: id,
          position,
          title,
          description,
          worker_thread_id: worker,
          issue_json: issue,
          created_at: now,
          updated_at: now,
        })}`;
        return yield* readTask(initiativeId, id);
      }),
    );
  });

  const update: InitiativeTaskService["Service"]["update"] = Effect.fn(
    "InitiativeTaskService.update",
  )(function* (input, by = "agent") {
    const { initiativeId, id, worker, issue, resolution, after } = input;
    return yield* changing(
      Effect.gen(function* () {
        const initiative = yield* readInitiative(initiativeId);
        yield* requireOpen(initiative);
        const task = yield* readTask(initiativeId, id);
        const now = DateTime.formatIso(yield* DateTime.now);
        const values: Record<string, string | number | null> = {};
        if (input.title !== undefined) values.title = yield* checkTitle(input.title);
        if (input.description !== undefined) {
          values.description = yield* checkDescription(input.description);
        }
        // The worker it already has may be deleted by now, and stays.
        if (worker !== undefined && worker !== (task.worker?.threadId ?? null)) {
          values.worker_thread_id =
            worker === null ? null : yield* checkWorker(initiativeId, worker);
        }
        let changedIssue = false;
        if (issue !== undefined) {
          const next =
            issue === null ? null : yield* checkIssue(initiativeId, id, issue, task.issue);
          values.issue_json = next === null ? null : yield* encodeIssue(next);
          changedIssue = changesIssue(task.issue, next);
        }
        if (resolution !== undefined && resolution !== (task.resolution?.outcome ?? null)) {
          values.resolution = resolution;
          values.resolved_at = resolution === null ? null : now;
        }
        if (
          by === "agent" &&
          (values.worker_thread_id != null || values.resolution === "done") &&
          (yield* isRework(initiativeId, id))
        ) {
          return yield* refuse(
            "wrong-status",
            "This task is rework, which only the user approves. T3 Code starts its worker after that, and it is done once the user has kept the result.",
          );
        }
        if (after !== undefined && after !== id) {
          values.position = yield* openPosition(initiativeId, after);
        }
        const reopened =
          resolution !== undefined && (yield* saveReopened(initiativeId, id, resolution, now));
        if (Object.keys(values).length === 0 && !reopened) return task;
        const usesUpApproval = "worker_thread_id" in values || "resolution" in values || reopened;
        // Another issue would lift what the closed or missing one holds back.
        const voidsApproval = changedIssue && (by === "agent" || holdsBack(task.linear));
        const keepsApproval =
          !usesUpApproval &&
          !voidsApproval &&
          by === "user" &&
          ["title", "description", "issue_json"].some((name) => name in values) &&
          (yield* readPlanned(initiativeId, initiative, id)).some(
            (planned) => approvalOf(planned) === "approved",
          );
        yield* sql`
          UPDATE initiative_tasks SET ${sql.update({ ...values, updated_at: now })}
          WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
        `;
        if (usesUpApproval) {
          // A hold outlasts this, so that the coordinator can't end one, and keeps its note.
          const holds = yield* sql`
            SELECT 1 FROM initiative_task_plans
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
              AND on_hold_at IS NOT NULL
          `;
          yield* useUpApproval(initiativeId, id, {
            sent_back_at: null,
            ...(holds.length > 0 ? {} : { sent_back_note: null }),
            ...("worker_thread_id" in values ? baseValues(null) : {}),
          });
        }
        // An autonomous run doesn't bring back what the user dropped.
        if (by === "user" && values.resolution === "canceled") {
          yield* sql`
            UPDATE initiative_task_plans SET user_decides = 1
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
          `;
        }
        if (voidsApproval) yield* voidApproval(initiativeId, id);
        if (keepsApproval) {
          const [edited] = yield* readPlanned(initiativeId, initiative, id);
          yield* sql`
            UPDATE initiative_task_plans
            SET approved_fingerprint = ${edited!.fingerprint}, updated_at = ${now}
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
          `;
        }
        return yield* readTask(initiativeId, id);
      }),
    );
  });

  const endApprovalsHeldByLinear: InitiativeTaskService["Service"]["endApprovalsHeldByLinear"] =
    Effect.fn("InitiativeTaskService.endApprovalsHeldByLinear")(function* (initiativeId) {
      for (const { id, linear } of yield* readTasks(initiativeId)) {
        if (!holdsBack(linear)) continue;
        // Without its closed issue the task is open again. A note the user sent it back with stays.
        yield* linear?.outcome == null
          ? voidApproval(initiativeId, id)
          : useUpApproval(initiativeId, id);
      }
    }, Effect.mapError(saveFailed));

  const linkStarted: InitiativeTaskService["Service"]["linkStarted"] = Effect.fn(
    "InitiativeTaskService.linkStarted",
  )(function* ({ initiativeId, id, workerThreadId, commitsLeftOut, base }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE initiative_tasks SET worker_thread_id = ${workerThreadId}, updated_at = ${now}
      WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
    `;
    yield* useUpApproval(initiativeId, id, {
      sent_back_at: null,
      sent_back_note: null,
      ...baseValues(base),
    });
    yield* sql`INSERT INTO initiative_worker_starts ${sql.insert({
      worker_thread_id: workerThreadId,
      coordinator_thread_id: initiativeId,
      commits_left_out: commitsLeftOut,
      created_at: now,
    })}`;
  }, Effect.mapError(saveFailed));

  const noteMerged: InitiativeTaskService["Service"]["noteMerged"] = (pullRequest) =>
    Effect.suspend(() => {
      mergedPullRequests.add(pullRequestKey(pullRequest));
      return notifyChanged;
    });

  /**
   * Emits `read` now, after each saved change, and after each of the thread events `isShown`
   * accepts, leaving out repeats. With `planned`, also after what else changes that initiative's
   * plans.
   */
  const follow = <A>(
    subscribe: (afterSequence: number) => Stream.Stream<ThreadId, EventSink.EventSinkV2Error>,
    isShown: (threadId: ThreadId) => boolean,
    read: Effect.Effect<A, InitiativeTaskError>,
    planned: ThreadId | null,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Both start before the first read, so a change between the two is not lost.
        const saved = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        const halts = planned === null ? Stream.empty : yield* store.subscribeChanges;
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.mapError(readFailed));
        const threads = subscribe(afterSequence).pipe(Stream.mapError(readFailed));
        const models =
          planned === null
            ? Stream.empty
            : Stream.mergeAll(
                MODEL_CHANGES.map((eventType) =>
                  eventSink.stream({ threadId: planned, afterSequence, eventType }),
                ),
                { concurrency: "unbounded" },
              ).pipe(
                Stream.map(() => undefined),
                Stream.mapError(readFailed),
              );
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.merge(Stream.merge(saved, halts), Stream.merge(threads, models)).pipe(
            // Asked here and not in a filter before it, which could run ahead of the read that
            // first shows a newly linked worker.
            Stream.mapEffect((threadId) =>
              threadId === undefined || isShown(threadId) ? read : Effect.succeed(null),
            ),
            Stream.filter((result) => result !== null),
          ),
        ).pipe(Stream.changes);
      }),
    );

  const subscribeList: InitiativeTaskService["Service"]["subscribeList"] = (
    initiativeId,
    options,
  ) =>
    Stream.suspend(() => {
      let shown = new Set<ThreadId>();
      return follow(
        (afterSequence) =>
          Stream.mergeAll(
            THREAD_CHANGES.map((eventType) => eventSink.stream({ afterSequence, eventType })),
            { concurrency: "unbounded" },
          ).pipe(
            Stream.filter(({ event }) => changesList(event)),
            Stream.map(({ event }) => event.threadId),
          ),
        (threadId) => threadId === initiativeId || shown.has(threadId),
        Effect.tap(list(initiativeId, options), ({ tasks }) =>
          Effect.sync(() => {
            shown = new Set(tasks.flatMap(({ worker }) => worker?.threadId ?? []));
          }),
        ),
        options?.plans ? initiativeId : null,
      );
    });

  const subscribeDetails: InitiativeTaskService["Service"]["subscribeDetails"] = (input, options) =>
    Stream.suspend(() => {
      const { initiativeId, id } = input;
      let workerId: ThreadId | undefined;
      return follow(
        (afterSequence) =>
          eventSink
            .stream({ afterSequence, eventType: "thread.deleted" })
            .pipe(Stream.map(({ event }) => event.threadId)),
        (threadId) => threadId === initiativeId || threadId === workerId,
        reading(
          Effect.gen(function* () {
            const { worker, description, updatedAt } = yield* details(input);
            workerId = worker?.threadId;
            if (!options?.plans) return { id, description, updatedAt };
            const initiative = yield* readInitiative(initiativeId);
            const [planned] = yield* readPlanned(initiativeId, initiative, id);
            return { id, description, updatedAt, fingerprint: shownFingerprint(planned!) };
          }),
        ),
        options?.plans ? initiativeId : null,
      );
    });

  return InitiativeTaskService.of({
    subscribeList,
    subscribeDetails,
    list,
    facts,
    details,
    create,
    update,
    transact,
    endApprovalsHeldByLinear,
    linkStarted,
    noteMerged,
    changes: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
  });
});

export const layer = Layer.effect(InitiativeTaskService, make);
