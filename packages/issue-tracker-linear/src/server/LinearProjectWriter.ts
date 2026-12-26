/**
 * Posts comments and project updates to Linear. The caller chooses each post's id, so a post whose
 * answer was lost can be looked up instead of sent again, and a retry can't post twice.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import type * as LinearApi from "./LinearApi.ts";
import * as linearPostPreview from "./linearPostPreview.ts";
import * as LinearProjectErrors from "./LinearProjectErrors.ts";
import * as linearProjectRequests from "./linearProjectRequests.ts";

export interface LinearPost {
  readonly id: string;
  readonly url: string;
  /**
   * The post was found by its id rather than confirmed by this call's own answer. Its text isn't
   * compared, so an id reused for new text finds the old post.
   */
  readonly alreadyPosted: boolean;
}

/** What the user confirmed. It is checked with the same key read that sends the post. */
export interface LinearPostConditions {
  /** `poster.id` of the preview that was shown. */
  readonly posterId: string;
  /** The project the target was in. */
  readonly projectId: string;
  readonly acceptedWarnings: ReadonlyArray<linearPostPreview.LinearPostWarning>;
  /** An earlier post with this id may have arrived, so it is looked for before anything is sent. */
  readonly resend: boolean;
}

export class LinearProjectWriter extends Context.Service<
  LinearProjectWriter,
  {
    /** `id` is a new version 4 UUID for each comment, and the same one for a retry. */
    readonly postComment: (input: {
      readonly id: string;
      readonly issueId: string;
      readonly body: string;
      readonly conditions?: LinearPostConditions | undefined;
    }) => Effect.Effect<LinearPost, LinearProjectErrors.LinearWriteError>;
    /** `id` is a new version 4 UUID for each update, and the same one for a retry. */
    readonly postProjectUpdate: (input: {
      readonly id: string;
      readonly projectId: string;
      readonly body: string;
      readonly health?: "onTrack" | "atRisk" | "offTrack" | undefined;
      readonly conditions?: LinearPostConditions | undefined;
    }) => Effect.Effect<LinearPost, LinearProjectErrors.LinearWriteError>;
  }
