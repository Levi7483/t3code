import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { InitiativeTaskId } from "./initiativeTask.ts";

export const InitiativeTaskColumn = Schema.Literals([
  "todo",
  "queued",
  "working",
  "needs-you",
  "in-review",
  "done",
  "canceled",
]);
export type InitiativeTaskColumn = typeof InitiativeTaskColumn.Type;

export const InitiativeLastSeenTask = Schema.Struct({
  id: InitiativeTaskId,
  /** Any text: a newer client may have saved a column that this version doesn't know. */
  column: Schema.String,
});
export type InitiativeLastSeenTask = typeof InitiativeLastSeenTask.Type;

export const InitiativeLastSeen = Schema.Struct({
  at: IsoDateTime,
  tasks: Schema.Array(InitiativeLastSeenTask),
});
export type InitiativeLastSeen = typeof InitiativeLastSeen.Type;

export const InitiativeLastSeenInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeLastSeenInput = typeof InitiativeLastSeenInput.Type;

/** Null until someone marks the initiative as seen. */
export const InitiativeLastSeenResult = Schema.Struct({
  lastSeen: Schema.NullOr(InitiativeLastSeen),
});
export type InitiativeLastSeenResult = typeof InitiativeLastSeenResult.Type;

export const InitiativeMarkSeenInput = Schema.Struct({
  initiativeId: ThreadId,
  /** Unchecked length, so the server can refuse too many with a message. */
  tasks: Schema.Array(
    Schema.Struct({
      id: InitiativeTaskId,
      /** Null while unknown, which keeps the saved column. A task left out is forgotten. */
      column: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    }),
  ),
});
export type InitiativeMarkSeenInput = typeof InitiativeMarkSeenInput.Type;
