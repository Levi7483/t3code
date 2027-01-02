import * as Schema from "effect/Schema";

import { ForwardCompatibleNullable, IsoDateTime, ThreadId } from "./baseSchemas.ts";

/** The coordinator's own part of a queue. It can only slow the queue down, never the reverse. */
export const InitiativeQueueControls = Schema.Struct({
  /** Of the newest entry in the history, so that a change names what it was based on. */
  seq: Schema.Int,
  /** Below the user's own limit, which stays what the user set. */
  limit: Schema.NullOr(
    Schema.Struct({ value: Schema.Int, reason: Schema.String, at: IsoDateTime }),
  ),
  /** Nothing new starts until then, or until it is lifted when `until` is null. */
  hold: Schema.NullOr(
    Schema.Struct({
      reason: Schema.String,
      at: IsoDateTime,
      until: Schema.NullOr(IsoDateTime),
    }),
  ),
});
export type InitiativeQueueControls = typeof InitiativeQueueControls.Type;

/** How many workers may run at once: the user's limit, or the coordinator's if that is lower. */
export const queueLimitInEffect = ({
  limit,
  coordinator,
}: {
  readonly limit: number;
  readonly coordinator?: InitiativeQueueControls | undefined;
}): number => Math.min(limit, coordinator?.limit?.value ?? limit);

/** What the coordinator did or tried, and the user's changes that lifted it. */
export const InitiativeQueueAction = Schema.Struct({
  seq: Schema.Int,
  actor: ForwardCompatibleNullable(Schema.Literals(["coordinator", "user"])),
  action: ForwardCompatibleNullable(
    Schema.Literals(["hold", "resume", "set-limit", "continue", "lift"]),
  ),
  /** As asked for, so a refused one can be any number. */
  limit: Schema.NullOr(Schema.Number),
  /** As asked for, so a refused one can be any text. */
  until: Schema.NullOr(Schema.String),
  /** The coordinator's. Null for the user's changes. */
  reason: Schema.NullOr(Schema.String),
  /** Why nothing changed. Null when it was applied. */
  refusal: Schema.NullOr(Schema.String),
  at: IsoDateTime,
});
export type InitiativeQueueAction = typeof InitiativeQueueAction.Type;

export const InitiativeQueueHistoryInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeQueueHistoryInput = typeof InitiativeQueueHistoryInput.Type;

/** The newest first. */
export const InitiativeQueueHistoryResult = Schema.Struct({
  actions: Schema.Array(InitiativeQueueAction),
});
export type InitiativeQueueHistoryResult = typeof InitiativeQueueHistoryResult.Type;

export const InitiativeQueueLiftInput = Schema.Struct({
  initiativeId: ThreadId,
  /** `queue.coordinator.seq` as the user saw it. */
  seq: Schema.Int,
});
export type InitiativeQueueLiftInput = typeof InitiativeQueueLiftInput.Type;
