import * as Schema from "effect/Schema";

import { ForwardCompatibleNullable, IsoDateTime, PositiveInt, ThreadId } from "./baseSchemas.ts";
import { InitiativeRunDecisionId } from "./initiativeRun.ts";
import { INITIATIVE_TASKS_MAX, InitiativeTaskId, InitiativeWaitReason } from "./initiativeTask.ts";
import { ModelSelection } from "./modelSelection.ts";

export const INITIATIVE_WORKER_LIMIT_DEFAULT = 3;
export const INITIATIVE_WORKER_LIMIT_MAX = 10;
/** Limits count JavaScript string length. */
export const INITIATIVE_SEND_BACK_NOTE_MAX_CHARS = 2_000;
export const INITIATIVE_EXPECTED_FILES_MAX = 50;
export const INITIATIVE_EXPECTED_FILE_MAX_CHARS = 500;
export const INITIATIVE_GOAL_REASON_MAX_CHARS = 500;
export const INITIATIVE_WAIT_REASON_MAX_CHARS = 500;

/** Adds the task, or proposes one that exists. An absent field stays as it is. */
export const InitiativeTaskProposal = Schema.Struct({
  id: InitiativeTaskId,
  /** Needed for a new task. */
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /** Tasks of the initiative or of the same call that must be done first. */
  waitsFor: Schema.optionalKey(Schema.Array(InitiativeTaskId)),
  /** Each replaces the saved one for the same task. */
  waitReasons: Schema.optionalKey(Schema.Array(InitiativeWaitReason)),
  expectedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The coordinator's own when a task never had one. */
  modelSelection: Schema.optionalKey(ModelSelection),
  /** Whether an autonomous run's goal covers it. Then T3 may approve it for the user. */
  insideGoal: Schema.optionalKey(Schema.Boolean),
  goalReason: Schema.optionalKey(Schema.String),
  /** The decision of the run whose changed answer it carries out. */
  reworks: Schema.optionalKey(InitiativeRunDecisionId),
  /** The run's pull request it updates. Left out, it opens a new one. */
  reworksPullRequest: Schema.optionalKey(
    Schema.Struct({ repository: Schema.String, number: PositiveInt }),
  ),
  /** The user brought up a task that they had put on hold. */
  userRaised: Schema.optionalKey(Schema.Boolean),
});
export type InitiativeTaskProposal = typeof InitiativeTaskProposal.Type;

/** Saved all or not at all. No client call takes it: only the coordinator proposes. */
export interface InitiativePlanProposeInput {
  readonly initiativeId: ThreadId;
  readonly tasks: ReadonlyArray<InitiativeTaskProposal>;
}

export const InitiativePlanApproveInput = Schema.Struct({
  initiativeId: ThreadId,
  /** Approved in this order, each on its own. */
  tasks: Schema.Array(
    Schema.Struct({
      id: InitiativeTaskId,
      /** Of the version the user saw. */
      fingerprint: Schema.String,
      /** The task to place this one after; null for the top. */
      after: Schema.optionalKey(Schema.NullOr(InitiativeTaskId)),
      /**
       * Takes this task off `waitsFor` and approves the rest as shown, both or neither. Older
       * servers ignore it and only approve: see `initiativeDependencyRemoval`.
       */
      withoutWaitingFor: Schema.optionalKey(InitiativeTaskId),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(INITIATIVE_TASKS_MAX)),
});
export type InitiativePlanApproveInput = typeof InitiativePlanApproveInput.Type;

export const InitiativePlanRefusal = Schema.Literals([
  /** The task is not what the user saw. */
  "changed",
  /** It has a worker, or one is being started. */
  "has-worker",
  "finished",
  /** The task, or the one to place it after. */
  "not-found",
]);
export type InitiativePlanRefusal = typeof InitiativePlanRefusal.Type;

/** One result for each task sent, in the same order. */
export const InitiativePlanApproveResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: InitiativeTaskId,
      /** Null once approved. */
      refused: Schema.NullOr(
        Schema.Struct({
          reason: ForwardCompatibleNullable(InitiativePlanRefusal),
          message: Schema.String,
        }),
      ),
    }),
  ),
});
export type InitiativePlanApproveResult = typeof InitiativePlanApproveResult.Type;

export const InitiativePlanWithdrawInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
});
export type InitiativePlanWithdrawInput = typeof InitiativePlanWithdrawInput.Type;

export const InitiativePlanSendBackInput = Schema.Struct({
  initiativeId: ThreadId,
  /** All or none are sent back. */
  ids: Schema.Array(InitiativeTaskId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(INITIATIVE_TASKS_MAX),
  ),
  /** Unchecked here so the server can refuse it with a message. */
  note: Schema.optionalKey(Schema.String),
  /** Puts them on hold without telling the coordinator. Otherwise it is asked for changes. */
  hold: Schema.optionalKey(Schema.Boolean),
});
export type InitiativePlanSendBackInput = typeof InitiativePlanSendBackInput.Type;

export const InitiativePlanTakeOffHoldInput = Schema.Struct({
  initiativeId: ThreadId,
  id: InitiativeTaskId,
});
export type InitiativePlanTakeOffHoldInput = typeof InitiativePlanTakeOffHoldInput.Type;

export const InitiativePlanSetWorkerLimitInput = Schema.Struct({
  initiativeId: ThreadId,
  /** Unchecked here so the server can refuse it with a message. */
  limit: Schema.Number,
});
export type InitiativePlanSetWorkerLimitInput = typeof InitiativePlanSetWorkerLimitInput.Type;

export const InitiativePlanContinueInput = Schema.Struct({
  initiativeId: ThreadId,
  /** `queue.stopped.at` as the user saw it. */
  stoppedAt: IsoDateTime,
});
export type InitiativePlanContinueInput = typeof InitiativePlanContinueInput.Type;
