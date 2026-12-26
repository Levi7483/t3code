import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";

import { type groupInitiativeWorkers, workerAskedAtMs } from "./initiativeOverview.ts";
import {
  initiativeTaskDrop,
  type InitiativeTaskRow,
  type InitiativeTaskRowStage,
  workerAsksHere,
} from "./initiativeTaskList.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";

export const INITIATIVE_BOARD_COLUMNS = [
  "todo",
  "working",
  "needs-you",
  "in-review",
  "done",
] as const;
export type InitiativeBoardColumn = (typeof INITIATIVE_BOARD_COLUMNS)[number];

type Rows = ReadonlyArray<InitiativeTaskRow>;
type WorkerGroups = ReturnType<typeof groupInitiativeWorkers>;
type Worker = WorkerGroups[number]["workers"][number];

/** Whether a thread works on the task. A deleted one is gone, and no list has it. */
const hasWorker = ({ worker }: InitiativeTaskRow["task"]) =>
  worker !== null && worker.gone !== "deleted";

const PLACES: Record<
  InitiativeTaskRowStage,
  InitiativeBoardColumn | "canceled" | "unknown" | "checking"
> = {
  todo: "todo",
  queued: "todo",
  working: "working",
  "needs-you": "needs-you",
  "in-review": "in-review",
  done: "done",
  canceled: "canceled",
  unknown: "unknown",
  loading: "checking",
};

/**
 * Where each task is on the board, in the saved order. During a drag, `held` has the tasks To do
 * showed at pick-up: they stay there in that order, and are left out of where they went meanwhile.
 */
export function initiativeBoard(rows: Rows, held: ReadonlyArray<InitiativeTaskId> = []) {
  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const heldIds = new Set(held);
  const rest = rows.filter(({ task }) => !heldIds.has(task.id));
  // Needs you lists workers, so a task that could not start has no entry there.
  const placeOf = ({ stage, task }: InitiativeTaskRow) =>
    !hasWorker(task) && task.plan?.problem !== undefined && stage === "needs-you"
      ? "todo"
      : PLACES[stage];
  const at = (place: ReturnType<typeof placeOf>) => rest.filter((row) => placeOf(row) === place);
  const columns: Record<InitiativeBoardColumn, Rows> = {
    todo: [...held.flatMap((id) => byId.get(id) ?? []), ...at("todo")],
    working: at("working"),
    "needs-you": at("needs-you"),
    "in-review": at("in-review"),
    done: at("done"),
  };
  return {
    columns,
    canceled: at("canceled"),
    unknown: at("unknown"),
    /** How many wait for their worker to load. */
    checking: at("checking").length,
  };
}

export type NeedsYouReason =
  | "approval"
  | "question"
  | "waits"
  | "failed"
  | "limited"
  | "unfinished";

/** Something that waits for the user: a task, a worker without an open one, or the coordinator. */
export interface NeedsYouEntry {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly row: InitiativeTaskRow | null;
  /** Null while the worker is being read again. */
  readonly reason: NeedsYouReason | null;
  readonly canAnswer: boolean;
  /** Since when it waits, as an ISO time. */
  readonly since: string;
}

const asksQuestion = ({ pendingRuntimeRequest: request }: OrchestrationV2ThreadShell) =>
  request?.kind === "user_input" && request.userOnly !== true;

function workerReason({ shell, reason, askingBelow }: Worker): NeedsYouReason {
  if (reason === "approval" || reason === "failed" || reason === "limited") return reason;
  if (reason !== "answer") return "unfinished";
  return [shell, ...askingBelow.map(({ source }) => source)].some(asksQuestion)
    ? "question"
    : "waits";
}

function coordinatorReason(asking: ReadonlyArray<EnvironmentThreadShell>): NeedsYouReason {
  if (asking.some((thread) => thread.hasPendingApprovals)) return "approval";
  return asking.some(({ source }) => asksQuestion(source)) ? "question" : "waits";
}

