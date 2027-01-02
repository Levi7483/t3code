import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativeUsageGaps,
  InitiativeUsageIncomplete,
  InitiativeUsageSource,
} from "@t3tools/contracts/initiativeUsage";

/** How many helpers of one worker are sent one by one. */
const MAX_HELPERS = 20;

type Gap = Exclude<keyof InitiativeUsageGaps, "turns">;
type Group = { readonly [Key in keyof InitiativeUsageGaps]: Set<object> };
interface ThreadGroup {
  readonly found: Group;
  readonly sources: Map<string, InitiativeUsageSource>;
}

const group = (): Group => ({
  turns: new Set(),
  silentTurns: new Set(),
  partialTurns: new Set(),
  unclearHelperTurns: new Set(),
  unpricedTurns: new Set(),
  unattributedTurns: new Set(),
});
const threadGroup = (): ThreadGroup => ({ found: group(), sources: new Map() });

const counts = (found: Group): InitiativeUsageGaps => ({
  turns: found.turns.size,
  silentTurns: found.silentTurns.size,
  partialTurns: found.partialTurns.size,
  unclearHelperTurns: found.unclearHelperTurns.size,
  unpricedTurns: found.unpricedTurns.size,
  unattributedTurns: found.unattributedTurns.size,
});

const getOrAdd = <Key, Value>(map: Map<Key, Value>, key: Key, make: () => Value): Value => {
  const value = map.get(key) ?? make();
  map.set(key, value);
  return value;
};

const uncounted = ({ silentTurns, partialTurns }: InitiativeUsageGaps) =>
  silentTurns + partialTurns;

/** Missing tokens come first. Many more turns only lack a kind of work, and would bury them. */
const byGaps = <Entry extends { readonly gaps: InitiativeUsageGaps }>(entries: Entry[]) =>
  entries.toSorted((a, b) => uncounted(b.gaps) - uncounted(a.gaps) || b.gaps.turns - a.gaps.turns);

/** Groups turns that lack something. Sets keep a turn with several gaps from counting twice. */
export function usageGapCollector() {
  const total = group();
  const sources = new Map<
    string,
    { readonly source: InitiativeUsageSource; readonly found: Group }
  >();
  const workers = new Map<
    ThreadId,
    ThreadGroup & { readonly helpers: Map<ThreadId, ThreadGroup> }
  >();

  return {
    add: (
      turn: { readonly threadId: ThreadId },
      workerId: ThreadId,
      source: InitiativeUsageSource,
      gap: Gap,
    ) => {
      const key = JSON.stringify([source.providerInstanceId, source.model]);
      const worker = getOrAdd(workers, workerId, () => ({ ...threadGroup(), helpers: new Map() }));
      const threads: ThreadGroup[] = [worker];
      if (turn.threadId !== workerId) {
        threads.push(getOrAdd(worker.helpers, turn.threadId, threadGroup));
      }
      for (const thread of threads) thread.sources.set(key, source);
      const ofSource = getOrAdd(sources, key, () => ({ source, found: group() }));
      for (const found of [total, ofSource.found, ...threads.map((thread) => thread.found)]) {
        found.turns.add(turn);
        found[gap].add(turn);
      }
    },
    result: (
      threads: ReadonlyMap<ThreadId, { readonly title: string; readonly deleted: boolean }>,
      maxThreads: number,
    ): InitiativeUsageIncomplete => {
      const toThread = ([threadId, thread]: readonly [ThreadId, ThreadGroup]) => ({
        threadId,
        title: threads.get(threadId)?.title ?? "",
        deleted: threads.get(threadId)?.deleted ?? true,
        sources: [...thread.sources.values()],
        gaps: counts(thread.found),
      });
      const rows = byGaps(
        [...workers].map(([threadId, worker]) => ({
          ...toThread([threadId, worker]),
          helpers: byGaps([...worker.helpers].map(toThread)).slice(0, MAX_HELPERS),
          otherHelpers: Math.max(0, worker.helpers.size - MAX_HELPERS),
        })),
      );
      return {
        total: counts(total),
        sources: byGaps(
          [...sources.values()].map(({ source, found }) => ({ ...source, gaps: counts(found) })),
        ),
        threads: rows.slice(0, maxThreads),
        otherThreads: Math.max(0, rows.length - maxThreads),
      };
    },
  };
}
