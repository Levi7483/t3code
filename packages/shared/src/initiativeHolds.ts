import {
  InitiativeTaskId,
  type InitiativeTaskListResult,
} from "@t3tools/contracts/initiativeTask";
import * as Schema from "effect/Schema";

/** Why an approved task hasn't started. Those that begin with `task-` are about `taskId`. */
export const TaskHoldCause = Schema.Literals([
  "slot",
  "starting",
  /** It is about to start, or the server didn't say why it waits. */
  "unknown",
  "finding-base",
  "worker-limit",
  "usage-limit",
  "start-failed",
  /** It is tried again, and an older server doesn't say what went wrong. */
  "retry",
  "disk-space",
  "paused",
  "archived",
  "queue-stopped",
  "first-questions",
  "never-ran",
  "shared-folder",
  "issue",
  /** No one branch has the work it builds on. */
  "no-base",
  /** It changed since it was approved. */
  "changed",
  "task-canceled",
  /** It is no longer in the initiative. */
  "task-removed",
  "task-asks",
  "task-working",
  "task-limited",
  "task-setup-failed",
  "task-failed",
  "task-stopped",
  /** Its pull request is open. */
  "task-unmerged",
  /** Its worker finished, and nothing says that the task is done. */
  "task-unchecked",
  /** It has a worker, and an older server doesn't say what that does. */
  "task-open",
  "task-problem",
  "task-sent-back",
  "task-changed",
  "task-unapproved",
  /** It is queued or starting. */
  "task-queued",
  "task-blocked",
  /** They wait for each other. */
  "task-loop",
]);
export type TaskHoldCause = typeof TaskHoldCause.Type;

/** What ends the hold. */
export const TaskHoldRemedy = Schema.Literals([
  "wait",
  "approve",
  "answer",
  "retry-setup",
  "open-worker",
  "merge",
  "mark-done",
  "fix-problem",
  "remove-dependency",
  "free-space",
  "raise-limit",
  "resume",
  "restore",
  "continue",
  "answer-coordinator",
  "message-coordinator",
  "check-issue",
]);
export type TaskHoldRemedy = typeof TaskHoldRemedy.Type;

/** Codes only, which each reader puts in its own words. */
export const TaskHold = Schema.Struct({
  /** Queued waits only for a worker, or is starting. Anything else is blocked. */
  state: Schema.Literals(["queued", "blocked"]),
  cause: TaskHoldCause,
  /** The task it waits for. Of several, the first that needs the user, or else the first. */
  taskId: Schema.optionalKey(InitiativeTaskId),
  /** How many others it waits for too. */
  more: Schema.Int,
  /** Where the chain starts that `taskId` is in. `remedy` and `by` are about this one. */
  rootId: Schema.optionalKey(InitiativeTaskId),
  remedy: TaskHoldRemedy,
  by: Schema.Literals(["automatic", "user"]),
  /** When it is tried again. */
  at: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type TaskHold = typeof TaskHold.Type;

export interface IdleCapacity {
  readonly limit: number;
  readonly running: number;
  readonly free: number;
  /** What the user can do, and the tasks that this lets start, those nearest to the root first. */
  readonly actions: ReadonlyArray<{
    readonly rootId: InitiativeTaskId;
    readonly remedy: TaskHoldRemedy;
    readonly unblocks: ReadonlyArray<InitiativeTaskId>;
  }>;
}

export const pathsOverlap = (
  _left: ReadonlyArray<string>,
  _right: ReadonlyArray<string>,
): boolean => false;
export const taskHolds = (
  _list: InitiativeTaskListResult,
): ReadonlyMap<InitiativeTaskId, TaskHold> => new Map();
export const outOfDateWaits = (
  _list: InitiativeTaskListResult,
): ReadonlyMap<InitiativeTaskId, ReadonlyArray<InitiativeTaskId>> => new Map();
export const idleCapacity = (_list: InitiativeTaskListResult): IdleCapacity | null => null;