const isoTime = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** All that waits for the user, longest wait first. */
export function initiativeNeedsYou(input: {
  readonly rows: Rows;
  readonly workers: WorkerGroups;
  readonly coordinator: { readonly id: ThreadId; readonly title: string };
  /** The threads that ask on the coordinator's behalf. */
  readonly coordinatorAsking: ReadonlyArray<EnvironmentThreadShell>;
}): { readonly entries: ReadonlyArray<NeedsYouEntry>; readonly workersWithoutTask: number } {
  const { rows, workers: groups, coordinator, coordinatorAsking } = input;
  const listed = groups.flatMap(({ workers }) => workers);
  const byId = new Map(listed.map((worker) => [worker.shell.id, worker]));
  const linked = new Set(rows.flatMap(({ task }) => task.worker?.threadId ?? []));
  const shown = new Set<ThreadId>();
  const entries: Array<NeedsYouEntry> = [];
  for (const row of rows) {
    const { task, stage } = row;
    if (stage !== "needs-you" || task.worker === null || !hasWorker(task)) continue;
    const { threadId } = task.worker;
    const worker = byId.get(threadId);
    entries.push({
      key: `task:${task.id}`,
      threadId,
      title: task.title,
      row,
      reason: worker === undefined ? null : workerReason(worker),
      // Two tasks can have the same worker, and its requests are answered in one place.
      canAnswer: worker !== undefined && workerAsksHere(worker) && !shown.has(threadId),
      since: worker === undefined ? task.updatedAt : isoTime(workerAskedAtMs(worker)),
    });
    shown.add(threadId);
  }
  for (const worker of groups.find(({ group }) => group === "waiting")?.workers ?? []) {
    const { id, title } = worker.shell;
    if (shown.has(id)) continue;
    entries.push({
      key: `worker:${id}`,
      threadId: id,
      title: formatSubagentDisplayTitle(title),
      row: null,
      reason: workerReason(worker),
      canAnswer: workerAsksHere(worker),
      since: isoTime(workerAskedAtMs(worker)),
    });
  }
  if (coordinatorAsking.length > 0) {
    const askedAt = coordinatorAsking.map(({ source, updatedAt }) =>
      source.pendingRuntimeRequest === null
        ? Date.parse(updatedAt)
        : DateTime.toEpochMillis(source.pendingRuntimeRequest.createdAt),
    );
    entries.push({
      key: "coordinator",
      threadId: coordinator.id,
      title: coordinator.title,
      row: null,
      reason: coordinatorReason(coordinatorAsking),
      canAnswer: true,
      since: isoTime(Math.min(...askedAt)),
    });
  }
  return {
    entries: entries.sort((left, right) => Date.parse(left.since) - Date.parse(right.since)),
    workersWithoutTask: listed.filter(({ shell }) => !linked.has(shell.id)).length,
  };
}

/**
 * The entries of `previous` that are gone only because their worker is being read again, which a
 * reconnect does. A worker that is listed was read, so its entry is gone for good.
 */
export function unreadNeedsYou(input: {
  readonly previous: ReadonlyArray<NeedsYouEntry>;
  readonly entries: ReadonlyArray<NeedsYouEntry>;
  readonly workers: WorkerGroups;
}): ReadonlyArray<NeedsYouEntry> {
  const shown = new Set(input.entries.map(({ key }) => key));
  const read = new Set(
    input.workers.flatMap(({ workers }) => workers.map(({ shell }) => shell.id)),
  );
  return input.previous.filter(
    ({ key, threadId }) => key !== "coordinator" && !shown.has(key) && !read.has(threadId),
  );
}

/** Whether a drag does not keep the entry's task in To do. See `initiativeBoard`. */
export const isNotHeld =
  (held: ReadonlyArray<InitiativeTaskId> = []) =>
  ({ row }: NeedsYouEntry) =>
    row === null || !held.includes(row.task.id);

/** `next` with the objects of `previous` for the entries that are the same. */
export function keepNeedsYouEntries(
  previous: ReadonlyArray<NeedsYouEntry>,
  next: ReadonlyArray<NeedsYouEntry>,
): ReadonlyArray<NeedsYouEntry> {
  const byKey = new Map(previous.map((entry) => [entry.key, entry]));
  return next.map((entry) => {
    const last = byKey.get(entry.key);
    return last !== undefined && Equal.equals(last, entry) ? last : entry;
  });
}

/**
 * Where to save a To do task dropped on another, or null when that changes nothing, or when the two
 * tasks it was dropped between are no longer next to each other.
 */
export function initiativeBoardDrop(input: {
  /** All tasks. */
  readonly order: ReadonlyArray<InitiativeTaskId>;
  /** The tasks in To do now. */
  readonly todoIds: ReadonlyArray<InitiativeTaskId>;
  /** The order on screen, which can be older than `todoIds`. */
  readonly shownIds: ReadonlyArray<InitiativeTaskId>;
  readonly id: InitiativeTaskId;
  readonly overId: InitiativeTaskId;
}): { readonly after: InitiativeTaskId | null } | null {
  const { order, todoIds, shownIds, id, overId } = input;
  const drop = initiativeTaskDrop({ shownIds, openIds: todoIds, id, overId });
  if (drop === null) return null;
  // The task below the drop. Those that came to To do or left it meanwhile don't count.
  const below = (ids: typeof order, others: typeof order) => {
    const both = ids.filter((other) => other !== id && others.includes(other));
    return both[drop.after === null ? 0 : both.indexOf(drop.after) + 1];
  };
  if (below(shownIds, todoIds) !== below(todoIds, shownIds)) return null;
  if (drop.after !== null) return drop;
  // The top of To do can be far down the whole list, among the tasks of other columns.
  const others = order.filter((other) => other !== id);
  const first = others.findIndex((other) => todoIds.includes(other));
  return { after: others[first - 1] ?? null };
}

/**
 * `next` with the objects of `previous` for the rows that are the same. A task whose worker is being
 * read again keeps its last known place, so that a reconnect does not empty the board.
 */
export function keepBoardRows(previous: Rows, next: Rows): Rows {
  const byId = new Map(previous.map((row) => [row.task.id, row]));
  return next.map((row) => {
    const last = byId.get(row.task.id);
    if (last === undefined) return row;
    const isReadAgain =
      row.stage === "loading" &&
      last.stage !== "unknown" &&
      last.task.worker?.threadId === row.task.worker?.threadId &&
      Equal.equals(last.task.resolution, row.task.resolution);
    const { stage, finished, doneBy, workerTitle } = last;
    const kept = isReadAgain ? { ...row, stage, finished, doneBy, workerTitle } : row;
    return Equal.equals(last, kept) ? last : kept;
  });
}
