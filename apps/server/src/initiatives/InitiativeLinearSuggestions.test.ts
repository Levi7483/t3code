import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  BILLING,
  type FakeLinearIssue,
  fileDatabase,
  FIRST_KEY,
  issueUrl,
  LINEAR,
  linearAnswers,
  SECOND_ACCOUNT,
  SECOND_KEY,
  WEBSITE,
} from "../../testkit/InitiativeLinearHarness.ts";
import {
  issueId,
  JO,
  makePostingLinear,
  type PostingLinear,
  postUrl,
  SAM,
  type SuggestionKit,
  withSuggestions,
} from "../../testkit/InitiativeLinearSuggestionHarness.ts";
import * as McpToolServer from "../../testkit/McpToolServer.ts";
import * as InitiativeLinearHandlers from "../mcp/toolkits/initiativeLinear/handlers.ts";
import { InitiativeLinearToolkit } from "../mcp/toolkits/initiativeLinear/tools.ts";

const LATER = "2026-07-09T00:00:00.000Z";
const minute = TestClock.adjust("1 minute");
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const reasonOf = <A, E extends { readonly reason: string }>(call: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(call), ({ reason }) => reason);

const addIssues = (linear: PostingLinear, ...numbers: ReadonlyArray<number>) => {
  for (const number of numbers) linear.issue(number, { id: issueId(number) });
};
const alone = (kit: SuggestionKit, name = "Website") =>
  kit.createProject(name.toLowerCase(), `github.com/acme/${name}`).pipe(
    Effect.flatMap((projectId) => kit.createInitiative(name, projectId)),
    Effect.map(kit.suggesting),
  );
/** Linked to the website project, whose issues have these numbers. */
const linked = Effect.fn("linked")(function* (
  kit: SuggestionKit,
  issues: ReadonlyArray<number> = [1],
  name?: string,
) {
  addIssues(kit.linear, ...issues);
  const initiative = yield* alone(kit, name);
  yield* initiative.link(WEBSITE);
  return initiative;
});
const addSecondAccount = Effect.fn("addSecondAccount")(function* (kit: SuggestionKit) {
  yield* kit.accounts.addAccount({
    tracker: LINEAR,
    accountId: SECOND_ACCOUNT,
    createdAt: LATER,
  });
  yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
});

it.effect("a suggestion shows up in the tab, and nothing is sent to Linear", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const website = yield* linked(kit, [14]);
      const other = yield* alone(kit, "Other");
      const asked = kit.linear.requests.length;
      const { tasks } = yield* kit.saved;
      const seen = yield* Effect.forkChild(
        website.untilListed(({ waiting }) => waiting.length === 2),
        { startImmediately: true },
      );
      const text = `Fixed **it**\n${"x".repeat(400)}`;
      yield* website.suggest(text, { issue: "eng-14" });
      yield* minute;
      yield* website.suggest("6 of 9", { health: "atRisk" });

      const { waiting, closed } = yield* Fiber.join(seen);
      const open = {
        status: "open",
        mayBePosted: false,
        edited: false,
        revision: 1,
        linked: true,
        problem: null,
        retryAt: null,
        postUrl: null,
        closedAt: null,
      };
      expect(waiting).toEqual([
        expect.objectContaining({
          ...open,
          kind: "project",
          key: null,
          title: "Website relaunch",
          url: `https://linear.app/acme/project/${WEBSITE}`,
          health: "atRisk",
          preview: "6 of 9",
          suggestedAt: "1970-01-01T00:01:00.000Z",
        }),
        expect.objectContaining({
          ...open,
          kind: "issue",
          key: "ENG-14",
          title: "Issue 14",
          url: issueUrl("ENG-14"),
          stateName: "In Progress",
          health: null,
          preview: text.slice(0, 280),
          suggestedAt: "1970-01-01T00:00:00.000Z",
        }),
      ]);
      expect(closed).toEqual([]);
      expect((yield* website.details(waiting[1]!.id)).body).toBe(text);
      expect(yield* other.listed).toEqual({ waiting: [], closed: [] });
      expect(kit.linear.requests.length).toBe(asked);
      expect((yield* kit.saved).tasks).toEqual(tasks);
    }),
  ),
);

it.effect("a suggestion that can't be kept is refused with the reason, and nothing is saved", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const refused = Effect.fnUntraced(function* (
        call: ReturnType<ReturnType<SuggestionKit["suggesting"]>["suggest"]>,
      ) {
        const before = yield* kit.savedSuggestions;
        const { reason, message } = yield* Effect.flip(call);
        expect(yield* kit.savedSuggestions).toEqual(before);
        return { reason, message };
      });
      const unlinked = yield* alone(kit, "Unlinked");
      expect(yield* refused(unlinked.suggest("Shipped"))).toEqual({
        reason: "not-linked",
        message:
          "This initiative has no linked Linear project, so nothing was saved. Put your suggestion in your reply.",
      });

      const numbers = Array.from({ length: 24 }, (_, index) => index + 1);
      addIssues(linear, ...numbers);
      linear.issue(22, { trashed: true });
      linear.issue(24, { project: { id: BILLING } });
      const website = yield* linked(kit, []);
      linear.issue(23, { project: { id: BILLING } });
      yield* website.refresh();
      for (const key of ["ENG-23", "ENG-24", "ENG-99"]) {
        expect(yield* refused(website.suggest("Shipped", { issue: key }))).toEqual({
          reason: "issue-not-in-project",
          message: `${key} isn't among the issues T3 Code last read from Website relaunch, so nothing was saved. If it was just added there, ask the user to select Refresh in the Linear tab.`,
        });
      }
      expect((yield* refused(website.suggest("Shipped", { issue: "ENG-22" }))).reason).toBe(
        "issue-not-in-project",
      );
      expect(yield* refused(website.suggest(" \n", { issue: "ENG-1" }))).toEqual({
        reason: "blank",
        message: "Nothing was saved, because the text is empty.",
      });
      expect(yield* refused(website.suggest("x".repeat(10_001), { issue: "ENG-1" }))).toEqual({
        reason: "too-long",
        message: "The text is over 10,000 characters, so nothing was saved. Shorten it.",
      });

      yield* website.suggest("x".repeat(10_000), { issue: "ENG-1" });
      yield* Effect.forEach(numbers.slice(1, 20), (number) =>
        website.suggest("Shipped", { issue: `ENG-${number}` }),
      );
      const full = {
        reason: "limit",
        message:
          "20 suggestions are already waiting, so nothing was saved. Ask the user to post or dismiss some in the Linear tab.",
      };
      expect(yield* refused(website.suggest("Shipped", { issue: "ENG-21" }))).toEqual(full);
      expect(yield* refused(website.suggest("Shipped"))).toEqual(full);
      expect(yield* website.suggest("Newer", { issue: "ENG-20" })).toMatchObject({
        replaced: true,
      });

      yield* website.archive;
      expect(yield* refused(website.suggest("Newer", { issue: "ENG-20" }))).toEqual({
        reason: "archived",
        message: "This initiative is archived. Unarchive it to continue.",
      });
      expect(linear.mutations()).toEqual([]);
    }),
  ),
);

