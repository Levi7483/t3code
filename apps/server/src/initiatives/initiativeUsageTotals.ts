import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativeUsage,
  InitiativeUsageAmount,
  InitiativeUsageThread,
  InitiativeWorkKind,
  InitiativeWorkPhase,
} from "@t3tools/contracts/initiativeUsage";
import type { DelegatedTaskRole } from "@t3tools/contracts/orchestrationV2";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";

import { initiativeTime, type TurnTiming } from "./initiativeTime.ts";
import { usageGapCollector } from "./initiativeUsageGaps.ts";
import { lookupRate, priceUsageWithCacheSavings, type RateTable } from "../usage/usagePricing.ts";

/** How many threads are sent one by one. The rest are added up, so a large initiative stays small. */
const MAX_THREADS = 100;

const HOUR_MS = 3_600_000;

const SPEEDS: ReadonlyArray<UsageSpeed> = ["standard", "fast", "ultrafast"];

export interface UsageThread {
  readonly id: ThreadId;
  readonly parentId: ThreadId | null;
  readonly relation: "subagent" | "side-chat" | null;
  /** Started inside the provider, not by T3 Code. */
  readonly native: boolean;
  readonly role: DelegatedTaskRole | null;
  readonly title: string;
  readonly deleted: boolean;
}

export interface UsageTurn {
  readonly timing?: TurnTiming;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly ended: boolean;
  /** The turn's own use. Null when the provider reported nothing. */
  readonly usage: TurnTokenUsage | null;
  readonly model: string | null;
  readonly requestedModel: string | null;
  readonly providerInstanceId: string | null;
  /** Null when unknown: the turn is from before it was saved, and its run is gone. */
  readonly speed: UsageSpeed | null;
  /** The input of the turn's last request, which tells the price tier of a long prompt. */
  readonly lastPromptTokens: number | null;
  readonly cacheTtlMs: number | null;
  /** Its provider reports the helpers it runs inside a turn with that turn. */
  readonly reportsHelpers: boolean;
}

export interface UsageTask {
  readonly id: InitiativeUsageThread["tasks"][number]["id"];
  readonly title: string;
  readonly workerThreadId: ThreadId;
}

export interface UsageTotalsInput {
  readonly time: boolean;
  readonly incomplete: boolean;
  readonly coordinatorId: ThreadId;
  readonly threads: ReadonlyArray<UsageThread>;
  readonly turns: ReadonlyArray<UsageTurn>;
  /** Absent for clients that cannot decode the separate unattributed kind. */
  readonly roles: ReadonlyMap<RunId, DelegatedTaskRole> | undefined;
  readonly marks: ReadonlyMap<RunId, ReadonlySet<InitiativeWorkKind>>;
  /** Used only for a turn that would be unattributed. */
  readonly inferred: ReadonlyMap<RunId, InitiativeWorkPhase>;
  readonly tasks: ReadonlyArray<UsageTask>;
  readonly rates: {
    readonly table: RateTable;
    readonly overrides: RateTable;
    readonly fetchedAt: string | null;
  };
}

type Amount = { -readonly [Key in keyof InitiativeUsageAmount]: InitiativeUsageAmount[Key] };

const none = (): Amount => ({
  newInputTokens: 0,
  cachedInputTokens: 0,
  unsplitInputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  unpricedTokens: 0,
});

const add = (to: Amount, amount: InitiativeUsageAmount) => {
  to.newInputTokens += amount.newInputTokens;
  to.cachedInputTokens += amount.cachedInputTokens;
  to.unsplitInputTokens += amount.unsplitInputTokens;
  to.outputTokens += amount.outputTokens;
  to.costUsd += amount.costUsd;
  to.unpricedTokens += amount.unpricedTokens;
};

const totalTokens = (amount: InitiativeUsageAmount) =>
  amount.newInputTokens +
  amount.cachedInputTokens +
  amount.unsplitInputTokens +
  amount.outputTokens;

const addTo = <Key>(totals: Map<Key, Amount>, key: Key, amount: InitiativeUsageAmount) => {
  const total = totals.get(key) ?? none();
  totals.set(key, total);
  add(total, amount);
};

