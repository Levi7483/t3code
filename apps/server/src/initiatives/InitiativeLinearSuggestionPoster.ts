/**
 * Posts suggested updates to Linear. Only the WebSocket handlers behind the user's clicks may
 * depend on this service: no agent tool, workflow or scheduled task can post a draft.
 */
import type { InitiativeLinearFailureKind } from "@t3tools/contracts/initiativeLinear";
import {
  type InitiativeLinearSuggestionCheck,
  InitiativeLinearSuggestionError,
  type InitiativeLinearSuggestionInput,
  type InitiativeLinearSuggestionPostInput,
  type InitiativeLinearSuggestionPostResult,
  type InitiativeLinearSuggestionProblem,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import type {
  LinearRequestError,
  LinearWriteError,
} from "@t3tools/issue-tracker-linear/server/LinearProjectErrors";
import * as LinearProjectReader from "@t3tools/issue-tracker-linear/server/LinearProjectReader";
import * as LinearProjectWriter from "@t3tools/issue-tracker-linear/server/LinearProjectWriter";
import { LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import {
  IssueTrackerAccount,
  IssueTrackerWriteGrant,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import * as InitiativeLinearSuggestions from "./InitiativeLinearSuggestions.ts";

export class InitiativeLinearSuggestionPoster extends Context.Service<
  InitiativeLinearSuggestionPoster,
  {
    /** Asks Linear who a post would come from, and what it would be on. */
    readonly check: (
      input: InitiativeLinearSuggestionInput,
    ) => Effect.Effect<InitiativeLinearSuggestionCheck, InitiativeLinearSuggestionError>;
    /** Posts what is on screen, once. It goes on when the window that asked is closed. */
    readonly post: (
      input: InitiativeLinearSuggestionPostInput,
    ) => Effect.Effect<InitiativeLinearSuggestionPostResult, InitiativeLinearSuggestionError>;
  }
>()("t3/initiatives/InitiativeLinearSuggestionPoster") {}

/** Why Linear wasn't asked as the link's account. */
interface NotAsked {
  readonly _tag: "NotAsked";
  readonly kind: "account-missing" | "rate-limited";
  readonly retryAt: string | null;
}

const KINDS = {
  LinearNotConnectedError: "not-connected",
  LinearKeyUnreadableError: "key-unreadable",
  LinearKeyRejectedError: "key-rejected",
  LinearAccessDeniedError: "no-access",
  LinearNotFoundError: "not-found",
  LinearRateLimitedError: "rate-limited",
  LinearUnavailableError: "unavailable",
  LinearRequestRefusedError: "unexpected",
  LinearUnexpectedAnswerError: "unexpected",
  LinearWriteNotAllowedError: "unexpected",
} satisfies Record<LinearRequestError["_tag"], InitiativeLinearFailureKind>;

/** What happened, and what to do. */
const TEXTS = {
  "not-connected": "Linear isn't connected. Connect it in Settings.",
  "account-missing":
    "The Linear account used for this link is no longer saved. Select Refresh, then choose another account.",
  "key-rejected": "Linear rejected the saved API key. Replace it in Settings.",
  "key-unreadable":
    "T3 Code couldn't read the saved Linear key on this server. Try again. If this keeps happening, replace the key in Settings.",
  "no-access": "This Linear key isn't allowed to post here. Ask for access, or use another key.",
  "not-found": "It was deleted in Linear, or this key can't see it.",
  "rate-limited": "Linear's rate limit was reached. Try again later.",
  unavailable: "T3 Code couldn't reach Linear, or Linear had a problem. Try again.",
  unexpected: "Linear's answer couldn't be read. Try again.",
  refused: "Linear refused this post. Change the text, or try again.",
  "id-in-use": "T3 Code can't confirm it. Check in Linear, then copy the text or dismiss it.",
} satisfies Record<InitiativeLinearSuggestionProblem, string>;

const retryAtOf = (error: LinearRequestError | NotAsked) => {
  if (error._tag === "NotAsked") return error.retryAt;
  if (error._tag !== "LinearRateLimitedError" || error.retryAt === undefined) return null;
  return Option.getOrNull(Option.map(DateTime.make(error.retryAt), DateTime.formatIso));
};

const kindOf = (error: LinearRequestError | NotAsked) =>
  error._tag === "NotAsked" ? error.kind : KINDS[error._tag];

const linearFailed = (
  kind: InitiativeLinearSuggestionProblem,
  retryAt: string | null,
  message: string,
) =>
  new InitiativeLinearSuggestionError({
    reason: "linear",
    kind,
    message,
    ...(retryAt === null ? {} : { retryAt }),
  });

/** What a failed post means for the draft, and what the user who waits is told. */
const failureOf = (
  error: LinearWriteError | NotAsked | InitiativeLinearSuggestionError,
  resend: boolean,
): {
  readonly result: InitiativeLinearSuggestions.PostResult;
  readonly answer: InitiativeLinearSuggestionError;
} => {
  const nothingSent = resend ? "Nothing was sent again." : "Nothing was sent.";
  const notSent = {
    result: "not-sent",
    problem: null,
    retryAt: null,
  } satisfies InitiativeLinearSuggestions.PostResult;
  const withProblem = (
    problem: InitiativeLinearSuggestionProblem,
    retryAt: string | null = null,
  ) => ({
    result: { ...notSent, problem, retryAt },
    answer: linearFailed(
      problem,
      retryAt,
      resend
        ? `This may already be in Linear. The last check failed. ${problem === "refused" ? "Linear refused it." : TEXTS[problem]}`
        : `Nothing was sent. ${TEXTS[problem]}`,
    ),
  });
  switch (error._tag) {
    case "LinearPostNotFoundError":
    case "LinearPostOutcomeUnknownError":
      return {
        result: { result: "in-doubt", problem: null },
        answer: new InitiativeLinearSuggestionError({
          reason: "unsure",
          message:
            "This may already be in Linear. Check and try again looks for it first and sends the same text only if it isn't there.",
        }),
      };
    case "LinearPostIdInUseError":
      return {
        result: { result: "in-doubt", problem: "id-in-use" },
        answer: new InitiativeLinearSuggestionError({
          reason: "unsure",
          kind: "id-in-use",
          message: `This may already be in Linear, but ${TEXTS["id-in-use"]}`,
        }),
      };
    case "LinearPostStoppedError":
      if (error.reason === "target-missing") return withProblem("not-found");
      return {
        result: notSent,
        answer:
          error.reason === "target-changed"
            ? new InitiativeLinearSuggestionError({
                reason: "warning",
                message: `${nothingSent} The issue was archived in Linear or moved to another project. Check it, then post again.`,
              })
            : new InitiativeLinearSuggestionError({
                reason: "other-poster",
                message: resend
                  ? "This Linear key now belongs to another person, so T3 Code can't look for the post. Check in Linear, then copy the text or dismiss it."
                  : "Nothing was sent. This Linear key now belongs to another person. Check the name, then post again.",
              }),
      };
    case "InitiativeLinearSuggestionError":
    case "LinearEmptyBodyError":
    case "LinearInvalidIdError":
    case "LinearWriteNotAllowedError":
      return {
        result: notSent,
        answer: new InitiativeLinearSuggestionError({
          reason: "failed",
          message: `${nothingSent} Something went wrong. Try again.`,
          cause: error,
        }),
      };
    // The writer says this only when Linear refused the post itself.
    case "LinearRequestRefusedError":
      return withProblem("refused");
    default:
      return withProblem(kindOf(error), retryAtOf(error));
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const suggestions = yield* InitiativeLinearSuggestions.InitiativeLinearSuggestions;
  const reader = yield* LinearProjectReader.LinearProjectReader;
  const writer = yield* LinearProjectWriter.LinearProjectWriter;
  const accounts = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const scope = yield* Scope.Scope;

  /** Runs `call` as the link's account, unless that is gone or has to wait. */
  const asAccount = Effect.fnUntraced(function* <A, E>(
    accountId: string | null,
    call: Effect.Effect<A, E>,
  ) {
    const notAsked = (kind: NotAsked["kind"], retryAt: string | null): NotAsked => ({
      _tag: "NotAsked",
      kind,
      retryAt,
    });
    const notReadable = (cause: unknown) =>
      new InitiativeLinearSuggestionError({
        reason: "failed",
        message: "T3 Code couldn't read the saved Linear account. Try again.",
        cause,
      });
    if (accountId !== null) {
      const saved = yield* accounts.listAccounts.pipe(Effect.mapError(notReadable));
      if (
        !saved.some((account) => account.tracker === LINEAR_KIND && account.accountId === accountId)
      ) {
        return yield* Effect.fail(notAsked("account-missing", null));
      }
    }
    const [wait] = yield* sql<{ readonly retryAt: string | null }>`
      SELECT MAX(retry_at) AS "retryAt" FROM initiative_linear
      WHERE link_id IS NOT NULL AND account_id IS ${accountId}
        AND retry_at > ${DateTime.formatIso(yield* DateTime.now)}
    `.pipe(Effect.mapError(notReadable));
    if (wait !== undefined && wait.retryAt !== null) {
      return yield* Effect.fail(notAsked("rate-limited", wait.retryAt));
    }
    return yield* Effect.provideService(
      call,
      IssueTrackerAccount,
      accountId === null ? null : IssueTrackerAccountId.make(accountId),
    );
  });

  const check: InitiativeLinearSuggestionPoster["Service"]["check"] = Effect.fn(
    "InitiativeLinearSuggestionPoster.check",
  )(function* (input) {
    const { target, accountId, sentBy } = yield* suggestions.targetOf(input);
    const preview = yield* asAccount(accountId, reader.previewPost(target)).pipe(
      Effect.mapError((error) => {
        if (error._tag === "InitiativeLinearSuggestionError") return error;
        const kind = kindOf(error);
        return linearFailed(kind, retryAtOf(error), TEXTS[kind]);
      }),
    );
    return { ...preview, otherPoster: sentBy !== null && sentBy !== preview.poster.id };
  });

  const send = ({
    target,
    accountId,
    postId,
    body,
    health,
    posterId,
    resend,
    acceptedWarnings,
  }: InitiativeLinearSuggestions.ClaimedPost &
    Pick<InitiativeLinearSuggestionPostInput, "acceptedWarnings">) => {
    const conditions = { posterId, projectId: target.projectId, acceptedWarnings, resend };
    const write =
      target.kind === "issue"
        ? writer.postComment({ id: postId, issueId: target.id, body, conditions })
        : writer.postProjectUpdate({
            id: postId,
            projectId: target.id,
            body,
            health: health ?? undefined,
            conditions,
          });
    // The user's click is the approval, so it covers this one call and nothing around it.
    return asAccount(accountId, Effect.provideService(write, IssueTrackerWriteGrant, Effect.void));
  };

  const run = Effect.fn("InitiativeLinearSuggestionPoster.run")(function* (
    claim: InitiativeLinearSuggestions.ClaimedPost,
    acceptedWarnings: InitiativeLinearSuggestionPostInput["acceptedWarnings"],
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(send({ ...claim, acceptedWarnings })));
        if (Exit.isSuccess(exit)) {
          const { url } = exit.value;
          yield* suggestions.settlePost(claim, { result: "posted", url });
          return { url };
        }
        const error = Option.getOrNull(Cause.findErrorOption(exit.cause));
        if (error === null) {
          // Cut off by a stop of the server, or by a defect: it may have been sent.
          yield* suggestions.settlePost(claim, { result: "in-doubt", problem: null });
          return yield* new InitiativeLinearSuggestionError({
            reason: "unsure",
            message:
              "The post was cut off, so this may already be in Linear. Check and try again looks for it first.",
            cause: Cause.squash(exit.cause),
          });
        }
        const { result, answer } = failureOf(error, claim.resend);
        if (answer.reason === "failed") {
          yield* Effect.logError("Could not post a suggested Linear update", { cause: error });
        }
        yield* suggestions.settlePost(claim, result);
        return yield* answer;
      }),
    );
  });

  const post: InitiativeLinearSuggestionPoster["Service"]["post"] = Effect.fn(
    "InitiativeLinearSuggestionPoster.post",
  )(function* (input) {
    const running = yield* suggestions.claimPost(input).pipe(
      Effect.flatMap((claim) =>
        run(claim, input.acceptedWarnings).pipe(withoutParentSpan, Effect.forkIn(scope)),
      ),
      // A claimed draft always gets its run.
      Effect.uninterruptible,
    );
    return yield* Fiber.join(running);
  });

  return InitiativeLinearSuggestionPoster.of({ check, post });
});

export const layer = Layer.effect(InitiativeLinearSuggestionPoster, make);