it.effect("only the coordinator's agent can suggest, and its tool never writes to Linear", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit);
      yield* website.allowWrites(true);
      const { initiativeId, projectId } = website;
      const worker = yield* kit.createThread("worker", projectId, initiativeId);
      const nested = yield* kit.createThread("nested", projectId, worker.id);
      const ordinary = yield* kit.createThread("ordinary", projectId);
      const outsiders = [worker.id, nested.id, ordinary.id];
      yield* Effect.forEach([initiativeId, ...outsiders], kit.startRun);
      const agentOf = yield* McpToolServer.serveTools(
        InitiativeLinearToolkit,
        InitiativeLinearHandlers.layer,
      );
      const tool = "initiative_linear_suggest";
      const lead = yield* agentOf(initiativeId);
      const asked = linear.requests.length;
      expect(yield* lead.tools).toEqual([tool]);

      const saved = {
        note: "Saved as a suggestion. Nothing was posted to Linear. Only the user can post it, in the initiative's Linear tab.",
        replaced: false,
      };
      const fixed = { issue: "ENG-1", text: "Fixed", clientRequestId: "1" };
      expect(yield* lead.call(tool, fixed)).toEqual(saved);
      expect(yield* lead.call(tool, fixed)).toEqual(saved);
      expect(yield* lead.call(tool, { text: "On time", health: "atRisk" })).toEqual(saved);
      const { waiting } = yield* website.listed;
      expect(waiting.map(({ key, preview, health }) => [key, preview, health])).toEqual([
        [null, "On time", "atRisk"],
        ["ENG-1", "Fixed", null],
      ]);
      expect(yield* lead.call(tool, { ...fixed, clientRequestId: "2", text: "All fixed" })).toEqual(
        { ...saved, replaced: true },
      );

      yield* minute;
      const at = yield* nowIso;
      yield* website.dismiss(yield* website.details(waiting[1]!.id));
      const dismissed = { ...saved, lastSuggestion: { outcome: "dismissed", at } };
      const waitingKeys = Effect.map(website.listed, (list) => list.waiting.map(({ key }) => key));
      // The answer to the last call was lost, so the agent sends it again.
      const retried = { ...fixed, clientRequestId: "2", text: "All fixed" };
      expect(yield* lead.call(tool, retried)).toEqual(dismissed);
      expect(yield* waitingKeys).toEqual([null]);
      // A later session counts from the start again, so its "2" is another suggestion.
      const later = yield* agentOf(initiativeId);
      expect(yield* later.call(tool, retried)).toEqual(dismissed);
      expect(yield* waitingKeys).toEqual(["ENG-1", null]);

      const before = yield* kit.savedSuggestions;
      expect(yield* lead.call(tool, { ...fixed, clientRequestId: "3", text: " " })).toEqual({
        code: "invalid_request",
        message: "Nothing was saved, because the text is empty.",
      });
      for (const outsider of outsiders) {
        const agent = yield* agentOf(outsider);
        expect(yield* agent.tools).toEqual([]);
        expect(yield* agent.call(tool, fixed)).toBe(`Tool '${tool}' not found`);
      }
      // Hiding the tool is not what protects the drafts: the handler refuses these callers too.
      const attempt = (caller: Parameters<typeof McpToolServer.handleAs>[2]) =>
        McpToolServer.handleAs(
          InitiativeLinearToolkit,
          InitiativeLinearHandlers.layer,
          caller,
          tool,
          fixed,
        );
      const workerRefused = {
        code: "capability_denied",
        message:
          "Only the initiative's coordinator can suggest Linear updates. Put your suggestion in your result.",
      };
      const outside = {
        code: "invalid_request",
        message: "This thread is not part of an initiative.",
      };
      const client = { sessionId: "client", label: "Client", access: "full-access" } as const;
      expect(yield* attempt(McpToolServer.threadCaller(worker.id))).toMatchObject(workerRefused);
      expect(yield* attempt(McpToolServer.threadCaller(nested.id))).toMatchObject(workerRefused);
      expect(yield* attempt(McpToolServer.threadCaller(ordinary.id))).toMatchObject(outside);
      expect(yield* attempt({ thread: undefined, client })).toMatchObject(outside);
      expect(yield* kit.savedSuggestions).toEqual(before);
      expect(linear.requests.length).toBe(asked);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  ),
);

