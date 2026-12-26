import { expect, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueOperationError, IssueTrackerKind } from "@t3tools/contracts/issue";
import * as LinearDriver from "@t3tools/issue-tracker-linear/server/driver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import {
  BILLING,
  type InitiativeLinearKit,
  issueUrl,
  LINEAR,
  WEBSITE,
  withServer,
} from "../../testkit/InitiativeLinearHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as LinearWritePolicy from "./LinearWritePolicy.ts";

const INSTEAD =
  "Don't try another way. Put the change you suggest in your reply so the user can decide.";
const TURN_ON = 'To allow it, turn on "Let agents change Linear" in that initiative\'s Linear tab.';
const OWN = "This initiative doesn't write to Linear, so nothing was sent.";
const REPO = "An initiative in this repository doesn't write to Linear, so nothing was sent.";
const ISSUE =
  "This issue belongs to a Linear project whose initiative doesn't write to Linear, so nothing was sent.";
const refused = {
  unsure:
    "T3 could not check whether you may change Linear, so nothing was sent. Try again. If it keeps failing, put the change you suggest in your reply.",
  own: `${OWN} ${INSTEAD}`,
  repo: `${REPO} ${INSTEAD}`,
  issue: `${ISSUE} ${INSTEAD}`,
  repoWorkflow: `${REPO} ${TURN_ON}`,
  issueWorkflow: `${ISSUE} ${TURN_ON}`,
};

type Policy = LinearWritePolicy.LinearWritePolicy["Service"];
type Request = Parameters<Policy["authorize"]>[0];
const thread = (threadId: string): Request["caller"] => ({
  kind: "thread",
  threadId: ThreadId.make(threadId),
});
const [user, client, workflow, unknown] = (["user", "client", "workflow", "unknown"] as const).map(
  (kind): Request["caller"] => ({ kind }),
) as [Request["caller"], Request["caller"], Request["caller"], Request["caller"]];
/** Null when the write may go ahead, else what the caller is told. */
const answer = (policy: Policy, request: Request) =>
  Effect.match(policy.authorize(request), {
    onSuccess: () => null,
    onFailure: ({ message }) => message,
  });

/**
 * "Website" follows the website project in acme/web and doesn't write to Linear. Neither does
 * "Quiet" in acme/docs, which follows nothing. "Writer" may, in the first repository.
 */
const seed = Effect.fn("seed")(function* (kit: InitiativeLinearKit) {
  const web = yield* kit.createProject("web", "github.com/acme/web");
  const clone = yield* kit.createProject("clone", "github.com/acme/web");
  const docs = yield* kit.createProject("docs", "github.com/acme/docs");
  const folder = yield* kit.createProject("folder", null);
  kit.linear.issue(1);
  kit.linear.issue(2);
  kit.linear.issue(3, { state: { name: "Done", type: "completed" } });
  const website = yield* kit.createInitiative("Website", web);
  yield* website.link(WEBSITE);
  kit.linear.issue(2, { project: { id: BILLING } });
  yield* website.refresh();
  const quiet = yield* kit.createInitiative("Quiet", docs);
  const writer = yield* kit.createInitiative("Writer", web);
  yield* writer.allowWrites(true);
  const worker = yield* kit.createThread("quiet worker", docs, quiet.initiativeId);
  yield* kit.createThread("quiet worker's worker", docs, worker.id);
  yield* kit.createThread("writing worker", docs, writer.initiativeId);
  for (const projectId of [web, clone, docs, folder]) {
    yield* kit.createThread(`chat in ${projectId}`, projectId);
  }
  return { web, clone, docs, folder, website, quiet, writer };
});

const makePolicy = Effect.provide(LinearWritePolicy.LinearWritePolicy, LinearWritePolicy.layer);

