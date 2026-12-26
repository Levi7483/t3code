import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  type InitiativeTaskCreateInput,
  type InitiativeTaskDetails,
  type InitiativeTaskDetailsInput,
  InitiativeTaskError,
  InitiativeTaskId,
  InitiativeTaskIssue,
  type InitiativeTaskLinearMark,
  type InitiativeTaskListResult,
  type InitiativeTaskOutcome,
  type InitiativeTaskPullRequest,
  type InitiativeTaskUpdateInput,
  type InitiativeTaskWorker,
  INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
  INITIATIVE_TASK_TITLE_MAX_CHARS,
  INITIATIVE_TASKS_MAX,
} from "@t3tools/contracts/initiativeTask";
import {
  isProviderNativeSubagentThread,
  OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
import { shellRunSql } from "../orchestration-v2/ProjectionStore.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { INITIATIVE_HALT_MESSAGES } from "./InitiativeStore.ts";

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

export class InitiativeTaskService extends Context.Service<
  InitiativeTaskService,
  {
    readonly subscribeList: (
      initiativeId: ThreadId,
    ) => Stream.Stream<InitiativeTaskListResult, InitiativeTaskError>;
    readonly subscribeDetails: (
      input: InitiativeTaskDetailsInput,
    ) => Stream.Stream<InitiativeTaskDetails, InitiativeTaskError>;
    readonly list: (
      initiativeId: ThreadId,
    ) => Effect.Effect<InitiativeTaskListResult, InitiativeTaskError>;
    readonly details: (
      input: InitiativeTaskDetailsInput,
    ) => Effect.Effect<InitiativeTask & { readonly description: string }, InitiativeTaskError>;
    /** Returns the task as it is now when the id is already used in this initiative. */
    readonly create: (
      input: InitiativeTaskCreateInput,
    ) => Effect.Effect<InitiativeTask, InitiativeTaskError>;
    readonly update: (
      input: InitiativeTaskUpdateInput,
    ) => Effect.Effect<InitiativeTask, InitiativeTaskError>;
    /**
     * Saves a change that others make to tasks, or to what is shown with them: all or nothing,
     * also when the caller leaves halfway. Every subscriber then reads again.
     */
    readonly transact: <A, E>(
      change: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | SqlError.SqlError>;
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
}

/** Whether the last read found the issue in the linked project. */
export type LinearPresence = "in-project" | "moved" | "not-visible";

interface LastTurn {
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
});
const decodeWorkerThread = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerThread));

const IssueJson = Schema.fromJsonString(InitiativeTaskIssue);
const decodeIssue = Schema.decodeUnknownEffect(IssueJson);
const encodeIssue = Schema.encodeEffect(IssueJson);

const isInitiativeTaskError = Schema.is(InitiativeTaskError);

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

/** Without the title that Linear puts after `/<workspace>/issue/<KEY>`, which can change. */
const issueAddress = ({ tracker, url }: InitiativeTaskIssue) => {
  const { host, pathname } = new URL(url);
  const address = `${host}${pathname.replace(/\/+$/, "")}`.toLowerCase();
  return tracker === "linear"
    ? address.replace(/^([^/]+\/[^/]+\/issue\/[^/]+)\/.*$/, "$1")
    : address;
};

export const isSameIssue = (left: InitiativeTaskIssue, right: InitiativeTaskIssue) =>
  left.tracker === right.tracker &&
  ((left.externalId !== undefined && left.externalId === right.externalId) ||
    (left.key.toLowerCase() === right.key.toLowerCase() &&
      issueAddress(left) === issueAddress(right)));

export const linearMark = (issue: {
  readonly presence: LinearPresence;
  readonly trashed: boolean;
  readonly archivedAt: string | null;
}): InitiativeTaskLinearMark | null => {
  if (issue.presence !== "in-project") return issue.presence;
  if (issue.trashed) return "deleted";
  return issue.archivedAt === null ? null : "archived";
};