it.effect("a new suggestion replaces the waiting one, unless that would lose or repeat text", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(
        kit,
        Array.from({ length: 11 }, (_, index) => index + 1),
      );
      const failsToPost = (body?: string) => (draft: Draft) => {
        linear.fails = ({ mutation }) =>
          mutation ? linearAnswers.refused("No", "INPUT_ERROR", 400) : undefined;
        return Effect.flip(website.post(draft, body === undefined ? {} : { body }));
      };
      type Draft = Effect.Success<ReturnType<typeof website.draft>>;
      type Failure = Effect.Error<ReturnType<typeof website.unsure>>;
      const at = "1970-01-01T00:01:00.000Z";
      const closed = { at, mayBePosted: false };
      const url = expect.stringContaining("https://linear.app/acme/post/");
      const unsure = (issue: string) => website.unsure(issue, { arrived: false });
      const after =
        (change: (draft: Draft) => Effect.Effect<unknown, Failure>) => (issue: string) =>
          Effect.tap(website.draft(issue), change);
      const mine = (draft: Draft) => website.edit(draft, { body: "Mine" });
      /** What happens to the newer one: why it is refused, or what it follows. */
      const rows: ReadonlyArray<
        readonly [
          name: string,
          before: (issue: string) => Effect.Effect<Draft, Failure>,
          expected: string | { readonly replaced: boolean; readonly last?: object },
        ]
      > = [
        ["waits", website.draft, { replaced: true }],
        ["failed to post", after(failsToPost()), { replaced: true }],
        ["was edited", after(mine), "the user changed it"],
        ["was edited, then failed to post", after(failsToPost("Mine")), "the user changed it"],
        ["may be in Linear", unsure, "it may already be in Linear"],
        [
          "was posted",
          after((draft) => website.post(draft)),
          { replaced: false, last: { ...closed, outcome: "posted", url } },
        ],
        [
          "was dismissed",
          after((draft) => website.dismiss(draft)),
          { replaced: false, last: { ...closed, outcome: "dismissed" } },
        ],
        [
          "was dismissed, but may be in Linear",
          (issue) => Effect.tap(unsure(issue), (draft) => website.dismiss(draft)),
          { replaced: false, last: { ...closed, outcome: "dismissed", mayBePosted: true } },
        ],
      ];
      const refusal = (issue: string, because: string) =>
        Effect.map(Effect.flip(website.suggest("Newer", { issue })), ({ reason, message }) => {
          expect(reason).toBe("kept");
          expect(message).toContain(issue);
          expect(message).toContain(
            ` was kept and yours wasn't saved, because ${because}. Put your text in your reply.`,
          );
        });
      yield* minute;
      for (const [index, [name, before, expected]] of rows.entries()) {
        const issue = `ENG-${index + 1}`;
        const { id } = yield* before(issue);
        linear.works();
        const old = yield* website.details(id);
        const sent = linear.mutations().length;
        if (typeof expected === "string") {
          yield* refusal(issue, expected);
          expect([name, yield* website.details(id)]).toEqual([name, old]);
        } else {
          const { replaced, lastSuggestion } = yield* website.suggest("Newer", { issue });
          const last = lastSuggestion && { mayBePosted: false, ...lastSuggestion };
          expect([name, { replaced, last }]).toEqual([name, expected]);
          const waiting = (yield* website.listed).waiting.filter(({ key }) => key === issue);
          expect([name, waiting.map((draft) => draft.id === id)]).toEqual([name, [replaced]]);
          const current = yield* website.details(waiting[0]!.id);
          expect([name, current]).toMatchObject([
            name,
            { body: "Newer", status: "open", edited: false, problem: null },
          ]);
        }
        expect(linear.mutations().length).toBe(sent);
      }
      expect(linear.posted()).toEqual([{ issueId: issueId(6), body: "Shipped" }]);

      const update = yield* website.draft(null, "6 of 9", { health: "atRisk" });
      yield* website.edit(update, { health: "offTrack" });
      expect(yield* reasonOf(website.suggest("7 of 9"))).toBe("kept");

      const posting = yield* website.draft("ENG-10");
      const held = yield* linear.hold("T3CommentPost");
      const post = yield* Effect.forkChild(website.post(posting));
      yield* held.reached;
      yield* refusal("ENG-10", "it is being posted");
      yield* held.release;
      yield* Fiber.join(post);
      expect(linear.posted().at(-1)).toEqual({ issueId: issueId(10), body: "Shipped" });

      // An agent whose answer was lost asks again, after the user has already decided.
      const once = { issue: "ENG-11", requestKey: "request-1" };
      yield* website.suggest("Once", once);
      yield* website.suggest("Once", once);
      const [only] = (yield* website.listed).waiting.filter(({ key }) => key === "ENG-11");
      expect(only!.revision).toBe(1);
      // The same request can also arrive again after newer ones took its place.
      for (let number = 2; number <= 20; number += 1) {
        const newer = { issue: "ENG-11", requestKey: `request-${number}` };
        yield* website.suggest(`Newer ${number}`, newer);
      }
      const newest = yield* website.details(only!.id);
      expect(newest.body).toBe("Newer 20");
      expect(yield* website.suggest("Once", once)).toEqual({ replaced: false });
      expect(yield* website.details(only!.id)).toEqual(newest);
      yield* website.dismiss(newest);
      yield* website.suggest("Once", once);
      expect((yield* website.listed).waiting.filter(({ key }) => key === "ENG-11")).toEqual([]);
    }),
  ),
);

it.effect(
  "a click posts exactly the text on screen as the link's account, and changes no task",
  () =>
    withSuggestions((kit) =>
      Effect.gen(function* () {
        const { linear } = kit;
        addIssues(linear, 14);
        yield* addSecondAccount(kit);
        const website = yield* alone(kit);
        yield* website.link(WEBSITE, SECOND_ACCOUNT);
        const asked = linear.requests.length;
        const { tasks } = yield* kit.saved;
        const asJo = { posterId: JO.id };
        expect((yield* website.status).agentWritesAllowed).toBe(false);

        const comment = yield* website.draft("ENG-14", "Shipped");
        expect(yield* website.check(comment)).toEqual({
          poster: JO,
          target: {
            key: "ENG-14",
            title: "Issue 14",
            url: issueUrl("ENG-14"),
            stateName: "In Progress",
            warnings: [],
          },
          otherPoster: false,
        });
        const body = "  Shipped **it**\n";
        const { url } = yield* website.post(comment, { ...asJo, body });
        expect(url).toBe(postUrl(linear.postIds()[0]));
        expect((yield* website.listed).waiting).toEqual([]);
        expect((yield* website.listed).closed).toEqual([
          expect.objectContaining({
            id: comment.id,
            status: "posted",
            mayBePosted: false,
            postUrl: url,
            problem: null,
            preview: "",
            closedAt: yield* nowIso,
          }),
        ]);

        yield* website.allowWrites(true);
        const update = yield* website.draft(null, "6 of 9", { health: "atRisk" });
        expect((yield* website.check(update)).target).toEqual({
          key: null,
          title: "Website relaunch",
          url: `https://linear.app/acme/project/${WEBSITE}`,
          stateName: "Building",
          warnings: [],
        });
        yield* website.post(update, { ...asJo, health: "offTrack" });
        yield* website.post(yield* website.draft(null, "7 of 9", { health: "onTrack" }), {
          ...asJo,
          health: null,
        });

        expect(linear.posted()).toEqual([
          { issueId: issueId(14), body },
          { projectId: WEBSITE, body: "6 of 9", health: "offTrack" },
          { projectId: WEBSITE, body: "7 of 9" },
        ]);
        expect(linear.mutations().length).toBe(3);
        expect(
          new Set(linear.requests.slice(asked).map(({ authorization }) => authorization)),
        ).toEqual(new Set([SECOND_KEY]));
        expect((yield* kit.saved).tasks).toEqual(tasks);
      }),
    ),
);

it.effect("only the call that posts a draft may write to Linear, also while it runs", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear, writer } = kit;
      const website = yield* linked(kit);
      const draft = yield* website.draft("ENG-1");
      const writesDirectly = Effect.gen(function* () {
        const sent = linear.mutations().length;
        const error = yield* Effect.flip(
          writer.postComment({
            id: "7b9e2d15-4c86-4a7f-8e21-6d5f3c0b8a55",
            issueId: issueId(1),
            body: "Not asked for",
          }),
        );
        return [error._tag, linear.mutations().length - sent];
      });
      const refused = ["LinearWriteNotAllowedError", 0];
      yield* website.check(draft);
      expect(yield* writesDirectly).toEqual(refused);
      const held = yield* linear.hold("T3CommentPost");
      const posting = yield* Effect.forkChild(website.post(draft));
      yield* held.reached;
      expect(yield* writesDirectly).toEqual(refused);
      yield* held.release;
      yield* Fiber.join(posting);
      expect(yield* writesDirectly).toEqual(refused);
      expect(linear.posted()).toEqual([{ issueId: issueId(1), body: "Shipped" }]);
    }),
  ),
);

