import * as NodeUtil from "node:util";

import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as LinearApi from "./LinearApi.ts";
import { LinearApiGraphQLGroup } from "./LinearApi.graphql.ts";
import * as LinearProjectReader from "./LinearProjectReader.ts";
import { LinearProjectsGraphQLGroup } from "./LinearProjects.graphql.ts";
import * as LinearProjectWriter from "./LinearProjectWriter.ts";

const NOW = 1_800_000_000_000;
const PROJECT_SLUG = "roadmap-1a2b";
const PROJECT = "3f0c6f0e-8a55-4c0e-9d0b-1f6f5f0a7c11";
const OTHER_PROJECT = "a4c1f3f2-5b7e-4a39-8c55-0d9b6f2e8d22";
const ISSUE = "c9d2b8a1-7e64-4f1b-a3d7-5e8c4b1f9e33";
const OTHER_ISSUE = "e1b7d4c6-2a93-4d58-b6f0-9c3a7e5d2f44";
const POST = "7b9e2d15-4c86-4a7f-8e21-6d5f3c0b8a55";
const OTHER_POST = "2c4f8a63-9d1e-4b57-a0c8-3e7b6f5d1a66";

type Reader = LinearProjectReader.LinearProjectReader["Service"];
type Writer = LinearProjectWriter.LinearProjectWriter["Service"];
type ReadIssue = LinearProjectReader.LinearProjectIssue;

interface Call {
  readonly operation: string;
  readonly query: string;
  readonly variables: Record<string, unknown>;
  readonly authorization: string | undefined;
  readonly http: HttpClientRequest.HttpClientRequest;
}
type Answer = (
  call: Call,
) => Response | Effect.Effect<Response, HttpClientError.HttpClientError, never>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const data = (value: unknown) => json({ data: value });
const refusal = (message: string, code?: unknown, status = 200) =>
  json({ errors: [{ message, ...(code === undefined ? {} : { extensions: { code } }) }] }, status);
const partial = (value: unknown, code: string) =>
  json({ data: value, errors: [{ message: "No", extensions: { code } }] });
const html = (status: number) =>
  new Response("<html>gateway</html>", { status, headers: { "content-type": "text/html" } });
const dropped =
  (cause: (call: Call) => unknown = () => new Error("socket hang up")): Answer =>
  (call) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request: call.http, cause: cause(call) }),
      }),
    );
const silent =
  (started: Deferred.Deferred<void>): Answer =>
  () =>
    Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
const silentBody =
  (started: Deferred.Deferred<void>): Answer =>
  () =>
    Deferred.succeed(started, undefined).pipe(
      Effect.as(
        new Response(new ReadableStream(), { headers: { "content-type": "application/json" } }),
      ),
    );

const storedKey =
  (token: string | null): IssueTrackerHost.IssueTrackerHost["Service"]["credentials"]["get"] =>
  () =>
    Effect.succeed(Option.map(Option.fromNullishOr(token), (key) => ({ token: key, fields: {} })));

/** The service as code that may write to Linear calls it. */
const allowed = <S extends object>(service: S) =>
  Object.fromEntries(
    Object.entries(service).map(
      ([name, call]: [string, (input: never) => Effect.Effect<never>]) => [
        name,
        (input: never) =>
          Effect.provideService(call(input), IssueTrackerHost.IssueTrackerWriteGrant, Effect.void),
      ],
    ),
  ) as S;

/** Both services over one fake Linear, which answers each operation by name. */
const fakeLinear = (answers: Record<string, Answer>, credentials = storedKey("lin_api_stored")) =>
  Effect.gen(function* () {
    const calls: Array<Call> = [];
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          const text =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
          const { query, variables } = JSON.parse(text) as Pick<Call, "query" | "variables">;
          const call: Call = {
            operation: /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "?",
            query,
            variables,
            authorization: request.headers.authorization,
            http: request,
          };
          calls.push(call);
          const answer = answers[call.operation];
          if (answer === undefined) return yield* Effect.die(`Unexpected ${call.operation}`);
          const reply = answer(call);
          return HttpClientResponse.fromWeb(
            request,
            reply instanceof Response ? reply : yield* reply,
          );
        }),
      ),
    );
    const host = Layer.succeed(
      IssueTrackerHost.IssueTrackerHost,
      IssueTrackerHost.IssueTrackerHost.of({ credentials: { get: credentials } }),
    );
    const outside = Layer.merge(http, host);
    const readerContext = yield* Layer.build(
      LinearProjectReader.layer.pipe(Layer.provide(outside)),
    );
    const writerContext = yield* Layer.build(
      LinearProjectWriter.layer.pipe(Layer.provide(outside)),
    );
    const writer = Context.get(writerContext, LinearProjectWriter.LinearProjectWriter);
    return {
      calls,
      operations: () => calls.map((call) => call.operation),
      readerContext,
      writerContext,
      reader: Context.get(readerContext, LinearProjectReader.LinearProjectReader),
      writer: allowed(writer),
      ungrantedWriter: writer,
    };
  });

/** Linear names an end cursor on its last page too. */
const connection = (nodes: ReadonlyArray<unknown>, next: string | null = null) => ({
  nodes,
  pageInfo: {
    hasNextPage: next !== null,
    endCursor: next ?? (nodes.length === 0 ? null : "cur_end"),
  },
});
const pageAfter = (pages: ReadonlyArray<ReadonlyArray<unknown>>, after: unknown) => {
  const index = after === null ? 0 : Number(String(after).slice("cur_".length));
  return connection(pages[index] ?? [], index + 1 < pages.length ? `cur_${index + 1}` : null);
};

const linearProject = (overrides: Record<string, unknown> = {}) => ({
  id: PROJECT,
  name: "Roadmap",
  url: "https://linear.app/acme/project/roadmap-1a2b",
  status: { name: "Building", type: "started" },
  archivedAt: null,
  trashed: null,
  updatedAt: "2026-07-02T00:00:00.000Z",
  ...overrides,
});
const readProject = {
  id: PROJECT,
  name: "Roadmap",
  url: "https://linear.app/acme/project/roadmap-1a2b",
  status: { name: "Building", type: "started" },
  archived: false,
  updatedAt: "2026-07-02T00:00:00.000Z",
};

type LinearIssueNode = ReturnType<typeof linearIssue>;
const linearIssue = (number: number, overrides: Record<string, unknown> = {}) => ({
  id: `iss_${number}`,
  identifier: `ENG-${number}`,
  title: `Issue ${number}`,
  description: `Details ${number}`,
  url: `https://linear.app/acme/issue/ENG-${number}`,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-02T00:00:00.000Z",
  canceledAt: null,
  archivedAt: null as unknown,
  trashed: null,
  state: { name: "In Progress", type: "started" },
  parent: null,
  project: { id: PROJECT },
  ...overrides,
});
const readIssue = (number: number, overrides: Partial<ReadIssue> = {}): ReadIssue => ({
  id: `iss_${number}`,
  identifier: `ENG-${number}`,
  title: `Issue ${number}`,
  description: `Details ${number}`,
  url: `https://linear.app/acme/issue/ENG-${number}`,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-02T00:00:00.000Z",
  state: { name: "In Progress", type: "started" },
  canceledAt: null,
  archivedAt: null,
  trashed: false,
  parentId: null,
  ...overrides,
});

/** Linear leaves archived issues out unless the query asks for them. */
const visible = (call: Call, issues: ReadonlyArray<LinearIssueNode>) =>
  /includeArchived:\s*true/.test(call.query)
    ? issues
    : issues.filter((issue) => issue.archivedAt === null);
/** `createdAt` is also Linear's default. */
const requestedOrder = (call: Call) => /orderBy:\s*(\w+)/.exec(call.query)?.[1] ?? "createdAt";
const projectIssues =
  (...pages: ReadonlyArray<ReadonlyArray<LinearIssueNode>>): Answer =>
  (call) =>
    data({
      project: {
        id: PROJECT,
        trashed: null,
        issues: pageAfter(
          pages.map((page) => visible(call, page)),
          call.variables.after,
        ),
      },
    });
const issuesById =
  (...issues: ReadonlyArray<LinearIssueNode>): Answer =>
  (call) => {
    const ids = call.variables.ids as ReadonlyArray<string>;
    return data({
      issues: connection(visible(call, issues).filter((issue) => ids.includes(issue.id))),
    });
  };

const ERROR_FIELDS = [
  "_tag",
  "operation",
  "reason",
  "message",
  "status",
  "code",
  "retryAt",
  "problem",
  "networkCode",
  "field",
  "postId",
  "cause",
  "lookupFailure",
] as const;
/** Everything a caller can read off a failure, so an unexpected field shows up too. */
const described = (error: object): Record<string, unknown> => {
  return Object.fromEntries(
    ERROR_FIELDS.map((field) => [field, Reflect.get(error, field) as unknown] as const)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => [
        field,
        typeof value === "object" && value !== null ? described(value) : value,
      ]),
  );
};
const outcome = <A, E extends object, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.match({ onFailure: described, onSuccess: (value): unknown => value }));

