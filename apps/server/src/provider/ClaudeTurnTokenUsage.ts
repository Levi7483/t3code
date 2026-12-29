import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTurnState, TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const BILLED_USAGE_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

function addKnownCount(finalCount: unknown, earlierCounts: ReadonlyArray<unknown>): unknown {
  const counts = [finalCount, ...earlierCounts]
    .map(finiteNonNegativeInteger)
    .filter((count) => count !== undefined);
  return counts.length === 0 ? finalCount : counts.reduce((sum, count) => sum + count, 0);
}

// Steering aborts the current segment; each SDK result reports only that segment's usage.
function withEarlierSegmentUsage(
  usage: Record<string, unknown>,
  earlierSegmentUsage: ReadonlyArray<unknown>,
): Record<string, unknown> {
  if (earlierSegmentUsage.length === 0) return usage;
  const segments = earlierSegmentUsage.map((segment) => (segment ?? {}) as Record<string, unknown>);
  const total = { ...usage };
  for (const field of BILLED_USAGE_FIELDS) {
    total[field] = addKnownCount(
      usage[field],
      segments.map((segment) => segment[field]),
    );
  }
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  total.output_tokens_details = {
    ...outputDetails,
    thinking_tokens: addKnownCount(
      outputDetails?.thinking_tokens,
      segments.map(
        (segment) =>
          (segment.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens,
      ),
    ),
  };
  return total;
}

/** One model's counts. `input` includes the cache reads and writes. */
interface ClaudeModelCounts {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/** Per-model totals from the SDK's `modelUsage`, which grows for the life of one CLI process. */
export type ClaudeModelLedger = ReadonlyMap<string, ClaudeModelCounts>;

export interface ClaudeLedgerUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly models: ClaudeModelLedger;
}

export const NO_CLAUDE_LEDGER_USAGE: ClaudeLedgerUsage = {
  inputTokens: 0,
  outputTokens: 0,
  models: new Map(),
};

const NO_COUNTS: ClaudeModelCounts = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const combineCounts = (
  left: ClaudeModelCounts,
  right: ClaudeModelCounts,
  sign: 1 | -1,
): ClaudeModelCounts => ({
  input: left.input + sign * right.input,
  cacheRead: left.cacheRead + sign * right.cacheRead,
  cacheWrite: left.cacheWrite + sign * right.cacheWrite,
  output: left.output + sign * right.output,
});

/** Unknown when absent or empty: a process that did model work never reports an empty ledger. */
export function claudeModelLedger(modelUsage: unknown): ClaudeModelLedger | undefined {
  if (typeof modelUsage !== "object" || modelUsage === null) return undefined;
  if (Object.keys(modelUsage).length === 0) return undefined;
  const ledger = new Map<string, ClaudeModelCounts>();
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const fields = (entry ?? {}) as Record<string, unknown>;
    const input = finiteNonNegativeInteger(fields.inputTokens);
    const output = finiteNonNegativeInteger(fields.outputTokens);
    if (input === undefined || output === undefined) return undefined;
    const cacheRead = finiteNonNegativeInteger(fields.cacheReadInputTokens) ?? 0;
    const cacheWrite = finiteNonNegativeInteger(fields.cacheCreationInputTokens) ?? 0;
    ledger.set(model, {
      input: input + cacheRead + cacheWrite,
      cacheRead,
      cacheWrite,
      output,
    });
  }
  return ledger;
}

/** The window each model in the SDK's `modelUsage` is measured against, as Claude Code resolved it. */
export function claudeReportedContextWindows(modelUsage: unknown): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();
  if (typeof modelUsage !== "object" || modelUsage === null) return windows;
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const window = finiteNonNegativeInteger(
      (entry as Record<string, unknown> | null)?.contextWindow,
    );
    if (window !== undefined && window > 0) windows.set(model, window);
  }
  return windows;
}

const CLAUDE_1M_SUFFIX = /\[1m\]$/i;

/**
 * The window Claude Code reported for `apiModelId`. Claude Code drops the `[1m]` suffix from a
 * Claude model id before sending it, so `anthropic/claude-opus-5-5[1m]` reports usage under
 * `anthropic/claude-opus-5-5`, while other ids keep the suffix.
 */