it.effect(
  "two clicks at once, or a window or initiative that goes meanwhile, still give one post",
  () =>
    withSuggestions((kit) =>
      Effect.gen(function* () {
        const { linear } = kit;
        const website = yield* linked(kit, [1, 2, 3, 4]);
        const twice = yield* website.draft("ENG-1");
        const clicks = yield* Effect.all(
          [Effect.exit(website.post(twice)), Effect.exit(website.post(twice))],
          { concurrency: "unbounded" },
        );
        expect(clicks.filter(Exit.isSuccess).length).toBe(1);
        expect(linear.mutations().length).toBe(1);
        expect(yield* website.details(twice.id)).toMatchObject({
          status: "posted",
          postUrl: postUrl(linear.postIds()[0]),
        });

        const second = yield* website.draft("ENG-2");
        const held = yield* linear.hold("T3CommentPost");
        const first = yield* Effect.forkChild(website.post(second));
        yield* held.reached;
        const [shown] = (yield* website.listed).waiting;
        expect(shown).toMatchObject({ id: second.id, status: "posting" });
        const current = { ...second, revision: shown!.revision };
        yield* Effect.flip(website.post(current));
        yield* Effect.flip(website.edit(current, { body: "Changed" }));
        yield* Effect.flip(website.dismiss(current));
        expect((yield* website.details(second.id)).status).toBe("posting");
        yield* held.release;
        yield* Fiber.join(first);
        expect(linear.mutations().length).toBe(2);

        for (const [index, operation] of ["T3CommentTarget", "T3CommentPost"].entries()) {
          const draft = yield* website.draft(`ENG-${index + 3}`);
          const reached = yield* linear.hold(operation);
          const window = yield* Effect.forkChild(website.post(draft));
          yield* reached.reached;
          yield* Fiber.interrupt(window);
          const settled = yield* Effect.forkChild(
            website.untilListed(({ closed }) => closed.some(({ id }) => id === draft.id)),
            { startImmediately: true },
          );
          yield* reached.release;
          const { closed } = yield* Fiber.join(settled);
          expect(closed.find(({ id }) => id === draft.id)).toMatchObject({
            status: "posted",
            postUrl: postUrl(linear.postIds().at(-1)),
          });
        }
        expect(linear.posted()).toEqual(
          [1, 2, 3, 4].map((number) => ({ issueId: issueId(number), body: "Shipped" })),
        );
        expect(linear.mutations().length).toBe(4);

        for (const change of ["archive", "unlink", "delete"] as const) {
          const initiative = yield* linked(kit, [], change);
          const { linkId } = (yield* initiative.status).project!;
          const draft = yield* initiative.draft("ENG-1", change);
          const reached = yield* linear.hold("T3CommentPost");
          const posting = yield* Effect.forkChild(initiative.post(draft));
          yield* reached.reached;
          yield* change === "unlink" ? initiative.unlink(linkId) : initiative[change];
          yield* reached.release;
          const { url } = yield* Fiber.join(posting);
          expect(url).toBe(postUrl(linear.postIds().at(-1)));
          const rows = (yield* kit.savedSuggestions).filter(
            (row) => row.coordinator_thread_id === initiative.initiativeId,
          );
          expect([change, rows.map(({ state, post_url }) => [state, post_url])]).toEqual([
            change,
            change === "delete" ? [] : [["posted", url]],
          ]);
        }
        expect(linear.mutations().length).toBe(7);
      }),
    ),
);

it.effect("the name that was confirmed is the name that posts, even if the key is replaced", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit, [1, 2, 3, 4]);
      const draft = yield* website.draft("ENG-1");
      const held = yield* linear.hold("T3CommentTarget");
      const posting = yield* Effect.forkChild(website.post(draft));
      yield* held.reached;
      yield* kit.saveKey(null, SECOND_KEY);
      yield* held.release;
      yield* Fiber.join(posting);
      expect(
        linear.requests.slice(-2).map(({ operation, authorization }) => [operation, authorization]),
      ).toEqual([
        ["T3CommentTarget", FIRST_KEY],
        ["T3CommentPost", FIRST_KEY],
      ]);

      const next = yield* website.draft("ENG-2");
      expect(yield* Effect.flip(website.post(next, { body: "On screen" }))).toMatchObject({
        reason: "other-poster",
        message:
          "Nothing was sent. The Linear key in use now belongs to another person. Check the name, then post again.",
      });
      expect(linear.mutations().length).toBe(1);
      const kept = yield* website.details(next.id);
      expect(kept).toMatchObject({ status: "open", body: "On screen", problem: null });
      expect((yield* website.check(kept)).poster).toEqual(JO);
      yield* website.post(kept, { posterId: JO.id });
      expect(linear.requests.at(-1)!.authorization).toBe(SECOND_KEY);
      expect(linear.posted().length).toBe(2);

      // Linear takes these after their key was replaced or removed here, so they are posted.
      for (const [issue, key] of [
        ["ENG-3", SECOND_KEY],
        ["ENG-4", null],
      ] as const) {
        yield* kit.saveKey(null, FIRST_KEY);
        const sent = yield* website.draft(issue);
        const arriving = yield* linear.hold("T3CommentPost");
        const running = yield* Effect.forkChild(website.post(sent));
        yield* arriving.reached;
        yield* kit.saveKey(null, key);
        yield* arriving.release;
        const { url } = yield* Fiber.join(running);
        expect(yield* website.details(sent.id)).toMatchObject({
          status: "posted",
          mayBePosted: false,
          problem: null,
          postUrl: url,
        });
      }
      expect(linear.posted().length).toBe(4);
    }),
  ),
);

/** Each way Linear can fail to do what it was asked, and what T3 calls it. */
const FAILURES: ReadonlyArray<{
  readonly name: string;
  readonly response: () => Response;
  readonly problem: string;
  readonly retryAt?: number;
  /** Such an answer to a post doesn't say whether it was accepted. */
  readonly doubtful?: true;
}> = [
  {
    name: "rejected key",
    response: () => linearAnswers.refused("No", "AUTHENTICATION_ERROR", 401),
    problem: "key-rejected",
  },
  {
    name: "no access",
    response: () => linearAnswers.refused("No", "FORBIDDEN", 403),
    problem: "no-access",
  },
  {
    name: "rate limit with a time",
    response: () => linearAnswers.rateLimited({ "retry-after": "90" }),
    problem: "rate-limited",
    retryAt: 90_000,
  },
  {
    name: "rate limit without a time",
    response: () => linearAnswers.rateLimited(),
    problem: "rate-limited",
  },
  {
    name: "not found",
    response: () => linearAnswers.refused("Entity not found", "INPUT_ERROR"),
    problem: "not-found",
  },
  {
    name: "refused",
    response: () => linearAnswers.refused("No", "INPUT_ERROR", 400),
    problem: "refused",
  },
  {
    name: "server error",
    response: () => new Response("<html>", { status: 502 }),
    problem: "unavailable",
    doubtful: true,
  },
  {
    name: "unreadable answer",
    response: () => linearAnswers.data({}),
    problem: "unexpected",
    doubtful: true,
  },
];
const STAGES = {
  check: "T3CommentTarget",
  lookup: "T3PostedComment",
  send: "T3CommentPost",
} as const;