const NOT_CONNECTED = {
  _tag: "LinearNotConnectedError",
  message: "No Linear API key is saved for this account. Connect Linear in Settings.",
};
const KEY_REJECTED = {
  _tag: "LinearKeyRejectedError",
  message: "Linear rejected the API key.",
};
const ACCESS_DENIED = {
  _tag: "LinearAccessDeniedError",
  message: "This Linear API key does not have access to do that.",
};
const NOT_FOUND = {
  _tag: "LinearNotFoundError",
  message: "Linear could not find it. It may have been deleted, or be hidden from this API key.",
};
const RATE_LIMITED = {
  _tag: "LinearRateLimitedError",
  message: "Linear's rate limit was reached.",
};
const REFUSED = { _tag: "LinearRequestRefusedError", message: "Linear refused the request." };
const UNEXPECTED = {
  _tag: "LinearUnexpectedAnswerError",
  message: "Linear sent an answer T3 could not read.",
};
const UNREACHABLE = {
  _tag: "LinearUnavailableError",
  message: "Linear could not be reached.",
  problem: "network",
};
const TIMED_OUT = {
  _tag: "LinearUnavailableError",
  message: "Linear did not answer within 30 seconds.",
  problem: "timeout",
};
const serverError = (status: number) => ({
  _tag: "LinearUnavailableError",
  message: `Linear had a server error (HTTP ${status}).`,
  problem: "server-error",
  status,
});
const POST_NOT_FOUND = {
  _tag: "LinearPostNotFoundError",
  message:
    "Linear's answer was lost and the post was not found. Retrying with the same id is safe.",
  postId: POST,
};
const OUTCOME_UNKNOWN = {
  _tag: "LinearPostOutcomeUnknownError",
  message: "T3 could not confirm whether the post went through. Retry with the same id.",
  postId: POST,
};
const ID_IN_USE = {
  _tag: "LinearPostIdInUseError",
  message:
    "This post id is already used somewhere else in Linear. Nothing was confirmed as posted.",
  postId: POST,
};

const COMMENT_URL = "https://linear.app/acme/issue/ENG-1#comment-7b9e2d15";
const UPDATE_URL = "https://linear.app/acme/project/roadmap-1a2b/updates/7b9e2d15";
const linearComment = (issueId: string | null, id = POST) => ({
  id,
  url: COMMENT_URL,
  issue: issueId === null ? null : { id: issueId },
});
const linearUpdate = (projectId: string, id = POST) => ({
  id,
  url: UPDATE_URL,
  project: { id: projectId },
});

/** The two ways to post, each with the answers Linear would give it. */
const COMMENT = {
  operation: "postComment",
  mutation: "T3CommentPost",
  lookup: "T3PostedComment",
  url: COMMENT_URL,
  nothing: { commentCreate: null },
  post: (writer: Writer) => writer.postComment({ id: POST, issueId: ISSUE, body: "Shipped" }),
  created: (success: boolean, where: "target" | "elsewhere") => ({
    commentCreate: { success, comment: linearComment(where === "target" ? ISSUE : OTHER_ISSUE) },
  }),
  found: (where: "target" | "elsewhere", id = POST) => ({
    comment: linearComment(where === "target" ? ISSUE : OTHER_ISSUE, id),
  }),
};
const UPDATE = {
  operation: "postProjectUpdate",
  mutation: "T3ProjectUpdatePost",
  lookup: "T3PostedProjectUpdate",
  url: UPDATE_URL,
  nothing: { projectUpdateCreate: null },
  post: (writer: Writer) =>
    writer.postProjectUpdate({ id: POST, projectId: PROJECT, body: "Shipped" }),
  created: (success: boolean, where: "target" | "elsewhere") => ({
    projectUpdateCreate: {
      success,
      projectUpdate: linearUpdate(where === "target" ? PROJECT : OTHER_PROJECT),
    },
  }),
  found: (where: "target" | "elsewhere", id = POST) => ({
    projectUpdate: linearUpdate(where === "target" ? PROJECT : OTHER_PROJECT, id),
  }),
};
const POSTS = [COMMENT, UPDATE];

