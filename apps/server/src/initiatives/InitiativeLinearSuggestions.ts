/**
 * Drafts of comments and project updates for an initiative's linked Linear project. Nothing here
 * contacts Linear: `InitiativeLinearSuggestionPoster` posts a draft, and only when the user does.
 *
 * A waiting draft with a `post_id` may already be in Linear. The id is saved before anything is
 * sent and removed only once it is certain that nothing arrived, so a crash needs no cleanup.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS,
  type InitiativeLinearHealth,
  type InitiativeLinearSuggestion,
  type InitiativeLinearSuggestionDetails,
  type InitiativeLinearSuggestionDismissInput,
  type InitiativeLinearSuggestionEditInput,
  type InitiativeLinearSuggestionEditResult,
  InitiativeLinearSuggestionError,
  type InitiativeLinearSuggestionInput,
  type InitiativeLinearSuggestionList,
  type InitiativeLinearSuggestionPostInput,
  type InitiativeLinearSuggestionProblem,
  type InitiativeLinearSuggestionRestoreInput,
  type InitiativeLinearSuggestionsInput,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import type { LinearPostTarget } from "@t3tools/issue-tracker-linear/server/linearPostPreview";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import { INITIATIVE_HALT_MESSAGES } from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";

const WAITING_MAX = 20;
const CLOSED_KEPT = 50;
const PREVIEW_CHARS = 280;
const REQUEST_KEYS_KEPT = 20;

export interface SuggestInput {
  readonly initiativeId: ThreadId;
  readonly text: string;
  /** Key of an issue in the linked project. Without one it is an update on the project. */
  readonly issue?: string | undefined;
  readonly health?: InitiativeLinearHealth | undefined;
  /** The same for a repeated call, which then changes nothing. */
  readonly requestKey?: string | undefined;
}

export interface SuggestResult {
  readonly replaced: boolean;
  /** What the user did with the last one for the same issue or project. */
  readonly lastSuggestion?: {
    readonly outcome: "posted" | "dismissed";
    readonly at: string;
    readonly url?: string;
    readonly mayBePosted?: true;
  };
}

/** Where a draft goes, and what it takes to ask Linear about it. */
interface SuggestionTarget {
  readonly target: LinearPostTarget;
  readonly accountId: string | null;
}

/** A draft that is being posted. Whoever claims it must settle it. */
export interface ClaimedPost extends SuggestionTarget {
  readonly id: string;
  readonly postId: string;
  readonly posterId: string;
  readonly body: string;
  readonly health: InitiativeLinearHealth | null;
  /** An earlier try may have arrived, so this draft stays unsure until the post is found. */
  readonly resend: boolean;
}

export type PostResult =
  | { readonly result: "posted"; readonly url: string }
  /** This try sent nothing that Linear took. */
  | {
      readonly result: "not-sent";
      readonly problem: InitiativeLinearSuggestionProblem | null;
      readonly retryAt: string | null;
    }
  | {
      readonly result: "in-doubt";
      readonly problem: InitiativeLinearSuggestionProblem | null;
      readonly retryAt: string | null;
    };