export function claudeReportedContextWindow(
  windows: ReadonlyMap<string, number>,
  apiModelId: string,
): number | undefined {
  const exact = windows.get(apiModelId);
  if (exact !== undefined || !CLAUDE_1M_SUFFIX.test(apiModelId)) return exact;
  return windows.get(apiModelId.replace(CLAUDE_1M_SUFFIX, ""));
}

/** Ledger growth since `previous`. Unknown without a baseline or when a counter goes backwards. */
export function claudeLedgerDelta(
  previous: ClaudeModelLedger | undefined,
  current: ClaudeModelLedger | undefined,
): ClaudeLedgerUsage | undefined {
  if (previous === undefined || current === undefined) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const [model, before] of previous) {
    const after = current.get(model);
    if (after === undefined || after.input < before.input || after.output < before.output) {
      return undefined;
    }
  }
  const models = new Map<string, ClaudeModelCounts>();
  for (const [model, after] of current) {
    const growth = combineCounts(after, previous.get(model) ?? NO_COUNTS, -1);
    inputTokens += growth.input;
    outputTokens += growth.output;
    models.set(model, growth);
  }
  return { inputTokens, outputTokens, models };
}

export function addClaudeLedgerUsage(
  left: ClaudeLedgerUsage | undefined,
  right: ClaudeLedgerUsage | undefined,
): ClaudeLedgerUsage | undefined {
  if (left === undefined || right === undefined) return undefined;
  const models = new Map(left.models);
  for (const [model, counts] of right.models) {
    models.set(model, combineCounts(models.get(model) ?? NO_COUNTS, counts, 1));
  }
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    models,
  };
}

const withoutWindowSuffix = (model: string) => model.replace(CLAUDE_1M_SUFFIX, "");

/** The whole turn by model. Unknown when the ledger holds less than the main agent used. */
function usageByModel(ledger: ClaudeModelLedger, main: ClaudeModelCounts) {
  const models = new Map<string, ClaudeModelCounts>();
  let beyondMain = combineCounts(NO_COUNTS, main, -1);
  for (const [model, counts] of ledger) {
    if (Math.min(...Object.values(counts)) < 0) return undefined;
    beyondMain = combineCounts(beyondMain, counts, 1);
    if (counts.input + counts.output === 0) continue;
    // The ledger can name a model with the `[1m]` suffix that its messages leave out.
    const name = withoutWindowSuffix(model);
    models.set(name, combineCounts(models.get(name) ?? NO_COUNTS, counts, 1));
  }
  if (Math.min(...Object.values(beyondMain)) < 0) return undefined;
  return [...models].map(([model, counts]) => ({
    model,
    inputTokens: counts.input,
    cachedInputTokens: counts.cacheRead,
    cacheCreationTokens: counts.cacheWrite,
    outputTokens: counts.output,
  }));
}

export interface ClaudeTurnObservations {
  // Models on the turn's root assistant messages.
  readonly rootModels?: ReadonlySet<string>;
  // Ledger growth across every result this turn consumed, including steered segments.
  readonly ledger?: ClaudeLedgerUsage | undefined;
  // Whether Claude summarized the conversation in this turn, which the ledger counts too.
  readonly compacted?: boolean;
}

