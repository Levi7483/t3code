/**
 * Whether a caller may change Linear through T3. The user always may. An initiative's own threads
 * follow its switch, and nobody else may write where a linked initiative has its switch off.
 * Whatever can't be looked up refuses the write.
 */
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IssueError, IssueTrackerKind } from "@t3tools/contracts/issue";
import { LINEAR_HOST, LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { parseUrl } from "@t3tools/shared/url";
import { IssueTrackerWriteRefusedError } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as RepositoryOrigin from "./RepositoryOrigin.ts";

export type IssueWriteCaller =
  /** A signed-in T3 app. */
  | { readonly kind: "user" }
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  /** An outside MCP client. */
  | { readonly kind: "client" }
  | { readonly kind: "workflow" }
  | { readonly kind: "unknown" };

export class LinearWritePolicy extends Context.Service<
  LinearWritePolicy,
  {
    readonly authorize: (input: {
      readonly caller: IssueWriteCaller;
      readonly tracker: IssueTrackerKind;
      /** The project the write goes through. */
      readonly projectId: ProjectId;
      /** The project the caller named, when the issue's address led to another one. */
      readonly namedProjectId?: ProjectId | undefined;
      /** The issue to change; absent for a new one. */
      readonly key?: string | undefined;
      /** Run only when `key` is one that a blocking initiative knows. */
      readonly issueUrl?: Effect.Effect<string, IssueError> | undefined;
    }) => Effect.Effect<void, IssueTrackerWriteRefusedError>;
  }
>()("t3/initiatives/LinearWritePolicy") {}

const INSTEAD =
  "Don't try another way. Put the change you suggest in your reply so the user can decide.";

const COORDINATOR_INSTEAD =
  "Don't try another way. Suggest a comment or project update with initiative_linear_suggest, which the user can post. Put any other change in your reply.";

const refuse = (caller: IssueWriteCaller, reason: string, instead = INSTEAD) =>
  new IssueTrackerWriteRefusedError({
    message:
      caller.kind === "workflow"
        ? `${reason} To allow it, turn on "Let agents change Linear" in that initiative's Linear tab.`
        : `${reason} ${instead}`,
  });

const unsure = () =>
  new IssueTrackerWriteRefusedError({
    message:
      "T3 could not check whether you may change Linear, so nothing was sent. Try again. If it keeps failing, put the change you suggest in your reply.",
  });

/** The first part of an issue's path, whatever the case of its key. */
const workspaceOf = (address: string) => {
  const url = parseUrl(address);
  if (url?.hostname !== LINEAR_HOST) return undefined;
  const [, workspace, resource] = url.pathname.toLowerCase().split("/");
  return resource === "issue" && workspace ? workspace : undefined;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* InitiativeStore.InitiativeStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const origins = yield* RepositoryOrigin.RepositoryOrigin;

  const orUnsure = <A, E, R>(lookup: Effect.Effect<A, E, R>) =>
    lookup.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not check whether a write to Linear is allowed", { cause }),
      ),
      Effect.mapError(unsure),
    );

  const projectOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [thread] = yield* orUnsure(
      sql<{ readonly projectId: ProjectId }>`
        SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly),
    );
    return thread === undefined ? yield* unsure() : thread.projectId;
  });

  const readSwitch = (initiativeId: ThreadId) =>
    sql<{ readonly allowed: number; readonly linked: number }>`
      SELECT agent_writes AS "allowed", link_id IS NOT NULL AS "linked" FROM initiative_linear
      WHERE coordinator_thread_id = ${initiativeId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([row]) => ({ allowed: row?.allowed === 1, linked: row?.linked === 1 })),
    );

  const readBlockingLinks = sql<{
    readonly initiativeId: string;
    readonly projectId: ProjectId;
    readonly repoKey: string | null;
  }>`
    SELECT l.coordinator_thread_id AS "initiativeId", t.project_id AS "projectId",
      l.repo_key AS "repoKey"
    FROM initiative_linear l
    JOIN orchestration_v2_projection_threads t ON t.thread_id = l.coordinator_thread_id
    WHERE l.link_id IS NOT NULL AND l.agent_writes = 0
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
  `.pipe(NodeSqliteClient.readOnly);

  /** What Git says now. Null for a folder without an `origin`, which counts by itself. */
  const repoKeyOf = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId);
    if (Option.isNone(project)) return yield* Effect.fail("The project is missing.");
    return yield* origins.keyOf(project.value.workspaceRoot);
  });

  /**
   * Whether a write from these projects touches the repository of a link that blocks. A writer's
   * folder that Git can't read could be any repository. A linked one is then still the repository
   * it was when Linear was last read.
   */
  const touchesLinkedRepository = Effect.fnUntraced(function* (
    writtenFrom: ReadonlySet<ProjectId>,
    links: ReadonlyArray<{ readonly projectId: ProjectId; readonly repoKey: string | null }>,
  ) {
    if (links.some(({ projectId }) => writtenFrom.has(projectId))) return true;
    const written = yield* orUnsure(Effect.forEach(writtenFrom, repoKeyOf));
    const linked = yield* Effect.forEach(
      links,
      ({ projectId, repoKey }) => repoKeyOf(projectId).pipe(Effect.orElseSucceed(() => repoKey)),
      { concurrency: "unbounded" },
    );
    return written.some((key) => key !== null && linked.includes(key));
  });

  const authorize: LinearWritePolicy["Service"]["authorize"] = Effect.fn(
    "LinearWritePolicy.authorize",
  )(function* ({ caller, tracker, projectId, namedProjectId, key, issueUrl }) {
    if (tracker !== LINEAR_KIND || caller.kind === "user") return;
    if (caller.kind === "unknown") return yield* unsure();
    const writtenFrom = new Set([projectId, namedProjectId ?? projectId]);
    if (caller.kind === "thread") {
      const membership = yield* orUnsure(store.membershipOf(caller.threadId));
      if (membership !== null) {
        const { allowed, linked } = yield* orUnsure(readSwitch(membership.initiativeId));
        if (allowed) return;
        return yield* refuse(
          caller,
          "This initiative doesn't write to Linear, so nothing was sent.",
          // Without a project the tool has nowhere to suggest to.
          membership.role === "coordinator" && linked ? COORDINATOR_INSTEAD : INSTEAD,
        );
      }
      writtenFrom.add(yield* projectOf(caller.threadId));
    }

    const links = yield* orUnsure(readBlockingLinks);
    if (links.length === 0) return;
    if (yield* touchesLinkedRepository(writtenFrom, links)) {
      return yield* refuse(
        caller,
        "An initiative in this repository doesn't write to Linear, so nothing was sent.",
      );
    }

    if (key === undefined) return;
    // Linear also takes an issue's permanent id where its key goes.
    const known = yield* orUnsure(
      sql<{ readonly url: string | null }>`
        SELECT json_extract(issue_json, '$.url') AS "url" FROM initiative_linear_issues
        WHERE coordinator_thread_id IN ${sql.in(links.map((link) => link.initiativeId))}
          AND presence IN ('in-project', 'not-visible')
          AND lower(${key.trim()}) IN (lower(json_extract(issue_json, '$.identifier')), lower(issue_id))
      `.pipe(NodeSqliteClient.readOnly),
    );
    if (known.length === 0) return;
    // Workspaces reuse keys, so the address tells whether it is the same issue.
    const workspace = issueUrl && workspaceOf(yield* orUnsure(issueUrl));
    const knownIn = known.map(({ url }) => workspaceOf(url ?? ""));
    if (workspace === undefined || knownIn.includes(undefined)) return yield* unsure();
    if (knownIn.includes(workspace)) {
      return yield* refuse(
        caller,
        "This issue belongs to a Linear project whose initiative doesn't write to Linear, so nothing was sent.",
      );
    }
  });

  return LinearWritePolicy.of({ authorize });
});

export const layer = Layer.effect(LinearWritePolicy, make);
