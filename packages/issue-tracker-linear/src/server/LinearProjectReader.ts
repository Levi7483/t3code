/**
 * Reads Linear projects and their issues, and compares a project with an earlier read of it. It
 * cannot write: posting is `LinearProjectWriter`, a separate service.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as LinearApi from "./LinearApi.ts";
import type { LinearReadError } from "./LinearProjectErrors.ts";
import type {
  LinearProject,
  LinearProjectIssue as LinearIssueNode,
} from "./LinearProjects.graphql.ts";
import * as linearPostPreview from "./linearPostPreview.ts";
import * as linearProjectRequests from "./linearProjectRequests.ts";

const PROJECTS_PER_PAGE = 50;
const ISSUES_PER_PAGE = 100;

export interface LinearProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly status: { readonly name: string; readonly type: string };
  readonly archived: boolean;
  readonly updatedAt: string;
}

export interface LinearProjectIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly description: string | null;
  readonly url: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The type is passed on as Linear sends it, including ones T3 doesn't know. */
  readonly state: { readonly name: string; readonly type: string };
  readonly canceledAt: string | null;
  readonly archivedAt: string | null;
  readonly trashed: boolean;
  readonly parentId: string | null;
}

/** The parts of an issue whose change is reported, in the order they are reported. */
const COMPARED_FIELDS = [
  "identifier",
  "title",
  "description",
  "url",
  "state",
  "canceledAt",
  "archivedAt",
  "trashed",
  "parentId",
] as const satisfies ReadonlyArray<keyof LinearProjectIssue>;
export type LinearIssueField = (typeof COMPARED_FIELDS)[number];

export interface LinearProjectRefresh {
  readonly issues: ReadonlyArray<LinearProjectIssue>;
  readonly added: ReadonlyArray<LinearProjectIssue>;
  readonly changed: ReadonlyArray<{
    readonly before: LinearProjectIssue;
    readonly after: LinearProjectIssue;
    readonly fields: ReadonlyArray<LinearIssueField>;
  }>;
  readonly removed: ReadonlyArray<
    | {
        /** Now in another project, or in none. */
        readonly reason: "moved";
        readonly before: LinearProjectIssue;
        readonly after: LinearProjectIssue;
      }
    /** Deleted, or hidden from this API key. */
    | { readonly reason: "not-visible"; readonly before: LinearProjectIssue }
  >;
}

export class LinearProjectReader extends Context.Service<
  LinearProjectReader,
  {
    /** One page. It can hold few projects, or none, and still have a next page. */
    readonly listProjects: (input: {
      readonly search?: string | undefined;
      readonly includeArchived?: boolean | undefined;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<
      {
        readonly projects: ReadonlyArray<LinearProjectSummary>;
        readonly nextCursor: string | null;
      },
      LinearReadError
    >;
    readonly getProject: (input: {
      readonly projectId: string;
    }) => Effect.Effect<LinearProjectSummary, LinearReadError>;
    /** Every issue in the project, archived ones included. */
    readonly listIssues: (input: {
      readonly projectId: string;
    }) => Effect.Effect<ReadonlyArray<LinearProjectIssue>, LinearReadError>;
    /** Reads the project again and says how it differs from `previous`. */
    readonly refreshIssues: (input: {
      readonly projectId: string;
      readonly previous: ReadonlyArray<LinearProjectIssue>;
    }) => Effect.Effect<LinearProjectRefresh, LinearReadError>;
    /** Who a post on this target would come from, and what the target is now. */
    readonly previewPost: (
      target: linearPostPreview.LinearPostTarget,
    ) => Effect.Effect<linearPostPreview.LinearPostPreview, LinearReadError>;
  }
>()("@t3tools/issue-tracker-linear/server/LinearProjectReader") {}

const toSummary = (project: LinearProject): LinearProjectSummary => ({
  id: project.id,
  name: project.name,
  url: project.url,
  status: { name: project.status.name, type: project.status.type },
  archived: project.archivedAt !== null,
  updatedAt: project.updatedAt,
});

const toIssue = (issue: LinearIssueNode): LinearProjectIssue => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  description: issue.description,
  url: issue.url,
  createdAt: issue.createdAt,
  updatedAt: issue.updatedAt,
  state: { name: issue.state.name, type: issue.state.type },
  canceledAt: issue.canceledAt,
  archivedAt: issue.archivedAt,
  trashed: issue.trashed ?? false,
  parentId: issue.parent?.id ?? null,
});

const changedFields = (before: LinearProjectIssue, after: LinearProjectIssue) =>
  COMPARED_FIELDS.filter((field) =>
    field === "state"
      ? before.state.name !== after.state.name || before.state.type !== after.state.type
      : before[field] !== after[field],
  );

/**
 * Every page of an issue connection. An issue Linear repeats is kept once, as last sent. A trashed
 * project counts as deleted, and a page that doesn't lead to the next one fails the read, so a
 * partial list is never taken for a whole one.
 */