export function normalizeClaudeTurnTokenUsage(
  result:
    | {
        readonly subtype: SDKResultMessage["subtype"];
        readonly usage?: unknown;
        readonly local_command?: unknown;
      }
    | undefined,
  hasSubagents: boolean,
  terminalStatus: RuntimeTurnState,
  earlierSegmentUsage: ReadonlyArray<unknown> = [],
  observed: ClaudeTurnObservations = {},
): TurnTokenUsage {
  const observedFields = {
    ...(observed.rootModels !== undefined && observed.rootModels.size > 0
      ? { models: [...observed.rootModels] }
      : {}),
    ...(typeof result?.local_command === "string" && result.local_command.length > 0
      ? { localCommand: true }
      : {}),
  };
  const finalUsage = result?.usage as Record<string, unknown> | undefined;
  const usage = withEarlierSegmentUsage(finalUsage ?? {}, earlierSegmentUsage);
  const uncachedInputTokens = finiteNonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
  const cacheCreationTokens = finiteNonNegativeInteger(usage.cache_creation_input_tokens);
  const rawOutputTokens = finiteNonNegativeInteger(usage.output_tokens);
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const thinkingTokens = finiteNonNegativeInteger(outputDetails?.thinking_tokens);
  const cachedInputContribution = usage.cache_read_input_tokens == null ? 0 : cachedInputTokens;
  const cacheCreationContribution =
    usage.cache_creation_input_tokens == null ? 0 : cacheCreationTokens;
  const inputTokens =
    uncachedInputTokens !== undefined &&
    cachedInputContribution !== undefined &&
    cacheCreationContribution !== undefined
      ? uncachedInputTokens + cachedInputContribution + cacheCreationContribution
      : undefined;
  const hasKnownUsage =
    uncachedInputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationTokens !== undefined ||
    rawOutputTokens !== undefined;
  const hasPositiveUsage =
    (uncachedInputTokens ?? 0) +
      (cachedInputTokens ?? 0) +
      (cacheCreationTokens ?? 0) +
      (rawOutputTokens ?? 0) >
    0;

  if (!hasKnownUsage || (result?.subtype !== "success" && !hasPositiveUsage)) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents,
      ...observedFields,
    };
  }

  // The result omits subagent and compaction work that the process-wide ledger records.
  const byModel =
    observed.ledger === undefined || inputTokens === undefined || rawOutputTokens === undefined
      ? undefined
      : usageByModel(observed.ledger.models, {
          input: inputTokens,
          cacheRead: cachedInputTokens ?? 0,
          cacheWrite: cacheCreationTokens ?? 0,
          output: rawOutputTokens,
        });
  const otherUsage =
    observed.ledger !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    observed.ledger.inputTokens >= inputTokens &&
    observed.ledger.outputTokens >= rawOutputTokens
      ? {
          inputTokens: observed.ledger.inputTokens - inputTokens,
          outputTokens: observed.ledger.outputTokens - rawOutputTokens,
        }
      : undefined;
  // Compaction runs on the main agent's model, so only other models are surely the subagents'.
  const rootModels = new Set([...(observed.rootModels ?? [])].map(withoutWindowSuffix));
  const subagentTokens =
    !hasSubagents || otherUsage === undefined
      ? undefined
      : observed.compacted !== true
        ? otherUsage.inputTokens + otherUsage.outputTokens
        : rootModels.size === 0
          ? undefined
          : byModel
              ?.filter(({ model }) => !rootModels.has(model))
              .reduce((sum, counts) => sum + counts.inputTokens + counts.outputTokens, 0);
  const commonUsage = {
    ...observedFields,
    ...(otherUsage === undefined
      ? {}
      : {
          otherUsage: {
            ...otherUsage,
            ...(subagentTokens === undefined ? {} : { subagentTokens }),
          },
        }),
    // One model without other usage says no more than `models` does.
    ...(byModel === undefined ||
    (byModel.length < 2 && otherUsage?.inputTokens === 0 && otherUsage.outputTokens === 0)
      ? {}
      : { usageByModel: byModel }),
    usageScope: "main_agent",
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(thinkingTokens !== undefined && rawOutputTokens !== undefined
      ? { reasoningTokens: Math.min(rawOutputTokens, thinkingTokens) }
      : {}),
    hasSubagents,
  } as const;
  if (
    terminalStatus === "completed" &&
    result?.subtype === "success" &&
    finiteNonNegativeInteger(finalUsage?.input_tokens) !== undefined &&
    finiteNonNegativeInteger(finalUsage?.output_tokens) !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    BILLED_USAGE_FIELDS.every(
      (field) =>
        finalUsage?.[field] == null || finiteNonNegativeInteger(finalUsage[field]) !== undefined,
    )
  ) {
    return {
      ...commonUsage,
      usageStatus: "complete",
      inputTokens,
      outputTokens: rawOutputTokens,
    };
  }
  return {
    ...commonUsage,
    usageStatus: "partial",
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(rawOutputTokens !== undefined ? { outputTokens: rawOutputTokens } : {}),
  };
}
