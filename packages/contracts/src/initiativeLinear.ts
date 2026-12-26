import * as Schema from "effect/Schema";

import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { InitiativeTaskId, InitiativeTaskLinearMark } from "./initiativeTask.ts";
import { IssueTrackerAccountId } from "./issue.ts";

export const InitiativeLinearFailureKind = Schema.Literals([
  "not-connected",
  /** The link's added account is no longer saved. */
  "account-missing",
  "key-rejected",
  /** The server could not read the saved key. */
  "key-unreadable",
  "not-found",
  "no-access",
  "rate-limited",
  "unavailable",
  "unexpected",
]);
export type InitiativeLinearFailureKind = typeof InitiativeLinearFailureKind.Type;

/** A task to look at: its text differs from Linear's, or its issue has a mark. */
const InitiativeLinearFlaggedTask = Schema.Struct({
  taskId: InitiativeTaskId,
  key: Schema.String,
  title: Schema.String,
  differs: Schema.Boolean,
  mark: ForwardCompatibleNullable(InitiativeTaskLinearMark),
  /** What was shown, sent back to use Linear's text, so a change nobody saw isn't overwritten. */
  linkId: Schema.String,
  updatedAt: IsoDateTime,
});

export const InitiativeLinearProject = Schema.Struct({
  /** New for each link, so an action meant for an earlier one is refused. */
  linkId: Schema.String,
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  /** Null for the first account. */
  accountId: Schema.NullOr(IssueTrackerAccountId),
  /** Tasks that belong to one of the project's issues. */
  issueCount: Schema.Int,
  /** Open issues left out because the initiative is full. */
  notAdded: Schema.Int,
  lastReadAt: IsoDateTime,
  refreshing: Schema.Boolean,
  /** Why the last refresh failed. */
  failure: Schema.NullOr(
    Schema.Struct({
      /** Null for a kind this client doesn't know. */
      kind: ForwardCompatibleNullable(InitiativeLinearFailureKind),
      /** When Linear may be asked again after a rate limit. */
      retryAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  /** The first of them: those with another text, then the rest, each in the tasks' order. */
  flagged: Schema.Array(InitiativeLinearFlaggedTask),
  flaggedCount: Schema.Int,
  /** What unlinking does: tasks removed, tasks kept, and kept ones that go back to To do. */
  removes: Schema.Int,
  keeps: Schema.Int,
  reopens: Schema.Int,
});
export type InitiativeLinearProject = typeof InitiativeLinearProject.Type;

export const InitiativeLinearSubscribeInput = Schema.Struct({ initiativeId: ThreadId });

export const InitiativeLinearStatus = Schema.Struct({
  /** Whether the initiative's agents may change Linear through T3. */
  agentWritesAllowed: Schema.Boolean,
  project: Schema.NullOr(InitiativeLinearProject),
});
export type InitiativeLinearStatus = typeof InitiativeLinearStatus.Type;

export const InitiativeLinearSetAgentWritesInput = Schema.Struct({
  initiativeId: ThreadId,
  allowed: Schema.Boolean,
});
export type InitiativeLinearSetAgentWritesInput = typeof InitiativeLinearSetAgentWritesInput.Type;

export const InitiativeLinearListProjectsInput = Schema.Struct({
  accountId: Schema.NullOr(IssueTrackerAccountId),
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
  cursor: Schema.optionalKey(Schema.String),
});
export type InitiativeLinearListProjectsInput = typeof InitiativeLinearListProjectsInput.Type;

/** One page, which can hold few projects or none and still have a next one. */
export const InitiativeLinearListProjectsResult = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      url: Schema.String,
      statusName: Schema.String,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
export type InitiativeLinearListProjectsResult = typeof InitiativeLinearListProjectsResult.Type;

export const InitiativeLinearLinkInput = Schema.Struct({
  initiativeId: ThreadId,
  projectId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  accountId: Schema.NullOr(IssueTrackerAccountId),
  /** The link to give another account. Without it, only an initiative that has none is linked. */
  replacesLinkId: Schema.optionalKey(Schema.String),
});
export type InitiativeLinearLinkInput = typeof InitiativeLinearLinkInput.Type;

export const InitiativeLinearLinkResult = Schema.Struct({
  added: Schema.Int,
  notAdded: Schema.Int,
});
export type InitiativeLinearLinkResult = typeof InitiativeLinearLinkResult.Type;

export const InitiativeLinearUnlinkInput = Schema.Struct({
  initiativeId: ThreadId,
  linkId: Schema.String,
});
export type InitiativeLinearUnlinkInput = typeof InitiativeLinearUnlinkInput.Type;

export const InitiativeLinearUnlinkResult = Schema.Union([
  Schema.Struct({ removed: Schema.Int, kept: Schema.Int }),
  Schema.Struct({ alreadyUnlinked: Schema.Literal(true) }),
]);
export type InitiativeLinearUnlinkResult = typeof InitiativeLinearUnlinkResult.Type;

export const InitiativeLinearRefreshInput = Schema.Struct({
  initiativeId: ThreadId,
  /** Opening the tab reads again only when the last read is over a minute old. */
  trigger: Schema.Literals(["open", "button"]),
});
export type InitiativeLinearRefreshInput = typeof InitiativeLinearRefreshInput.Type;

export const InitiativeLinearUseTextInput = Schema.Struct({
  initiativeId: ThreadId,
  taskId: InitiativeTaskId,
  /** Both as the tab showed them. */
  linkId: Schema.String,
  updatedAt: IsoDateTime,
});
export type InitiativeLinearUseTextInput = typeof InitiativeLinearUseTextInput.Type;

export class InitiativeLinearError extends Schema.TaggedError<InitiativeLinearError>()(
  "InitiativeLinearError",
  {
    /** Never add a value: clients already shipped fail to read an error with an unknown one. */
    reason: Schema.Literals([
      "not-found",
      "archived",
      "already-linked",
      "repo-linked",
      "link-changed",
      /** Reading Linear failed; `kind` says how. */
      "linear",
      "failed",
    ]),
    kind: ForwardCompatibleOptional(InitiativeLinearFailureKind),
    message: Schema.String,
    /** When Linear may be asked again after a rate limit. */
    retryAt: Schema.optionalKey(IsoDateTime),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