const readAllIssues = Effect.fnUntraced(function* <
  Page extends {
    readonly trashed?: boolean | null;
    readonly issues: {
      readonly nodes: ReadonlyArray<LinearIssueNode>;
      readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
    };
  },
>(
  send: linearProjectRequests.Send,
  readPage: (
    linear: linearProjectRequests.LinearClient,
    after: string | null,
  ) => Effect.Effect<Page, LinearApi.LinearCallError, LinearApi.LinearToken>,
) {
  const issues = new Map<string, LinearIssueNode>();
  const cursors = new Set<string | null>([null]);
  let after: string | null = null;
  while (true) {
    const cursor: string | null = after;
    const page: Page = yield* send(
      "read",
      (linear) => readPage(linear, cursor),
      ({ trashed, issues: { pageInfo } }) =>
        trashed === true
          ? "not-found"
          : pageInfo.hasNextPage && cursors.has(pageInfo.endCursor)
            ? "unexpected"
            : undefined,
    );
    for (const issue of page.issues.nodes) issues.set(issue.id, issue);
    if (!page.issues.pageInfo.hasNextPage) return { page, issues };
    after = page.issues.pageInfo.endCursor;
    cursors.add(after);
  }
});

const make = Effect.gen(function* () {
  const requests = yield* linearProjectRequests.make;

  const readProjectIssues = Effect.fnUntraced(function* (
    send: linearProjectRequests.Send,
    projectId: string,
  ) {
    const { page, issues } = yield* readAllIssues(send, (linear, after) =>
      linear
        .T3ProjectIssues({ id: projectId, first: ISSUES_PER_PAGE, after })
        .pipe(Effect.map(({ project }) => project)),
    );
    return {
      projectId: page.id,
      // Linear may list a sub-issue under its parent's project without it being in that project.
      issues: [...issues.values()].filter((issue) => issue.project?.id === page.id).map(toIssue),
    };
  });

  const listProjects = Effect.fn("LinearProjectReader.listProjects")(function* (
    input: Parameters<LinearProjectReader["Service"]["listProjects"]>[0],
  ) {
    const send = yield* requests.open("listProjects");
    const search = input.search?.trim() ?? "";
    const { projects } = yield* send(
      "read",
      (linear) =>
        linear.T3Projects({
          first: PROJECTS_PER_PAGE,
          after: input.cursor ?? null,
          filter: search === "" ? {} : { name: { containsIgnoreCase: search } },
          includeArchived: input.includeArchived ?? false,
        }),
      ({ projects: { pageInfo } }) =>
        pageInfo.hasNextPage && (pageInfo.endCursor === null || pageInfo.endCursor === input.cursor)
          ? "unexpected"
          : undefined,
    );
    return {
      projects: projects.nodes.filter((project) => project.trashed !== true).map(toSummary),
      nextCursor: projects.pageInfo.hasNextPage ? projects.pageInfo.endCursor : null,
    };
  });

  const getProject = Effect.fn("LinearProjectReader.getProject")(function* (input: {
    readonly projectId: string;
  }) {
    const send = yield* requests.open("getProject");
    const { project } = yield* send(
      "read",
      (linear) => linear.T3Project({ id: input.projectId }),
      (answer) => (answer.project.trashed === true ? "not-found" : undefined),
    );
    return toSummary(project);
  });

  const listIssues = Effect.fn("LinearProjectReader.listIssues")(function* (input: {
    readonly projectId: string;
  }) {
    const send = yield* requests.open("listIssues");
    return (yield* readProjectIssues(send, input.projectId)).issues;
  });

  const refreshIssues = Effect.fn("LinearProjectReader.refreshIssues")(function* (
    input: Parameters<LinearProjectReader["Service"]["refreshIssues"]>[0],
  ) {
    const send = yield* requests.open("refreshIssues");
    const { projectId, issues: listed } = yield* readProjectIssues(send, input.projectId);

    const previous = new Map(input.previous.map((issue) => [issue.id, issue]));
    const listedIds = new Set(listed.map((issue) => issue.id));
    const missing = [...previous.values()].filter((issue) => !listedIds.has(issue.id));
    const found = new Map<string, LinearIssueNode>();
    for (const batch of Arr.chunksOf(missing, ISSUES_PER_PAGE)) {
      const ids = batch.map((issue) => issue.id);
      const { issues } = yield* readAllIssues(send, (linear, after) =>
        linear.T3IssuesById({ ids, first: ISSUES_PER_PAGE, after }),
      );
      for (const [id, issue] of issues) found.set(id, issue);
    }

    const issues = [...listed];
    const removed: Array<LinearProjectRefresh["removed"][number]> = [];
    for (const before of missing) {
      const node = found.get(before.id);
      if (node === undefined) removed.push({ reason: "not-visible", before });
      else if (node.project?.id === projectId) issues.push(toIssue(node));
      else removed.push({ reason: "moved", before, after: toIssue(node) });
    }
    return {
      issues,
      added: issues.filter((issue) => !previous.has(issue.id)),
      changed: issues.flatMap((after) => {
        const before = previous.get(after.id);
        const fields = before === undefined ? [] : changedFields(before, after);
        return before === undefined || fields.length === 0 ? [] : [{ before, after, fields }];
      }),
      removed,
    };
  });

  const previewPost = Effect.fn("LinearProjectReader.previewPost")(function* (
    target: linearPostPreview.LinearPostTarget,
  ) {
    const send = yield* requests.open("previewPost");
    return yield* linearPostPreview.readPostPreview(send, target);
  });

  return LinearProjectReader.of({
    listProjects,
    getProject,
    listIssues,
    refreshIssues,
    previewPost,
  });
});

export const layer = Layer.effect(LinearProjectReader, make);
