/**
 * An initiative's linked Linear project: its issues are the initiative's tasks and follow Linear.
 * Nothing here writes to Linear. `linearIssueTasks` says what a read of the project changes.
 */
import { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeLinearError,
  type InitiativeLinearFailureKind,
  type InitiativeLinearLinkInput,
  type InitiativeLinearLinkResult,
  type InitiativeLinearListProjectsInput,
  type InitiativeLinearListProjectsResult,
  type InitiativeLinearProject,
  type InitiativeLinearRefreshInput,
  type InitiativeLinearSetAgentWritesInput,
  type InitiativeLinearStatus,
  type InitiativeLinearUnlinkInput,
  type InitiativeLinearUnlinkResult,
  type InitiativeLinearUseTextInput,
} from "@t3tools/contracts/initiativeLinear";
import {
  InitiativeTaskId,
  InitiativeTaskIssue,
  type InitiativeTaskOutcome,
  INITIATIVE_TASKS_MAX,
} from "@t3tools/contracts/initiativeTask";
import {
  LinearKeyUnreadableError,
  LinearNotConnectedError,
  type LinearReadError,
} from "@t3tools/issue-tracker-linear/server/LinearProjectErrors";
import * as LinearProjectReader from "@t3tools/issue-tracker-linear/server/LinearProjectReader";
import { LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  IssueTrackerAccount,
  IssueTrackerHost,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import { INITIATIVE_HALT_MESSAGES } from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import {
  LINEAR_TASK_ID_PREFIX,
  type LinearIssueRow,
  reconcileLinearIssues,
} from "./linearIssueTasks.ts";
import * as RepositoryOrigin from "./RepositoryOrigin.ts";

/** How many tasks the tab lists whose text is the same but whose issue needs a look. */
const OTHER_FLAGGED_SENT = 50;
/** How long to leave Linear alone when its rate limit doesn't say. */
const RATE_LIMIT_WAIT = { minutes: 10 };
const REFRESH_EVERY = { minutes: 10 };

export class InitiativeLinearService extends Context.Service<
  InitiativeLinearService,
  {
    readonly status: (input: {
      readonly initiativeId: ThreadId;
    }) => Stream.Stream<InitiativeLinearStatus, InitiativeLinearError>;
    readonly setAgentWrites: (
      input: InitiativeLinearSetAgentWritesInput,
    ) => Effect.Effect<void, InitiativeLinearError>;
    readonly listProjects: (
      input: InitiativeLinearListProjectsInput,
    ) => Effect.Effect<InitiativeLinearListProjectsResult, InitiativeLinearError>;
    /** Saves the link and every open issue, or nothing. Repeating it changes nothing. */
    readonly link: (
      input: InitiativeLinearLinkInput,
    ) => Effect.Effect<InitiativeLinearLinkResult, InitiativeLinearError>;
    /** Removes the copies nobody touched. */
    readonly unlink: (
      input: InitiativeLinearUnlinkInput,
    ) => Effect.Effect<InitiativeLinearUnlinkResult, InitiativeLinearError>;
    /** Ends with the refresh. Why Linear could not be read is in the status, not an error here. */
    readonly refresh: (
      input: InitiativeLinearRefreshInput,
    ) => Effect.Effect<void, InitiativeLinearError>;
    /** Makes a task follow Linear's text again. */
    readonly useText: (
      input: InitiativeLinearUseTextInput,
    ) => Effect.Effect<void, InitiativeLinearError>;
    /**
     * Fails with reason `linear` when the account is no longer saved or has to wait. For what asks
     * Linear on its own, such as a post, which counts even when the key changes meanwhile.
     */
    readonly mayAsk: (accountId: string | null) => Effect.Effect<void, InitiativeLinearError>;
    /** Keeps every other call off the account until then. */
    readonly noteWait: (accountId: string | null, retryAt: string) => Effect.Effect<void>;
    /** Refreshes every linked project from time to time, for as long as the scope is open. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/initiatives/InitiativeLinearService") {}

interface Link {
  readonly linkId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly accountId: string | null;
  readonly lastReadAt: string;
  readonly failedAt: string | null;
  readonly retryAt: string | null;
  readonly notAdded: number;
}

/** What stopped a read of Linear, before or after it was asked. */
interface ReadFailure {
  readonly _tag: "ReadFailure";
  readonly kind: InitiativeLinearFailureKind;
  readonly message: string;
  readonly retryAt: string | null;
}

const IssueJson = Schema.fromJsonString(InitiativeTaskIssue);
const decodeIssue = Schema.decodeUnknownEffect(IssueJson);
const encodeIssue = Schema.encodeEffect(IssueJson);
const decodeSavedLinearIssue = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      identifier: Schema.String,
      title: Schema.String,
      url: Schema.String,
      createdAt: Schema.String,
      updatedAt: Schema.String,
      state: Schema.Struct({ name: Schema.String, type: Schema.String }),
      canceledAt: Schema.NullOr(Schema.String),
      archivedAt: Schema.NullOr(Schema.String),
      trashed: Schema.Boolean,
      parentId: Schema.NullOr(Schema.String),
    }),
  ),
);

const isInitiativeLinearError = Schema.is(InitiativeLinearError);

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeLinearError(error)
    ? error
    : new InitiativeLinearError({ reason: "failed", message, cause: error });