const workerPullRequests = (
  thread: typeof WorkerThread.Type,
): ReadonlyArray<InitiativeTaskPullRequest> => {
  const links = threadPullRequestsOf(thread);
  const shown = visibleThreadPullRequests(links).map(({ repository, number, url, snapshot }) => ({
    projectId: thread.projectId,
    repository,
    number,
    url,
    state: snapshot?.state ?? null,
  }));
  const branch = thread.branchPullRequest;
  if (branch == null) return shown;
  // Compared with hidden links too, so a pull request the user unlinked stays out.
  const key = legacyThreadPullRequestKey(branch);
  return links.some((link) => threadPullRequestKeysEqual(link, key))
    ? shown
    : [...shown, { ...branch, state: null }];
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

/** Its last turn was cut short, or it has not run one. */
const isUnfinished = ({ lastTurnStatus, stopEnded }: LastTurn) => {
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
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  /** One view of the database for all of a read's statements. */
  const reading = <A, E>(read: Effect.Effect<A, E>) =>
    sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));

  // SQLite has one writer, so what the change checks cannot change before it is saved.
  const transact: InitiativeTaskService["Service"]["transact"] = (change) =>
    sql.withTransaction(change).pipe(Effect.tap(notifyChanged), Effect.uninterruptible);

  const changing = <A, E>(change: Effect.Effect<A, E>) =>
    transact(change).pipe(Effect.mapError(saveFailed));

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly archived: number }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return row ?? (yield* refuse("not-found", "Initiative not found."));
  });

  const requireOpen = (initiative: { readonly archived: number }) =>
    initiative.archived
      ? Effect.fail(refuse("wrong-status", INITIATIVE_HALT_MESSAGES.archived))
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
        last_turn.status AS "lastTurnStatus",
        -- The stop can be recorded on another run. A later one finds less to end, so 'waiting'
        -- wins, which max() picks over 'leftover'.
        (
          SELECT max(json_extract(stop_request.payload_json, '$.afterTurn.ended'))
          FROM orchestration_v2_projection_turn_items stop_request
            INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
          WHERE stop_request.thread_id = t.thread_id
            AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
            AND json_extract(stop_request.payload_json, '$.afterTurn.runId') = last_turn.run_id
        ) AS "stopEnded"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_runs last_turn ON last_turn.run_id = ${lastTurnRunId(sql.literal("t.thread_id"))}
      WHERE t.thread_id IN ${sql.in(ids)}
    `;
    return yield* Effect.forEach(rows, ({ payload, ...row }) =>
      Effect.map(decodeWorkerThread(payload), (thread) => ({ ...row, thread })),
    );
  });

  /** The initiative's tasks in order, or only task `id`. */
  const readTasks = Effect.fnUntraced(function* (initiativeId: ThreadId, id?: InitiativeTaskId) {
    const rows = yield* sql<StoredTask>`
      SELECT t.task_id AS "id", t.title, t.worker_thread_id AS "workerId", t.issue_json AS "issue",
        t.resolution, t.resolved_at AS "resolvedAt", t.created_at AS "createdAt",
        t.updated_at AS "updatedAt",
        l.presence AS "linearPresence",
        json_extract(l.issue_json, '$.state.name') AS "linearStateName",
        json_extract(l.issue_json, '$.state.type') AS "linearStateType",
        json_extract(l.issue_json, '$.trashed') AS "linearTrashed",
        json_extract(l.issue_json, '$.archivedAt') AS "linearArchivedAt",
        CASE WHEN l.reopened_at IS NULL THEN l.outcome END AS "linearOutcome"
      FROM initiative_tasks t
      LEFT JOIN initiative_linear_issues l ON ${isLinearIssueOf(sql)}
      WHERE t.coordinator_thread_id = ${initiativeId}
        ${id === undefined ? sql`` : sql`AND t.task_id = ${id}`}
      ORDER BY t.position, t.created_at, t.task_id
    `;
    const workerIds = new Set(rows.flatMap(({ workerId }) => workerId ?? []));
    const workers = new Map(
      (yield* readThreads([...workerIds])).map(
        ({ id, archivedAt, deletedAt, thread, ...lastTurn }): [string, InitiativeTaskWorker] => [
          id,
          {
            threadId: ThreadId.make(id),
            gone: deletedAt !== null ? "deleted" : archivedAt !== null ? "archived" : null,
            resolved: thread.settledOverride === "settled",
            unfinished: isUnfinished(lastTurn),
            pullRequests: workerPullRequests(thread),
          },
        ],
      ),
    );
    const workerOf = (threadId: string): InitiativeTaskWorker =>
      workers.get(threadId) ?? {
        threadId: ThreadId.make(threadId),
        gone: "deleted",
        resolved: false,
        unfinished: true,
        pullRequests: [],
      };
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(
        row.issue === null ? Effect.succeed(null) : decodeIssue(row.issue),
        (issue): InitiativeTask => ({
          id: InitiativeTaskId.make(row.id),
          title: row.title,
          worker: row.workerId === null ? null : workerOf(row.workerId),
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
        }),
      ),
    );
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

  /** Checks that no other task has the issue, and returns what to save. */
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
      isSameIssue(current, input)
        ? { ...input, externalId: current.externalId }
        : input;
    const others = yield* sql<{ readonly title: string; readonly issue: string }>`
      SELECT title, issue_json AS "issue" FROM initiative_tasks
      WHERE coordinator_thread_id = ${initiativeId} AND task_id <> ${id}
        AND issue_json IS NOT NULL
    `;
    for (const other of others) {
      if (isSameIssue(yield* decodeIssue(other.issue), issue)) {
        return yield* refuse("invalid", `${issue.key} is already on the task "${other.title}".`);
      }
    }
    return yield* encodeIssue(issue);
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
    function* (initiativeId) {
      return yield* reading(
        Effect.gen(function* () {
          yield* readInitiative(initiativeId);
          return { tasks: yield* readTasks(initiativeId) };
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
          input.issue === undefined ? null : yield* checkIssue(initiativeId, id, input.issue, null);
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
  )(function* (input) {
    const { initiativeId, id, worker, issue, resolution, after } = input;
    return yield* changing(
      Effect.gen(function* () {
        yield* requireOpen(yield* readInitiative(initiativeId));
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
        if (issue !== undefined) {
          values.issue_json =
            issue === null ? null : yield* checkIssue(initiativeId, id, issue, task.issue);
        }
        if (resolution !== undefined && resolution !== (task.resolution?.outcome ?? null)) {
          values.resolution = resolution;
          values.resolved_at = resolution === null ? null : now;
        }
        if (after !== undefined && after !== id) {
          values.position = yield* openPosition(initiativeId, after);
        }
        const reopened =
          resolution !== undefined && (yield* saveReopened(initiativeId, id, resolution, now));
        if (Object.keys(values).length === 0 && !reopened) return task;
        yield* sql`
          UPDATE initiative_tasks SET ${sql.update({ ...values, updated_at: now })}
          WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
        `;
        return yield* readTask(initiativeId, id);
      }),
    );
  });

  /**
   * Emits `read` now, after each saved change, and after each of the thread events `isShown`
   * accepts, leaving out repeats.
   */
  const follow = <A>(
    subscribe: (afterSequence: number) => Stream.Stream<ThreadId, EventSink.EventSinkV2Error>,
    isShown: (threadId: ThreadId) => boolean,
    read: Effect.Effect<A, InitiativeTaskError>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Both start before the first read, so a change between the two is not lost.
        const saved = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.mapError(readFailed));
        const threads = subscribe(afterSequence).pipe(Stream.mapError(readFailed));
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.merge(saved, threads).pipe(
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

  const subscribeList: InitiativeTaskService["Service"]["subscribeList"] = (initiativeId) =>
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
        Effect.tap(list(initiativeId), ({ tasks }) =>
          Effect.sync(() => {
            shown = new Set(tasks.flatMap(({ worker }) => worker?.threadId ?? []));
          }),
        ),
      );
    });

  const subscribeDetails: InitiativeTaskService["Service"]["subscribeDetails"] = (input) =>
    follow(
      (afterSequence) =>
        eventSink
          .stream({ threadId: input.initiativeId, afterSequence, eventType: "thread.deleted" })
          .pipe(Stream.map(({ event }) => event.threadId)),
      () => true,
      Effect.map(details(input), ({ id, description, updatedAt }) => ({
        id,
        description,
        updatedAt,
      })),
    );

  return InitiativeTaskService.of({
    subscribeList,
    subscribeDetails,
    list,
    details,
    create,
    update,
    transact,
    changes: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
  });
});

export const layer = Layer.effect(InitiativeTaskService, make);