it.effect(
  "a failed post keeps the draft: open if nothing went out, else unsure until it's known",
  () =>
    withSuggestions((kit) =>
      Effect.gen(function* () {
        const { linear } = kit;
        const website = yield* linked(kit);
        for (const attempt of ["first", "unsure"] as const) {
          for (const stage of ["check", "lookup", "send"] as const) {
            for (const { name, response, problem, retryAt, doubtful } of FAILURES) {
              // A first post isn't looked up beforehand, and "not found" there means: send it.
              if (stage === "lookup" && (attempt === "first" || name === "not found")) continue;
              const draft =
                attempt === "first"
                  ? yield* website.draft("ENG-1")
                  : yield* website.unsure("ENG-1", { arrived: false });
              const sent = linear.mutations().length;
              const { epochMilliseconds: now } = yield* DateTime.now;
              linear.fails = ({ operation }) =>
                operation === STAGES[stage] ? response() : undefined;
              const body = attempt === "first" ? "On screen" : draft.body;
              const label = `${attempt} post, ${name} at ${stage}`;
              const exit = yield* Effect.exit(website.post(draft, { body }));
              expect([label, Exit.isFailure(exit)]).toEqual([label, true]);
              const { status, body: saved, ...after } = yield* website.details(draft.id);
              const lost = stage === "send" && doubtful === true;
              expect([label, status, saved, linear.mutations().length - sent]).toEqual([
                label,
                attempt === "unsure" || lost ? "unsure" : "open",
                body,
                stage === "send" ? 1 : 0,
              ]);
              if (!lost && (name !== "refused" || stage === "send")) {
                expect([label, after.problem, after.retryAt]).toEqual([
                  label,
                  problem,
                  retryAt === undefined
                    ? null
                    : DateTime.formatIso(DateTime.makeUnsafe(now + retryAt)),
                ]);
              } else if (attempt === "first" && lost) {
                expect([label, after.problem, after.retryAt]).toEqual([label, null, null]);
              }
              linear.works();
              yield* kit.sql`DELETE FROM initiative_linear_suggestions`;
              yield* TestClock.adjust("11 minutes");
            }
          }
        }
        expect(linear.posted()).toEqual([]);

        // The lookup after a lost answer fails too, finds the post, or finds something else.
        const elsewhere = ({ variables }: { readonly variables: Record<string, unknown> }) =>
          linearAnswers.data({
            comment: { id: variables.id, url: postUrl(variables.id), issue: { id: issueId(2) } },
          });
        const lookups = [
          ["id-in-use", elsewhere, null],
          ["rate-limited", () => linearAnswers.rateLimited({ "retry-after": "90" }), 90_000],
          ["no-access", () => linearAnswers.refused("No", "FORBIDDEN", 403), null],
        ] as const;
        for (const attempt of ["first", "unsure"] as const) {
          for (const [problem, lookup, wait] of lookups) {
            const draft =
              attempt === "first"
                ? yield* website.draft("ENG-1")
                : yield* website.unsure("ENG-1", { arrived: false });
            const { epochMilliseconds: now } = yield* DateTime.now;
            linear.fails = (request) =>
              request.mutation
                ? new Response("<html>", { status: 502 })
                : request.operation === "T3PostedComment"
                  ? lookup(request)
                  : undefined;
            yield* Effect.flip(website.post(draft));
            expect([attempt, yield* website.details(draft.id)]).toMatchObject([
              attempt,
              {
                status: "unsure",
                problem,
                retryAt: wait === null ? null : DateTime.formatIso(DateTime.makeUnsafe(now + wait)),
                postUrl: null,
              },
            ]);
            linear.works();
            yield* kit.sql`DELETE FROM initiative_linear_suggestions`;
            yield* TestClock.adjust("2 minutes");
          }
        }
        const lost = yield* website.unsure("ENG-1", { arrived: true });
        expect(lost).toMatchObject({ status: "unsure", problem: "unavailable" });
        expect(linear.posted()).toEqual([{ issueId: issueId(1), body: "Shipped" }]);
        yield* kit.sql`DELETE FROM initiative_linear_suggestions`;

        const draft = yield* website.draft("ENG-1", "Found at once");
        const arrives = linear.intercept;
        linear.intercept = (request) => {
          const answer = arrives(request);
          return request.mutation ? new Response("<html>", { status: 502 }) : answer;
        };
        const { url } = yield* website.post(draft);
        expect(yield* website.details(draft.id)).toMatchObject({ status: "posted", postUrl: url });
        expect(url).toBe(postUrl(linear.postIds()[1]));
      }),
    ),
);

it.effect("a draft can't be posted without a key that can be read, and is kept", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      addIssues(linear, 1, 2);
      yield* addSecondAccount(kit);
      const website = yield* alone(kit);
      yield* website.link(WEBSITE, SECOND_ACCOUNT);
      const asJo = { posterId: JO.id };
      const open = yield* website.draft("ENG-1");
      const unsure = yield* website.unsure("ENG-2", { arrived: false, ...asJo });
      const asked = linear.requests.length;
      const removed = { tracker: LINEAR, accountId: SECOND_ACCOUNT };
      for (const [problem, breaks] of [
        ["not-connected", kit.saveKey(SECOND_ACCOUNT, null)],
        ["key-unreadable", kit.breakKey(SECOND_ACCOUNT)],
        ["account-missing", kit.accounts.removeAccount(removed)],
      ] as const) {
        yield* breaks;
        for (const [status, { id }] of [
          ["open", open],
          ["unsure", unsure],
        ] as const) {
          yield* Effect.flip(website.post(yield* website.details(id), asJo));
          expect(yield* website.details(id)).toMatchObject({ status, problem, body: "Shipped" });
        }
        expect((yield* Effect.flip(website.check(open))).kind).toBe(problem);
      }
      // The first account's key is there, but it isn't the one this link uses.
      expect(linear.requests.length).toBe(asked);
    }),
  ),
);

it.effect("whatever Linear limits, nothing asks on that account before the time it gave", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear, service } = kit;
      const website = yield* linked(kit, [1, 2, 3, 4, 5, 6]);
      const docs = yield* alone(kit, "Docs");
      yield* docs.link(WEBSITE);
      yield* addSecondAccount(kit);
      const other = yield* alone(kit, "Other");
      yield* other.link(WEBSITE, SECOND_ACCOUNT);

      for (const [at, limited] of (["post", "refresh", "list"] as const).entries()) {
        const { id } = yield* website.draft(`ENG-${at + 1}`);
        const calls = {
          post: Effect.flatMap(website.details(id), website.post),
          refresh: docs.refresh(),
          list: service.listProjects({ accountId: null }),
        };
        const tries = {
          post: Effect.ignore(calls.post),
          refresh: Effect.ignore(calls.refresh),
          list: Effect.ignore(calls.list),
        };
        linear.fails = () => linearAnswers.rateLimited({ "retry-after": "120" });
        yield* tries[limited];
        linear.works();
        const retryAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 2 }));

        yield* minute;
        const asked = linear.requests.length;
        const refused = { kind: "rate-limited", retryAt };
        expect([limited, yield* Effect.flip(calls.post)]).toMatchObject([limited, refused]);
        const draft = yield* website.details(id);
        expect(yield* Effect.flip(website.check(draft))).toMatchObject(refused);
        expect(draft).toMatchObject({ status: "open", problem: "rate-limited", retryAt });
        yield* tries.refresh;
        yield* tries.list;
        expect([limited, linear.requests.length]).toEqual([limited, asked]);
        const free = yield* other.draft(`ENG-${at + 4}`);
        yield* other.post(free, { posterId: JO.id });

        yield* minute;
        yield* calls.refresh;
        yield* calls.list;
        yield* calls.post;
        expect(linear.posted().length).toBe(2 * (at + 1));
      }
    }),
  ),
);

