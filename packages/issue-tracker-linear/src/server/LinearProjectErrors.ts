/**
 * What can go wrong when reading a Linear project or posting to it. Linear's free text can echo
 * the key or the posted text, so no error keeps it, nor the HTTP or GraphQL error it came in.
 */
import * as Schema from "effect/Schema";

/** The HTTP status of Linear's answer and Linear's own error code, when there were any. */
const answerFields = {
  operation: Schema.String,
  status: Schema.optional(Schema.Int),
  code: Schema.optional(Schema.String),
};

export class LinearNotConnectedError extends Schema.TaggedError<LinearNotConnectedError>()(
  "LinearNotConnectedError",
  { operation: Schema.String },
) {
  override get message(): string {
    return "No Linear API key is saved for this account. Connect Linear in Settings.";
  }
}

export class LinearKeyUnreadableError extends Schema.TaggedError<LinearKeyUnreadableError>()(
  "LinearKeyUnreadableError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The saved Linear API key could not be read on this server.";
  }
}

export class LinearKeyRejectedError extends Schema.TaggedError<LinearKeyRejectedError>()(
  "LinearKeyRejectedError",
  answerFields,
) {
  override get message(): string {
    return "Linear rejected the API key.";
  }
}

export class LinearAccessDeniedError extends Schema.TaggedError<LinearAccessDeniedError>()(
  "LinearAccessDeniedError",
  answerFields,
) {
  override get message(): string {
    return "This Linear API key does not have access to do that.";
  }
}

export class LinearNotFoundError extends Schema.TaggedError<LinearNotFoundError>()(
  "LinearNotFoundError",
  answerFields,
) {
  override get message(): string {
    return "Linear could not find it. It may have been deleted, or be hidden from this API key.";
  }
}

export class LinearRateLimitedError extends Schema.TaggedError<LinearRateLimitedError>()(
  "LinearRateLimitedError",
  {
    ...answerFields,
    /** Epoch milliseconds; absent when Linear did not say. */
    retryAt: Schema.optional(Schema.Int),
  },
) {
  override get message(): string {
    return "Linear's rate limit was reached.";
  }
}

export class LinearUnavailableError extends Schema.TaggedError<LinearUnavailableError>()(
  "LinearUnavailableError",
  {
    ...answerFields,
    problem: Schema.Literals(["network", "timeout", "server-error"]),
    /** The system's code for a network failure, such as `ECONNREFUSED`. */
    networkCode: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.problem) {
      case "network":
        return this.networkCode === undefined
          ? "Linear could not be reached."
          : `Linear could not be reached (${this.networkCode}).`;
      case "timeout":
        return "Linear did not answer within 30 seconds.";
      case "server-error":
        return `Linear had a server error (HTTP ${this.status}).`;
    }
  }
}

export class LinearRequestRefusedError extends Schema.TaggedError<LinearRequestRefusedError>()(
  "LinearRequestRefusedError",
  answerFields,
) {
  override get message(): string {
    return "Linear refused the request.";
  }
}

export class LinearUnexpectedAnswerError extends Schema.TaggedError<LinearUnexpectedAnswerError>()(
  "LinearUnexpectedAnswerError",
  {
    ...answerFields,
    /** Epoch milliseconds; set only when the answer also reported a rate limit. */
    retryAt: Schema.optional(Schema.Int),
  },
) {
  override get message(): string {
    return "Linear sent an answer T3 could not read.";
  }
}

/** T3 stopped a write before anything was sent. */
export class LinearWriteNotAllowedError extends Schema.TaggedError<LinearWriteNotAllowedError>()(
  "LinearWriteNotAllowedError",
  { operation: Schema.String, refusal: Schema.String },
) {
  override get message(): string {
    return this.refusal;
  }
}

export const LinearRequestError = Schema.Union([
  LinearWriteNotAllowedError,
  LinearNotConnectedError,
  LinearKeyUnreadableError,
  LinearKeyRejectedError,
  LinearAccessDeniedError,
  LinearNotFoundError,
  LinearRateLimitedError,
  LinearUnavailableError,
  LinearRequestRefusedError,
  LinearUnexpectedAnswerError,
]);
export type LinearRequestError = typeof LinearRequestError.Type;

export class LinearEmptyBodyError extends Schema.TaggedError<LinearEmptyBodyError>()(
  "LinearEmptyBodyError",
  { operation: Schema.String },
) {
  override get message(): string {
    return "The text to post is empty.";
  }
}

export class LinearInvalidIdError extends Schema.TaggedError<LinearInvalidIdError>()(
  "LinearInvalidIdError",
  { operation: Schema.String, field: Schema.Literals(["id", "issueId", "projectId"]) },
) {
  override get message(): string {
    return this.field === "id"
      ? "The post id must be a version 4 UUID."
      : "Linear issues and projects must be named by their permanent id.";
  }
}

export class LinearPostNotFoundError extends Schema.TaggedError<LinearPostNotFoundError>()(
  "LinearPostNotFoundError",
  { ...answerFields, postId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Linear's answer was lost and the post was not found. Retrying with the same id is safe.";
  }
}

export class LinearPostOutcomeUnknownError extends Schema.TaggedError<LinearPostOutcomeUnknownError>()(
  "LinearPostOutcomeUnknownError",
  {
    ...answerFields,
    postId: Schema.String,
    /** Why the post is in doubt; `status` and `code` are from here. */
    cause: Schema.Defect(),
    /** Why looking the post up by its id didn't settle it. */
    lookupFailure: LinearRequestError,
  },
) {
  override get message(): string {
    return "T3 could not confirm whether the post went through. Retry with the same id.";
  }
}

export class LinearPostIdInUseError extends Schema.TaggedError<LinearPostIdInUseError>()(
  "LinearPostIdInUseError",
  { ...answerFields, postId: Schema.String },
) {
  override get message(): string {
    return "This post id is already used somewhere else in Linear. Nothing was confirmed as posted.";
  }
}

/** T3 stopped a post before sending it, because Linear has changed since the user confirmed it. */
export class LinearPostStoppedError extends Schema.TaggedError<LinearPostStoppedError>()(
  "LinearPostStoppedError",
  {
    operation: Schema.String,
    /** `target-changed` has a warning that wasn't accepted. */
    reason: Schema.Literals(["other-poster", "target-missing", "target-changed"]),
  },
) {
  override get message(): string {
    return "T3 stopped before sending, because this isn't what was confirmed.";
  }
}

export type LinearReadError = LinearRequestError;

export type LinearWriteError =
  | LinearRequestError
  | LinearEmptyBodyError
  | LinearInvalidIdError
  | LinearPostNotFoundError
  | LinearPostOutcomeUnknownError
  | LinearPostIdInUseError
  | LinearPostStoppedError;
