import { EventId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeLinearHealth } from "@t3tools/contracts/initiativeLinearSuggestion";
import type { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import * as LinearProjectWriter from "@t3tools/issue-tracker-linear/server/LinearProjectWriter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../src/config.ts";
import * as InitiativeLinearSuggestionPoster from "../src/initiatives/InitiativeLinearSuggestionPoster.ts";
import * as InitiativeLinearSuggestions from "../src/initiatives/InitiativeLinearSuggestions.ts";
import { issueTrackerSecretName } from "../src/issue/IssueTrackerHostLive.ts";
import {
  FIRST_KEY,
  type InitiativeLinearKit,
  LINEAR,
  linearAnswers,
  type LinearRequest,
  type LinkedInitiative,
  makeFakeLinear,
  SECOND_KEY,
  withServer,
} from "./InitiativeLinearHarness.ts";
import { runningRun } from "./McpToolServer.ts";

export const SAM = { id: "org-acme:user-sam", name: "Sam Doe", workspace: "Acme" };
export const JO = { id: "org-acme:user-jo", name: "Jo Park", workspace: "Acme" };

/** Linear takes posts only for permanent ids, which are UUIDs. */
export const issueId = (number: number) =>
  `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
export const postUrl = (id: unknown) => `https://linear.app/acme/post/${String(id)}`;

interface PostInput {
  readonly id: string;
  readonly issueId?: string;
  readonly projectId?: string;
  readonly body: string;
  readonly health?: string;
}

const unavailable = () => new Response("<html>", { status: 502 });

/** The fake Linear, which also takes posts, once per post id, and says whose key it was asked with. */
export const makePostingLinear = () => {
  const linear = makeFakeLinear();
  const posts = new Map<string, PostInput>();
  const viewers = new Map([
    [FIRST_KEY, { id: "user-sam", name: "Sam Doe" }],
    [SECOND_KEY, { id: "user-jo", name: "Jo Park" }],
  ]);
  const notFound = () => linearAnswers.refused("Entity not found", "INPUT_ERROR");
  const posted = (input: PostInput) => ({
    id: input.id,
    url: postUrl(input.id),
    issue: { id: input.issueId },
    project: { id: input.projectId },
  });
  const accept = (input: PostInput, answer: (post: ReturnType<typeof posted>) => unknown) => {
    if (posts.has(input.id)) return linearAnswers.refused("Id already used", "INPUT_ERROR", 400);
    const exists =
      input.issueId === undefined
        ? linear.projects.has(input.projectId!)
        : [...linear.issues.values()].some(({ id }) => id === input.issueId);
    if (!exists) return notFound();
    posts.set(input.id, input);
    return linearAnswers.data(answer(posted(input)));
  };
  const answer = (request: LinearRequest) => {
    const { operation, variables, authorization } = request;
    const who = {
      viewer: viewers.get(authorization!),
      organization: { id: "org-acme", name: "Acme" },
    };
    const named = <A extends { readonly id: string }>(all: Iterable<A>) => ({
      nodes: [...all].filter(({ id }) => (variables.ids as ReadonlyArray<string>).includes(id)),
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    const found = posts.get(String(variables.id));
    switch (operation) {
      case "T3CommentTarget":
        return linearAnswers.data({ ...who, issues: named(linear.issues.values()) });
      case "T3ProjectUpdateTarget":
        return linearAnswers.data({ ...who, projects: named(linear.projects.values()) });
      case "T3CommentPost":
        return accept(variables.input as PostInput, (comment) => ({
          commentCreate: { success: true, comment },
        }));
      case "T3ProjectUpdatePost":
        return accept(variables.input as PostInput, (projectUpdate) => ({
          projectUpdateCreate: { success: true, projectUpdate },
        }));
      case "T3PostedComment":
        return found === undefined ? notFound() : linearAnswers.data({ comment: posted(found) });
      case "T3PostedProjectUpdate":
        return found === undefined
          ? notFound()
          : linearAnswers.data({ projectUpdate: posted(found) });
      default:
        return undefined;
    }
  };
  const posting = Object.assign(linear, {
    /** What each post that arrived was sent as, without its id. */
    posted: () => [...posts.values()].map(({ id: _, ...input }) => input),
    postIds: () => [...posts.keys()],
    /** Answers instead of the data, for as long as it returns a response. */
    fails: (_request: LinearRequest): Response | undefined => undefined,
    works: () => {
      posting.fails = () => undefined;
    },
    /** Posts don't arrive, and no answer says so. */
    losesPosts: () => {
      posting.fails = ({ mutation }) => (mutation ? unavailable() : undefined);
    },
    /** Posts arrive, but neither that answer nor a lookup's comes back. */
    losesAnswers: () => {
      posting.fails = (request) => {
        if (request.mutation) answer(request);
        return request.mutation || request.operation.startsWith("T3Posted")
          ? unavailable()
          : undefined;
      };
    },
  });
  linear.intercept = (request) => posting.fails(request) ?? answer(request);
  return posting;
};
export type PostingLinear = ReturnType<typeof makePostingLinear>;

const layerSuggestions = InitiativeLinearSuggestionPoster.layer.pipe(
  Layer.provideMerge(InitiativeLinearSuggestions.layer),
  Layer.provideMerge(LinearProjectWriter.layer),
  Layer.fresh,
);

const makeSuggestionKit = (kit: InitiativeLinearKit, linear: PostingLinear) =>
  Effect.gen(function* () {
    const suggestions = yield* InitiativeLinearSuggestions.InitiativeLinearSuggestions;
    const poster = yield* InitiativeLinearSuggestionPoster.InitiativeLinearSuggestionPoster;
    const writer = yield* LinearProjectWriter.LinearProjectWriter;
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    /** What a client can do with, and see of, an initiative's suggestions. */
    const suggesting = <I extends LinkedInitiative>(initiative: I) => {
      const { initiativeId } = initiative;
      const list = suggestions.list({ initiativeId });
      const listed = Effect.map(Stream.runHead(list), Option.getOrThrow);
      const details = (id: string) =>
        Effect.map(
          Stream.runHead(suggestions.details({ initiativeId, id })),
          Option.getOrThrow,
        ).pipe(Effect.map((draft) => draft!));
      const suggest = (
        text: string,
        input: {
          readonly issue?: string;
          readonly health?: InitiativeLinearHealth;
          readonly requestKey?: string;
        } = {},
      ) => suggestions.suggest({ initiativeId, text, ...input });
      /** Suggests it, and opens the waiting draft for that issue, or for the project. */
      const draft = Effect.fnUntraced(function* (
        issue: string | null,
        text = "Shipped",
        input: { readonly health?: InitiativeLinearHealth } = {},
      ) {
        yield* suggest(text, { ...(issue === null ? {} : { issue }), ...input });
        const { waiting } = yield* listed;
        return yield* details(waiting.find(({ key }) => key === issue)!.id);
      });
      type Draft = Effect.Success<ReturnType<typeof draft>>;
      /** Selects Post on what is on screen, which is the draft unless `screen` says otherwise. */
      const post = (
        { id, revision, body, health }: Draft,
        screen: {
          readonly body?: string;
          readonly health?: InitiativeLinearHealth | null;
          readonly posterId?: string;
          readonly acceptedWarnings?: ReadonlyArray<"archived" | "moved">;
        } = {},
      ) =>
        poster.post({
          initiativeId,
          id,
          revision,
          body,
          health,
          posterId: SAM.id,
          acceptedWarnings: [],
          ...screen,
        });
      return {
        ...initiative,
        suggest,
        listed,
        details,
        draft,
        post,
        list,
        /** What a client that stays is sent, up to the first that fits. */
        untilListed: (fits: (sent: Stream.Success<typeof list>) => boolean) =>
          Effect.map(Stream.runHead(Stream.filter(list, fits)), Option.getOrThrow),
        watch: (id: string) => suggestions.details({ initiativeId, id }),
        check: ({ id }: Draft) => poster.check({ initiativeId, id }),
        edit: (
          { id, revision, body, health }: Draft,
          screen: { readonly body?: string; readonly health?: InitiativeLinearHealth | null },
        ) => suggestions.edit({ initiativeId, id, revision, body, health, ...screen }),
        dismiss: ({ id, revision }: Draft, screen: { readonly body?: string } = {}) =>
          suggestions.dismiss({ initiativeId, id, revision, ...screen }),
        restore: ({ id, revision }: Draft) => suggestions.restore({ initiativeId, id, revision }),
        /** A draft whose post was sent without a clear answer; `arrived` says if Linear has it. */
        unsure: Effect.fnUntraced(function* (
          issue: string | null,
          { arrived, posterId = SAM.id }: { readonly arrived: boolean; readonly posterId?: string },
        ) {
          const sent = yield* draft(issue);
          if (arrived) linear.losesAnswers();
          else linear.losesPosts();
          yield* Effect.flip(post(sent, { posterId }));
          linear.works();
          return yield* details(sent.id);
        }),
      };
    };

    return {
      ...kit,
      linear,
      writer,
      /** Starts a turn, without which an agent's tools may change nothing. */
      startRun: Effect.fnUntraced(function* (threadId: ThreadId) {
        const occurredAt = yield* DateTime.now;
        const payload = runningRun(threadId, occurredAt);
        const id = EventId.make(`event:${payload.id}`);
        const event = { id, type: "run.created", occurredAt, threadId, runId: payload.id } as const;
        yield* kit.eventSink.write({ events: [{ ...event, payload }] });
      }),
      suggesting,
      savedSuggestions: kit.sql`SELECT * FROM initiative_linear_suggestions ORDER BY suggestion_id`,
      /** Puts something that can't be read in the place of a removed key. */
      breakKey: (account: IssueTrackerAccountId | null) =>
        fs.makeDirectory(path.join(secretsDir, `${issueTrackerSecretName(LINEAR, account)}.bin`)),
    };
  });
export type SuggestionKit = Effect.Success<ReturnType<typeof makeSuggestionKit>>;

/** Runs `body` on a server of its own that keeps suggestions and posts them to a fake Linear. */
export const withSuggestions = <A, E, R>(
  body: (kit: SuggestionKit) => Effect.Effect<A, E, R>,
  options: Omit<NonNullable<Parameters<typeof withServer>[1]>, "linear"> & {
    readonly linear?: PostingLinear;
  } = {},
) => {
  const { linear = makePostingLinear(), ...rest } = options;
  return withServer(
    (kit) =>
      makeSuggestionKit(kit, linear).pipe(
        Effect.flatMap(body),
        Effect.scoped,
        Effect.provide(layerSuggestions),
      ),
    { linear, ...rest },
  );
};