it.effect("a post cut off by a stop of the server is looked for first, and never sent twice", () =>
  Effect.gen(function* () {
    // The server stops before Linear has the post, or after it accepted it.
    for (const arrived of [false, true]) {
      const databaseLayer = yield* fileDatabase;
      const linear = makePostingLinear();
      const { thread, draft } = yield* withSuggestions(
        (kit) =>
          Effect.gen(function* () {
            const website = yield* linked(kit, [1, 2]);
            const edited = yield* website.draft("ENG-2");
            yield* website.edit(edited, { body: "Mine" });
            const sent = yield* website.draft("ENG-1");
            if (arrived) linear.losesAnswers();
            const held = yield* linear.hold(arrived ? "T3PostedComment" : "T3CommentPost");
            yield* Effect.forkChild(website.post(sent, { body: "On screen" }));
            yield* held.reached;
            return { thread: website.thread, draft: sent };
          }),
        { linear, databaseLayer },
      );
      linear.works();
      expect(linear.posted().length).toBe(arrived ? 1 : 0);
      const [sent] = linear.requests.filter(({ mutation }) => mutation);

      yield* withSuggestions(
        (kit) =>
          Effect.gen(function* () {
            const website = kit.suggesting(kit.initiativeOf(thread));
            const texts = (yield* website.listed).waiting.map(({ status, preview }) => [
              status,
              preview,
            ]);
            expect(texts.toSorted()).toEqual([
              ["open", "Mine"],
              ["unsure", "On screen"],
            ]);
            const unsure = yield* website.details(draft.id);
            expect(unsure.status).toBe("unsure");
            yield* Effect.flip(website.edit(unsure, { body: "Other" }));
            yield* Effect.flip(website.post(unsure, { body: "Other" }));
            expect(linear.mutations().length).toBe(1);

            yield* website.dismiss(unsure);
            expect(yield* website.details(draft.id)).toMatchObject({
              status: "dismissed",
              mayBePosted: true,
            });
            yield* website.restore(yield* website.details(draft.id));
            linear.fails = () => linearAnswers.refused("No", "FORBIDDEN", 403);
            yield* Effect.flip(website.post(yield* website.details(draft.id)));
            linear.works();
            const still = yield* website.details(draft.id);
            expect(still).toMatchObject({ status: "unsure", body: "On screen" });

            const from = linear.requests.length;
            const { url } = yield* website.post(still);
            expect(linear.requests.slice(from).map(({ operation }) => operation)).toEqual([
              "T3CommentTarget",
              "T3PostedComment",
              ...(arrived ? [] : ["T3CommentPost"]),
            ]);
            if (!arrived) expect(linear.requests.at(-1)!.variables).toEqual(sent!.variables);
            expect(linear.posted()).toEqual([{ issueId: issueId(1), body: "On screen" }]);
            expect(yield* website.details(draft.id)).toMatchObject({
              status: "posted",
              mayBePosted: false,
              postUrl: url,
            });
          }),
        { linear, databaseLayer },
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a post that Linear took but T3 couldn't save is found, not sent again", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear, sql } = kit;
      const website = yield* linked(kit, [1, 2]);
      const draft = yield* website.draft("ENG-1");
      yield* sql`
        CREATE TRIGGER refuse_posted BEFORE UPDATE ON initiative_linear_suggestions
        WHEN NEW.state = 'posted' BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      yield* Effect.exit(website.post(draft));
      const unsure = yield* website.details(draft.id);
      expect(unsure.status).toBe("unsure");
      yield* sql`DROP TRIGGER refuse_posted`;
      yield* website.post(unsure);
      expect(yield* website.details(draft.id)).toMatchObject({
        status: "posted",
        postUrl: postUrl(linear.postIds()[0]),
      });
      expect(linear.mutations().length).toBe(1);

      // Without a saved attempt a crash could post twice, so nothing may be sent.
      const unsaved = yield* website.draft("ENG-2");
      yield* sql`
        CREATE TRIGGER refuse_attempt BEFORE UPDATE ON initiative_linear_suggestions
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      expect(yield* reasonOf(website.post(unsaved))).toBe("failed");
      expect(yield* website.details(unsaved.id)).toEqual(unsaved);
      expect(linear.mutations().length).toBe(1);
      yield* sql`DROP TRIGGER refuse_attempt`;
      yield* website.post(unsaved);
      expect(linear.posted().length).toBe(2);
    }),
  ),
);

it.effect("each change in Linear since the draft is checked before a first or repeated post", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit);
      const project = linear.projects.get(WEBSITE)!;
      const original = linear.issues.get(1)!;
      const issue = (change: Partial<FakeLinearIssue>) => () => linear.issue(1, change);
      const inProject = (change: Partial<typeof project>) => () =>
        void linear.projects.set(WEBSITE, { ...project, ...change });
      const done = { name: "Done", type: "completed" };
      const issueNow = {
        key: "ENG-1",
        title: "Issue 1",
        url: issueUrl("ENG-1"),
        stateName: "In Progress",
        warnings: [],
      };
      const projectNow = {
        key: null,
        title: "Website relaunch",
        url: project.url,
        stateName: "Building",
        warnings: [],
      };
      const rows: ReadonlyArray<
        readonly [name: string, key: string | null, change: () => void, target: object | null]
      > = [
        ["finished", "ENG-1", issue({ state: done }), { ...issueNow, stateName: "Done" }],
        [
          "renamed, with a new key",
          "ENG-1",
          issue({ title: "New", identifier: "OPS-7", url: issueUrl("OPS-7") }),
          { ...issueNow, title: "New", key: "OPS-7", url: issueUrl("OPS-7") },
        ],
        [
          "archived",
          "ENG-1",
          issue({ archivedAt: LATER }),
          { ...issueNow, warnings: ["archived"] },
        ],
        [
          "in another project",
          "ENG-1",
          issue({ project: { id: BILLING } }),
          { ...issueNow, warnings: ["moved"] },
        ],
        [
          "archived in no project",
          "ENG-1",
          issue({ project: null, archivedAt: LATER }),
          { ...issueNow, warnings: ["archived", "moved"] },
        ],
        ["trashed", "ENG-1", issue({ trashed: true }), null],
        ["deleted or hidden", "ENG-1", () => linear.hide(1), null],
        ["project archived", null, inProject({ archivedAt: LATER }), projectNow],
        ["project trashed", null, inProject({ trashed: true }), null],
        ["project deleted", null, () => void linear.projects.delete(WEBSITE), null],
      ];
      for (const [name, key, change, target] of rows) {
        for (const attempt of ["first", "unsure", "arrived"] as const) {
          const label = `${name}, ${attempt}`;
          const draft =
            attempt === "first"
              ? yield* website.draft(key)
              : yield* website.unsure(key, { arrived: attempt === "arrived" });
          const had = linear.posted().length;
          change();
          const seen = yield* website.check(draft);
          expect([label, seen]).toEqual([label, { poster: SAM, target, otherPoster: false }]);
          const warnings = seen.target?.warnings ?? [];
          if (attempt !== "arrived" && (target === null || warnings.length > 0)) {
            const sent = linear.mutations().length;
            // Accepting some of the warnings isn't accepting them all.
            const { reason, message } = yield* Effect.flip(
              website.post(draft, { acceptedWarnings: warnings.slice(1) }),
            );
            if (target !== null) {
              expect([label, reason, message]).toEqual([
                label,
                "warning",
                attempt === "first"
                  ? "Nothing was sent. The issue was archived in Linear or moved to another project. Check it, then post again."
                  : "The issue changed in Linear. Check it, then try again.",
              ]);
            }
            const kept = yield* website.details(draft.id);
            expect([label, kept.status, kept.problem, kept.body]).toEqual([
              label,
              attempt === "first" ? "open" : "unsure",
              target === null ? "not-found" : null,
              "Shipped",
            ]);
            expect([label, linear.mutations().length - sent]).toEqual([label, 0]);
          }
          if (attempt === "arrived" || target !== null) {
            yield* website.post(yield* website.details(draft.id), {
              acceptedWarnings: attempt === "arrived" ? [] : warnings,
            });
            expect([label, (yield* website.details(draft.id)).status]).toEqual([label, "posted"]);
            expect([label, linear.posted().length - had]).toEqual([
              label,
              attempt === "arrived" ? 0 : 1,
            ]);
          }
          linear.projects.set(WEBSITE, project);
          linear.issue(1, original);
          yield* kit.sql`DELETE FROM initiative_linear_suggestions`;
        }
      }
      // What a task says about its issue doesn't matter: the draft keeps its own.
      const [task] = yield* website.tasks;
      const draft = yield* website.draft("ENG-1", "To the first issue");
      yield* website.update(task!.id, {
        resolution: "canceled",
        issue: { tracker: LINEAR, key: "ENG-2", url: issueUrl("ENG-2"), externalId: issueId(2) },
      });
      yield* website.post(yield* website.details(draft.id));
      expect(linear.posted().at(-1)).toEqual({ issueId: issueId(1), body: "To the first issue" });
    }),
  ),
);