/** The phase that follows from what a thread is for. A builder also plans and fixes, so it has none. */
export const ROLE_PHASES: Partial<Record<DelegatedTaskRole, InitiativeWorkPhase>> = {
  review: "review",
  research: "research",
  test: "testing",
  design: "other",
};

const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;

interface Counts {
  readonly inputTokens: number;
  /** Undefined when the provider did not say. */
  readonly cachedInputTokens: number | undefined;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
}

/** Adds up what each turn used itself. Every turn lands in one kind, one model and one thread row. */
export function initiativeUsageTotals({
  time,
  incomplete,
  coordinatorId,
  threads: allThreads,
  turns,
  marks,
  roles,
  inferred,
  tasks,
  rates,
}: UsageTotalsInput): InitiativeUsage {
  const threads = new Map(allThreads.map((thread) => [thread.id, thread]));

  /** From a thread up to the coordinator, or null for one that isn't part of the initiative. */
  const pathOf = (id: ThreadId): ReadonlyArray<UsageThread> | null => {
    const path: UsageThread[] = [];
    let thread = threads.get(id);
    while (thread !== undefined && !path.includes(thread)) {
      path.push(thread);
      if (thread.id === coordinatorId) return path;
      if (thread.relation === null || thread.parentId === null) return null;
      thread = threads.get(thread.parentId);
    }
    return null;
  };

  const kindOfPath = (path: ReadonlyArray<UsageThread>): InitiativeWorkKind => {
    const thread = path.find(({ native }) => !native);
    if (thread === undefined) return "unattributed";
    if (thread.id === coordinatorId) return "coordination";
    if (thread.relation === "side-chat") return "other";
    return (thread.role && ROLE_PHASES[thread.role]) ?? "unattributed";
  };

  const kindOfTurn = (turn: UsageTurn, path: ReadonlyArray<UsageThread>): InitiativeWorkKind => {
    if (turn.runId !== null) {
      const marked = marks.get(turn.runId);
      if (marked && marked.size > 1) return "mixed";
      const [phase] = marked ?? [];
      if (phase !== undefined) return phase;
      const assignment = roles?.get(turn.runId);
      if (assignment === "implementation") return "implementation";
      if (assignment !== undefined) return ROLE_PHASES[assignment] ?? "unattributed";
    }
    const kind = kindOfPath(path);
    return kind === "unattributed" && !roles ? "mixed" : kind;
  };

  // Some agents report the model with its effort level, as in `gemini-4-neon-high`.
  const modelNames = new Map<string, string>();
  const modelName = (model: string) => {
    const known = modelNames.get(model);
    if (known !== undefined) return known;
    const base = model.replace(EFFORT_SUFFIX, "");
    const isPriced = rates.overrides.has(model) || lookupRate(rates.table, model) !== null;
    const name = !isPriced && lookupRate(rates.table, base) !== null ? base : model;
    modelNames.set(model, name);
    return name;
  };

  const amountOf = (turn: UsageTurn, model: string | null, counts: Counts): Amount => {
    const { inputTokens, outputTokens } = counts;
    const cached = Math.min(counts.cachedInputTokens ?? 0, inputTokens);
    const isSplit = counts.cachedInputTokens !== undefined || inputTokens === 0;
    const newInput = isSplit ? inputTokens - cached : 0;
    const cacheWrites = isSplit ? Math.min(counts.cacheCreationTokens, newInput) : 0;
    const costAt = (speed: UsageSpeed) => {
      const { costUsd, costSource } = priceUsageWithCacheSavings(
        rates.table,
        {
          model: model ?? "",
          totals: {
            uncachedInputTokens: newInput - cacheWrites,
            cachedInputTokens: isSplit ? cached : 0,
            cacheCreationTokens: cacheWrites,
            outputTokens,
            reasoningTokens: 0,
          },
          cacheCreation1hTokens: (turn.cacheTtlMs ?? 0) >= HOUR_MS ? cacheWrites : 0,
          speed,
          // A turn sums many requests, and a long prompt costs more per request, not per turn.
          modelCalls:
            turn.lastPromptTokens === null || turn.lastPromptTokens === 0
              ? Infinity
              : Math.max(1, inputTokens / turn.lastPromptTokens),
          reportedCostUsd: null,
        },
        rates.overrides,
      );
      return costSource === "unpriced" ? null : costUsd;
    };
    // A turn of unknown speed has a price only if every speed costs the same.
    const [costUsd = null, ...otherCosts] = (turn.speed === null ? SPEEDS : [turn.speed]).map(
      costAt,
    );
    const isPriced = costUsd !== null && otherCosts.every((cost) => cost === costUsd);
    const unsplit = isSplit ? 0 : inputTokens;
    return {
      newInputTokens: newInput,
      cachedInputTokens: isSplit ? cached : 0,
      unsplitInputTokens: unsplit,
      outputTokens,
      costUsd: isPriced ? costUsd : 0,
      unpricedTokens: isPriced ? unsplit : inputTokens + outputTokens,
    };
  };

  const total = none();
  const kinds = new Map<InitiativeWorkKind, Amount>();
  const inferredKinds = new Map<InitiativeWorkKind, Amount>();
  const models = new Map<string | null, Amount>();
  const rows = new Map<ThreadId, { readonly total: Amount; helperTokens: number }>();
  const notCounted = { runningTurns: 0, silentTurns: 0, partialTurns: 0, unclearHelperTurns: 0 };

  const gaps = usageGapCollector();
  const timings = new Map<Amount, TurnTiming[]>();
  if (time) timings.set(total, []);
  const paths = new Map<ThreadId, ReturnType<typeof pathOf>>();
  for (const turn of turns) {
    let path = paths.get(turn.threadId);
    if (path === undefined) {
      path = pathOf(turn.threadId);
      paths.set(turn.threadId, path);
    }
    if (path === null) continue;
    const { usage } = turn;
    const recordedKind = kindOfTurn(turn, path);
    const inferredKind =
      recordedKind === "unattributed" && turn.runId !== null ? inferred.get(turn.runId) : undefined;
    const kind = inferredKind ?? recordedKind;
    // The coordinator's own row, or that of the worker it started directly.
    const worker = path.at(-2);
    const top = worker?.relation === "subagent" && !worker.native ? worker.id : coordinatorId;
    const row = rows.get(top) ?? { total: none(), helperTokens: 0 };
    rows.set(top, row);
    if (turn.timing) {
      if (usage?.localCommand === true) continue;
      const names = usage?.usageByModel?.map(({ model }) => model) ?? usage?.models ?? [];
      const model = names.length > 1 ? null : (names[0] ?? turn.model);
      const key = model === null ? null : modelName(model);
      const kindAmount = kinds.get(kind) ?? none();
      kinds.set(kind, kindAmount);
      const modelAmount = models.get(key) ?? none();
      models.set(key, modelAmount);
      const amounts = [total, kindAmount, modelAmount, row.total];
      if (inferredKind !== undefined) {
        const inferredAmount = inferredKinds.get(kind) ?? none();
        inferredKinds.set(kind, inferredAmount);
        amounts.push(inferredAmount);
      }
      for (const amount of amounts) {
        const entries = timings.get(amount) ?? [];
        entries.push(turn.timing);
        timings.set(amount, entries);
      }
      continue;
    }
    if (!turn.ended) {
      notCounted.runningTurns += 1;
      continue;
    }
    // Its counters describe a local command's output, not model work.
    if (usage?.localCommand === true) continue;
    const named = usage?.usageByModel?.map(({ model }) => model) ?? usage?.models ?? [];
    const turnModels = named.length > 0 ? named : [turn.model ?? turn.requestedModel];
    const addGap = (
      gap: Parameters<typeof gaps.add>[3],
      ofModels: ReadonlyArray<string | null> = turnModels,
    ) => {
      const { providerInstanceId } = turn;
      for (const model of ofModels) {
        const source = { providerInstanceId, model: model === null ? null : modelName(model) };
        gaps.add(turn, top, source, gap);
      }
    };
    if (usage === null || usage.usageStatus === "unavailable") {
      notCounted.silentTurns += 1;
      addGap("silentTurns");
      if (kind === "unattributed") addGap("unattributedTurns");
      continue;
    }
    const { otherUsage } = usage;
    if (
      usage.usageStatus === "partial" ||
      (turn.reportsHelpers && usage.hasSubagents && otherUsage === undefined)
    ) {
      notCounted.partialTurns += 1;
      addGap("partialTurns");
      if (kind === "unattributed") addGap("unattributedTurns");
    }

    const count = (
      model: string | null,
      counts: Counts,
      gapModels: typeof turnModels = [model],
    ) => {
      if (counts.inputTokens + counts.outputTokens === 0) return;
      const name = model === null ? null : modelName(model);
      const amount = amountOf(turn, name, counts);
      if (amount.unpricedTokens > 0 && rates.table.size > 0) addGap("unpricedTurns", gapModels);
      if (kind === "unattributed") addGap("unattributedTurns");
      add(total, amount);
      addTo(kinds, kind, amount);
      if (inferredKind !== undefined) addTo(inferredKinds, kind, amount);
      addTo(models, name, amount);
      add(row.total, amount);
    };

    const { inputTokens = 0, outputTokens = 0, models: reportedModels = [] } = usage;
    const otherTokens =
      otherUsage === undefined ? 0 : otherUsage.inputTokens + otherUsage.outputTokens;
    if (turn.threadId !== top) {
      row.helperTokens += inputTokens + outputTokens + otherTokens;
    } else if (usage.hasSubagents) {
      const known = otherUsage?.subagentTokens ?? 0;
      row.helperTokens += known;
      if (known < otherTokens) {
        notCounted.unclearHelperTurns += 1;
        addGap("unclearHelperTurns");
      }
    }
    if (usage.usageByModel !== undefined) {
      for (const { model, ...counts } of usage.usageByModel) count(model, counts);
      continue;
    }
    count(
      reportedModels.length > 1 ? null : (reportedModels[0] ?? turn.model),
      {
        inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheCreationTokens: usage.cacheCreationTokens ?? 0,
        outputTokens,
      },
      turnModels,
    );
    if (otherUsage !== undefined) {
      count(null, { ...otherUsage, cachedInputTokens: undefined, cacheCreationTokens: 0 });
    }
  }

  for (const [amount, entries] of timings) amount.time = initiativeTime(entries);
  const size = (amount: InitiativeUsageAmount) =>
    amount.time ? amount.time.agentMs : totalTokens(amount);
  const bySize = <Entry extends { readonly total: InitiativeUsageAmount }>(entries: Entry[]) =>
    entries.toSorted((a, b) => size(b.total) - size(a.total));
  const tasksOf = Map.groupBy(tasks, ({ workerThreadId }) => workerThreadId);
  const threadRows = bySize(
    [...rows].flatMap(([threadId, row]): InitiativeUsageThread[] => {
      const thread = threads.get(threadId);
      return thread === undefined || (!row.total.time && totalTokens(row.total) === 0)
        ? []
        : [
            {
              threadId,
              title: thread.title,
              role: threadId === coordinatorId ? "coordinator" : "worker",
              deleted: thread.deleted,
              tasks: (tasksOf.get(threadId) ?? []).map(({ id, title }) => ({ id, title })),
              ...row,
            },
          ];
    }),
  );
  const others = none();
  const remainder = threadRows.slice(MAX_THREADS);
  if (time) others.time = initiativeTime(remainder.flatMap((row) => timings.get(row.total) ?? []));
  else for (const row of remainder) add(others, row.total);

  return {
    ...(roles ? { splitUnattributed: true } : {}),
    supportsTime: true,
    total,
    kinds: bySize(
      [...kinds].map(([kind, amount]) => {
        const part = inferredKinds.get(kind);
        return { kind, total: amount, ...(part ? { inferred: part } : {}) };
      }),
    ),
    models: bySize([...models].map(([model, amount]) => ({ model, total: amount }))),
    threads: threadRows.slice(0, MAX_THREADS),
    otherThreads: { count: Math.max(0, threadRows.length - MAX_THREADS), total: others },
    notCounted,
    ...(incomplete && roles && !time ? { incomplete: gaps.result(threads, MAX_THREADS) } : {}),
    pricesFrom: rates.table.size === 0 ? null : rates.fetchedAt,
  };
}