export class InitiativeLinearSuggestions extends Context.Service<
  InitiativeLinearSuggestions,
  {
    /** Saves a draft, or replaces the waiting one for the same issue or project. */
    readonly suggest: (
      input: SuggestInput,
    ) => Effect.Effect<SuggestResult, InitiativeLinearSuggestionError>;
    readonly list: (
      input: InitiativeLinearSuggestionsInput,
    ) => Stream.Stream<InitiativeLinearSuggestionList, InitiativeLinearSuggestionError>;
    readonly details: (
      input: InitiativeLinearSuggestionInput,
    ) => Stream.Stream<InitiativeLinearSuggestionDetails, InitiativeLinearSuggestionError>;
    readonly edit: (
      input: InitiativeLinearSuggestionEditInput,
    ) => Effect.Effect<InitiativeLinearSuggestionEditResult, InitiativeLinearSuggestionError>;
    readonly dismiss: (
      input: InitiativeLinearSuggestionDismissInput,
    ) => Effect.Effect<void, InitiativeLinearSuggestionError>;
    readonly restore: (
      input: InitiativeLinearSuggestionRestoreInput,
    ) => Effect.Effect<void, InitiativeLinearSuggestionError>;
    /** For the poster: where a waiting draft goes. `sentBy` is who an unsure one was sent as. */
    readonly targetOf: (
      input: InitiativeLinearSuggestionInput,
    ) => Effect.Effect<
      SuggestionTarget & { readonly sentBy: string | null },
      InitiativeLinearSuggestionError
    >;
    /** For the poster: saves the attempt, before anything is sent. */
    readonly claimPost: (
      input: InitiativeLinearSuggestionPostInput,
    ) => Effect.Effect<ClaimedPost, InitiativeLinearSuggestionError>;
    /** For the poster: saves how it ended. If that fails, the draft is unsure. */
    readonly settlePost: (
      claim: ClaimedPost,
      result: PostResult,
    ) => Effect.Effect<void, InitiativeLinearSuggestionError>;
  }
>()("t3/initiatives/InitiativeLinearSuggestions") {}

interface StoredDraft {
  readonly id: string;
  readonly kind: "issue" | "project";
  readonly targetId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly body: string;
  readonly health: InitiativeLinearHealth | null;
  readonly edited: number;
  readonly revision: number;
  readonly state: "waiting" | "posted" | "dismissed";
  readonly postId: string | null;
  readonly posterId: string | null;
  readonly linked: number;
  readonly accountId: string | null;
  /** The requests this draft was saved by, newest last. */
  readonly requestKeys: string;
}

const RequestKeys = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeRequestKeys = Schema.decodeEffect(RequestKeys);
const encodeRequestKeys = Schema.encodeEffect(RequestKeys);
const isSuggestionError = Schema.is(InitiativeLinearSuggestionError);

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isSuggestionError(error)
    ? error
    : new InitiativeLinearSuggestionError({ reason: "failed", message, cause: error });
const readFailed = failed("T3 Code couldn't read the suggested updates. Try again.");

const refuse = (reason: InitiativeLinearSuggestionError["reason"], message: string) =>
  new InitiativeLinearSuggestionError({ reason, message });
const changed = () => refuse("changed", "This suggestion changed. Check it and try again.");

const checkLength = (text: string) =>
  text.length > INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS
    ? Effect.fail(
        refuse("too-long", "The text is over 10,000 characters, so nothing was saved. Shorten it."),
      )
    : Effect.void;