it.effect("who may write to Linear depends on who asks, from where, and about which issue", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { web, clone, docs, folder } = yield* seed(kit);
      const policy = yield* makePolicy;
      const unread = Effect.die("The issue's address is not needed here.");
      const at = (key: string, url = issueUrl(key)) => ({ key, issueUrl: Effect.succeed(url) });
      const unnamed = (key: string) => ({ key, issueUrl: unread });
      const cases: ReadonlyArray<
        readonly [
          name: string,
          caller: Request["caller"],
          projectId: ProjectId,
          issue: Partial<Pick<Request, "key" | "issueUrl">>,
          told: string | null,
        ]
      > = [
        ["the user", user, web, unnamed("ENG-1"), null],
        ["nobody known", unknown, docs, {}, refused.unsure],
        ["the linked coordinator", thread("Website"), web, {}, refused.own],
        ["a coordinator without a project", thread("Quiet"), docs, {}, refused.own],
        ["its worker", thread("quiet worker"), docs, unnamed("ENG-9"), refused.own],
        ["its worker's worker", thread("quiet worker's worker"), docs, {}, refused.own],
        ["its worker for another project", thread("quiet worker"), folder, {}, refused.own],
        ["an allowed coordinator", thread("Writer"), web, unnamed("ENG-1"), null],
        ["an allowed worker elsewhere", thread("writing worker"), docs, unnamed("ENG-1"), null],
        ["a chat in the repository", thread("chat in web"), web, {}, refused.repo],
        ["a chat in a clone", thread("chat in clone"), clone, {}, refused.repo],
        ["a chat reaching in", thread("chat in docs"), web, {}, refused.repo],
        ["a chat reaching out", thread("chat in clone"), docs, {}, refused.repo],
        ["another client, reaching in", client, clone, {}, refused.repo],
        ["another client, elsewhere", client, docs, {}, null],
        ["a workflow in the repository", workflow, web, {}, refused.repoWorkflow],
        ["a workflow elsewhere", workflow, docs, unnamed("ENG-9"), null],
        ["a workflow, its issue", workflow, docs, at("ENG-1"), refused.issueWorkflow],
        ["another client, its issue", client, docs, at("ENG-1"), refused.issue],
        ["a chat elsewhere", thread("chat in docs"), docs, {}, null],
        ["a chat in a folder", thread("chat in folder"), folder, {}, null],
        ["its issue", thread("chat in docs"), docs, at("ENG-1"), refused.issue],
        ["its issue in lower case", thread("chat in docs"), docs, at("eng-1"), refused.issue],
        ["its closed issue", thread("chat in docs"), docs, at("ENG-3"), refused.issue],
        [
          "the same key in another workspace",
          thread("chat in docs"),
          docs,
          at("ENG-1", "https://linear.app/other/issue/ENG-1"),
          null,
        ],
        [
          "an issue whose address can't be read",
          thread("chat in docs"),
          docs,
          {
            key: "ENG-1",
            issueUrl: Effect.fail(
              new IssueOperationError({ operation: "detail", detail: "Linear is down." }),
            ),
          },
          refused.unsure,
        ],
        ["an issue that moved away", thread("chat in docs"), docs, at("ENG-2"), null],
        ["an issue it doesn't know", thread("chat in docs"), docs, unnamed("ENG-9"), null],
        ["a chat T3 doesn't know", thread("missing"), docs, {}, refused.unsure],
      ];
      for (const [name, caller, projectId, issue, told] of cases) {
        const request = { caller, tracker: LINEAR, projectId, ...issue };
        expect([name, yield* answer(policy, request)]).toEqual([name, told]);
        const elsewhere = { ...request, tracker: IssueTrackerKind.make("github") };
        expect([name, yield* answer(policy, elsewhere)]).toEqual([name, null]);
      }
    }),
  ),
);

it.effect("a repository is blocked while any initiative linked in it is live and says no", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { web, clone, docs, folder, website } = yield* seed(kit);
      const policy = yield* makePolicy;
      const asks = (name: string, projectId: ProjectId, key?: string) =>
        answer(policy, {
          caller: thread(name),
          tracker: LINEAR,
          projectId,
          ...(key === undefined ? {} : { key, issueUrl: Effect.succeed(issueUrl(key)) }),
        });
      const outsiders = Effect.all([asks("chat in web", web), asks("chat in docs", docs, "ENG-1")]);
      const blocked = [refused.repo, refused.issue];
      const free = [null, null];
      expect(yield* outsiders).toEqual(blocked);
      yield* website.allowWrites(true);
      expect(yield* outsiders).toEqual(free);
      expect(yield* asks("Website", web)).toBeNull();

      const second = yield* kit.createInitiative("Second", clone);
      yield* second.link(WEBSITE);
      expect(yield* outsiders).toEqual(blocked);
      expect(yield* asks("Website", web)).toBeNull();
      yield* second.archive;
      expect(yield* outsiders).toEqual(free);
      expect(yield* asks("Second", clone)).toBe(refused.own);
      yield* second.unarchive;
      expect(yield* outsiders).toEqual(blocked);
      yield* second.unlink((yield* second.status).project!.linkId);
      expect(yield* outsiders).toEqual(free);
      yield* second.link(WEBSITE);
      expect(yield* outsiders).toEqual(blocked);
      yield* second.delete;
      expect(yield* outsiders).toEqual(free);

      // Without a remote, a folder is a repository of its own.
      const other = yield* kit.createProject("other folder", null);
      yield* kit.createThread("chat in other folder", other);
      const local = yield* kit.createInitiative("Local", folder);
      yield* local.link(BILLING);
      expect(yield* asks("chat in folder", folder)).toBe(refused.repo);
      expect(yield* asks("chat in other folder", other)).toBeNull();
    }),
  ),
);

