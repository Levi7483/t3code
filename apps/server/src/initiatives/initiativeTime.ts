import type { InitiativeTime } from "@t3tools/contracts/initiativeUsage";

interface Interval {
  readonly start: number;
  readonly end: number;
}

export interface TurnTiming {
  readonly turn: Interval | null;
  /** Null if the queue history is unavailable. Only the first attempt owns the queue. */
  readonly queue: Interval | null;
  readonly waits: readonly Interval[] | null;
}

function union(intervals: readonly Interval[]) {
  let through = 0;
  let ms = 0;
  for (const { start, end } of intervals.toSorted((a, b) => a.start - b.start)) {
    ms += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  return ms;
}

const valid = ({ start, end }: Interval) =>
  Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start;

export function initiativeTime(turns: readonly TurnTiming[]): InitiativeTime {
  const spans: Interval[] = [];
  let agentMs = 0;
  let activeMs = 0;
  let waitingMs = 0;
  let unknownTurns = 0;
  for (const { turn, queue, waits } of turns) {
    if (!turn || !valid(turn)) {
      unknownTurns++;
      continue;
    }
    spans.push(turn);
    agentMs += turn.end - turn.start;
    const splitKnown = waits !== null && waits.every(valid);
    if (splitKnown) {
      const blocked = union(
        waits
          .map(({ start, end }) => ({
            start: Math.max(start, turn.start),
            end: Math.min(end, turn.end),
          }))
          .filter(({ start, end }) => end > start),
      );
      waitingMs += blocked;
      activeMs += turn.end - turn.start - blocked;
    }
    if (queue && valid(queue) && queue.end <= turn.start) {
      spans.push(queue);
      agentMs += queue.end - queue.start;
      waitingMs += queue.end - queue.start;
      if (!splitKnown) unknownTurns++;
    } else {
      unknownTurns++;
    }
  }
  return { agentMs, activeMs, waitingMs, elapsedMs: union(spans), unknownTurns };
}