describe("LinearProjectReader", () => {
  it.effect("lists projects one page at a time", () =>
    Effect.gen(function* () {
      const archived = linearProject({
        id: "prj_archived",
        archivedAt: "2026-06-01T00:00:00.000Z",
        status: { name: "Shipped", type: "completed" },
      });
      const trashed = linearProject({ id: "prj_trashed", trashed: true });
      const pages = [[linearProject(), archived, trashed], [linearProject({ id: "prj_last" })]];
      const { reader, calls } = yield* fakeLinear({
        T3Projects: ({ variables }) =>
          data({
            projects: pageAfter(
              pages.map((page) =>
                page.filter((node) => variables.includeArchived || node.archivedAt === null),
              ),
              variables.after,
            ),
          }),
      });

      expect(yield* reader.listProjects({})).toEqual({
        projects: [readProject],
        nextCursor: "cur_1",
      });
      expect(yield* reader.listProjects({ cursor: "cur_1", search: "  " })).toEqual({
        projects: [{ ...readProject, id: "prj_last" }],
        nextCursor: null,
      });
      expect(yield* reader.listProjects({ includeArchived: true, search: " RoadMap " })).toEqual({
        projects: [
          readProject,
          {
            ...readProject,
            id: "prj_archived",
            archived: true,
            status: { name: "Shipped", type: "completed" },
          },
        ],
        nextCursor: "cur_1",
      });
      expect(calls.map((call) => call.variables)).toEqual([
        { first: 50, after: null, filter: {}, includeArchived: false },
        { first: 50, after: "cur_1", filter: {}, includeArchived: false },
        {
          first: 50,
          after: null,
          filter: { name: { containsIgnoreCase: "RoadMap" } },
          includeArchived: true,
        },
      ]);

      // By updated time, a project edited between pages would be skipped.
      expect(calls.map(requestedOrder)).toEqual(["createdAt", "createdAt", "createdAt"]);

      const none = yield* fakeLinear({ T3Projects: () => data({ projects: connection([]) }) });
      expect(yield* none.reader.listProjects({ search: "nothing" })).toEqual({
        projects: [],
        nextCursor: null,
      });
    }),
  );

  it.effect("reads every issue in a project once", () =>
    Effect.gen(function* () {
      const { reader, calls } = yield* fakeLinear({
        T3ProjectIssues: projectIssues(
          [linearIssue(1), linearIssue(2, { parent: { id: "iss_1" } })],
          [
            // Repeated because the list shifted between pages; the later copy is the current one.
            linearIssue(1, { title: "Renamed" }),
            linearIssue(3, { parent: { id: "iss_1" }, project: null }),
            linearIssue(4, { parent: { id: "iss_1" }, project: { id: OTHER_PROJECT } }),
            linearIssue(5, {
              state: { name: "Canceled", type: "canceled" },
              canceledAt: "2026-07-03T00:00:00.000Z",
            }),
          ],
          [
            linearIssue(6, { archivedAt: "2026-07-04T00:00:00.000Z", description: null }),
            linearIssue(7, { trashed: true, state: { name: "Odd", type: "brand-new-type" } }),
          ],
        ),
      });

      expect(yield* reader.listIssues({ projectId: PROJECT })).toEqual([
        readIssue(1, { title: "Renamed" }),
        readIssue(2, { parentId: "iss_1" }),
        readIssue(5, {
          state: { name: "Canceled", type: "canceled" },
          canceledAt: "2026-07-03T00:00:00.000Z",
        }),
        readIssue(6, { archivedAt: "2026-07-04T00:00:00.000Z", description: null }),
        readIssue(7, { trashed: true, state: { name: "Odd", type: "brand-new-type" } }),
      ]);
      expect(calls.map((call) => call.variables)).toEqual([
        { id: PROJECT, first: 100, after: null },
        { id: PROJECT, first: 100, after: "cur_1" },
        { id: PROJECT, first: 100, after: "cur_2" },
      ]);

      const day = (number: number) => `2026-07-0${number}T00:00:00.000Z`;
      let stored = [1, 2, 3, 4].map((number) => ({
        createdAt: day(number),
        node: linearIssue(number, { updatedAt: day(number) }),
      }));
      // Newest first by the requested field, two at a time; the oldest is edited after page one.
      const edited = yield* fakeLinear({
        T3ProjectIssues: (call) => {
          const { after } = call.variables;
          const rest = stored
            .map(({ createdAt, node }) => ({
              node,
              at: requestedOrder(call) === "updatedAt" ? node.updatedAt : createdAt,
            }))
            .filter(({ at }) => after === null || at < String(after))
            .toSorted((left, right) => right.at.localeCompare(left.at));
          const page = rest.slice(0, 2);
          stored = stored.map((issue) =>
            issue.createdAt === day(1)
              ? { ...issue, node: linearIssue(1, { updatedAt: day(9), title: "Edited" }) }
              : issue,
          );
          return data({
            project: {
              id: PROJECT,
              trashed: null,
              issues: connection(
                page.map(({ node }) => node),
                rest.length > 2 ? (page.at(-1)?.at ?? null) : null,
              ),
            },
          });
        },
      });
      expect(yield* edited.reader.listIssues({ projectId: PROJECT })).toEqual([
        readIssue(4, { updatedAt: day(4) }),
        readIssue(3, { updatedAt: day(3) }),
        readIssue(2, { updatedAt: day(2) }),
        readIssue(1, { updatedAt: day(9), title: "Edited" }),
      ]);

      const empty = yield* fakeLinear({ T3ProjectIssues: projectIssues([]) });
      expect(yield* empty.reader.listIssues({ projectId: PROJECT })).toEqual([]);
    }),
  );

  it.effect("reads an archived project and its issues", () =>
    Effect.gen(function* () {
      const archivedAt = "2026-06-01T00:00:00.000Z";
      const { reader, calls } = yield* fakeLinear({
        T3Project: () => data({ project: linearProject({ archivedAt }) }),
        T3ProjectIssues: projectIssues([linearIssue(1, { archivedAt })]),
      });
      expect(yield* reader.getProject({ projectId: PROJECT })).toEqual({
        ...readProject,
        archived: true,
      });
      expect(calls[0]?.variables).toEqual({ id: PROJECT });
      const issues = [readIssue(1, { archivedAt })];
      expect(yield* reader.listIssues({ projectId: PROJECT })).toEqual(issues);
      // Linear also finds a project by the slug in its URL; its issues still name the id.
      expect(yield* reader.listIssues({ projectId: PROJECT_SLUG })).toEqual(issues);
    }),
  );

  it.effect("reports what changed since the last read", () =>
    Effect.gen(function* () {
      const later = "2026-07-09T00:00:00.000Z";
      const elsewhere = { project: { id: OTHER_PROJECT } };
      type Fields = ReadonlyArray<LinearProjectReader.LinearIssueField>;
      const nothing = { added: [], changed: [], removed: [], lookups: [] };
      const lookups = [["iss_2"]];
      const both = [readIssue(1), readIssue(2)];
      const changed = (after: ReadIssue, fields: Fields, before = readIssue(2)) => ({
        issues: [readIssue(1), after],
        changed: [{ before, after, fields }],
      });
      const removed = (entry: Record<string, unknown>) => ({
        lookups,
        issues: [readIssue(1)],
        removed: [{ before: readIssue(2), ...entry }],
      });
      // Overrides that read the same as Linear sends them.
      const fieldChanges: ReadonlyArray<readonly [fields: Fields, sent: Partial<ReadIssue>]> = [
        [["identifier"], { identifier: "OPS-9" }],
        [["title"], { title: "issue 2" }],
        [["description"], { description: null }],
        [["url"], { url: "https://linear.app/b" }],
        [["state"], { state: { name: "Review", type: "started" } }],
        [["state"], { state: { name: "In Progress", type: "unstarted" } }],
        [["canceledAt"], { canceledAt: later }],
        [["archivedAt"], { archivedAt: later }],
        [["trashed"], { trashed: true }],
        [
          ["title", "state", "canceledAt"],
          {
            canceledAt: later,
            state: { name: "Canceled", type: "canceled" },
            title: "Dropped",
            updatedAt: later,
          },
        ],
      ];
      // Issue 1 is in both reads, unchanged; each case is about issue 2.
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly previous?: ReadonlyArray<ReadIssue>;
        readonly now?: LinearIssueNode;
        readonly found?: LinearIssueNode;
        readonly expected: Record<string, unknown>;
      }> = [
        {
          name: "new in the project",
          previous: [],
          now: linearIssue(2),
          expected: { issues: both, added: [readIssue(2)] },
        },
        { name: "nothing changed", now: linearIssue(2), expected: { issues: both } },
        {
          name: "only the updated time differs",
          now: linearIssue(2, { updatedAt: later }),
          expected: { issues: [readIssue(1), readIssue(2, { updatedAt: later })] },
        },
        {
          name: "listed twice in the last read",
          previous: [readIssue(2, { title: "Older" }), readIssue(2)],
          now: linearIssue(2),
          expected: { issues: both },
        },
        ...fieldChanges.map(([fields, sent]) => ({
          name: `changed ${JSON.stringify(sent)}`,
          now: linearIssue(2, sent),
          expected: changed(readIssue(2, sent), fields),
        })),
        {
          name: "given a parent",
          now: linearIssue(2, { parent: { id: "iss_1" } }),
          expected: changed(readIssue(2, { parentId: "iss_1" }), ["parentId"]),
        },
        {
          name: "taken out of the trash",
          previous: [readIssue(2, { trashed: true })],
          now: linearIssue(2, { trashed: false }),
          expected: changed(readIssue(2), ["trashed"], readIssue(2, { trashed: true })),
        },
        {
          name: "moved to another project",
          found: linearIssue(2, { ...elsewhere, title: "Theirs" }),
          expected: removed({ reason: "moved", after: readIssue(2, { title: "Theirs" }) }),
        },
        {
          name: "moved to no project, then archived",
          found: linearIssue(2, { project: null, archivedAt: later }),
          expected: removed({ reason: "moved", after: readIssue(2, { archivedAt: later }) }),
        },
        {
          name: "moved, but still listed under its parent",
          now: linearIssue(2, elsewhere),
          found: linearIssue(2, elsewhere),
          expected: removed({ reason: "moved", after: readIssue(2) }),
        },
        {
          name: "missed by the list but still in the project",
          found: linearIssue(2),
          expected: { lookups, issues: both },
        },
        {
          name: "missed by the list, still in the project, and trashed",
          found: linearIssue(2, { trashed: true }),
          expected: { lookups, ...changed(readIssue(2, { trashed: true }), ["trashed"]) },
        },
        { name: "not found by id", expected: removed({ reason: "not-visible" }) },
      ];

      const results = yield* Effect.forEach(
        cases,
        ({ name, previous = [readIssue(2)], now, found }) =>
          Effect.gen(function* () {
            const { reader, calls } = yield* fakeLinear({
              T3ProjectIssues: projectIssues([linearIssue(1), ...(now === undefined ? [] : [now])]),
              T3IssuesById: issuesById(...(found === undefined ? [] : [found])),
            });
            const refresh = yield* reader.refreshIssues({
              projectId: PROJECT,
              previous: [readIssue(1), ...previous],
            });
            const asked = calls.filter((call) => call.operation === "T3IssuesById");
            return { name, ...refresh, lookups: asked.map((call) => call.variables.ids) };
          }),
      );
      expect(results).toEqual(
        cases.map(({ name, expected }) => ({ name, ...nothing, ...expected })),
      );

      const first = yield* fakeLinear({
        T3ProjectIssues: projectIssues([linearIssue(1)], [linearIssue(2)]),
      });
      expect(yield* first.reader.refreshIssues({ projectId: PROJECT, previous: [] })).toEqual({
        issues: both,
        added: both,
        changed: [],
        removed: [],
      });
    }),
  );

  it.effect("looks up every missing issue, however many there are", () =>
    Effect.gen(function* () {
      const numbers = Array.from({ length: 101 }, (_, index) => index + 1);
      const firstIds = numbers.slice(0, 100).map((number) => `iss_${number}`);
      const { reader, calls } = yield* fakeLinear({
        T3ProjectIssues: projectIssues([]),
        T3IssuesById: ({ variables }) => {
          const ids = variables.ids as ReadonlyArray<string>;
          return data({
            issues: ids.includes("iss_101")
              ? connection([linearIssue(101, { project: null })])
              : pageAfter([[linearIssue(2)], [linearIssue(100)]], variables.after),
          });
        },
      });
      const refresh = yield* reader.refreshIssues({
        projectId: PROJECT_SLUG,
        previous: numbers.map((number) => readIssue(number)),
      });
      expect(refresh).toEqual({
        issues: [readIssue(2), readIssue(100)],
        added: [],
        changed: [],
        removed: [
          ...numbers
            .slice(0, 99)
            .filter((number) => number !== 2)
            .map((number) => ({ reason: "not-visible", before: readIssue(number) })),
          { reason: "moved", before: readIssue(101), after: readIssue(101) },
        ],
      });
      expect(calls.slice(1).map((call) => call.variables)).toEqual([
        { ids: firstIds, first: 100, after: null },
        { ids: firstIds, first: 100, after: "cur_1" },
        { ids: ["iss_101"], first: 100, after: null },
      ]);
    }),
  );

  it.effect("fails a read whole when any page or lookup fails", () =>
    Effect.gen(function* () {
      const threePages = projectIssues([linearIssue(1)], [linearIssue(2)], [linearIssue(3)]);
      const limitedOnThird: Answer = (call) =>
        call.variables.after === "cur_2" ? json({}, 429) : threePages(call);
      const noCursor = {
        nodes: [linearIssue(1)],
        pageInfo: { hasNextPage: true, endCursor: null },
      };
      const list = (reader: Reader) => reader.listIssues({ projectId: PROJECT });
      const refresh = (reader: Reader) =>
        reader.refreshIssues({ projectId: PROJECT, previous: [readIssue(1), readIssue(9)] });
      const cases: ReadonlyArray<
        readonly [
          name: string,
          read: (reader: Reader) => Effect.Effect<unknown, object>,
          answers: Record<string, Answer>,
          operation: string,
          error: string,
          requests: number,
        ]
      > = [
        [
          "list, page 3",
          list,
          { T3ProjectIssues: limitedOnThird },
          "listIssues",
          RATE_LIMITED._tag,
          3,
        ],
        [
          "refresh, page 3",
          refresh,
          { T3ProjectIssues: limitedOnThird },
          "refreshIssues",
          RATE_LIMITED._tag,
          3,
        ],
        [
          "refresh, lookup",
          refresh,
          { T3ProjectIssues: projectIssues([linearIssue(1)]), T3IssuesById: () => html(503) },
          "refreshIssues",
          "LinearUnavailableError",
          2,
        ],
        [
          "projects without a cursor",
          (reader) => reader.listProjects({}),
          { T3Projects: () => data({ projects: { ...noCursor, nodes: [linearProject()] } }) },
          "listProjects",
          UNEXPECTED._tag,
          1,
        ],
        [
          "projects leading back to the page asked for",
          (reader) => reader.listProjects({ cursor: "cur_1" }),
          { T3Projects: () => data({ projects: connection([linearProject()], "cur_1") }) },
          "listProjects",
          UNEXPECTED._tag,
          1,
        ],
        [
          "issues without a cursor",
          list,
          {
            T3ProjectIssues: () =>
              data({ project: { id: PROJECT, trashed: null, issues: noCursor } }),
          },
          "listIssues",
          UNEXPECTED._tag,
          1,
        ],
        [
          "lookup without a cursor",
          refresh,
          {
            T3ProjectIssues: projectIssues([linearIssue(1)]),
            T3IssuesById: () => data({ issues: { ...noCursor, nodes: [] } }),
          },
          "refreshIssues",
          UNEXPECTED._tag,
          2,
        ],
        [
          "a cursor already used",
          list,
          {
            T3ProjectIssues: () =>
              data({
                project: {
                  id: PROJECT,
                  trashed: null,
                  issues: connection([linearIssue(1)], "cur_1"),
                },
              }),
          },
          "listIssues",
          UNEXPECTED._tag,
          2,
        ],
      ];
      const results = yield* Effect.forEach(cases, ([name, read, answers]) =>
        Effect.gen(function* () {
          const { reader, calls } = yield* fakeLinear(answers);
          return [name, yield* outcome(read(reader)), calls.length];
        }),
      );
      expect(results).toMatchObject(
        cases.map(([name, , , operation, _tag, requests]) => [name, { _tag, operation }, requests]),
      );
    }),
  );

  it.effect("reports a deleted or hidden project as not found, with nothing removed", () =>
    Effect.gen(function* () {
      const gone: Answer = () => refusal("Entity not found: Project", "INPUT_ERROR", 400);
      const trashed: Record<string, Answer> = {
        T3Project: () => data({ project: linearProject({ trashed: true }) }),
        T3ProjectIssues: () =>
          data({
            project: { id: PROJECT, trashed: true, issues: connection([linearIssue(1)]) },
          }),
      };
      const results = yield* Effect.forEach(
        [{ T3Project: gone, T3ProjectIssues: gone }, trashed],
        (answers) =>
          Effect.gen(function* () {
            const { reader, operations } = yield* fakeLinear(answers);
            const errors = yield* Effect.forEach(
              [
                reader.getProject({ projectId: PROJECT }),
                reader.listIssues({ projectId: PROJECT }),
                reader.refreshIssues({ projectId: PROJECT, previous: [readIssue(9)] }),
              ],
              (read) => outcome<unknown, object, never>(read),
            );
            return { errors, operations: operations() };
          }),
      );
      const expected = {
        errors: ["getProject", "listIssues", "refreshIssues"].map((operation) => ({
          ...NOT_FOUND,
          operation,
        })),
        operations: ["T3Project", "T3ProjectIssues", "T3ProjectIssues"],
      };
      expect(results).toMatchObject([expected, expected]);
    }),
  );

  it.effect("says what happened for each kind of failure", () =>
    Effect.gen(function* () {
      const connectionRefused = () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
        });
      const cases: ReadonlyArray<
        readonly [name: string, answer: Answer, error: Record<string, unknown>]
      > = [
        ["401", () => html(401), { ...KEY_REJECTED, status: 401 }],
        [
          "authentication code",
          () => refusal("No", "AUTHENTICATION_ERROR", 400),
          { ...KEY_REJECTED, status: 400, code: "AUTHENTICATION_ERROR" },
        ],
        ["403", () => json({}, 403), { ...ACCESS_DENIED, status: 403 }],
        [
          "forbidden code",
          () => refusal("No", "FORBIDDEN"),
          { ...ACCESS_DENIED, status: 200, code: "FORBIDDEN" },
        ],
        [
          "not found by code",
          () => refusal("No", "ENTITY_NOT_FOUND"),
          { ...NOT_FOUND, status: 200, code: "ENTITY_NOT_FOUND" },
        ],
        [
          "not found by its text",
          () => refusal("Entity not found: Project"),
          { ...NOT_FOUND, status: 200 },
        ],
        ["429", () => html(429), { ...RATE_LIMITED, status: 429 }],
        [
          "rate limit code on a later error",
          () =>
            json(
              {
                errors: [
                  { message: "No", extensions: { code: "INPUT_ERROR" } },
                  { message: "Slow down", extensions: { code: "RATELIMITED" } },
                ],
              },
              400,
            ),
          { ...RATE_LIMITED, status: 400, code: "RATELIMITED" },
        ],
        ["network failure", dropped(), UNREACHABLE],
        [
          "network failure with a system code",
          dropped(connectionRefused),
          {
            ...UNREACHABLE,
            message: "Linear could not be reached (ECONNREFUSED).",
            networkCode: "ECONNREFUSED",
          },
        ],
        [
          "rate limit code beside data",
          () => partial({ project: linearProject() }, "RATELIMITED"),
          { ...RATE_LIMITED, status: 200, code: "RATELIMITED" },
        ],
        [
          "authentication code beside data",
          () => partial({ project: linearProject() }, "AUTHENTICATION_ERROR"),
          { ...KEY_REJECTED, status: 200, code: "AUTHENTICATION_ERROR" },
        ],
        ["500", () => json({}, 500), serverError(500)],
        ["504", () => html(504), serverError(504)],
        ["599", () => html(599), serverError(599)],
        ["502 almost shaped like GraphQL", () => json({ errors: [{}] }, 502), serverError(502)],
        [
          "503 with a GraphQL error",
          () => refusal("Upstream service not found", "INTERNAL_SERVER_ERROR", 503),
          { ...serverError(503), code: "INTERNAL_SERVER_ERROR" },
        ],
        [
          "an unknown code",
          () => refusal("Bad", "BRAND_NEW_CODE", 400),
          { ...REFUSED, status: 400, code: "BRAND_NEW_CODE" },
        ],
        [
          "a code starting with a digit",
          () => refusal("Bad", "2FA_REQUIRED"),
          { ...REFUSED, status: 200, code: "2FA_REQUIRED" },
        ],
        [
          "a code starting with an underscore",
          () => refusal("Bad", "_NO_ACCESS"),
          { ...REFUSED, status: 200, code: "_NO_ACCESS" },
        ],
        [
          "a code of 65 characters",
          () => refusal("Bad", `LONG_${"X".repeat(60)}`),
          { ...REFUSED, status: 200, code: `LONG_${"X".repeat(60)}` },
        ],
        ["a code of digits", () => refusal("Bad", "1234"), { ...REFUSED, status: 200 }],
        ["a code of underscores", () => refusal("Bad", "___"), { ...REFUSED, status: 200 }],
        ["no code", () => refusal("Bad"), { ...REFUSED, status: 200 }],
        ["a code that is not text", () => refusal("Bad", 42), { ...REFUSED, status: 200 }],
        [
          "a code that is not upper case",
          () => refusal("Bad", "Shipped"),
          { ...REFUSED, status: 200 },
        ],
        ["a code that is prose", () => refusal("Bad", "my issue"), { ...REFUSED, status: 200 }],
        [
          "bad JSON",
          () => new Response("{", { headers: { "content-type": "application/json" } }),
          { ...UNEXPECTED, status: 200 },
        ],
        ["the wrong shape", () => data({ project: { id: 1 } }), { ...UNEXPECTED, status: 200 }],
        ["no data", () => data(null), { ...UNEXPECTED, status: 200 }],
        ["a page instead of an answer", () => html(200), { ...UNEXPECTED, status: 200 }],
        ["404 from something else", () => html(404), { ...UNEXPECTED, status: 404 }],
      ];
      const results = yield* Effect.forEach(cases, ([name, answer]) =>
        Effect.gen(function* () {
          const { reader, calls } = yield* fakeLinear({ T3Project: answer });
          const error = yield* Effect.flip(reader.getProject({ projectId: PROJECT }));
          return [name, described(error), calls.length];
        }),
      );
      expect(results).toEqual(
        cases.map(([name, , error]) => [name, { operation: "getProject", ...error }, 1]),
      );

      const unconnected = yield* fakeLinear({}, storedKey(null));
      expect(yield* outcome(unconnected.reader.listProjects({}))).toEqual({
        ...NOT_CONNECTED,
        operation: "listProjects",
      });
      const unreadable = yield* fakeLinear({}, () =>
        Effect.fail(
          new IssueTrackerError({
            tracker: IssueTrackerKind.make("linear"),
            operation: "credentials",
            reason: "failed",
            detail: "The stored credential could not be read.",
          }),
        ),
      );
      expect(yield* outcome(unreadable.reader.listProjects({}))).toMatchObject({
        _tag: "LinearKeyUnreadableError",
        operation: "listProjects",
        message: "The saved Linear API key could not be read on this server.",
        cause: { _tag: "IssueTrackerError" },
      });
      expect([...unconnected.calls, ...unreadable.calls]).toEqual([]);
    }),
  );

  it.effect("says when to retry after a rate limit", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const soon = String(NOW + 60_000);
      const later = String(NOW + 90_000);
      const latest = String(NOW + 3_600_000);
      const cases: ReadonlyArray<
        readonly [name: string, headers: Record<string, string>, retryAt: number | undefined]
      > = [
        [
          "Retry-After wins",
          {
            "retry-after": "30",
            "x-ratelimit-requests-remaining": "0",
            "x-ratelimit-requests-reset": soon,
          },
          NOW + 30_000,
        ],
        [
          "the limit that ran out, not the later one",
          {
            "x-ratelimit-requests-remaining": "12",
            "x-ratelimit-requests-reset": latest,
            "x-ratelimit-complexity-remaining": "0",
            "x-ratelimit-complexity-reset": soon,
          },
          NOW + 60_000,
        ],
        [
          "an endpoint's own limit",
          {
            "x-ratelimit-requests-remaining": "12",
            "x-ratelimit-requests-reset": latest,
            "x-ratelimit-endpoint-requests-remaining": "0",
            "x-ratelimit-endpoint-requests-reset": later,
          },
          NOW + 90_000,
        ],
        [
          "both ran out",
          {
            "x-ratelimit-requests-remaining": "0",
            "x-ratelimit-requests-reset": later,
            "x-ratelimit-complexity-remaining": "0",
            "x-ratelimit-complexity-reset": soon,
          },
          NOW + 90_000,
        ],
        [
          "neither says it ran out",
          { "x-ratelimit-requests-reset": soon, "x-ratelimit-complexity-reset": later },
          NOW + 90_000,
        ],
        [
          "the one that ran out has no reset time",
          {
            "x-ratelimit-requests-remaining": "0",
            "x-ratelimit-complexity-remaining": "4",
            "x-ratelimit-complexity-reset": later,
          },
          NOW + 90_000,
        ],
        [
          "an unreadable Retry-After",
          { "retry-after": "soon", "x-ratelimit-requests-reset": soon },
          NOW + 60_000,
        ],
        ["a reset that has passed", { "x-ratelimit-requests-reset": String(NOW - 1) }, undefined],
        ["an unreadable reset", { "x-ratelimit-requests-reset": "soon" }, undefined],
        ["no headers", {}, undefined],
      ];
      const results = yield* Effect.forEach(cases, ([name, headers]) =>
        Effect.gen(function* () {
          const { reader } = yield* fakeLinear({ T3Project: () => json({}, 429, headers) });
          const error = yield* Effect.flip(reader.getProject({ projectId: PROJECT }));
          return [name, error._tag === "LinearRateLimitedError" ? error.retryAt : error._tag];
        }),
      );
      expect(results).toEqual(cases.map(([name, , retryAt]) => [name, retryAt]));
    }),
  );

  it.effect("gives up on a read after 30 seconds without a whole answer", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach([silent, silentBody], (reply) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const { reader } = yield* fakeLinear({ T3Project: reply(started) });
          const reading = yield* Effect.forkChild(
            outcome(reader.getProject({ projectId: PROJECT })),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("29999 millis");
          const early = reading.pollUnsafe();
          yield* TestClock.adjust("1 millis");
          return [early, yield* Fiber.join(reading)];
        }),
      );
      expect(results).toEqual([
        [undefined, { ...TIMED_OUT, operation: "getProject" }],
        [undefined, { ...TIMED_OUT, operation: "getProject", status: 200 }],
      ]);
    }),
  );
});