it.effect("what T3 can't look up is refused, except to the user", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { web, docs, website } = yield* seed(kit);
      const policy = yield* makePolicy;
      const asks = (caller: Request["caller"]) =>
        answer(policy, { caller, tracker: LINEAR, projectId: docs });
      const callers = [user, thread("Website"), thread("chat in docs"), client, workflow];
      const all = Effect.forEach(callers, asks);
      expect(yield* all).toEqual([null, refused.own, null, null, null]);

      kit.outside.origins.set("/w/docs", "unreadable");
      expect(yield* all).toEqual([
        null,
        refused.own,
        refused.unsure,
        refused.unsure,
        refused.unsure,
      ]);
      // Nobody is asked about Git while no link could block them.
      yield* website.allowWrites(true);
      const { gitReads } = kit.outside;
      expect(yield* all).toEqual(callers.map(() => null));
      expect(kit.outside.gitReads).toBe(gitReads);
      yield* website.allowWrites(false);
      kit.outside.origins.set("/w/docs", "github.com/acme/docs");

      const unreadable = [null, ...callers.slice(1).map(() => refused.unsure)];
      yield* kit.sql`ALTER TABLE initiative_linear RENAME TO hidden`;
      expect(yield* all).toEqual(unreadable);
      yield* kit.sql`ALTER TABLE hidden RENAME TO initiative_linear`;
      yield* kit.sql`ALTER TABLE initiatives RENAME TO hidden`;
      expect((yield* all).slice(0, 3)).toEqual(unreadable.slice(0, 3));
      yield* kit.sql`ALTER TABLE hidden RENAME TO initiatives`;
      yield* kit.sql`ALTER TABLE initiative_linear_issues RENAME TO hidden`;
      expect(
        yield* answer(policy, {
          caller: thread("chat in docs"),
          tracker: LINEAR,
          projectId: docs,
          key: "ENG-1",
          issueUrl: Effect.succeed(issueUrl("ENG-1")),
        }),
      ).toBe(refused.unsure);
      expect(yield* answer(policy, { caller: user, tracker: LINEAR, projectId: web })).toBeNull();
    }),
  ),
);

/** Answers for the calls about one issue, with nothing hanging off it. */
const answerIssueCalls = ({ linear }: InitiativeLinearKit) => {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const none = { nodes: [], pageInfo };
  const viewer = {
    id: "me",
    name: "Me",
    displayName: "me",
    email: "me@acme.test",
    avatarUrl: null,
  };
  const states = [
    { id: "todo", name: "Todo", type: "unstarted", position: 0 },
    { id: "done", name: "Done", type: "completed", position: 1 },
  ];
  const team = { id: "eng", key: "ENG", name: "Engineering", states: { nodes: states, pageInfo } };
  const success = { success: true };
  linear.tracker = {
    T3Viewer: () => ({ viewer, organization: { urlKey: "acme" }, teams: { nodes: [] } }),
    T3Team: () => ({
      teams: {
        nodes: [{ ...team, labels: none, members: none, templates: { nodes: [] } }],
      },
      issueLabels: none,
    }),
    T3Issue: ({ id }) => ({
      issue: {
        id: `id ${String(id)}`,
        identifier: id,
        number: Number(String(id).split("-")[1]),
        title: "Fix sign-in",
        url: issueUrl(String(id)),
        description: "It fails.",
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-02T00:00:00.000Z",
        completedAt: null,
        canceledAt: null,
        state: states[0],
        team,
        creator: viewer,
        botActor: null,
        assignee: null,
        labels: { nodes: [] },
        allLabels: { nodes: [] },
        comments: none,
        reactions: [],
        attachments: { nodes: [] },
        history: { nodes: [] },
      },
    }),
    T3IssueReactions: () => ({ issue: { reactions: [] } }),
    T3IssueCreate: () => ({
      issueCreate: { ...success, issue: { identifier: "ENG-8", url: issueUrl("ENG-8") } },
    }),
    T3IssueUpdate: () => ({ issueUpdate: success }),
    T3CommentCreate: () => ({ commentCreate: success }),
    T3ReactionCreate: () => ({ reactionCreate: success }),
  };
};

