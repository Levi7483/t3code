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

/** How many ended turns lack something. One turn can lack several things, but is in `turns` once. */
export const InitiativeUsageGaps = Schema.Struct({
  turns: NonNegativeInt,
  /** As in `notCounted`. */
  silentTurns: NonNegativeInt,
  partialTurns: NonNegativeInt,
  unclearHelperTurns: NonNegativeInt,
  /** With tokens in `unpricedTokens`. Zero when no price list could be loaded. */
  unpricedTurns: NonNegativeInt,
  /** In the `unattributed` kind, also when their tokens are missing. */
  unattributedTurns: NonNegativeInt,
});
export type InitiativeUsageGaps = typeof InitiativeUsageGaps.Type;

/** What ran a turn. The model is the requested one when the provider named none. */
export const InitiativeUsageSource = Schema.Struct({
  providerInstanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type InitiativeUsageSource = typeof InitiativeUsageSource.Type;

const gapThread = {
  threadId: ThreadId,
  title: Schema.String,
  deleted: Schema.Boolean,
  sources: Schema.Array(InitiativeUsageSource),
  gaps: InitiativeUsageGaps,
};

/** Where the numbers are incomplete. Every list starts with the most silent and partial turns. */
export const InitiativeUsageIncomplete = Schema.Struct({
  total: InitiativeUsageGaps,
  /** A turn that used several models is in the row of each. */
  sources: Schema.Array(
    Schema.Struct({ ...InitiativeUsageSource.fields, gaps: InitiativeUsageGaps }),
  ),
  /** Each worker, or the coordinator, with its helpers and side chats. */
  threads: Schema.Array(
    Schema.Struct({
      ...gapThread,
      /** The helpers and side chats in which the turns ran, and how many more there are. */
      helpers: Schema.Array(Schema.Struct(gapThread)),
      otherHelpers: NonNegativeInt,
    }),
  ),
  otherThreads: NonNegativeInt,
});
export type InitiativeUsageIncomplete = typeof InitiativeUsageIncomplete.Type;

export const InitiativeUsage = Schema.Struct({
  splitUnattributed: Schema.optionalKey(Schema.Boolean),
  supportsTime: Schema.optionalKey(Schema.Boolean),
  total: InitiativeUsageAmount,
  kinds: Schema.Array(
    Schema.Struct({
      kind: InitiativeWorkKind,
      total: InitiativeUsageAmount,
      /**
       * The part of `total` that no agent recorded and no assignment says, but that T3 Code worked
       * out from the conversation and activity. Only if asked for, and absent when there is none.
       */
      inferred: Schema.optionalKey(InitiativeUsageAmount),
    }),
  ),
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
  /** Only if asked for, with `splitUnattributed` and without `time`. */
  incomplete: Schema.optionalKey(InitiativeUsageIncomplete),
  /** Null when no price list could be loaded. */
  pricesFrom: Schema.NullOr(IsoDateTime),
});
export type InitiativeUsage = typeof InitiativeUsage.Type;

export const InitiativeUsageInput = Schema.Struct({
  initiativeId: ThreadId,
  time: Schema.optionalKey(Schema.Boolean),
  splitUnattributed: Schema.optionalKey(Schema.Boolean),
  incomplete: Schema.optionalKey(Schema.Boolean),
  /** Works out missing kinds, for clients that show which ones were. Needs `splitUnattributed`. */
  inferKinds: Schema.optionalKey(Schema.Boolean),
});
export type InitiativeUsageInput = typeof InitiativeUsageInput.Type;