it.effect("an unsure draft isn't even looked for with another person's key", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit);
      const unsure = yield* website.unsure("ENG-1", { arrived: true });
      yield* kit.saveKey(null, SECOND_KEY);
      expect(yield* website.check(unsure)).toMatchObject({ poster: JO, otherPoster: true });
      const from = linear.requests.length;
      for (const { id: posterId } of [SAM, JO]) {
        const post = website.post(yield* website.details(unsure.id), { posterId });
        expect((yield* Effect.flip(post)).message).toMatch(
          /^The Linear key in use now belongs to (Jo Park|another person), so T3 Code can't look for the post\. Check in Linear, then copy the text or dismiss it\.$/,
        );
        expect((yield* website.details(unsure.id)).status).toBe("unsure");
      }
      expect(
        linear.requests.slice(from).filter(({ operation }) => operation !== "T3CommentTarget"),
      ).toEqual([]);
      yield* kit.saveKey(null, FIRST_KEY);
      yield* website.post(yield* website.details(unsure.id));
      expect((yield* website.details(unsure.id)).status).toBe("posted");
      expect(linear.mutations().length).toBe(1);
    }),
  ),
);

it.effect("a draft waits while its project isn't the linked one, and works again when it is", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit, [1, 2]);
      const open = yield* website.draft("ENG-1");
      const unsure = yield* website.unsure("ENG-2", { arrived: true });
      const unlink = Effect.flatMap(website.status, ({ project }) =>
        website.unlink(project!.linkId),
      );
      const waits = Effect.gen(function* () {
        const asked = linear.requests.length;
        for (const [status, { id }] of [
          ["open", open],
          ["unsure", unsure],
        ] as const) {
          const draft = yield* website.details(id);
          expect(draft).toMatchObject({
            status,
            linked: false,
            projectName: "Website relaunch",
            body: "Shipped",
          });
          expect(draft.title).toBe(status === "open" ? "Issue 1" : "Issue 2");
          expect(yield* Effect.flip(website.post(draft))).toMatchObject({
            reason: "not-linked",
            message:
              "Website relaunch isn't linked to this initiative now. Link it again to post this.",
          });
        }
        const { waiting } = yield* website.listed;
        expect(waiting.map(({ projectName }) => projectName)).toEqual([
          "Website relaunch",
          "Website relaunch",
        ]);
        expect(linear.requests.length).toBe(asked);
      });
      const left = yield* Effect.forkChild(
        website.untilListed(({ waiting }) => waiting.every((draft) => !draft.linked)),
        { startImmediately: true },
      );
      yield* unlink;
      expect((yield* Fiber.join(left)).waiting.length).toBe(2);
      yield* waits;
      yield* website.link(BILLING);
      yield* waits;
      yield* unlink;
      yield* website.link(WEBSITE);
      for (const { id } of [open, unsure]) {
        const draft = yield* website.details(id);
        expect(draft.linked).toBe(true);
        yield* website.post(draft);
      }
      expect(linear.posted()).toEqual([
        { issueId: issueId(2), body: "Shipped" },
        { issueId: issueId(1), body: "Shipped" },
      ]);
    }),
  ),
);