it.effect("T3's own tools send Linear nothing that is refused, up to the last moment", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { web, docs, website } = yield* seed(kit);
      const { linear } = kit;
      answerIssueCalls(kit);
      const tracker = yield* LinearDriver.make;
      const services = yield* Layer.build(
        IssueService.layer.pipe(
          Layer.provide(LinearWritePolicy.layer),
          Layer.provide(
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([tracker]),
            ),
          ),
        ),
      );
      const issues = yield* Effect.provide(IssueService.IssueService, services);
      const scope = (projectId: ProjectId) => ({
        projectId,
        tracker: LINEAR,
        host: "linear.app",
        scope: "ENG",
      });
      const ref = (projectId: ProjectId) => ({ ...scope(projectId), key: "ENG-1" });
      const coordinator = thread("Website");
      const writes = [
        [
          "T3IssueCreate",
          (caller: Request["caller"]) =>
            issues.create({
              ...scope(web),
              title: "New",
              body: "",
              labels: [],
              assignees: [],
              caller,
            }),
        ],
        [
          "T3CommentCreate",
          (caller: Request["caller"]) => issues.comment({ ...ref(web), body: "Looking", caller }),
        ],
        [
          "T3IssueUpdate",
          (caller: Request["caller"]) => issues.update({ ...ref(web), title: "Renamed", caller }),
        ],
        [
          "T3IssueUpdate",
          (caller: Request["caller"]) => issues.setState({ ...ref(web), state: "Done", caller }),
        ],
        [
          "T3ReactionCreate",
          (caller: Request["caller"]) =>
            issues.react({ ...ref(web), content: "rocket", reacted: true, caller }),
        ],
      ] as const;
      const isReadOnly = { _tag: "IssueOperationError", reason: "read-only" };
      for (const [, write] of writes) {
        expect(yield* Effect.flip(write(coordinator))).toMatchObject({
          ...isReadOnly,
          detail: refused.own,
        });
        expect(yield* Effect.flip(write(thread("chat in web")))).toMatchObject({
          ...isReadOnly,
          detail: refused.repo,
        });
      }
      expect(linear.mutations()).toEqual([]);
      expect((yield* issues.detail(ref(web))).title).toBe("Fix sign-in");
      const outside = { ...ref(docs), body: "Looking", caller: thread("chat in docs") };
      expect(yield* Effect.flip(issues.comment(outside))).toMatchObject({
        ...isReadOnly,
        detail: refused.issue,
      });
      yield* issues.comment({ ...outside, key: "ENG-9" });
      expect(linear.mutations()).toEqual(["T3CommentCreate"]);

      for (const caller of [user, coordinator]) {
        for (const [operation, write] of writes) {
          const sent = linear.mutations().length;
          yield* write(caller);
          expect(linear.mutations().slice(sent)).toEqual([operation]);
        }
        yield* website.allowWrites(true);
      }

      const sent = linear.mutations().length;
      const reading = yield* linear.hold("T3Issue");
      const late = yield* Effect.forkChild(
        Effect.flip(issues.setState({ ...ref(web), state: "Done", caller: coordinator })),
      );
      yield* reading.reached;
      yield* website.allowWrites(false);
      yield* reading.release;
      expect(yield* Fiber.join(late)).toMatchObject({
        _tag: "IssueOperationError",
        detail: refused.own,
      });
      expect(linear.mutations()).toHaveLength(sent);
    }),
  ),
);
