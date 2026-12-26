import * as Schema from "effect/Schema";

import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  ThreadId,
} from "./baseSchemas.ts";
import { InitiativeLinearFailureKind } from "./initiativeLinear.ts";

export const INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS = 10_000;

export const InitiativeLinearHealth = Schema.Literals(["onTrack", "atRisk", "offTrack"]);
export type InitiativeLinearHealth = typeof InitiativeLinearHealth.Type;

export const InitiativeLinearSuggestionProblem = Schema.Literals([
  ...InitiativeLinearFailureKind.literals,
  /** Linear refused the post itself. */
  "refused",
  /** The post's id is on something else in Linear, so T3 can't tell whether it arrived. */
  "id-in-use",
]);
export type InitiativeLinearSuggestionProblem = typeof InitiativeLinearSuggestionProblem.Type;

export const InitiativeLinearSuggestion = Schema.Struct({
  id: Schema.String,
  /** A comment on an issue, or an update on the project. */
  kind: Schema.Literals(["issue", "project"]),
  /** Null for a project. */
  key: Schema.NullOr(Schema.String),
  title: Schema.String,
  url: Schema.String,
  /** Null when the last read of the linked project didn't have it. */
  stateName: Schema.NullOr(Schema.String),
  /** Null when not set, and for a comment. */
  health: Schema.NullOr(InitiativeLinearHealth),
  /** The start of the text; empty once posted or dismissed. */
  preview: Schema.String,
  /** `unsure`: a post was sent, or was about to be, and T3 doesn't know whether it arrived. */
  status: Schema.Literals(["open", "posting", "unsure", "posted", "dismissed"]),
  /** Also true for a dismissed one that was unsure. */
  mayBePosted: Schema.Boolean,
  /** The user changed what the agent wrote. */
  edited: Schema.Boolean,
  /** Goes up with every change; an action names the one it was meant for. */
  revision: Schema.Int,
  /** The project it was written for, also once that is no longer linked. */
  projectName: Schema.String,
  /** Whether its project is the one linked now. */
  linked: Schema.Boolean,
  /** Why the last try failed. Null as well for a reason this client doesn't know. */
  problem: ForwardCompatibleNullable(InitiativeLinearSuggestionProblem),
  /** When Linear may be asked again, if it said. */
  retryAt: Schema.NullOr(IsoDateTime),
  postUrl: Schema.NullOr(Schema.String),
  suggestedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type InitiativeLinearSuggestion = typeof InitiativeLinearSuggestion.Type;

export const InitiativeLinearSuggestionList = Schema.Struct({
  /** Newest first, as are the posted and dismissed ones. */
  waiting: Schema.Array(InitiativeLinearSuggestion),
  closed: Schema.Array(InitiativeLinearSuggestion),
});
export type InitiativeLinearSuggestionList = typeof InitiativeLinearSuggestionList.Type;

/** Null once it is gone. */
export const InitiativeLinearSuggestionDetails = Schema.NullOr(
  Schema.Struct({ ...InitiativeLinearSuggestion.fields, body: Schema.String }),
);
export type InitiativeLinearSuggestionDetails = typeof InitiativeLinearSuggestionDetails.Type;

const InitiativeLinearSuggestionWarning = Schema.Literals(["archived", "moved"]);

/** Who a post would come from and where it would go, as Linear says now. */
export const InitiativeLinearSuggestionCheck = Schema.Struct({
  poster: Schema.Struct({ id: Schema.String, name: Schema.String, workspace: Schema.String }),
  /** Null when it was deleted, or is hidden from this key. */
  target: Schema.NullOr(
    Schema.Struct({
      key: Schema.NullOr(Schema.String),
      title: Schema.String,
      url: Schema.String,
      stateName: Schema.NullOr(Schema.String),
      /** What the user has to accept before it can be posted. */
      warnings: Schema.Array(InitiativeLinearSuggestionWarning),
    }),
  ),
  /** An unsure one was sent with someone else's key, so this key can't look for it. */
  otherPoster: Schema.Boolean,
});
export type InitiativeLinearSuggestionCheck = typeof InitiativeLinearSuggestionCheck.Type;

export const InitiativeLinearSuggestionsInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeLinearSuggestionsInput = typeof InitiativeLinearSuggestionsInput.Type;

export const InitiativeLinearSuggestionInput = Schema.Struct({
  initiativeId: ThreadId,
  id: Schema.String,
});
export type InitiativeLinearSuggestionInput = typeof InitiativeLinearSuggestionInput.Type;

export const InitiativeLinearSuggestionEditInput = Schema.Struct({
  ...InitiativeLinearSuggestionInput.fields,
  revision: Schema.Int,
  body: Schema.String,
  health: Schema.NullOr(InitiativeLinearHealth),
});
export type InitiativeLinearSuggestionEditInput = typeof InitiativeLinearSuggestionEditInput.Type;

export const InitiativeLinearSuggestionEditResult = Schema.Struct({ revision: Schema.Int });
export type InitiativeLinearSuggestionEditResult = typeof InitiativeLinearSuggestionEditResult.Type;

export const InitiativeLinearSuggestionDismissInput = Schema.Struct({
  ...InitiativeLinearSuggestionInput.fields,
  revision: Schema.Int,
  /** What is on screen, which is kept. */
  body: Schema.optionalKey(Schema.String),
  health: Schema.optionalKey(Schema.NullOr(InitiativeLinearHealth)),
});
export type InitiativeLinearSuggestionDismissInput =
  typeof InitiativeLinearSuggestionDismissInput.Type;

export const InitiativeLinearSuggestionRestoreInput = Schema.Struct({
  ...InitiativeLinearSuggestionInput.fields,
  revision: Schema.Int,
});
export type InitiativeLinearSuggestionRestoreInput =
  typeof InitiativeLinearSuggestionRestoreInput.Type;

export const InitiativeLinearSuggestionPostInput = Schema.Struct({
  ...InitiativeLinearSuggestionEditInput.fields,
  /** `poster.id` of the check that was on screen. */
  posterId: Schema.String,
  acceptedWarnings: Schema.Array(InitiativeLinearSuggestionWarning),
});
export type InitiativeLinearSuggestionPostInput = typeof InitiativeLinearSuggestionPostInput.Type;

export const InitiativeLinearSuggestionPostResult = Schema.Struct({ url: Schema.String });
export type InitiativeLinearSuggestionPostResult = typeof InitiativeLinearSuggestionPostResult.Type;

export class InitiativeLinearSuggestionError extends Schema.TaggedError<InitiativeLinearSuggestionError>()(
  "InitiativeLinearSuggestionError",
  {
    /** Never add a value: clients already shipped fail to read an error with an unknown one. */
    reason: Schema.Literals([
      "not-found",
      "archived",
      "not-linked",
      "issue-not-in-project",
      "blank",
      "too-long",
      "health-on-comment",
      /** Too many wait already. */
      "limit",
      /** A new suggestion can't replace the waiting one. */
      "kept",
      "changed",
      "posting",
      /** One can't come back while a newer one waits for the same place. */
      "newer-waiting",
      "other-poster",
      /** The issue has a warning the user hasn't accepted. */
      "warning",
      /** Linear couldn't be asked, or said no; `kind` says how. */
      "linear",
      /** It may be in Linear already. */
      "unsure",
      "failed",
    ]),
    kind: ForwardCompatibleOptional(InitiativeLinearSuggestionProblem),
    message: Schema.String,
    /** When Linear may be asked again, if it said. */
    retryAt: Schema.optionalKey(IsoDateTime),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