it.effect("nothing is sent or overwritten from a window whose draft changed elsewhere", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit, [1, 2, 3, 4, 5]);
      type Draft = Effect.Success<ReturnType<typeof website.draft>>;
      type Failure = Effect.Error<ReturnType<typeof website.post>>;
      const changes: ReadonlyArray<(draft: Draft) => Effect.Effect<unknown, Failure>> = [
        ({ key }) => website.suggest("Newer", { issue: key! }),
        (draft) => website.edit(draft, { body: "Edited there" }),
        (draft) => website.post(draft),
        (draft) => website.dismiss(draft),
      ];
      for (const [index, change] of changes.entries()) {
        const stale = yield* website.draft(`ENG-${index + 1}`);
        yield* change(stale);
        const current = yield* website.details(stale.id);
        const sent = linear.mutations().length;
        expect([
          yield* reasonOf(website.post(stale, { body: "On screen" })),
          yield* reasonOf(website.edit(stale, { body: "On screen" })),
          yield* reasonOf(website.dismiss(stale, { body: "On screen" })),
        ]).toEqual(["changed", "changed", "changed"]);
        expect(yield* website.details(stale.id)).toEqual(current);
        expect(linear.mutations().length).toBe(sent);
      }

      // What may be in Linear keeps its text, so a dismissal can't take other text along.
      const other = [
        ["ENG-5", { body: "On screen", health: null }],
        [null, { body: "Shipped", health: "offTrack" }],
      ] as const;
      const drafts = yield* Effect.forEach(other, ([issue, screen]) =>
        Effect.gen(function* () {
          const unsure = yield* website.unsure(issue, { arrived: true });
          const outcome = yield* Effect.match(website.dismiss(unsure, screen), {
            onSuccess: () => "dismissed",
            onFailure: ({ reason }) => reason,
          });
          return { unsure, outcome, after: yield* website.details(unsure.id) };
        }),
      );
      expect(drafts.map(({ outcome, after }) => [outcome, after.status, after.closedAt])).toEqual([
        ["changed", "unsure", null],
        ["changed", "unsure", null],
      ]);
      expect(drafts.map(({ after }) => after)).toEqual(drafts.map(({ unsure }) => unsure));
      const [first, second] = drafts.map(({ unsure }) => unsure);
      yield* website.dismiss(first!);
      yield* website.dismiss(second!, { body: second!.body });
      for (const { unsure } of drafts) {
        expect((yield* website.details(unsure.id)).status).toBe("dismissed");
      }
    }),
  ),
);

it.effect(
  "edits are kept and show in other windows, and blank or oversized text isn't posted",
  () =>
    withSuggestions((kit) =>
      Effect.gen(function* () {
        const { linear } = kit;
        const website = yield* linked(kit);
        const draft = yield* website.draft("ENG-1");
        const elsewhere = yield* Effect.forkChild(
          website.untilListed(({ waiting }) => waiting[0]!.preview === "Mine"),
          { startImmediately: true },
        );
        expect(yield* website.edit(draft, { body: "Mine" })).toEqual({ revision: 2 });
        expect((yield* Fiber.join(elsewhere)).waiting[0]).toMatchObject({ edited: true });
        // The answer to that edit was lost, so the window saves the same text again, and posts it.
        yield* website.edit(draft, { body: "Mine" });
        const edited = yield* website.details(draft.id);
        expect(edited).toMatchObject({ body: "Mine", edited: true });

        expect(yield* reasonOf(website.edit(edited, { body: "x".repeat(10_001) }))).toBe(
          "too-long",
        );
        expect(yield* reasonOf(website.post(edited, { body: "x".repeat(10_001) }))).toBe(
          "too-long",
        );
        expect(yield* reasonOf(website.post(edited, { body: " \n" }))).toBe("blank");
        expect(yield* website.details(draft.id)).toEqual(edited);
        yield* website.edit(edited, { body: "" });
        expect((yield* website.details(draft.id)).body).toBe("");
        expect(linear.mutations()).toEqual([]);
        yield* website.edit(yield* website.details(draft.id), { body: "Final" });
        yield* website.post(draft, { body: "Final" });
        expect(linear.posted()).toEqual([{ issueId: issueId(1), body: "Final" }]);
      }),
    ),
);

it.effect("a dismissed draft comes back as it was, unless a newer one waits in its place", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit, [1, 2, 3]);
      const docs = yield* alone(kit, "Docs");
      yield* docs.link(WEBSITE);
      const { tasks } = yield* kit.saved;
      const elsewhere = yield* docs.draft("ENG-1");
      yield* docs.dismiss(elsewhere);
      const draft = yield* website.draft("ENG-1");
      yield* website.dismiss(draft, { body: "On screen" });
      expect((yield* website.listed).waiting).toEqual([]);
      const dismissed = yield* website.details(draft.id);
      expect(dismissed).toMatchObject({ status: "dismissed", mayBePosted: false });
      const newer = yield* website.draft("ENG-1", "Newer");
      expect(yield* reasonOf(website.restore(dismissed))).toBe("newer-waiting");
      expect(yield* website.details(draft.id)).toEqual(dismissed);
      yield* website.dismiss(newer);
      yield* website.restore(dismissed);
      expect(yield* website.details(draft.id)).toMatchObject({
        status: "open",
        body: "On screen",
        closedAt: null,
      });

      const posted = yield* website.draft("ENG-3");
      yield* website.post(posted);
      yield* Effect.flip(website.restore(yield* website.details(posted.id)));
      expect((yield* website.details(posted.id)).status).toBe("posted");

      const ids: Array<string> = [];
      for (let count = 0; count < 52; count += 1) {
        yield* minute;
        const next = yield* website.draft("ENG-2");
        yield* website.dismiss(next);
        ids.unshift(next.id);
      }
      const { waiting, closed } = yield* website.listed;
      expect(closed.map(({ id }) => id)).toEqual(ids.slice(0, 50));
      expect(waiting.map(({ id }) => id)).toEqual([draft.id]);
      // The oldest of all, but the only one of its initiative.
      expect((yield* docs.listed).closed.map(({ id }) => id)).toEqual([elsewhere.id]);
      expect((yield* kit.savedSuggestions).length).toBe(52);
      expect((yield* kit.saved).tasks).toEqual(tasks);
      expect(linear.mutations().length).toBe(1);
    }),
  ),
);

it.effect("a paused initiative's drafts work, an archived one's can only be read", () =>
  withSuggestions((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit, [1, 2, 3]);
      yield* kit.store.setPaused(website.initiativeId, true);
      const paused = yield* website.draft("ENG-1");
      yield* website.edit(paused, { body: "Mine" });
      yield* website.dismiss(yield* website.details(paused.id));
      yield* website.restore(yield* website.details(paused.id));
      yield* website.post(yield* website.details(paused.id));
      expect(linear.posted()).toEqual([{ issueId: issueId(1), body: "Mine" }]);
      yield* kit.store.setPaused(website.initiativeId, false);

      const waiting = yield* website.draft("ENG-2", "Readable");
      const closed = yield* website.draft("ENG-3");
      yield* website.dismiss(closed);
      const dismissed = yield* website.details(closed.id);
      const listed = yield* website.listed;
      yield* website.archive;
      expect([
        yield* reasonOf(website.edit(waiting, { body: "Mine" })),
        yield* reasonOf(website.dismiss(waiting)),
        yield* reasonOf(website.restore(dismissed)),
        yield* reasonOf(website.post(waiting)),
      ]).toEqual(["archived", "archived", "archived", "archived"]);
      expect(yield* website.listed).toEqual(listed);
      expect((yield* website.details(waiting.id)).body).toBe("Readable");
      expect(linear.mutations().length).toBe(1);
      yield* website.unarchive;
      yield* website.post(waiting);
      expect(linear.posted().length).toBe(2);
    }),
  ),
);