const checkHealth = (kind: StoredDraft["kind"], health: InitiativeLinearHealth | null) =>
  kind === "issue" && health !== null
    ? Effect.fail(
        refuse("health-on-comment", "Health is only for project updates. Nothing was saved."),
      )
    : Effect.void;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const random = yield* SecureRandom.SecureRandom;
  /** The drafts a post runs for now. */
  const running = new Set<string>();
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  // SQLite has one writer, so what the change checks cannot change before it is saved.
  const changing = <A, E>(message: string, change: Effect.Effect<A, E>) =>
    sql
      .withTransaction(change)
      .pipe(Effect.tap(notifyChanged), Effect.uninterruptible, Effect.mapError(failed(message)));

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly archived: number }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return row ?? (yield* refuse("not-found", "Initiative not found."));
  });

  const requireOpen = Effect.fnUntraced(function* (id: ThreadId) {
    const { archived } = yield* readInitiative(id);
    if (archived === 1) return yield* refuse("archived", INITIATIVE_HALT_MESSAGES.archived);
  });

  /** Joins a draft `s` to the initiative's link `l`, while that is a link to its project. */
  const linkOfDraft = sql`
    LEFT JOIN initiative_linear l ON l.coordinator_thread_id = s.coordinator_thread_id
      AND l.link_id IS NOT NULL AND l.project_id = s.project_id
  `;

  const selectDrafts = (where: Statement.Fragment) => sql<StoredDraft>`
    SELECT s.suggestion_id AS "id", s.target_kind AS "kind", s.target_id AS "targetId",
      s.project_id AS "projectId", COALESCE(l.project_name, s.project_name) AS "projectName", s.body, s.health, s.edited, s.revision, s.state,
      s.post_id AS "postId", s.poster_id AS "posterId",
      l.link_id IS NOT NULL AS "linked", l.account_id AS "accountId",
      s.request_keys AS "requestKeys"
    FROM initiative_linear_suggestions s ${linkOfDraft}
    WHERE ${where}
  `;

  const statusOf = ({
    id,
    state,
    postId,
  }: Pick<StoredDraft, "id" | "state" | "postId">): InitiativeLinearSuggestion["status"] => {
    if (state !== "waiting") return state;
    if (postId === null) return "open";
    return running.has(id) ? "posting" : "unsure";
  };

  /** The draft an action is meant for, in an initiative that can still change. */
  const requireDraft = Effect.fnUntraced(function* (input: InitiativeLinearSuggestionInput) {
    yield* requireOpen(input.initiativeId);
    const [draft] = yield* selectDrafts(
      sql`s.coordinator_thread_id = ${input.initiativeId} AND s.suggestion_id = ${input.id}`,
    );
    return draft ?? (yield* refuse("not-found", "This suggestion no longer exists."));
  });

  /** Fails unless the draft is as the window that acts on it last saw it. */
  const checkRevision = (
    draft: StoredDraft,
    seen: { readonly revision: number; readonly body?: string; readonly health?: unknown },
  ) =>
    draft.revision === seen.revision ||
    // The answer to an earlier save was lost: the text on screen is the saved one.
    (statusOf(draft) === "open" && draft.body === seen.body && draft.health === seen.health)
      ? Effect.void
      : Effect.fail(changed());

  const checkNotPosting = (draft: StoredDraft) =>
    statusOf(draft) === "posting"
      ? Effect.fail(refuse("posting", "This suggestion is being posted. Wait until that ends."))
      : Effect.void;

  const updateDraft = Effect.fnUntraced(function* (
    draft: Pick<StoredDraft, "id">,
    values: Record<string, string | number | null>,
  ) {
    yield* sql`
      UPDATE initiative_linear_suggestions
      SET ${sql.update({ ...values, updated_at: yield* nowIso })}, revision = revision + 1
      WHERE suggestion_id = ${draft.id}
    `;
  });

  /** Keeps the newest posted and dismissed drafts of the initiative that `id` belongs to. */
  const pruneClosed = (id: string) => sql`
    DELETE FROM initiative_linear_suggestions
    WHERE suggestion_id IN (
      SELECT suggestion_id FROM initiative_linear_suggestions
      WHERE state <> 'waiting' AND coordinator_thread_id = (
        SELECT coordinator_thread_id FROM initiative_linear_suggestions WHERE suggestion_id = ${id}
      )
      ORDER BY closed_at DESC, rowid DESC
      LIMIT -1 OFFSET ${CLOSED_KEPT}
    )
  `;

  /** Where a new suggestion goes, as last read from Linear. */
  const findTarget = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    issueKey: string | undefined,
  ) {
    const [project] = yield* sql<{
      readonly id: string;
      readonly title: string;
      readonly url: string;
    }>`
      SELECT project_id AS "id", project_name AS "title", project_url AS "url"
      FROM initiative_linear
      WHERE coordinator_thread_id = ${initiativeId} AND link_id IS NOT NULL
    `;
    if (project === undefined) {
      return yield* refuse(
        "not-linked",
        "This initiative has no linked Linear project, so nothing was saved. Put your suggestion in your reply.",
      );
    }
    if (issueKey === undefined) {
      return {
        ...project,
        kind: "project",
        key: null,
        projectId: project.id,
        projectName: project.title,
      } as const;
    }
    const [issue] = yield* sql<{
      readonly id: string;
      readonly key: string;
      readonly title: string;
      readonly url: string;
      readonly trashed: number;
    }>`
      SELECT issue_id AS "id", json_extract(issue_json, '$.identifier') AS "key",
        json_extract(issue_json, '$.title') AS "title", json_extract(issue_json, '$.url') AS "url",
        json_extract(issue_json, '$.trashed') AS "trashed"
      FROM initiative_linear_issues
      WHERE coordinator_thread_id = ${initiativeId} AND presence = 'in-project'
        AND lower(json_extract(issue_json, '$.identifier')) = ${issueKey.trim().toLowerCase()}
      ORDER BY "trashed"
      LIMIT 1
    `;
    if (issue === undefined) {
      return yield* refuse(
        "issue-not-in-project",
        `${issueKey} isn't among the issues T3 Code last read from ${project.title}, so nothing was saved. If it was just added there, ask the user to select Refresh in the Linear tab.`,
      );
    }
    if (issue.trashed === 1) {
      return yield* refuse(
        "issue-not-in-project",
        `${issue.key} was deleted in Linear, so nothing was saved.`,
      );
    }
    return { ...issue, kind: "issue", projectId: project.id, projectName: project.title } as const;
  });

  const readLastClosed = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    target: Pick<StoredDraft, "kind" | "targetId">,
  ) {
    const [last] = yield* sql<{
      readonly state: "posted" | "dismissed";
      readonly at: string;
      readonly url: string | null;
      readonly postId: string | null;
    }>`
      SELECT state, closed_at AS "at", post_url AS "url", post_id AS "postId"
      FROM initiative_linear_suggestions
      WHERE coordinator_thread_id = ${initiativeId} AND state <> 'waiting'
        AND target_kind = ${target.kind} AND target_id = ${target.targetId}
      ORDER BY closed_at DESC, rowid DESC
      LIMIT 1
    `;
    if (last === undefined) return {};
    return {
      lastSuggestion: {
        outcome: last.state,
        at: last.at,
        ...(last.url === null ? {} : { url: last.url }),
        ...(last.state === "dismissed" && last.postId !== null
          ? { mayBePosted: true as const }
          : {}),
      },
    };
  });

  const suggest: InitiativeLinearSuggestions["Service"]["suggest"] = Effect.fn(
    "InitiativeLinearSuggestions.suggest",
  )(function* ({ initiativeId, text, issue, health = null, requestKey }) {
    return yield* changing(
      "T3 Code couldn't save the suggestion. Try again.",
      Effect.gen(function* () {
        yield* requireOpen(initiativeId);
        if (requestKey !== undefined) {
          const [already] = yield* selectDrafts(
            sql`s.coordinator_thread_id = ${initiativeId}
              AND EXISTS (SELECT 1 FROM json_each(s.request_keys) WHERE value = ${requestKey})`,
          );
          if (already !== undefined) {
            return { replaced: false, ...(yield* readLastClosed(initiativeId, already)) };
          }
        }
        if (text.trim() === "") {
          return yield* refuse("blank", "Nothing was saved, because the text is empty.");
        }
        yield* checkLength(text);
        yield* checkHealth(issue === undefined ? "project" : "issue", health);
        const target = yield* findTarget(initiativeId, issue);

        const waiting = yield* selectDrafts(
          sql`s.coordinator_thread_id = ${initiativeId} AND s.state = 'waiting'`,
        );
        const current = waiting.find(
          (draft) => draft.kind === target.kind && draft.targetId === target.id,
        );
        if (current !== undefined) {
          const status = statusOf(current);
          const because =
            status === "posting"
              ? "it is being posted"
              : status === "unsure"
                ? "it may already be in Linear"
                : current.edited === 1
                  ? "the user changed it"
                  : null;
          if (because !== null) {
            return yield* refuse(
              "kept",
              `The waiting suggestion for ${target.key ?? "the project update"} was kept and yours wasn't saved, because ${because}. Put your text in your reply.`,
            );
          }
        } else if (waiting.length >= WAITING_MAX) {
          return yield* refuse(
            "limit",
            "20 suggestions are already waiting, so nothing was saved. Ask the user to post or dismiss some in the Linear tab.",
          );
        }

        const now = yield* nowIso;
        const requestKeys = [
          ...(yield* decodeRequestKeys(current?.requestKeys ?? "[]")),
          ...(requestKey === undefined ? [] : [requestKey]),
        ].slice(-REQUEST_KEYS_KEPT);
        const values = {
          project_id: target.projectId,
          project_name: target.projectName,
          target_key: target.key,
          target_title: target.title,
          target_url: target.url,
          body: text,
          health,
          request_keys: yield* encodeRequestKeys(requestKeys),
          suggested_at: now,
        };
        if (current === undefined) {
          yield* sql`INSERT INTO initiative_linear_suggestions ${sql.insert({
            suggestion_id: yield* random.uuidV4(),
            coordinator_thread_id: initiativeId,
            target_kind: target.kind,
            target_id: target.id,
            ...values,
            updated_at: now,
          })}`;
        } else {
          yield* updateDraft(current, { ...values, edited: 0, problem: null, retry_at: null });
        }
        return {
          replaced: current !== undefined,
          ...(yield* readLastClosed(initiativeId, { kind: target.kind, targetId: target.id })),
        };
      }),
    );
  });

  /** The initiative's drafts, newest first, or only draft `id` with its whole text. */
  const readShown = Effect.fnUntraced(function* (initiativeId: ThreadId, id?: string) {
    const rows = yield* sql<
      Omit<InitiativeLinearSuggestion, "status" | "mayBePosted" | "edited" | "linked"> &
        Pick<StoredDraft, "state" | "postId" | "edited" | "linked" | "body">
    >`
      SELECT s.suggestion_id AS "id", s.target_kind AS "kind", s.state, s.post_id AS "postId",
        COALESCE(json_extract(i.issue_json, '$.identifier'), s.target_key) AS "key",
        COALESCE(
          json_extract(i.issue_json, '$.title'),
          CASE s.target_kind WHEN 'project' THEN l.project_name END,
          s.target_title
        ) AS "title",
        COALESCE(
          json_extract(i.issue_json, '$.url'),
          CASE s.target_kind WHEN 'project' THEN l.project_url END,
          s.target_url
        ) AS "url",
        json_extract(i.issue_json, '$.state.name') AS "stateName",
        s.health, s.edited, s.revision, s.problem,
        COALESCE(l.project_name, s.project_name) AS "projectName", l.link_id IS NOT NULL AS "linked",
        CASE s.state WHEN 'waiting' THEN substr(s.body, 1, ${PREVIEW_CHARS}) ELSE '' END
          AS "preview",
        ${id === undefined ? sql`''` : sql`s.body`} AS "body",
        s.retry_at AS "retryAt", s.post_url AS "postUrl", s.suggested_at AS "suggestedAt",
        s.closed_at AS "closedAt"
      FROM initiative_linear_suggestions s ${linkOfDraft}
      LEFT JOIN initiative_linear_issues i ON i.coordinator_thread_id = s.coordinator_thread_id
        AND i.issue_id = s.target_id AND s.target_kind = 'issue' AND i.presence <> 'unlinked'
      WHERE s.coordinator_thread_id = ${initiativeId}
        ${id === undefined ? sql`` : sql`AND s.suggestion_id = ${id}`}
      ORDER BY COALESCE(s.closed_at, s.suggested_at) DESC, s.rowid DESC
    `;
    return rows.map(({ state, postId, edited, linked, ...row }) => ({
      ...row,
      status: statusOf({ id: row.id, state, postId }),
      mayBePosted: state !== "posted" && postId !== null,
      edited: edited === 1,
      linked: linked === 1,
    }));
  });

  /** What `read` returns now and after each change, read as one view of the database. */
  const live = <A, E>(read: Effect.Effect<A, E>) => {
    const reading = sql
      .withTransaction(read)
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));
    return Stream.unwrap(
      Effect.gen(function* () {
        // Both start before the first read, so a change between the two is not lost.
        const own = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        const linear = yield* tasks.changes;
        return Stream.concat(
          Stream.fromEffect(reading),
          Stream.merge(own, linear).pipe(Stream.mapEffect(() => reading)),
        ).pipe(Stream.changes);
      }),
    );
  };

  const list: InitiativeLinearSuggestions["Service"]["list"] = ({ initiativeId }) =>
    live(
      Effect.gen(function* () {
        yield* readInitiative(initiativeId);
        const all = (yield* readShown(initiativeId)).map(({ body: _, ...shown }) => shown);
        return {
          waiting: all.filter(({ closedAt }) => closedAt === null),
          closed: all.filter(({ closedAt }) => closedAt !== null),
        };
      }),
    );

  const details: InitiativeLinearSuggestions["Service"]["details"] = ({ initiativeId, id }) =>
    live(Effect.map(readShown(initiativeId, id), ([draft]) => draft ?? null));

  const edit: InitiativeLinearSuggestions["Service"]["edit"] = Effect.fn(
    "InitiativeLinearSuggestions.edit",
  )(function* (input) {
    const { body, health } = input;
    return yield* changing(
      "T3 Code couldn't save your changes. Try again.",
      Effect.gen(function* () {
        const draft = yield* requireDraft(input);
        yield* checkRevision(draft, input);
        yield* checkNotPosting(draft);
        const status = statusOf(draft);
        if (status === "unsure") {
          return yield* refuse(
            "unsure",
            "This may already be in Linear, so its text can't be changed.",
          );
        }
        if (status !== "open") return yield* changed();
        yield* checkLength(body);
        yield* checkHealth(draft.kind, health);
        if (draft.body === body && draft.health === health) return { revision: draft.revision };
        yield* updateDraft(draft, { body, health, edited: 1 });
        return { revision: draft.revision + 1 };
      }),
    );
  });

  const dismiss: InitiativeLinearSuggestions["Service"]["dismiss"] = Effect.fn(
    "InitiativeLinearSuggestions.dismiss",
  )(function* (input) {
    yield* changing(
      "T3 Code couldn't dismiss the suggestion. Try again.",
      Effect.gen(function* () {
        const draft = yield* requireDraft(input);
        yield* checkRevision(draft, { revision: input.revision });
        yield* checkNotPosting(draft);
        if (draft.state !== "waiting") return yield* changed();
        // What may be in Linear keeps the text it was sent with.
        const locked = draft.postId !== null;
        const body = locked ? draft.body : (input.body ?? draft.body);
        const health = locked || input.health === undefined ? draft.health : input.health;
        yield* checkLength(body);
        yield* checkHealth(draft.kind, health);
        yield* updateDraft(draft, {
          state: "dismissed",
          closed_at: yield* nowIso,
          body,
          health,
          edited: draft.body === body && draft.health === health ? draft.edited : 1,
        });
        yield* pruneClosed(draft.id);
      }),
    );
  });

  const restore: InitiativeLinearSuggestions["Service"]["restore"] = Effect.fn(
    "InitiativeLinearSuggestions.restore",
  )(function* (input) {
    yield* changing(
      "T3 Code couldn't restore the suggestion. Try again.",
      Effect.gen(function* () {
        const draft = yield* requireDraft(input);
        yield* checkRevision(draft, { revision: input.revision });
        if (draft.state !== "dismissed") return yield* changed();
        const newer = yield* selectDrafts(
          sql`s.coordinator_thread_id = ${input.initiativeId} AND s.state = 'waiting'
            AND s.target_kind = ${draft.kind} AND s.target_id = ${draft.targetId}`,
        );
        if (newer.length > 0) {
          return yield* refuse(
            "newer-waiting",
            "A newer suggestion is waiting for the same place. Post or dismiss it first.",
          );
        }
        yield* updateDraft(draft, { state: "waiting", closed_at: null });
      }),
    );
  });

  /** Where Linear can be asked about the draft now. */
  const requireReachable = Effect.fnUntraced(function* (draft: StoredDraft) {
    if (draft.linked === 0) {
      return yield* refuse(
        "not-linked",
        `${draft.projectName} isn't linked to this initiative now. Link it again to post this.`,
      );
    }
    return {
      target: { kind: draft.kind, id: draft.targetId, projectId: draft.projectId },
      accountId: draft.accountId,
    } satisfies SuggestionTarget;
  });

  const targetOf: InitiativeLinearSuggestions["Service"]["targetOf"] = Effect.fn(
    "InitiativeLinearSuggestions.targetOf",
  )(
    function* (input) {
      const draft = yield* requireDraft(input);
      if (draft.state !== "waiting") return yield* changed();
      return { ...(yield* requireReachable(draft)), sentBy: draft.posterId };
    },
    (read) =>
      sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed)),
  );

  const claimPost: InitiativeLinearSuggestions["Service"]["claimPost"] = Effect.fn(
    "InitiativeLinearSuggestions.claimPost",
  )(function* (input) {
    let marked = false;
    return yield* changing(
      "Nothing was sent. Something went wrong. Try again.",
      Effect.gen(function* () {
        const draft = yield* requireDraft(input);
        yield* checkRevision(draft, input);
        yield* checkNotPosting(draft);
        if (draft.state !== "waiting") return yield* changed();
        if (input.body.trim() === "") {
          return yield* refuse("blank", "Nothing was sent, because the text is empty.");
        }
        yield* checkLength(input.body);
        yield* checkHealth(draft.kind, input.health);
        const place = yield* requireReachable(draft);

        const resend = draft.postId !== null;
        const isSaved = draft.body === input.body && draft.health === input.health;
        if (resend && !isSaved) return yield* changed();
        if (resend && draft.posterId !== input.posterId) {
          return yield* refuse(
            "other-poster",
            "The Linear key in use now belongs to another person, so T3 Code can't look for the post. Check in Linear, then copy the text or dismiss it.",
          );
        }
        const claim = {
          ...place,
          id: draft.id,
          postId: draft.postId ?? (yield* random.uuidV4()),
          posterId: input.posterId,
          body: input.body,
          health: input.health,
          resend,
        } satisfies ClaimedPost;
        // Before the attempt is visible, so nobody sees it as one that was cut off.
        running.add(draft.id);
        marked = true;
        yield* updateDraft(draft, {
          body: claim.body,
          health: claim.health,
          edited: isSaved ? draft.edited : 1,
          post_id: claim.postId,
          poster_id: claim.posterId,
          problem: null,
          retry_at: null,
        });
        return claim;
      }),
    ).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (marked) running.delete(input.id);
        }),
      ),
      Effect.uninterruptible,
    );
  });

  const settlePost: InitiativeLinearSuggestions["Service"]["settlePost"] = Effect.fn(
    "InitiativeLinearSuggestions.settlePost",
  )(function* (claim, result) {
    const save = Effect.gen(function* () {
      if (result.result === "posted") {
        yield* updateDraft(claim, {
          state: "posted",
          post_url: result.url,
          closed_at: yield* nowIso,
        });
        yield* pruneClosed(claim.id);
        return;
      }
      yield* updateDraft(claim, {
        problem: result.problem,
        retry_at: result.retryAt,
        // Nothing learned now says that an earlier try didn't arrive.
        ...(result.result === "not-sent" && !claim.resend
          ? { post_id: null, poster_id: null }
          : {}),
      });
    });
    yield* sql.withTransaction(save).pipe(
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => running.delete(claim.id)),
          notifyChanged,
        ),
      ),
      Effect.uninterruptible,
      Effect.mapError(
        (cause) =>
          new InitiativeLinearSuggestionError({
            reason: "unsure",
            message:
              "T3 Code couldn't save what happened, so this may already be in Linear. Check and try again looks for it first.",
            cause,
          }),
      ),
    );
  });

  return InitiativeLinearSuggestions.of({
    suggest,
    list,
    details,
    edit,
    dismiss,
    restore,
    targetOf,
    claimPost,
    settlePost,
  });
});

export const layer = Layer.effect(InitiativeLinearSuggestions, make);
