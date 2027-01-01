import * as Schema from "effect/Schema";

import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { InitiativeQueueControls } from "./initiativeQueue.ts";
import { IssueTrackerKind } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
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

/** Without the title that Linear puts after `/<workspace>/issue/<KEY>`, which can change. */
export const initiativeIssueAddress = ({ tracker, url }: InitiativeTaskIssue): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const address = `${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  return tracker === "linear"
    ? address.replace(/^([^/]+\/[^/]+\/issue\/[^/]+)\/.*$/, "$1")
    : address;
};

/** An initiative has at most one task for an issue, so two that name the same one are copies. */
export const isSameInitiativeIssue = (
  left: InitiativeTaskIssue,
  right: InitiativeTaskIssue,
): boolean =>
  left.tracker === right.tracker &&
  ((left.externalId !== undefined && left.externalId === right.externalId) ||
    (left.key.toLowerCase() === right.key.toLowerCase() &&
      initiativeIssueAddress(left) === initiativeIssueAddress(right)));

export const InitiativeTaskPullRequest = Schema.Struct({
  ...ThreadLinkedPullRequest.fields,
  /** Null while unknown, which counts as open. */
  state: ForwardCompatibleNullable(PullRequestState),
  /** T3 linked it only because it is in the same stack; its merge says nothing about this worker. */
  stacked: Schema.optionalKey(Schema.Boolean),
});
export type InitiativeTaskPullRequest = typeof InitiativeTaskPullRequest.Type;

/** Those that say whether a worker's work is merged: its own, or all when it has none. */
export const ownPullRequests = <PullRequest extends { readonly stacked?: boolean }>(
  pullRequests: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  const own = pullRequests.filter(({ stacked }) => stacked !== true);
  return own.length === 0 ? pullRequests : own;
};

export const isOwnWorkMerged = ({
  pullRequests,
}: {
  readonly pullRequests: ReadonlyArray<InitiativeTaskPullRequest>;
}): boolean => {
  const own = ownPullRequests(pullRequests);
  return own.length > 0 && own.every(({ state }) => state === "merged");
};

/** Read from the worker's own thread each time; nothing of it but the id is saved on the task. */
export const InitiativeTaskWorker = Schema.Struct({
  threadId: ThreadId,
  gone: ForwardCompatibleNullable(Schema.Literals(["archived", "deleted"])),
  /** The user settled the thread. */
  resolved: Schema.Boolean,
  /** Its last turn was cut short, or it has not run one. */
  unfinished: Schema.Boolean,
  /** So settling it doesn't finish its task. Absent from older servers, where it does. */
  lastTurnFailed: Schema.optional(Schema.Literal(true)),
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

export const InitiativeTaskApproval = Schema.Literals([
  /** Never proposed, sent back, or used up by a worker or by finishing the task. */
  "none",
  "proposed",
  "approved",
  /** Approved, but something in the fingerprint is different now. */
  "changed",
]);
export type InitiativeTaskApproval = typeof InitiativeTaskApproval.Type;

export const InitiativeTaskWait = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("issue"), mark: InitiativeTaskLinearMark }),
  Schema.Struct({ kind: Schema.Literal("canceled-task"), taskId: InitiativeTaskId }),
  /** Not done yet, or no longer in the initiative. */
  Schema.Struct({ kind: Schema.Literal("tasks"), taskIds: Schema.Array(InitiativeTaskId) }),
  /** What they did so far can't be built on: no one branch to start from has all of it. */
  Schema.Struct({
    kind: Schema.Literal("base"),
    taskIds: Schema.Array(InitiativeTaskId),
    reason: Schema.Literals([
      /** Its pull requests don't build on each other. */
      "several",
      "no-pull-request",
      "not-pushed",
      "closed",
      /** The pull request's branch isn't in this repository. */
      "no-branch",
      /** No branch contains the work of all of them. */
      "not-in-line",
      /** The host, Git or the worktree can't be read. */
      "unread",
    ]),
  }),
  Schema.Struct({ kind: Schema.Literal("retry"), at: IsoDateTime, message: Schema.String }),
  /** The coordinator holds the queue, until then or until it is lifted. */
  Schema.Struct({ kind: Schema.Literal("held"), until: Schema.optionalKey(IsoDateTime) }),
  Schema.Struct({
    kind: Schema.Literals([
      "archived",
      "paused",
      "queue-stopped",
      /** The coordinator may still ask what the autonomous run rests on. */
      "first-questions",
      "slot",
      /** The coordinator has never run. */
      "never-ran",
      /** Workers share the project folder, and another one uses it. */
      "shared-folder",
    ]),
  }),
]);
export type InitiativeTaskWait = typeof InitiativeTaskWait.Type;

/** What was proposed and approved for a task, and where it stands in the queue. */
export const InitiativeTaskPlan = Schema.Struct({
  approval: InitiativeTaskApproval,
  /** Names exactly what an approval covers. Null while the task has a worker or is finished. */
  fingerprint: Schema.NullOr(Schema.String),
  waitsFor: Schema.Array(InitiativeTaskId),
  /** The files or folders the coordinator expects to change; T3 does not check them. */
  expectedFiles: Schema.Array(Schema.String),
  /** The coordinator's own until the task is proposed or approved. */
  modelSelection: ModelSelection,
  /** Approved, without a worker, and not finished. */
  queued: Schema.Boolean,
  /** Its worker is being started, so the approval can no longer be withdrawn. */
  starting: Schema.Boolean,
  /** Why its worker could not be started, when only a person can fix it. */
  problem: Schema.optionalKey(Schema.String),
  /** Why a queued task without a problem can't start yet. */
  waiting: ForwardCompatibleOptional(InitiativeTaskWait),
  sentBack: Schema.optionalKey(Schema.Struct({ at: IsoDateTime, note: Schema.String })),
  /** What an autonomous run made of the proposal. Absent when none had to do with it. */
  run: Schema.optionalKey(
    Schema.Struct({
      /** T3 approved it for the user, now or before its worker started. */
      approved: Schema.Boolean,
      /** The coordinator's own view of whether the task belongs to the run's goal, and why. */
      fit: ForwardCompatibleNullable(Schema.Literals(["inside", "outside"])),
      reason: Schema.NullOr(Schema.String),
      /** The second model's view, when the user asked for one. */
      check: ForwardCompatibleNullable(Schema.Literals(["agreed", "outside", "failed"])),
      checkNote: Schema.NullOr(Schema.String),
      /** The user kept the decision, by withdrawing, sending back or leaving out the task. */
      userDecides: Schema.Boolean,
      /** It carries out an answer that the user changed. */
      reworks: Schema.Boolean,
    }),
  ),
  /** Local commits its worker doesn't have. Absent when there are none, or it isn't known. */
  commitsLeftOut: Schema.optionalKey(Schema.Int),
});
export type InitiativeTaskPlan = typeof InitiativeTaskPlan.Type;

/** What an initiative's queue may do. */
export const InitiativeQueue = Schema.Struct({
  /** How many workers the user lets it keep running. */
  limit: Schema.Int,
  /** How many run now. */
  running: Schema.optionalKey(Schema.Int),
  /** Starts nothing until the user continues it. */
  stopped: Schema.NullOr(Schema.Struct({ reason: Schema.String, at: IsoDateTime })),
  /** Absent until the coordinator first used its controls. */
  coordinator: ForwardCompatibleOptional(InitiativeQueueControls),
});
export type InitiativeQueue = typeof InitiativeQueue.Type;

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
  /** Absent from servers without plan approval. */
  plan: Schema.optionalKey(InitiativeTaskPlan),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type InitiativeTask = typeof InitiativeTask.Type;

export const InitiativeTaskListInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeTaskListInput = typeof InitiativeTaskListInput.Type;

/** In the initiative's order. */
export const InitiativeTaskListResult = Schema.Struct({
  tasks: Schema.Array(InitiativeTask),
  /** Absent from servers without plan approval. */
  queue: Schema.optionalKey(InitiativeQueue),
});
export type InitiativeTaskListResult = typeof InitiativeTaskListResult.Type;

export const InitiativeTaskDetailsInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
});
export type InitiativeTaskDetailsInput = typeof InitiativeTaskDetailsInput.Type;

export const InitiativeTaskDetails = Schema.Struct({
  id: InitiativeTaskId,
  description: Schema.String,
  /** Of the task with this description. Approve with it once the description was shown. */
  fingerprint: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