describe("LinearProjectWriter", () => {
  it.effect("posts once and returns the post's id and URL", () =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeLinear({
        T3CommentPost: () => data(COMMENT.created(true, "target")),
        T3ProjectUpdatePost: () => data(UPDATE.created(true, "target")),
      });
      const body = "  Shipped **it**\n";
      const comment = { id: POST, issueId: ISSUE, body };
      const update = { id: POST, projectId: PROJECT, body };
      const results = [
        yield* writer.postComment(comment),
        // Linear answers in lower case, whichever way the caller wrote the id.
        yield* writer.postComment({ ...comment, issueId: ISSUE.toUpperCase() }),
        yield* writer.postProjectUpdate(update),
        yield* writer.postProjectUpdate({ ...update, health: "onTrack" }),
        yield* writer.postProjectUpdate({ ...update, health: "atRisk" }),
        yield* writer.postProjectUpdate({ ...update, health: "offTrack" }),
      ];
      const commented = { id: POST, url: COMMENT_URL, alreadyPosted: false };
      const updated = { id: POST, url: UPDATE_URL, alreadyPosted: false };
      expect(results).toEqual([commented, commented, updated, updated, updated, updated]);
      expect(calls.map((call) => [call.operation, call.variables])).toEqual([
        ["T3CommentPost", { input: comment }],
        ["T3CommentPost", { input: { ...comment, issueId: ISSUE.toUpperCase() } }],
        ["T3ProjectUpdatePost", { input: update }],
        ["T3ProjectUpdatePost", { input: { ...update, health: "onTrack" } }],
        ["T3ProjectUpdatePost", { input: { ...update, health: "atRisk" } }],
        ["T3ProjectUpdatePost", { input: { ...update, health: "offTrack" } }],
      ]);
    }),
  );

  it.effect("refuses an empty body or an unusable id before sending anything", () =>
    Effect.gen(function* () {
      const { writer, calls } = yield* fakeLinear({});
      const comment = { id: POST, issueId: ISSUE, body: "Shipped" };
      const update = { id: POST, projectId: PROJECT, body: "Shipped" };
      const version7 = "01890a5d-ac96-774b-bcce-b302099a8057";
      const results = yield* Effect.forEach(
        [
          writer.postComment({ ...comment, body: "" }),
          writer.postProjectUpdate({ ...update, body: " \n\t" }),
          writer.postComment({ ...comment, id: "" }),
          writer.postProjectUpdate({ ...update, id: version7 }),
          writer.postComment({ ...comment, issueId: "ENG-12" }),
          writer.postProjectUpdate({ ...update, projectId: "roadmap-1a2b" }),
        ],
        outcome,
      );
      const empty = { _tag: "LinearEmptyBodyError", message: "The text to post is empty." };
      const badPostId = {
        _tag: "LinearInvalidIdError",
        message: "The post id must be a version 4 UUID.",
        field: "id",
      };
      const badTarget = {
        _tag: "LinearInvalidIdError",
        message: "Linear issues and projects must be named by their permanent id.",
      };
      expect(results).toEqual([
        { ...empty, operation: "postComment" },
        { ...empty, operation: "postProjectUpdate" },
        { ...badPostId, operation: "postComment" },
        { ...badPostId, operation: "postProjectUpdate" },
        { ...badTarget, operation: "postComment", field: "issueId" },
        { ...badTarget, operation: "postProjectUpdate", field: "projectId" },
      ]);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("looks a post up by its id when the answer leaves it in doubt", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const failedLookups: ReadonlyArray<
        readonly [
          answer: (kind: (typeof POSTS)[number]) => Response,
          error: Record<string, unknown>,
        ]
      > = [
        [() => refusal("Upstream service not found", undefined, 503), serverError(503)],
        [
          () => json({}, 429, { "retry-after": "120" }),
          { ...RATE_LIMITED, status: 429, retryAt: NOW + 120_000 },
        ],
        [() => refusal("No", "FORBIDDEN"), { ...ACCESS_DENIED, status: 200, code: "FORBIDDEN" }],
        // Another post on the same target proves nothing about this one.
        [(kind) => data(kind.found("target", OTHER_POST)), { ...UNEXPECTED, status: 200 }],
      ];
      // Data beside errors, all sent with Retry-After: 60; only a rate limit makes that a retry time.
      const retryAt = NOW + 60_000;
      const mixedAnswers: ReadonlyArray<
        readonly [codes: ReadonlyArray<string>, status: number, answered: Record<string, unknown>]
      > = [
        [["_UNRELATED", "INPUT_ERROR"], 200, { code: "_UNRELATED" }],
        [["_UNRELATED", "RATELIMITED"], 200, { code: "RATELIMITED", retryAt }],
        [["_UNRELATED", "AUTHENTICATION_ERROR"], 200, { code: "AUTHENTICATION_ERROR" }],
        [["_UNRELATED", "FORBIDDEN"], 200, { code: "FORBIDDEN" }],
        [["FORBIDDEN", "AUTHENTICATION_ERROR"], 200, { code: "AUTHENTICATION_ERROR" }],
        [["AUTHENTICATION_ERROR", "RATELIMITED"], 200, { code: "RATELIMITED", retryAt }],
        [[], 429, { retryAt }],
      ];
      const inDoubt = [POST_NOT_FOUND, OUTCOME_UNKNOWN];
      const refused = [undefined, OUTCOME_UNKNOWN];
      const denied = [undefined, undefined];
      const cases = POSTS.flatMap((kind) => {
        const rows: ReadonlyArray<
          readonly [
            name: string,
            answer: Answer,
            first: Record<string, unknown>,
            // The error when the lookup finds nothing, then when it fails; undefined is `first`.
            wrappers: ReadonlyArray<Record<string, unknown> | undefined>,
          ]
        > = [
          ["dropped", dropped(), UNREACHABLE, inDoubt],
          ["server error", () => html(503), serverError(503), inDoubt],
          [
            "bad JSON",
            () => new Response("{", { headers: { "content-type": "application/json" } }),
            { ...UNEXPECTED, status: 200 },
            inDoubt,
          ],
          ["no data", () => data(null), { ...UNEXPECTED, status: 200 }, inDoubt],
          ...mixedAnswers.map(
            ([codes, status, answered]) =>
              [
                `data beside ${status} ${codes.join(", ")}`,
                () =>
                  json(
                    {
                      data: kind.created(true, "target"),
                      errors: [
                        { message: "Notify failed" },
                        ...codes.map((code) => ({ message: "No", extensions: { code } })),
                      ],
                    },
                    status,
                    { "retry-after": "60" },
                  ),
                { ...UNEXPECTED, status, ...answered },
                inDoubt,
              ] as const,
          ),
          [
            "refused",
            () => refusal("Id already used", "INPUT_ERROR", 400),
            { ...REFUSED, status: 400, code: "INPUT_ERROR" },
            refused,
          ],
          ...[null, kind.nothing].map(
            (value) =>
              [
                `refused beside ${JSON.stringify(value)}`,
                () => partial(value, "INPUT_ERROR"),
                { ...REFUSED, status: 200, code: "INPUT_ERROR" },
                refused,
              ] as const,
          ),
          [
            "not applied",
            () => data(kind.created(false, "target")),
            { ...REFUSED, status: 200 },
            refused,
          ],
          ["denied", () => json({}, 403), { ...ACCESS_DENIED, status: 403 }, denied],
          [
            "target not found",
            () => refusal("Entity not found: Issue"),
            { ...NOT_FOUND, status: 200 },
            denied,
          ],
        ];
        return rows.map(([name, answer, first, [missing, unknown]]) => {
          const error = { ...first, operation: kind.operation };
          const { status, code } = first;
          const answered = {
            ...(status === undefined ? {} : { status }),
            ...(code === undefined ? {} : { code }),
          };
          const wrapped = (
            wrapper: Record<string, unknown> | undefined,
            lookupFailure?: Record<string, unknown>,
          ) =>
            wrapper === undefined
              ? error
              : {
                  ...wrapper,
                  ...answered,
                  operation: kind.operation,
                  cause: error,
                  ...(lookupFailure === undefined
                    ? {}
                    : { lookupFailure: { ...lookupFailure, operation: kind.operation } }),
                };
          return {
            name: `${kind.operation}: ${name}`,
            kind,
            answer,
            expected: [
              { id: POST, url: kind.url, alreadyPosted: true },
              { id: POST.toUpperCase(), url: kind.url, alreadyPosted: true },
              { ...ID_IN_USE, ...answered, operation: kind.operation },
              wrapped(missing),
              ...failedLookups.map(([, lookupFailure]) => wrapped(unknown, lookupFailure)),
            ],
          };
        });
      });

      const results = yield* Effect.forEach(cases, ({ name, kind, answer }) =>
        Effect.gen(function* () {
          const lookups: ReadonlyArray<Answer> = [
            () => data(kind.found("target")),
            () => data(kind.found("target", POST.toUpperCase())),
            () => data(kind.found("elsewhere")),
            () => refusal("Entity not found: Comment", "INPUT_ERROR", 400),
            ...failedLookups.map(
              ([lookup]) =>
                () =>
                  lookup(kind),
            ),
          ];
          const outcomes = yield* Effect.forEach(lookups, (lookup) =>
            Effect.gen(function* () {
              const linear = yield* fakeLinear({ [kind.mutation]: answer, [kind.lookup]: lookup });
              const result = yield* outcome(kind.post(linear.writer));
              return { result, operations: linear.operations(), asked: linear.calls[1]?.variables };
            }),
          );
          return { name, outcomes };
        }),
      );
      expect(results).toEqual(
        cases.map(({ name, kind, expected }) => ({
          name,
          outcomes: expected.map((result) => ({
            result,
            operations: [kind.mutation, kind.lookup],
            asked: { id: POST },
          })),
        })),
      );
    }),
  );

  it.effect("does not look a post up when the first answer settles it", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(POSTS, (kind) =>
        Effect.forEach(
          [
            () => json({ data: kind.created(true, "elsewhere") }, 201),
            () => json({}, 429),
            () => refusal("No", "AUTHENTICATION_ERROR"),
            // Null data is no sign that the post was made.
            () => partial(null, "RATELIMITED"),
            () => partial(kind.nothing, "RATELIMITED"),
            () => partial(null, "AUTHENTICATION_ERROR"),
            () => partial(kind.nothing, "AUTHENTICATION_ERROR"),
          ],
          (answer) =>
            Effect.gen(function* () {
              const linear = yield* fakeLinear({
                [kind.mutation]: answer,
                [kind.lookup]: () => data(kind.found("target")),
              });
              return [yield* outcome(kind.post(linear.writer)), linear.operations()];
            }),
        ),
      );
      expect(results).toEqual(
        POSTS.map(({ operation, mutation }) => [
          [{ ...ID_IN_USE, operation, status: 201 }, [mutation]],
          [{ ...RATE_LIMITED, operation, status: 429 }, [mutation]],
          [{ ...KEY_REJECTED, operation, status: 200, code: "AUTHENTICATION_ERROR" }, [mutation]],
          [{ ...RATE_LIMITED, operation, status: 200, code: "RATELIMITED" }, [mutation]],
          [{ ...RATE_LIMITED, operation, status: 200, code: "RATELIMITED" }, [mutation]],
          [{ ...KEY_REJECTED, operation, status: 200, code: "AUTHENTICATION_ERROR" }, [mutation]],
          [{ ...KEY_REJECTED, operation, status: 200, code: "AUTHENTICATION_ERROR" }, [mutation]],
        ]),
      );

      // A comment can hang off something other than an issue.
      const detached = yield* fakeLinear({
        T3CommentPost: () =>
          data({ commentCreate: { success: true, comment: linearComment(null) } }),
      });
      expect(yield* outcome(COMMENT.post(detached.writer))).toEqual({
        ...ID_IN_USE,
        operation: "postComment",
        status: 200,
      });

      const unconnected = yield* fakeLinear({}, storedKey(null));
      expect(yield* outcome(COMMENT.post(unconnected.writer))).toEqual({
        ...NOT_CONNECTED,
        operation: "postComment",
      });
      expect(unconnected.calls).toEqual([]);
    }),
  );

  it.effect("looks a post up after 30 seconds without a whole answer", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        POSTS.flatMap((kind) => [silent, silentBody].map((reply) => ({ kind, reply }))),
        ({ kind, reply }) =>
          Effect.gen(function* () {
            const posting = yield* Deferred.make<void>();
            const lookingUp = yield* Deferred.make<void>();
            const linear = yield* fakeLinear({
              [kind.mutation]: reply(posting),
              [kind.lookup]: () => data(kind.found("target")),
            });
            const found = yield* Effect.forkChild(outcome(kind.post(linear.writer)));
            yield* Deferred.await(posting);
            yield* TestClock.adjust("30 seconds");

            const postingAgain = yield* Deferred.make<void>();
            const hung = yield* fakeLinear({
              [kind.mutation]: silent(postingAgain),
              [kind.lookup]: reply(lookingUp),
            });
            const unknown = yield* Effect.forkChild(outcome(kind.post(hung.writer)));
            yield* Deferred.await(postingAgain);
            yield* TestClock.adjust("30 seconds");
            yield* Deferred.await(lookingUp);
            yield* TestClock.adjust("30 seconds");
            return {
              found: yield* Fiber.join(found),
              unknown: yield* Fiber.join(unknown),
              operations: [linear.operations(), hung.operations()],
            };
          }),
      );
      expect(results).toEqual(
        POSTS.flatMap(({ operation, mutation, lookup, url }) => {
          const timedOut = { ...TIMED_OUT, operation };
          const expected = (lookupFailure: Record<string, unknown>) => ({
            found: { id: POST, url, alreadyPosted: true },
            unknown: { ...OUTCOME_UNKNOWN, operation, cause: timedOut, lookupFailure },
            operations: [
              [mutation, lookup],
              [mutation, lookup],
            ],
          });
          return [expected(timedOut), expected({ ...timedOut, status: 200 })];
        }),
      );
    }),
  );

  it.effect("keeps one comment when a post is retried with the same id", () =>
    Effect.gen(function* () {
      const posted = new Map<string, string>();
      let reachable = false;
      const { writer, operations } = yield* fakeLinear({
        T3CommentPost: (call) => {
          const { id, issueId } = call.variables.input as { id: string; issueId: string };
          if (posted.has(id)) return refusal("Id already used", "INPUT_ERROR", 400);
          posted.set(id, issueId);
          return dropped()(call);
        },
        T3PostedComment: (call) => {
          if (!reachable) return dropped()(call);
          const id = String(call.variables.id);
          return data({ comment: linearComment(posted.get(id) ?? null, id) });
        },
      });
      expect(yield* outcome(COMMENT.post(writer))).toEqual({
        ...OUTCOME_UNKNOWN,
        operation: "postComment",
        cause: { ...UNREACHABLE, operation: "postComment" },
        lookupFailure: { ...UNREACHABLE, operation: "postComment" },
      });
      reachable = true;
      expect(yield* COMMENT.post(writer)).toEqual({
        id: POST,
        url: COMMENT_URL,
        alreadyPosted: true,
      });
      expect(
        yield* outcome(
          writer.postComment({ id: POST, issueId: OTHER_ISSUE, body: "For another issue" }),
        ),
      ).toEqual({ ...ID_IN_USE, operation: "postComment", status: 400, code: "INPUT_ERROR" });
      expect([...posted]).toEqual([[POST, ISSUE]]);
      expect(operations()).toEqual([
        "T3CommentPost",
        "T3PostedComment",
        "T3CommentPost",
        "T3PostedComment",
        "T3CommentPost",
        "T3PostedComment",
      ]);
    }),
  );

  it.effect("sends nothing more when the caller stops waiting", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { writer, operations } = yield* fakeLinear({
        T3CommentPost: silent(started),
        T3PostedComment: () => data(COMMENT.found("target")),
      });
      const posting = yield* Effect.forkChild(COMMENT.post(writer));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(posting);
      const exit = yield* Fiber.await(posting);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(operations()).toEqual(["T3CommentPost"]);
    }),
  );

  it.effect("a confirmed post is checked, and a repeated one looked for, before it is sent", () =>
    Effect.gen(function* () {
      const who = (viewer: string, organization = "org-1") => ({
        viewer: { id: viewer, name: "Sam Doe" },
        organization: { id: organization, name: "Acme" },
      });
      const sam = who("user-1");
      const issue = { ...linearIssue(1), id: ISSUE };
      const comment = { kind: COMMENT, target: "T3CommentTarget" };
      const update = { kind: UPDATE, target: "T3ProjectUpdateTarget" };
      const issues = (...nodes: ReadonlyArray<object>) => ({ issues: connection(nodes) });
      const projects = (...nodes: ReadonlyArray<object>) => ({ projects: connection(nodes) });
      const moved = issues({ ...issue, project: { id: OTHER_PROJECT }, archivedAt: "2026-07-09" });
      const missing = () => refusal("Entity not found: Post", "INPUT_ERROR");
      const stopped = (reason: string) => ({
        _tag: "LinearPostStoppedError",
        reason,
        message: "T3 stopped before sending, because this isn't what was confirmed.",
      });
      const posted = (alreadyPosted: boolean) => ({ id: POST, alreadyPosted });
      const archived = linearProject({ archivedAt: "2026-07-09" });
      const [onIssue, onProject] = [issues(issue), projects(archived)];
      const denied = () => refusal("No", "FORBIDDEN", 403);
      /** `lookup` is what a repeated post finds; a first one isn't looked up. */
      type Row = readonly [
        on: typeof comment | typeof update,
        preview: object,
        lookup: Answer | null,
        result: object,
        sent: boolean,
      ];
      const stops: ReadonlyArray<readonly [preview: object, reason: string]> = [
        [{ ...who("user-2"), ...onIssue }, "other-poster"],
        [{ ...who("user-1", "org-2"), ...onIssue }, "other-poster"],
        [{ ...sam, ...issues() }, "target-missing"],
        [{ ...sam, ...issues({ ...issue, trashed: true }) }, "target-missing"],
        [{ ...sam, ...moved }, "target-changed"],
      ];
      const repeats = [
        [comment, issues(), onIssue],
        [update, projects(), onProject],
      ] as const;
      const rows: ReadonlyArray<Row> = [
        [comment, { ...sam, ...onIssue }, null, posted(false), true],
        [update, { ...sam, ...onProject }, null, posted(false), true],
        ...stops.flatMap(([preview, reason]): ReadonlyArray<Row> => [
          [comment, preview, null, stopped(reason), false],
          [comment, preview, missing, stopped(reason), false],
        ]),
        ...repeats.flatMap(([on, gone, here]): ReadonlyArray<Row> => {
          const [found, elsewhere] = [on.kind.found("target"), on.kind.found("elsewhere")];
          return [
            [on, { ...sam, ...gone }, () => data(found), posted(true), false],
            [on, { ...sam, ...here }, missing, posted(false), true],
            [on, { ...sam, ...here }, dropped(), UNREACHABLE, false],
            [on, { ...sam, ...here }, denied, { ...ACCESS_DENIED, status: 403 }, false],
            [on, { ...sam, ...here }, () => data(elsewhere), ID_IN_USE, false],
          ];
        }),
      ];
      for (const [index, [on, preview, lookup, result, sent]] of rows.entries()) {
        const { kind, target } = on;
        let reads = 0;
        const { writer, calls } = yield* fakeLinear(
          {
            [target]: () => data(preview),
            [kind.mutation]: () => data(kind.created(true, "target")),
            ...(lookup === null ? {} : { [kind.lookup]: lookup }),
          },
          () => Effect.sync(() => Option.some({ token: `lin_api_${++reads}`, fields: {} })),
        );
        const input = {
          id: POST,
          body: "  Shipped\n",
          conditions: {
            posterId: "org-1:user-1",
            projectId: PROJECT,
            acceptedWarnings: ["archived"] as const,
            resend: lookup !== null,
          },
        };
        const answer = yield* outcome<unknown, object, never>(
          on === comment
            ? writer.postComment({ ...input, issueId: ISSUE })
            : writer.postProjectUpdate({ ...input, projectId: PROJECT }),
        );
        expect([index, answer]).toMatchObject([index, result]);
        const looks = lookup !== null && Reflect.get(result, "reason") !== "other-poster";
        expect([index, calls.map(({ operation }) => operation)]).toEqual([
          index,
          [target, ...(looks ? [kind.lookup] : []), ...(sent ? [kind.mutation] : [])],
        ]);
        if (sent) {
          expect(calls.at(-1)!.variables.input).toEqual({
            id: POST,
            body: "  Shipped\n",
            ...(on === comment ? { issueId: ISSUE } : { projectId: PROJECT }),
          });
        }
        expect(new Set(calls.map((call) => call.authorization))).toEqual(new Set(["lin_api_1"]));
      }
    }),
  );
});

