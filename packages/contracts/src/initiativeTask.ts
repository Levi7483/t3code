import * as Schema from "effect/Schema";

import {
  ForwardCompatibleNullable,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { IssueTrackerKind } from "./issue.ts";
import { PullRequestState } from "./pullRequest.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";

/** Limits count JavaScript string length. */
export const INITIATIVE_TASK_TITLE_MAX_CHARS = 200;
export const INITIATIVE_TASK_DESCRIPTION_MAX_CHARS = 16_000;
export const INITIATIVE_TASKS_MAX = 500;

/** Chosen by whoever creates the task, so a retry adds nothing. Unique within its initiative. */
export const InitiativeTaskId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("InitiativeTaskId"),
);
export type InitiativeTaskId = typeof InitiativeTaskId.Type;

export const InitiativeTaskOutcome = Schema.Literals(["done", "canceled"]);
export type InitiativeTaskOutcome = typeof InitiativeTaskOutcome.Type;

export const InitiativeTaskIssue = Schema.Struct({
  tracker: IssueTrackerKind,
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  /** The tracker's permanent id; a key can change when an issue moves. */
  externalId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
});
export type InitiativeTaskIssue = typeof InitiativeTaskIssue.Type;

export const InitiativeTaskPullRequest = Schema.Struct({
  ...ThreadLinkedPullRequest.fields,
  /** Null while unknown, which counts as open. */
  state: ForwardCompatibleNullable(PullRequestState),
});
export type InitiativeTaskPullRequest = typeof InitiativeTaskPullRequest.Type;

/** Read from the worker's own thread each time; nothing of it but the id is saved on the task. */
export const InitiativeTaskWorker = Schema.Struct({
  threadId: ThreadId,
  gone: ForwardCompatibleNullable(Schema.Literals(["archived", "deleted"])),
  /** The user settled the thread. */
  resolved: Schema.Boolean,
  /** Its last turn was cut short, or it has not run one. */
  unfinished: Schema.Boolean,
  pullRequests: Schema.Array(InitiativeTaskPullRequest),
});
export type InitiativeTaskWorker = typeof InitiativeTaskWorker.Type;

/** What is out of the ordinary about a task's Linear issue. */
export const InitiativeTaskLinearMark = Schema.Literals([
  "archived",
  "deleted",
  /** In another project than the linked one, or in none. */
  "moved",
  /** Deleted, or hidden from the API key. */
  "not-visible",
]);
export type InitiativeTaskLinearMark = typeof InitiativeTaskLinearMark.Type;

/** The task's issue as last read from the linked Linear project. */
const InitiativeTaskLinear = Schema.Struct({
  /** The type is passed on as Linear sends it, including ones T3 doesn't know. */
  state: Schema.Struct({ name: Schema.String, type: Schema.String }),
  mark: ForwardCompatibleNullable(InitiativeTaskLinearMark),
  /** Null while the issue is open, and after the task was reopened in T3. */
  outcome: ForwardCompatibleNullable(InitiativeTaskOutcome),
});

export const InitiativeTask = Schema.Struct({
  id: InitiativeTaskId,
  title: Schema.String,
  worker: Schema.NullOr(InitiativeTaskWorker),
  issue: Schema.NullOr(InitiativeTaskIssue),
  /** Only ever set by an explicit decision; what the worker shows is not saved here. */
  resolution: ForwardCompatibleNullable(
    Schema.Struct({ outcome: InitiativeTaskOutcome, at: IsoDateTime }),
  ),
  /** Absent unless the task's issue is one of the initiative's linked Linear project. */
  linear: Schema.optionalKey(InitiativeTaskLinear),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type InitiativeTask = typeof InitiativeTask.Type;

export const InitiativeTaskListInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeTaskListInput = typeof InitiativeTaskListInput.Type;

/** In the initiative's order. */
export const InitiativeTaskListResult = Schema.Struct({ tasks: Schema.Array(InitiativeTask) });
export type InitiativeTaskListResult = typeof InitiativeTaskListResult.Type;

export const InitiativeTaskDetailsInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
});
export type InitiativeTaskDetailsInput = typeof InitiativeTaskDetailsInput.Type;

export const InitiativeTaskDetails = Schema.Struct({
  id: InitiativeTaskId,
  description: Schema.String,
  /** The task's, read together with the description. Older servers do not send it. */
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type InitiativeTaskDetails = typeof InitiativeTaskDetails.Type;

export const InitiativeTaskCreateInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
  /** Unchecked here so the server can refuse it with a message. */
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  worker: Schema.optionalKey(ThreadId),
  issue: Schema.optionalKey(InitiativeTaskIssue),
  /** The task to place this one after; null for the top. Absent, it goes last. */
  after: Schema.optionalKey(Schema.NullOr(InitiativeTaskId)),
});
export type InitiativeTaskCreateInput = typeof InitiativeTaskCreateInput.Type;

/** An absent field stays as it is; null clears one. */
export const InitiativeTaskUpdateInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  worker: Schema.optionalKey(Schema.NullOr(ThreadId)),
  issue: Schema.optionalKey(Schema.NullOr(InitiativeTaskIssue)),
  resolution: Schema.optionalKey(Schema.NullOr(InitiativeTaskOutcome)),
  /** The task to place this one after; null for the top. */
  after: Schema.optionalKey(Schema.NullOr(InitiativeTaskId)),
});
export type InitiativeTaskUpdateInput = typeof InitiativeTaskUpdateInput.Type;

export class InitiativeTaskError extends Schema.TaggedError<InitiativeTaskError>()(
  "InitiativeTaskError",
  {
    /** Never add a value: clients already shipped fail to read an error with an unknown one. */
    reason: Schema.Literals(["invalid", "too-long", "not-found", "wrong-status", "failed"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