const readFailed = failed("T3 Code couldn't read this initiative. Try again.");

const refuse = (reason: InitiativeLinearError["reason"], message: string) =>
  new InitiativeLinearError({ reason, message });

const linkChanged = () =>
  refuse("link-changed", "The linked project changed. Check it and try again.");

const linearFailed = ({ kind, message, retryAt }: ReadFailure) =>
  new InitiativeLinearError({
    reason: "linear",
    kind,
    message,
    ...(retryAt === null ? {} : { retryAt }),
  });

const kindOf = (error: LinearReadError): InitiativeLinearFailureKind => {
  switch (error._tag) {
    case "LinearNotConnectedError":
      return "not-connected";
    case "LinearKeyUnreadableError":
      return "key-unreadable";
    case "LinearKeyRejectedError":
      return "key-rejected";
    case "LinearAccessDeniedError":
      return "no-access";
    case "LinearNotFoundError":
      return "not-found";
    case "LinearRateLimitedError":
      return "rate-limited";
    case "LinearUnavailableError":
      return "unavailable";
    case "LinearRequestRefusedError":
    case "LinearUnexpectedAnswerError":
    case "LinearWriteNotAllowedError":
      return "unexpected";
  }
};

const toReadFailure = Effect.fnUntraced(function* (error: LinearReadError) {
  const kind = kindOf(error);
  const retryAt =
    "retryAt" in error && error.retryAt !== undefined
      ? DateTime.make(error.retryAt)
      : Option.none();
  const waitsUntil = Option.isSome(retryAt)
    ? retryAt.value
    : kind === "rate-limited"
      ? DateTime.add(yield* DateTime.now, RATE_LIMIT_WAIT)
      : null;
  return {
    _tag: "ReadFailure",
    kind,
    message: error.message,
    // The tab shows whole minutes, and has to show the time that counts.
    retryAt:
      waitsUntil === null
        ? null
        : DateTime.formatIso(
            DateTime.makeUnsafe(Math.ceil(DateTime.toEpochMillis(waitsUntil) / 60_000) * 60_000),
          ),
  } satisfies ReadFailure;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const reader = yield* LinearProjectReader.LinearProjectReader;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const host = yield* IssueTrackerHost;
  const accounts = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const origins = yield* RepositoryOrigin.RepositoryOrigin;
  const eventSink = yield* EventSink.EventSinkV2;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  /** The refreshes that run now, by link. */
  const running = new Map<string, Deferred.Deferred<void, InitiativeLinearError>>();
  const runningChanges = yield* PubSub.sliding<void>(1);
  /** When each account may be asked again. A saved time goes with its link; this one stays. */
  const waits = new Map<string | null, string>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const rememberWait = (accountId: string | null, retryAt: string | null) => {
    if (retryAt !== null && retryAt > (waits.get(accountId) ?? "")) waits.set(accountId, retryAt);
  };

  const joined = InitiativeTaskService.isLinearIssueOf(sql);
  /**
   * A copy of an issue (`l`) that nobody touched in T3 (`t`), which unlinking removes. Linking
   * again has to bring it back, so it stays once Linear no longer has the issue, or the project
   * until it is read again. It also stays while it is proposed or approved, or another task waits
   * for it.
   */
  const isUntouchedCopy = (initiativeId: ThreadId) => sql`(
    t.task_id = ${LINEAR_TASK_ID_PREFIX} || l.issue_id
      AND t.worker_thread_id IS NULL AND t.resolution IS NULL AND l.reopened_at IS NULL
      AND l.follows_title = 1 AND t.title = l.linear_title
      AND l.follows_description = 1 AND t.description = l.linear_description
      AND l.presence = 'in-project' AND NOT json_extract(l.issue_json, '$.trashed')
      AND NOT EXISTS (
        SELECT 1 FROM initiative_linear link
        WHERE link.coordinator_thread_id = l.coordinator_thread_id
          AND link.project_gone_at IS NOT NULL
      )
      AND t.task_id NOT IN (
        SELECT task_id FROM initiative_task_plans
        WHERE coordinator_thread_id = ${initiativeId}
          AND (proposed_at IS NOT NULL OR approved_at IS NOT NULL OR on_hold_at IS NOT NULL)
        UNION ALL
        SELECT waits_for.value
        FROM initiative_task_plans plan, json_each(plan.waits_for_json) waits_for
        WHERE plan.coordinator_thread_id = ${initiativeId}
      )
  )`;

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{
      readonly projectId: ProjectId;
      readonly archived: number;
      readonly agentWrites: number;
    }>`
      SELECT t.project_id AS "projectId",
        i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived",
        COALESCE(l.agent_writes, 0) AS "agentWrites"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      LEFT JOIN initiative_linear l ON l.coordinator_thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return row ?? (yield* refuse("not-found", "Initiative not found."));
  });

  const requireOpen = Effect.fnUntraced(function* (id: ThreadId) {
    const initiative = yield* readInitiative(id);
    if (initiative.archived === 1) {
      return yield* refuse("archived", INITIATIVE_HALT_MESSAGES.archived);
    }
    return initiative;
  });

  const readLink = Effect.fnUntraced(function* (id: ThreadId) {
    const [link] = yield* sql<Link>`
      SELECT link_id AS "linkId", project_id AS "projectId", project_name AS "projectName",
        account_id AS "accountId", last_read_at AS "lastReadAt",
        failed_at AS "failedAt", retry_at AS "retryAt", not_added AS "notAdded"
      FROM initiative_linear
      WHERE coordinator_thread_id = ${id} AND link_id IS NOT NULL
    `;
    if (link !== undefined) rememberWait(link.accountId, link.retryAt);
    return link;
  });

  const readIssueRows = (id: ThreadId) => sql<LinearIssueRow>`
    SELECT issue_id, issue_json, presence, outcome, task_id, linear_title, linear_description,
      follows_title, follows_description, reopened_at
    FROM initiative_linear_issues WHERE coordinator_thread_id = ${id}
  `;

  /** Null for a folder without an `origin`. Fails when Git can't tell. */
  const askRepoKey = Effect.fnUntraced(function* (t3ProjectId: ProjectId) {
    const project = yield* projects.get(t3ProjectId);
    if (Option.isNone(project)) return yield* Effect.fail("The initiative's project is missing.");
    return yield* origins.keyOf(project.value.workspaceRoot);
  });

  const linksWhere = (condition: Statement.Fragment) => sql`
    FROM initiative_linear l
    JOIN initiatives i ON i.coordinator_thread_id = l.coordinator_thread_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = l.coordinator_thread_id
    WHERE l.link_id IS NOT NULL AND t.deleted_at IS NULL AND ${condition}
  `;
  /** The links of a kind, each with the T3 project its initiative is in now. */
  const readLinks = (condition: Statement.Fragment) =>
    sql<{ readonly linkId: string; readonly t3ProjectId: ProjectId }>`
      SELECT l.link_id AS "linkId", t.project_id AS "t3ProjectId" ${linksWhere(condition)}
    `;
  /** The link a refresh is for, while its initiative is open. */
  const isFollowed = (linkId: string) =>
    sql`l.link_id = ${linkId} AND i.archive_started_at IS NULL AND t.archived_at IS NULL`;

  /**
   * Held from asking Git for a link's repository until that is saved, so an older answer never
   * replaces a newer one. Take it before a transaction, and never while Linear is read.
   */
  const repoKeyLock = yield* Semaphore.make(1);

  /**
   * Saves which repositories these links are in now, and returns the links it read. The saved one
   * stays when Git can't tell, or when the initiative went to another T3 project meanwhile.
   */
  const updateRepoKeys = Effect.fnUntraced(function* (condition: Statement.Fragment) {
    const links = yield* readLinks(condition);
    yield* Effect.forEach(
      links,
      Effect.fnUntraced(function* ({ linkId, t3ProjectId }) {
        const repoKey = yield* askRepoKey(t3ProjectId).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not check the repository of a linked initiative", {
              linkId,
              cause,
            }),
          ),
          Effect.option,
        );
        if (Option.isNone(repoKey)) return;
        yield* sql`
          UPDATE initiative_linear SET repo_key = ${repoKey.value}
          WHERE link_id = ${linkId} AND EXISTS (
            SELECT 1 ${linksWhere(condition)}
              AND l.link_id = ${linkId} AND t.project_id = ${t3ProjectId}
          )
        `;
      }),
      { concurrency: "unbounded", discard: true },
    );
    return links;
  });

  /** One repository follows one project, in archived initiatives too. */
  const checkRepository = Effect.fnUntraced(function* (input: {
    readonly initiativeId: ThreadId;
    readonly t3ProjectId: ProjectId;
    readonly repoKey: string | null;
    readonly projectId: string;
  }) {
    const [other] = yield* sql<{
      readonly projectName: string;
      readonly initiative: string;
      readonly archived: number;
    }>`
      SELECT l.project_name AS "projectName", t.title AS "initiative",
        i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
      FROM initiative_linear l
      JOIN initiatives i ON i.coordinator_thread_id = l.coordinator_thread_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id = l.coordinator_thread_id
      WHERE l.link_id IS NOT NULL AND l.project_id <> ${input.projectId}
        AND l.coordinator_thread_id <> ${input.initiativeId} AND t.deleted_at IS NULL
        AND (t.project_id = ${input.t3ProjectId} OR l.repo_key = ${input.repoKey})
      ORDER BY l.created_at, l.coordinator_thread_id
      LIMIT 1
    `;
    if (other !== undefined) {
      return yield* refuse(
        "repo-linked",
        `This repository is already linked to ${other.projectName} by the ${
          other.archived === 1
            ? `archived initiative ${other.initiative}. Unarchive it and unlink`
            : `initiative ${other.initiative}. Unlink`
        } it there first, or link this initiative to ${other.projectName} too.`,
      );
    }
  });

  /** When this account may be asked again, if that is later than now. */
  const readWait = Effect.fnUntraced(function* (accountId: string | null) {
    const [wait] = yield* sql<{ readonly retryAt: string | null }>`
      SELECT MAX(retry_at) AS "retryAt" FROM initiative_linear
      WHERE link_id IS NOT NULL AND account_id IS ${accountId} AND retry_at > ${yield* nowIso}
    `;
    rememberWait(accountId, wait?.retryAt ?? null);
    const retryAt = waits.get(accountId);
    return retryAt !== undefined && retryAt > (yield* nowIso) ? retryAt : null;
  });

  const savedKey = host.credentials.get(LINEAR_KIND).pipe(
    Effect.map((credential) => Option.getOrUndefined(credential)?.token),
    Effect.mapError((cause) => new LinearKeyUnreadableError({ operation: "readKey", cause })),
  );

  const requireAskable = Effect.fnUntraced(function* (accountId: string | null) {
    const refused = (failure: Omit<ReadFailure, "_tag">): ReadFailure => ({
      _tag: "ReadFailure",
      ...failure,
    });
    if (accountId !== null) {
      const saved = yield* accounts.listAccounts;
      if (
        !saved.some((account) => account.tracker === LINEAR_KIND && account.accountId === accountId)
      ) {
        return yield* Effect.fail(
          refused({
            kind: "account-missing",
            message: "The Linear account is no longer saved. Choose another account.",
            retryAt: null,
          }),
        );
      }
    }
    const retryAt = yield* readWait(accountId);
    if (retryAt !== null) {
      return yield* Effect.fail(
        refused({ kind: "rate-limited", message: "Linear's rate limit was reached.", retryAt }),
      );
    }
  });

  /**
   * Reads Linear as one saved account, unless the account is gone or has to wait. What was read
   * with a key that was removed or replaced meanwhile doesn't count.
   */
  const asAccount = Effect.fnUntraced(function* <A>(
    accountId: string | null,
    read: Effect.Effect<A, LinearReadError>,
  ) {
    yield* requireAskable(accountId);
    return yield* Effect.gen(function* () {
      const key = yield* savedKey;
      const answer = yield* read;
      if ((yield* savedKey) !== key) {
        return yield* new LinearNotConnectedError({ operation: "checkKey" });
      }
      return answer;
    }).pipe(
      Effect.provideService(
        IssueTrackerAccount,
        accountId === null ? null : IssueTrackerAccountId.make(accountId),
      ),
      Effect.catch((error) => Effect.flatMap(toReadFailure(error), Effect.fail)),
      Effect.tapError(({ retryAt: until }) => Effect.sync(() => rememberWait(accountId, until))),
    );
  });

  /** Reads the project and compares it with what is saved of it. */
  const readProjectIssues = Effect.fnUntraced(function* (
    projectId: string,
    rows: ReadonlyArray<LinearIssueRow>,
  ) {
    const previous = yield* Effect.forEach(
      rows.filter(({ presence }) => presence !== "unlinked"),
      (row) =>
        Effect.map(decodeSavedLinearIssue(row.issue_json), (issue) => ({
          ...issue,
          description: row.linear_description,
        })),
    );
    return reader.refreshIssues({ projectId, previous });
  });

  /** Saves what a complete read changes. Call it inside the transaction that checked the link. */
  const applyRead = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    read: LinearProjectReader.LinearProjectRefresh,
  ) {
    const now = yield* nowIso;
    const savedTasks = yield* sql<{
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly issue: string | null;
      readonly position: number;
    }>`
      SELECT task_id AS "id", title, description, issue_json AS "issue", position
      FROM initiative_tasks WHERE coordinator_thread_id = ${initiativeId}
    `;
    const { changedRows, removedRows, changedTasks, newTasks, notAdded } = reconcileLinearIssues({
      read,
      rows: yield* readIssueRows(initiativeId),
      tasks: yield* Effect.forEach(savedTasks, ({ issue, ...task }) =>
        Effect.map(issue === null ? Effect.succeed(null) : decodeIssue(issue), (decoded) => ({
          ...task,
          issue: decoded,
        })),
      ),
      room: INITIATIVE_TASKS_MAX - savedTasks.length,
    });
    for (const { id, issue, ...text } of changedTasks) {
      const values = {
        ...text,
        ...(issue ? { issue_json: yield* encodeIssue(issue) } : {}),
        updated_at: now,
      };
      yield* sql`
        UPDATE initiative_tasks SET ${sql.update(values)}
        WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
      `;
    }
    let position = savedTasks.reduce((last, task) => Math.max(last, task.position), 0);
    for (const task of newTasks) {
      yield* sql`INSERT INTO initiative_tasks ${sql.insert({
        coordinator_thread_id: initiativeId,
        task_id: task.id,
        position: (position += 1),
        title: task.title,
        description: task.description,
        issue_json: yield* encodeIssue(task.issue),
        created_at: now,
        updated_at: now,
      })}`;
    }
    for (const row of changedRows) {
      yield* sql`INSERT OR REPLACE INTO initiative_linear_issues ${sql.insert({
        coordinator_thread_id: initiativeId,
        ...row,
      })}`;
    }
    for (const issueId of removedRows) {
      yield* sql`
        DELETE FROM initiative_linear_issues
        WHERE coordinator_thread_id = ${initiativeId} AND issue_id = ${issueId}
      `;
    }
    return { added: newTasks.length, notAdded };
  });

  const readProject = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [link] = yield* sql<
      Link & { readonly projectUrl: string; readonly failureKind: string | null }
    >`
      SELECT link_id AS "linkId", project_id AS "projectId", project_name AS "projectName",
        project_url AS "projectUrl", account_id AS "accountId", last_read_at AS "lastReadAt",
        retry_at AS "retryAt", failure_kind AS "failureKind", not_added AS "notAdded"
      FROM initiative_linear
      WHERE coordinator_thread_id = ${initiativeId} AND link_id IS NOT NULL
    `;
    if (link === undefined) return null;
    // Compared here, because the descriptions together can be megabytes.
    const rows = yield* sql<{
      readonly id: string;
      readonly title: string;
      readonly key: string;
      readonly presence: InitiativeTaskService.LinearPresence;
      readonly trashed: number;
      readonly archivedAt: string | null;
      readonly outcome: InitiativeTaskOutcome | null;
      readonly differs: number;
      readonly updatedAt: string;
      readonly removes: number;
      readonly decided: number;
    }>`
      SELECT t.task_id AS "id", t.title, t.updated_at AS "updatedAt", json_extract(t.issue_json, '$.key') AS "key",
        l.presence, json_extract(l.issue_json, '$.trashed') AS "trashed",
        json_extract(l.issue_json, '$.archivedAt') AS "archivedAt",
        CASE WHEN l.reopened_at IS NULL THEN l.outcome END AS "outcome",
        t.title <> l.linear_title OR t.description <> l.linear_description AS "differs",
        ${isUntouchedCopy(initiativeId)} AS "removes",
        t.worker_thread_id IS NOT NULL OR t.resolution IS NOT NULL AS "decided"
      FROM initiative_tasks t JOIN initiative_linear_issues l ON ${joined}
      WHERE t.coordinator_thread_id = ${initiativeId}
      ORDER BY t.position, t.created_at, t.task_id
    `;
    const [all] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM initiative_tasks WHERE coordinator_thread_id = ${initiativeId}
    `;
    const flagged = rows.flatMap((row) => {
      const mark = InitiativeTaskService.linearMark({ ...row, trashed: row.trashed === 1 });
      const differs = row.differs === 1;
      // Linear archives finished issues by itself.
      const isExpected = mark === null || (mark === "archived" && row.outcome !== null);
      return isExpected && !differs
        ? []
        : [
            {
              taskId: InitiativeTaskId.make(row.id),
              key: row.key,
              title: row.title,
              differs,
              mark,
              linkId: link.linkId,
              updatedAt: row.updatedAt,
            },
          ];
    });
    // Only this list has the button for the text, so those are not the ones left out.
    const differing = flagged.filter(({ differs }) => differs);
    const others = flagged.filter(({ differs }) => !differs);
    const removes = rows.filter((row) => row.removes === 1).length;
    return {
      linkId: link.linkId,
      id: link.projectId,
      name: link.projectName,
      url: link.projectUrl,
      accountId: link.accountId === null ? null : IssueTrackerAccountId.make(link.accountId),
      issueCount: rows.length,
      notAdded: link.notAdded,
      lastReadAt: link.lastReadAt,
      refreshing: running.has(link.linkId),
      failure:
        link.failureKind === null
          ? null
          : { kind: link.failureKind as InitiativeLinearFailureKind, retryAt: link.retryAt },
      flagged: [...differing, ...others.slice(0, OTHER_FLAGGED_SENT)],
      flaggedCount: flagged.length,
      removes,
      keeps: all!.count - removes,
      reopens: rows.filter((row) => row.removes === 0 && row.decided === 0 && row.outcome !== null)
        .length,
    } satisfies InitiativeLinearProject;
  });

  const readStatus = Effect.fn("InitiativeLinearService.readStatus")(
    function* (initiativeId: ThreadId) {
      const { agentWrites } = yield* readInitiative(initiativeId);
      return { agentWritesAllowed: agentWrites === 1, project: yield* readProject(initiativeId) };
    },
    (read) =>
      sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed)),
  );

  const status: InitiativeLinearService["Service"]["status"] = ({ initiativeId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // All start before the first read, so a change between the two is not lost.
        const saved = yield* tasks.changes;
        const refreshes = Stream.fromSubscription(yield* PubSub.subscribe(runningChanges));
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.mapError(readFailed));
        const deleted = eventSink
          .stream({ threadId: initiativeId, afterSequence, eventType: "thread.deleted" })
          .pipe(
            Stream.map(() => undefined),
            Stream.mapError(readFailed),
          );
        return Stream.concat(
          Stream.fromEffect(readStatus(initiativeId)),
          Stream.mergeAll([saved, refreshes, deleted], { concurrency: "unbounded" }).pipe(
            Stream.mapEffect(() => readStatus(initiativeId)),
          ),
        ).pipe(Stream.changes);
      }),
    );

  const setAgentWrites: InitiativeLinearService["Service"]["setAgentWrites"] = Effect.fn(
    "InitiativeLinearService.setAgentWrites",
  )(function* ({ initiativeId, allowed }) {
    const now = yield* nowIso;
    yield* tasks
      .transact(
        Effect.andThen(
          readInitiative(initiativeId),
          sql`
            INSERT INTO initiative_linear (
              coordinator_thread_id, agent_writes, created_at, updated_at
            )
            VALUES (${initiativeId}, ${allowed ? 1 : 0}, ${now}, ${now})
            ON CONFLICT (coordinator_thread_id)
            DO UPDATE SET agent_writes = excluded.agent_writes, updated_at = excluded.updated_at
            WHERE agent_writes <> excluded.agent_writes
          `,
        ),
      )
      .pipe(Effect.mapError(failed("Couldn't save this setting. Try again.")));
  });

  /** For a caller that waits for the answer, unlike a refresh, which saves why it failed. */
  const toCaller = (message: string) => (error: unknown) =>
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "ReadFailure"
      ? linearFailed(error as ReadFailure)
      : failed(message)(error);

  const mayAsk: InitiativeLinearService["Service"]["mayAsk"] = Effect.fn(
    "InitiativeLinearService.mayAsk",
  )(function* (accountId) {
    yield* requireAskable(accountId).pipe(
      Effect.mapError(toCaller("T3 Code couldn't read the saved Linear account. Try again.")),
    );
  });

  const noteWait: InitiativeLinearService["Service"]["noteWait"] = (accountId, retryAt) =>
    Effect.sync(() => rememberWait(accountId, retryAt));

  const listProjects: InitiativeLinearService["Service"]["listProjects"] = Effect.fn(
    "InitiativeLinearService.listProjects",
  )(function* ({ accountId, search, cursor }) {
    const page = yield* asAccount(accountId, reader.listProjects({ search, cursor })).pipe(
      Effect.mapError(toCaller("T3 Code couldn't list the Linear projects. Try again.")),
    );
    return {
      projects: page.projects.map(({ id, name, url, status: { name: statusName } }) => ({
        id,
        name,
        url,
        statusName,
      })),
      nextCursor: page.nextCursor,
    };
  });

  const link: InitiativeLinearService["Service"]["link"] = Effect.fn(
    "InitiativeLinearService.link",
  )(function* ({ initiativeId, projectId, accountId, replacesLinkId }) {
    const repositoryUnknown =
      "T3 Code couldn't tell which repository this project is in. Check the address of its origin remote, then try again.";
    const ofOthers = sql`l.coordinator_thread_id <> ${initiativeId}`;
    /** Which repositories this initiative and the other linked ones are in now. */
    const readRepositories = Effect.gen(function* () {
      const { projectId: t3ProjectId } = yield* requireOpen(initiativeId);
      const repoKey = yield* askRepoKey(t3ProjectId);
      return { t3ProjectId, repoKey, others: yield* updateRepoKeys(ofOthers) };
    }).pipe(Effect.mapError(failed(repositoryUnknown)));

    /** Returns the earlier result when this very link exists, as after a lost answer. */
    const check = Effect.fnUntraced(function* (
      id: string,
      { t3ProjectId, repoKey, others }: Effect.Success<typeof readRepositories>,
    ) {
      const initiative = yield* requireOpen(initiativeId);
      const current = yield* readLink(initiativeId);
      if (current !== undefined && current.projectId !== id) {
        return yield* refuse(
          "already-linked",
          `This initiative is linked to ${current.projectName}. Unlink it first.`,
        );
      }
      if (current !== undefined && current.accountId === accountId) {
        return { added: 0, notAdded: current.notAdded };
      }
      if (current?.linkId !== replacesLinkId) return yield* linkChanged();
      const projectOf = new Map(others.map((other) => [other.linkId, other.t3ProjectId]));
      const moved = (yield* readLinks(ofOthers)).some(
        (other) => projectOf.get(other.linkId) !== other.t3ProjectId,
      );
      if (moved || initiative.projectId !== t3ProjectId) {
        return yield* refuse("failed", repositoryUnknown);
      }
      yield* checkRepository({ initiativeId, t3ProjectId, repoKey, projectId: id });
      return null;
    });

    const already = yield* check(
      projectId,
      yield* readRepositories.pipe(repoKeyLock.withPermits(1)),
    ).pipe(Effect.mapError(readFailed));
    if (already !== null) return already;
    const rows = yield* readIssueRows(initiativeId).pipe(Effect.mapError(readFailed));
    const readIssues = yield* readProjectIssues(projectId, rows).pipe(Effect.mapError(readFailed));
    const saveFailed = "Couldn't save the link. Nothing was added. Try again.";
    const { project, read } = yield* asAccount(
      accountId,
      Effect.all({ project: reader.getProject({ projectId }), read: readIssues }),
    ).pipe(Effect.mapError(toCaller(readFailed(undefined).message)));

    const save = Effect.fnUntraced(function* (
      repositories: Effect.Success<typeof readRepositories>,
    ) {
      const linkedMeanwhile = yield* check(project.id, repositories);
      if (linkedMeanwhile !== null) return linkedMeanwhile;
      const result = yield* applyRead(initiativeId, read);
      const now = yield* nowIso;
      const values = {
        link_id: yield* random.uuidV4(),
        project_id: project.id,
        project_name: project.name,
        project_url: project.url,
        account_id: accountId,
        repo_key: repositories.repoKey,
        last_read_at: now,
        failed_at: null,
        retry_at: null,
        failure_kind: null,
        project_gone_at: null,
        not_added: result.notAdded,
        updated_at: now,
      };
      yield* sql`
        INSERT INTO initiative_linear ${sql.insert({
          coordinator_thread_id: initiativeId,
          created_at: now,
          ...values,
        })}
        ON CONFLICT (coordinator_thread_id) DO UPDATE SET ${sql.update(values)}
      `;
      return result;
    });
    // Repositories can have changed while Linear was read.
    return yield* readRepositories.pipe(
      Effect.flatMap((repositories) =>
        tasks.transact(save(repositories)).pipe(Effect.mapError(failed(saveFailed))),
      ),
      repoKeyLock.withPermits(1),
    );
  });

  const unlink: InitiativeLinearService["Service"]["unlink"] = Effect.fn(
    "InitiativeLinearService.unlink",
  )(function* ({ initiativeId, linkId }) {
    return yield* tasks
      .transact(
        Effect.gen(function* () {
          yield* readInitiative(initiativeId);
          const current = yield* readLink(initiativeId);
          if (current === undefined) return { alreadyUnlinked: true } as const;
          if (current.linkId !== linkId) {
            return yield* linkChanged();
          }
          const untouched = yield* sql<{ readonly id: string }>`
            SELECT t.task_id AS "id"
            FROM initiative_tasks t JOIN initiative_linear_issues l ON ${joined}
            WHERE t.coordinator_thread_id = ${initiativeId} AND ${isUntouchedCopy(initiativeId)}
          `;
          if (untouched.length > 0) {
            const removed = sql.in(untouched.map(({ id }) => id));
            yield* sql`
              DELETE FROM initiative_tasks
              WHERE coordinator_thread_id = ${initiativeId} AND task_id IN ${removed}
            `;
            yield* sql`
              DELETE FROM initiative_task_plans
              WHERE coordinator_thread_id = ${initiativeId} AND task_id IN ${removed}
            `;
          }
          yield* tasks.endApprovalsHeldByLinear(initiativeId);
          yield* sql`
            DELETE FROM initiative_linear_issues AS l
            WHERE coordinator_thread_id = ${initiativeId} AND reopened_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM initiative_tasks t WHERE ${joined})
          `;
          yield* sql`
            UPDATE initiative_linear_issues SET presence = 'unlinked'
            WHERE coordinator_thread_id = ${initiativeId}
          `;
          yield* sql`
            UPDATE initiative_linear SET ${sql.update({
              link_id: null,
              project_id: null,
              project_name: null,
              project_url: null,
              account_id: null,
              repo_key: null,
              last_read_at: null,
              failed_at: null,
              retry_at: null,
              failure_kind: null,
              project_gone_at: null,
              not_added: 0,
              updated_at: yield* nowIso,
            })}
            WHERE coordinator_thread_id = ${initiativeId}
          `;
          const [kept] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM initiative_tasks
            WHERE coordinator_thread_id = ${initiativeId}
          `;
          return { removed: untouched.length, kept: kept!.count };
        }),
      )
      .pipe(Effect.mapError(failed("Couldn't unlink. Nothing was removed. Try again.")));
  });

  /** Runs `save` only if the link a refresh read for is still there and followed. */
  const saveIfCurrent = <E>(linkId: string, save: Effect.Effect<unknown, E>) =>
    tasks.transact(
      Effect.gen(function* () {
        if ((yield* readLinks(isFollowed(linkId))).length > 0) yield* save;
      }),
    );

  const saveFailure = (initiativeId: ThreadId, linkId: string, { kind, retryAt }: ReadFailure) =>
    Effect.flatMap(nowIso, (now) =>
      saveIfCurrent(
        linkId,
        sql`
          UPDATE initiative_linear SET ${sql.update({
            failure_kind: kind,
            ...(kind === "not-found" ? { project_gone_at: now } : {}),
            failed_at: now,
            retry_at: retryAt,
            updated_at: now,
          })}
          WHERE coordinator_thread_id = ${initiativeId}
        `,
      ),
    ).pipe(
      Effect.mapError(
        failed("T3 Code couldn't read the project, nor save why. Your tasks didn't change."),
      ),
    );

  const runRefresh = Effect.fn("InitiativeLinearService.runRefresh")(function* (
    initiativeId: ThreadId,
    current: Link,
  ) {
    const linkReadFailed = failed("T3 Code couldn't read the saved link. Try again.");
    const rows = yield* readIssueRows(initiativeId).pipe(Effect.mapError(linkReadFailed));
    const readIssues = yield* readProjectIssues(current.projectId, rows).pipe(
      Effect.mapError(linkReadFailed),
    );
    const followed = yield* updateRepoKeys(isFollowed(current.linkId)).pipe(
      repoKeyLock.withPermits(1),
      Effect.andThen(readLinks(isFollowed(current.linkId))),
      Effect.mapError(linkReadFailed),
    );
    if (followed.length === 0) return;
    const read = yield* asAccount(current.accountId, readIssues).pipe(
      Effect.catch((error) =>
        error._tag === "ReadFailure"
          ? Effect.as(saveFailure(initiativeId, current.linkId, error), null)
          : Effect.fail(linkReadFailed(error)),
      ),
    );
    if (read === null) return;
    yield* saveIfCurrent(
      current.linkId,
      Effect.gen(function* () {
        const { notAdded } = yield* applyRead(initiativeId, read);
        const now = yield* nowIso;
        yield* sql`
          UPDATE initiative_linear SET ${sql.update({
            last_read_at: now,
            failed_at: null,
            retry_at: null,
            failure_kind: null,
            project_gone_at: null,
            not_added: notAdded,
            updated_at: now,
          })}
          WHERE coordinator_thread_id = ${initiativeId}
        `;
      }),
    ).pipe(
      Effect.mapError(
        failed("Couldn't save what was read from Linear. Your tasks didn't change. Try again."),
      ),
    );
  });

  /**
   * One run per link: a second caller waits for the first one's. It runs in the service's scope,
   * so it goes on when the window that asked is closed.
   */
  const refreshLink = (initiativeId: ThreadId, current: Link) =>
    Effect.suspend(() => {
      const already = running.get(current.linkId);
      if (already !== undefined) return Deferred.await(already);
      const ended = Deferred.makeUnsafe<void, InitiativeLinearError>();
      running.set(current.linkId, ended);
      return PubSub.publish(runningChanges, undefined).pipe(
        Effect.andThen(
          runRefresh(initiativeId, current).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => running.delete(current.linkId)).pipe(
                Effect.andThen(PubSub.publish(runningChanges, undefined)),
                Effect.andThen(Deferred.done(ended, exit)),
              ),
            ),
            withoutParentSpan,
            Effect.forkIn(scope),
          ),
        ),
        Effect.uninterruptible,
        Effect.andThen(Deferred.await(ended)),
      );
    });

  const refresh: InitiativeLinearService["Service"]["refresh"] = Effect.fn(
    "InitiativeLinearService.refresh",
  )(function* ({ initiativeId, trigger }) {
    const current = yield* Effect.andThen(requireOpen(initiativeId), readLink(initiativeId)).pipe(
      Effect.mapError(failed("T3 Code couldn't read the saved link. Try again.")),
    );
    if (current === undefined) return;
    if (trigger === "open" && !running.has(current.linkId)) {
      const aMinuteAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
      if ([current.lastReadAt, current.failedAt ?? ""].some((at) => at > aMinuteAgo)) return;
    }
    yield* refreshLink(initiativeId, current);
  });

  const useText: InitiativeLinearService["Service"]["useText"] = Effect.fn(
    "InitiativeLinearService.useText",
  )(function* ({ initiativeId, taskId, linkId, updatedAt }) {
    yield* tasks
      .transact(
        Effect.gen(function* () {
          yield* requireOpen(initiativeId);
          const [issue] = yield* sql<{
            readonly issueId: string;
            readonly title: string;
            readonly description: string;
            readonly updatedAt: string;
          }>`
            SELECT l.issue_id AS "issueId", l.linear_title AS "title",
              l.linear_description AS "description", t.updated_at AS "updatedAt"
            FROM initiative_tasks t JOIN initiative_linear_issues l ON ${joined}
            WHERE t.coordinator_thread_id = ${initiativeId} AND t.task_id = ${taskId}
          `;
          if (issue === undefined) {
            return yield* refuse("link-changed", "This task no longer follows a Linear issue.");
          }
          const current = yield* readLink(initiativeId);
          if (current?.linkId !== linkId || issue.updatedAt !== updatedAt) {
            return yield* refuse("link-changed", "This task changed. Check it and try again.");
          }
          yield* sql`
            UPDATE initiative_tasks SET ${sql.update({
              title: issue.title,
              description: issue.description,
              updated_at: yield* nowIso,
            })}
            WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${taskId}
          `;
          yield* sql`
            UPDATE initiative_linear_issues SET follows_title = 1, follows_description = 1
            WHERE coordinator_thread_id = ${initiativeId} AND issue_id = ${issue.issueId}
          `;
        }),
      )
      .pipe(Effect.mapError(failed("Couldn't change the task's text. Try again.")));
  });

  const refreshDue = Effect.gen(function* () {
    const before = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, REFRESH_EVERY));
    const due = yield* sql<Link & { readonly initiativeId: ThreadId }>`
      SELECT l.coordinator_thread_id AS "initiativeId",
        l.link_id AS "linkId", l.project_id AS "projectId", l.project_name AS "projectName",
        l.account_id AS "accountId", l.last_read_at AS "lastReadAt",
        l.failed_at AS "failedAt", l.retry_at AS "retryAt", l.not_added AS "notAdded"
      FROM initiative_linear l
      JOIN initiatives i ON i.coordinator_thread_id = l.coordinator_thread_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE l.link_id IS NOT NULL AND i.archive_started_at IS NULL
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND MAX(l.last_read_at, COALESCE(l.failed_at, '')) <= ${before}
      ORDER BY l.last_read_at, l.coordinator_thread_id
    `;
    for (const { initiativeId, ...current } of due) {
      // One that had to wait is due again as soon as its account may ask.
      if ((yield* readWait(current.accountId)) !== null) continue;
      yield* refreshLink(initiativeId, current).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not refresh a Linear project", { initiativeId, cause }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not look for Linear projects to refresh", { cause }),
    ),
    Effect.withSpan("InitiativeLinearService.refreshDue"),
  );

  const start: InitiativeLinearService["Service"]["start"] = () =>
    Effect.sleep("1 minute").pipe(Effect.andThen(refreshDue), Effect.forever, forkParked);

  return InitiativeLinearService.of({
    status,
    setAgentWrites,
    listProjects,
    link,
    unlink,
    refresh,
    useText,
    mayAsk,
    noteWait,
    start,
  });
});

export const layer = Layer.effect(InitiativeLinearService, make);