describe("Linear project services", () => {
  it.effect("keep reading apart from writing", () =>
    Effect.gen(function* () {
      const linear = yield* fakeLinear({
        T3Projects: () => data({ projects: connection([linearProject()]) }),
        T3Project: () => data({ project: linearProject() }),
        T3ProjectIssues: projectIssues([linearIssue(1)]),
        T3IssuesById: issuesById(),
      });
      const provided = (context: Context.Context<never>) =>
        [...context.mapUnsafe.keys()].filter((key) => key.startsWith("@t3tools/"));
      expect(provided(linear.readerContext)).toEqual([LinearProjectReader.LinearProjectReader.key]);
      expect(provided(linear.writerContext)).toEqual([LinearProjectWriter.LinearProjectWriter.key]);
      expect(Object.keys(linear.reader).toSorted()).toEqual([
        "getProject",
        "listIssues",
        "listProjects",
        "previewPost",
        "refreshIssues",
      ]);
      expect(Object.keys(linear.writer).toSorted()).toEqual(["postComment", "postProjectUpdate"]);

      yield* linear.reader.listProjects({});
      yield* linear.reader.getProject({ projectId: PROJECT });
      yield* linear.reader.listIssues({ projectId: PROJECT });
      yield* linear.reader.refreshIssues({ projectId: PROJECT, previous: [readIssue(9)] });
      expect(linear.calls.map((call) => call.query.split(" ")[0])).toEqual(
        Array.from({ length: 5 }, () => "query"),
      );
    }),
  );

  it.effect("use one key for a whole call, from the account it is made as", () =>
    Effect.gen(function* () {
      let reads = 0;
      const answers: Record<string, Answer> = {
        T3ProjectIssues: projectIssues([linearIssue(1)], [linearIssue(2)]),
        T3IssuesById: issuesById(),
        T3CommentPost: dropped(),
        T3PostedComment: () => data(COMMENT.found("target")),
      };
      const rotating = yield* fakeLinear(answers, () =>
        Effect.sync(() => Option.some({ token: `lin_api_${++reads}`, fields: {} })),
      );
      yield* rotating.reader.refreshIssues({ projectId: PROJECT, previous: [readIssue(9)] });
      yield* COMMENT.post(rotating.writer);
      expect(rotating.calls.map((call) => [call.operation, call.authorization])).toEqual([
        ["T3ProjectIssues", "lin_api_1"],
        ["T3ProjectIssues", "lin_api_1"],
        ["T3IssuesById", "lin_api_1"],
        ["T3CommentPost", "lin_api_2"],
        ["T3PostedComment", "lin_api_2"],
      ]);

      const keys = new Map<string | null, string>([
        [null, "lin_api_first"],
        ["work", "lin_api_work"],
      ]);
      const accounts = yield* fakeLinear(answers, (tracker) =>
        Effect.gen(function* () {
          const account = yield* IssueTrackerHost.IssueTrackerAccount;
          const token = tracker === "linear" ? keys.get(account) : undefined;
          return Option.map(Option.fromUndefinedOr(token), (key) => ({ token: key, fields: {} }));
        }),
      );
      const as = (account: string) =>
        Effect.provideService(
          IssueTrackerHost.IssueTrackerAccount,
          IssueTrackerAccountId.make(account),
        );
      yield* COMMENT.post(accounts.writer).pipe(as("work"));
      yield* accounts.reader.listIssues({ projectId: PROJECT });
      const missing = yield* outcome(
        accounts.reader.listIssues({ projectId: PROJECT }).pipe(as("removed")),
      );
      expect(missing).toEqual({ ...NOT_CONNECTED, operation: "listIssues" });
      expect(accounts.calls.map((call) => call.authorization)).toEqual([
        "lin_api_work",
        "lin_api_work",
        "lin_api_first",
        "lin_api_first",
      ]);
    }),
  );

  it.effect("keep the key, posted text, issue text and Linear's words out of failures", () =>
    Effect.gen(function* () {
      const key = "lin_api_KEYMARKER";
      const body = "Bodymarker";
      const secret = { title: "ISSUEMARKER", description: "ISSUEMARKER" };
      const echo = `LINEARMARKER ${key} ${body} ${secret.title}`;
      const markers = ["KEYMARKER", "Bodymarker", "ISSUEMARKER", "LINEARMARKER"];
      const echoed =
        (code?: string, status?: number): Answer =>
        () =>
          refusal(echo, code, status);
      const replies: ReadonlyArray<readonly [name: string, answer: Answer]> = [
        ["key rejected", echoed("AUTHENTICATION_ERROR", 401)],
        ["access denied", echoed("FORBIDDEN", 403)],
        ["not found", echoed("ENTITY_NOT_FOUND")],
        ["rate limited", echoed("RATELIMITED", 429)],
        ["server error", echoed(undefined, 503)],
        ["refused", echoed("INPUT_ERROR", 400)],
        ["text as the code", echoed(echo)],
        ["one word as the code", echoed(body)],
        ["the key as the code", echoed(key)],
        [
          "network",
          dropped((call) => new TypeError(`"${call.authorization}" is invalid: ${echo}`)),
        ],
        ["bad JSON", () => new Response(echo, { headers: { "content-type": "application/json" } })],
        ["plain text", () => new Response(echo, { headers: { "content-type": "text/plain" } })],
        [
          "wrong shape",
          () => data({ [echo]: echo, project: echo, issues: echo, comment: echo, projects: echo }),
        ],
        [
          "wrong field",
          () =>
            data({
              project: {
                id: PROJECT,
                trashed: null,
                issues: connection([linearIssue(1, { ...secret, url: { echo } })]),
              },
              commentCreate: { success: echo, comment: echo },
              projectUpdateCreate: { success: echo, projectUpdate: echo },
            }),
        ],
        ["data beside an error", () => json({ data: { echo }, errors: [{ message: echo }] })],
      ];
      const previous = [readIssue(9, secret)];
      const operations: ReadonlyArray<
        readonly [
          name: string,
          answers: (reply: Answer) => Record<string, Answer>,
          run: (linear: {
            readonly reader: Reader;
            readonly writer: Writer;
          }) => Effect.Effect<unknown, object>,
        ]
      > = [
        [
          "LinearProjectReader.listProjects",
          (reply) => ({ T3Projects: reply }),
          ({ reader }) => reader.listProjects({}),
        ],
        [
          "LinearProjectReader.getProject",
          (reply) => ({ T3Project: reply }),
          ({ reader }) => reader.getProject({ projectId: PROJECT }),
        ],
        [
          "LinearProjectReader.listIssues",
          (reply) => ({ T3ProjectIssues: reply }),
          ({ reader }) => reader.listIssues({ projectId: PROJECT }),
        ],
        [
          "LinearProjectReader.refreshIssues",
          (reply) => ({
            T3ProjectIssues: projectIssues([linearIssue(1, secret)]),
            T3IssuesById: reply,
          }),
          ({ reader }) => reader.refreshIssues({ projectId: PROJECT, previous }),
        ],
        [
          "LinearProjectWriter.postComment",
          (reply) => ({ T3CommentPost: reply, T3PostedComment: reply }),
          ({ writer }) => writer.postComment({ id: POST, issueId: ISSUE, body }),
        ],
        [
          "LinearProjectWriter.postProjectUpdate",
          (reply) => ({
            T3ProjectUpdatePost: reply,
            T3PostedProjectUpdate: echoed("ENTITY_NOT_FOUND"),
          }),
          ({ writer }) => writer.postProjectUpdate({ id: POST, projectId: PROJECT, body }),
        ],
      ];

      // Printing an Effect HTTP error hides its request, so also walk what a caller could reach.
      const reachable = (root: unknown) => {
        const seen = new Set<unknown>();
        const text: Array<string> = [];
        const visit = (value: unknown): void => {
          if (typeof value === "string") text.push(value);
          if (typeof value !== "object" || value === null || seen.has(value)) return;
          seen.add(value);
          if (value instanceof Uint8Array) text.push(new TextDecoder().decode(value));
          if (value instanceof Map) [...value].forEach(visit);
          Reflect.ownKeys(value).forEach((name) => {
            text.push(String(name));
            visit(Object.getOwnPropertyDescriptor(value, name)?.value);
          });
        };
        visit(root);
        return text;
      };

      const results = yield* Effect.forEach(
        operations.flatMap((operation) => replies.map((reply) => [operation, reply] as const)),
        ([[operation, answers, run], [failure, reply]]) =>
          Effect.gen(function* () {
            const spans: Array<Tracer.NativeSpan> = [];
            const logs: Array<string> = [];
            const tracer = Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                spans.push(span);
                return span;
              },
            });
            const linear = yield* fakeLinear(answers(reply), storedKey(key));
            const exit = yield* Effect.exit(run(linear)).pipe(
              Effect.tap((result) =>
                Exit.isFailure(result)
                  ? Effect.logError("Linear failed", result.cause)
                  : Effect.void,
              ),
              Effect.withTracer(tracer),
              Effect.provide(
                Logger.layer([Logger.map(Logger.formatJson, (line) => void logs.push(line))], {
                  mergeWithExisting: false,
                }),
              ),
              Effect.provideService(References.MinimumLogLevel, "All"),
            );
            if (Exit.isSuccess(exit)) return [operation, failure, "succeeded"];
            const error = Cause.squash(exit.cause);
            const shown = {
              error: [
                String(error),
                String(JSON.stringify(error)),
                NodeUtil.inspect(error, { depth: Infinity, showHidden: true }),
                Cause.pretty(exit.cause),
                ...reachable(error),
              ],
              logs,
              spans: spans.flatMap((span) => [
                span.name,
                ...reachable([...span.attributes]),
                ...reachable(span.events),
                ...(span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                  ? [
                      Cause.pretty(span.status.exit.cause),
                      ...reachable(Cause.squash(span.status.exit.cause)),
                    ]
                  : []),
              ]),
            };
            const leaks = Object.entries(shown).flatMap(([where, text]) =>
              markers
                .filter((marker) => text.some((line) => line.includes(marker)))
                .map((marker) => `${marker} in ${where}`),
            );
            return [operation, failure, leaks, logs.length, shown.spans.includes(operation)];
          }),
      );
      expect(results).toEqual(
        operations.flatMap(([operation]) =>
          replies.map(([failure]) => [operation, failure, [], 1, true]),
        ),
      );
    }),
  );
});