>()("@t3tools/issue-tracker-linear/server/LinearProjectWriter") {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A post as Linear returns it, with the issue or project it is on. */
interface Posted {
  readonly id: string;
  readonly url: string;
  readonly on: { readonly id: string } | null;
}

type Run<A> = (
  linear: linearProjectRequests.LinearClient,
) => Effect.Effect<A, LinearApi.LinearCallError, LinearApi.LinearToken>;

const make = Effect.gen(function* () {
  const requests = yield* linearProjectRequests.make;

  const post = Effect.fnUntraced(function* (input: {
    readonly operation: string;
    readonly id: string;
    readonly body: string;
    readonly target: { readonly field: "issueId" | "projectId"; readonly id: string };
    readonly create: Run<{ readonly success: boolean; readonly posted: Posted }>;
    readonly lookUp: Run<Posted>;
    readonly conditions: LinearPostConditions | undefined;
  }): Effect.fn.Return<LinearPost, LinearProjectErrors.LinearWriteError> {
    const { operation, id: postId, target, conditions } = input;
    if (input.body.trim() === "") {
      return yield* new LinearProjectErrors.LinearEmptyBodyError({ operation });
    }
    if (!UUID_V4.test(postId)) {
      return yield* new LinearProjectErrors.LinearInvalidIdError({ operation, field: "id" });
    }
    if (!UUID.test(target.id)) {
      return yield* new LinearProjectErrors.LinearInvalidIdError({
        operation,
        field: target.field,
      });
    }

    const onTarget = (
      { id, url, on }: Posted,
      alreadyPosted: boolean,
      answer: { readonly status?: number | undefined; readonly code?: string | undefined },
    ) =>
      on?.id.toLowerCase() === target.id.toLowerCase()
        ? Effect.succeed({ id, url, alreadyPosted })
        : Effect.fail(
            new LinearProjectErrors.LinearPostIdInUseError({
              operation,
              postId,
              status: answer.status,
              code: answer.code,
            }),
          );

    const send = yield* requests.open(operation);
    const lookUp = send("read", input.lookUp, ({ id }) =>
      id.toLowerCase() === postId.toLowerCase() ? undefined : "unexpected",
    );

    if (conditions !== undefined) {
      const stop = (reason: LinearProjectErrors.LinearPostStoppedError["reason"]) =>
        new LinearProjectErrors.LinearPostStoppedError({ operation, reason });
      // "Refused" is left to mean that Linear refused the post itself.
      const reading = <A>(read: Effect.Effect<A, LinearProjectErrors.LinearRequestError>) =>
        Effect.catchTags(read, {
          LinearRequestRefusedError: ({ status, code }) =>
            Effect.fail(
              new LinearProjectErrors.LinearUnexpectedAnswerError({ operation, status, code }),
            ),
        });
      const preview = yield* reading(
        linearPostPreview.readPostPreview(send, {
          kind: target.field === "issueId" ? "issue" : "project",
          id: target.id,
          projectId: conditions.projectId,
        }),
      );
      if (preview.poster.id !== conditions.posterId) return yield* stop("other-poster");
      // Before the target is checked: the post may be there although its target is gone.
      if (conditions.resend) {
        const earlier = yield* Effect.result(reading(lookUp));
        if (Result.isSuccess(earlier)) return yield* onTarget(earlier.success, true, {});
        if (earlier.failure._tag !== "LinearNotFoundError") return yield* earlier.failure;
      }
      if (preview.target === null) return yield* stop("target-missing");
      if (
        preview.target.warnings.some((warning) => !conditions.acceptedWarnings.includes(warning))
      ) {
        return yield* stop("target-changed");
      }
    }

    const created = yield* Effect.result(
      send(
        "write",
        (linear) => Effect.zip(input.create(linear), linearProjectRequests.answerStatus),
        ([{ success }]) => (success ? undefined : "refused"),
      ),
    );
    if (Result.isSuccess(created)) {
      const [{ posted }, status] = created.success;
      return yield* onTarget(posted, false, { status });
    }

    const first = created.failure;
    if (
      first._tag === "LinearWriteNotAllowedError" ||
      first._tag === "LinearNotConnectedError" ||
      first._tag === "LinearKeyUnreadableError" ||
      first._tag === "LinearKeyRejectedError" ||
      first._tag === "LinearRateLimitedError"
    ) {
      return yield* first;
    }

    // Refusals are looked up too: that may be how Linear answers an id it already has.
    const found = yield* Effect.result(lookUp);
    if (Result.isSuccess(found)) return yield* onTarget(found.success, true, first);

    if (first._tag === "LinearAccessDeniedError" || first._tag === "LinearNotFoundError") {
      return yield* first;
    }
    const lost = { operation, postId, status: first.status, code: first.code, cause: first };
    if (found.failure._tag !== "LinearNotFoundError") {
      return yield* new LinearProjectErrors.LinearPostOutcomeUnknownError({
        ...lost,
        lookupFailure: found.failure,
      });
    }
    return yield* first._tag === "LinearRequestRefusedError"
      ? first
      : new LinearProjectErrors.LinearPostNotFoundError(lost);
  });

  const postComment = Effect.fn("LinearProjectWriter.postComment")(function* (
    input: Parameters<LinearProjectWriter["Service"]["postComment"]>[0],
  ) {
    const { id, issueId, body, conditions } = input;
    return yield* post({
      operation: "postComment",
      id,
      body,
      target: { field: "issueId", id: issueId },
      conditions,
      create: (linear) =>
        linear.T3CommentPost({ input: { id, issueId, body } }).pipe(
          Effect.map(({ commentCreate: { success, comment } }) => ({
            success,
            posted: { ...comment, on: comment.issue },
          })),
        ),
      lookUp: (linear) =>
        linear
          .T3PostedComment({ id })
          .pipe(Effect.map(({ comment }) => ({ ...comment, on: comment.issue }))),
    });
  });

  const postProjectUpdate = Effect.fn("LinearProjectWriter.postProjectUpdate")(function* (
    input: Parameters<LinearProjectWriter["Service"]["postProjectUpdate"]>[0],
  ) {
    const { id, projectId, body, health, conditions } = input;
    return yield* post({
      operation: "postProjectUpdate",
      id,
      body,
      target: { field: "projectId", id: projectId },
      conditions,
      create: (linear) =>
        linear
          .T3ProjectUpdatePost({
            input: { id, projectId, body, ...(health === undefined ? {} : { health }) },
          })
          .pipe(
            Effect.map(({ projectUpdateCreate: { success, projectUpdate } }) => ({
              success,
              posted: { ...projectUpdate, on: projectUpdate.project },
            })),
          ),
      lookUp: (linear) =>
        linear
          .T3PostedProjectUpdate({ id })
          .pipe(
            Effect.map(({ projectUpdate }) => ({ ...projectUpdate, on: projectUpdate.project })),
          ),
    });
  });

  return LinearProjectWriter.of({ postComment, postProjectUpdate });
});

export const layer = Layer.effect(LinearProjectWriter, make);
