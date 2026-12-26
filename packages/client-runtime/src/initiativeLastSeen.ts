import {
  type InitiativeLastSeen,
  InitiativeTaskColumn,
} from "@t3tools/contracts/initiativeLastSeen";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import * as Schema from "effect/Schema";

export type InitiativeChange =
  | "needs-you"
  | "finished"
  | "in-review"
  | "started"
  | "approved"
  | "back-to-do"
  | "canceled"
  | "new";

export interface InitiativeChangesSummary {
  /** When the user last marked the initiative as seen. */
  readonly since: string;
  readonly tasks: Readonly<Record<InitiativeChange, ReadonlyArray<InitiativeTaskId>>>;
  /** How many tasks are gone from the list. */
  readonly removed: number;
}

const CHANGE_TO = {
  todo: "back-to-do",
  queued: "approved",
  working: "started",
  "needs-you": "needs-you",
  "in-review": "in-review",
  done: "finished",
  canceled: "canceled",
} satisfies Record<InitiativeTaskColumn, InitiativeChange>;

const isKnownColumn = Schema.is(InitiativeTaskColumn);

/** What changed since the user last looked, comparing only then with now. Null for nothing. */
export function initiativeChangesSince(
  lastSeen: InitiativeLastSeen | null,
  /** Every task on the list, null while its state is unknown: one left out counts as removed. */
  now: ReadonlyArray<{
    readonly id: InitiativeTaskId;
    readonly column: InitiativeTaskColumn | null;
  }>,
): InitiativeChangesSummary | null {
  if (lastSeen === null) return null;
  const columnsThen = new Map(lastSeen.tasks.map(({ id, column }) => [id, column]));
  const tasks: Record<InitiativeChange, Array<InitiativeTaskId>> = {
    "needs-you": [],
    finished: [],
    "in-review": [],
    started: [],
    approved: [],
    "back-to-do": [],
    canceled: [],
    new: [],
  };
  for (const { id, column } of now) {
    if (column === null) continue;
    const then = columnsThen.get(id);
    if (then === undefined) {
      tasks[column === "todo" || column === "queued" ? "new" : CHANGE_TO[column]].push(id);
    } else if (then !== column && isKnownColumn(then)) {
      tasks[CHANGE_TO[column]].push(id);
    }
  }
  const idsNow = new Set(now.map(({ id }) => id));
  const removed = [...columnsThen.keys()].filter((id) => !idsNow.has(id)).length;
  return removed === 0 && Object.values(tasks).every((ids) => ids.length === 0)
    ? null
    : { since: lastSeen.at, tasks, removed };
}