describe("Linear writes", () => {
  it.effect("no mutation is sent until its caller is allowed, while every query is", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const layerClient = LinearApi.layerClient(
        HttpClient.make((request) =>
          Effect.sync(() => {
            const text =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            const { query } = JSON.parse(text) as Pick<Call, "query">;
            sent.push(/^(?:query|mutation) (\w+)/.exec(query)![1]!);
            return HttpClientResponse.fromWeb(request, refusal("Not answered"));
          }),
        ),
      );
      type Method = (
        variables: unknown,
      ) => Effect.Effect<unknown, { readonly _tag: string }, LinearApi.LinearToken>;
      const send = yield* Effect.map(
        Effect.all([
          GraphQLClient.make(LinearApiGraphQLGroup.middleware(LinearApi.LinearAuth)),
          GraphQLClient.make(LinearProjectsGraphQLGroup.middleware(LinearApi.LinearAuth)),
        ]).pipe(Effect.provide(layerClient)),
        (clients) => Object.assign({}, ...clients) as Record<string, Method>,
      );
      // From the groups themselves, so an operation added later is in here too.
      const operations = [
        ...LinearApiGraphQLGroup.operations,
        ...LinearProjectsGraphQLGroup.operations,
      ];
      expect(operations.filter(({ kind }) => kind === "mutation").map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          "T3IssueCreate",
          "T3IssueUpdate",
          "T3CommentCreate",
          "T3ReactionCreate",
          "T3ReactionDelete",
          "T3CommentPost",
          "T3ProjectUpdatePost",
        ]),
      );

      const refused = new IssueTrackerHost.IssueTrackerWriteRefusedError({ message: "Not here." });
      const results = yield* Effect.forEach(operations, ({ name, variables }) =>
        Effect.gen(function* () {
          const [values] = yield* Arbitrary.sampleEffect(Arbitrary.schema(variables), {
            seed: 1,
            count: 1,
          });
          const requested = (call: ReturnType<Method>) =>
            Effect.gen(function* () {
              sent.length = 0;
              yield* Effect.exit(Effect.provideService(call, LinearApi.LinearToken, "lin_api_1"));
              return [...sent];
            });
          const call = Effect.suspend(() => send[name]!(values));
          const asked = (grant: typeof IssueTrackerHost.IssueTrackerWriteGrant.Service) =>
            requested(Effect.provideService(call, IssueTrackerHost.IssueTrackerWriteGrant, grant));
          return {
            name,
            ungranted: yield* requested(call),
            refused: yield* asked(Effect.fail(refused)),
            allowed: yield* asked(Effect.void),
          };
        }),
      );
      expect(results).toEqual(
        operations.map(({ name, kind }) => ({
          name,
          ungranted: kind === "query" ? [name] : [],
          refused: kind === "query" ? [name] : [],
          allowed: [name],
        })),
      );
    }),
  );

  it.effect("a refused post is not looked up, and says that nothing was sent", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(POSTS, (kind) =>
        Effect.gen(function* () {
          const { ungrantedWriter, operations } = yield* fakeLinear({
            [kind.mutation]: () => data(kind.created(true, "target")),
            [kind.lookup]: () => data(kind.found("target")),
          });
          const error = yield* Effect.flip(kind.post(ungrantedWriter));
          return [error._tag, error.message, operations()];
        }),
      );
      const refused = [
        "LinearWriteNotAllowedError",
        "T3 refused this change to Linear because nothing had approved it, so nothing was sent.",
        [],
      ];
      expect(results).toEqual([refused, refused]);
    }),
  );
});
