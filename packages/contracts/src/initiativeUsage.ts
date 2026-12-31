import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { InitiativeTaskId } from "./initiativeTask.ts";

/** What an agent can say its turn does. */
export const InitiativeWorkPhase = Schema.Literals([
  "planning",
  "implementation",
  "review",
  "fixing",
  "testing",
  "research",
  "other",
]);
export type InitiativeWorkPhase = typeof InitiativeWorkPhase.Type;

/** `coordination` is the coordinator's own chat; `mixed` is several phases, including unknown work on older clients. */
export const InitiativeWorkKind = Schema.Literals([
  ...InitiativeWorkPhase.literals,
  "coordination",
  "mixed",
  "unattributed",
]);
export type InitiativeWorkKind = typeof InitiativeWorkKind.Type;

export const InitiativeTime = Schema.Struct({
  /** Includes measured turns whose active and waiting portions cannot be separated. */
  agentMs: NonNegativeInt,
  activeMs: NonNegativeInt,
  waitingMs: NonNegativeInt,
  /** Union of measured intervals. Concurrent agents count once. */
  elapsedMs: NonNegativeInt,
  unknownTurns: NonNegativeInt,
});
export type InitiativeTime = typeof InitiativeTime.Type;

export const InitiativeUsageAmount = Schema.Struct({
  time: Schema.optionalKey(InitiativeTime),
  /** Input the provider had not cached, cache writes included. */
  newInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  /** Input of which the provider did not say how much was cached. */
  unsplitInputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  /** At API list prices, without `unpricedTokens`. */
  costUsd: Schema.Number,
  /** Tokens counted above that have no price: an unlisted model, or unsplit input. */
  unpricedTokens: NonNegativeInt,
});
export type InitiativeUsageAmount = typeof InitiativeUsageAmount.Type;

/** One worker, or the coordinator, with everything its helpers and side chats used. */
export const InitiativeUsageThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  role: Schema.Literals(["coordinator", "worker"]),
  deleted: Schema.Boolean,
  tasks: Schema.Array(Schema.Struct({ id: InitiativeTaskId, title: Schema.String })),
  total: InitiativeUsageAmount,
  /** The part of `total` known to be its helpers' and side chats'. */
  helperTokens: NonNegativeInt,
});
export type InitiativeUsageThread = typeof InitiativeUsageThread.Type;

export const InitiativeUsage = Schema.Struct({
  splitUnattributed: Schema.optionalKey(Schema.Boolean),
  supportsTime: Schema.optionalKey(Schema.Boolean),
  total: InitiativeUsageAmount,
  kinds: Schema.Array(Schema.Struct({ kind: InitiativeWorkKind, total: InitiativeUsageAmount })),
  /** Null when the provider did not name the model. */
  models: Schema.Array(
    Schema.Struct({ model: Schema.NullOr(Schema.String), total: InitiativeUsageAmount }),
  ),
  /** The largest ones. `otherThreads` adds up the rest. */
  threads: Schema.Array(InitiativeUsageThread),
  otherThreads: Schema.Struct({ count: NonNegativeInt, total: InitiativeUsageAmount }),
  notCounted: Schema.Struct({
    /** Turns still going. They are added when they end. */
    runningTurns: NonNegativeInt,
    /** Turns that ended without a count from the provider. */
    silentTurns: NonNegativeInt,
    /** Turns of which the provider may have reported only a part, such as one cut short. */
    partialTurns: NonNegativeInt,
    /** Turns whose helpers may have used more than `helperTokens` says. Their totals are right. */
    unclearHelperTurns: NonNegativeInt,
  }),
  /** Null when no price list could be loaded. */
  pricesFrom: Schema.NullOr(IsoDateTime),
});
export type InitiativeUsage = typeof InitiativeUsage.Type;

export const InitiativeUsageInput = Schema.Struct({
  initiativeId: ThreadId,
  time: Schema.optionalKey(Schema.Boolean),
  splitUnattributed: Schema.optionalKey(Schema.Boolean),
});
export type InitiativeUsageInput = typeof InitiativeUsageInput.Type;
