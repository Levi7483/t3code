import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTaskId,
  type InitiativeTaskIssue,
  isSameInitiativeIssue,
} from "@t3tools/contracts/initiativeTask";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";

import {
  type groupInitiativeWorkers,
  replacesFailedWorker,
  workerAskedAtMs,
} from "./initiativeOverview.ts";
import { awaitsApproval } from "./initiativePlan.ts";
import {
  applyInitiativeTaskMoves,
  type FailedSetup,
  failedSetupOf,
  type InitiativeQueueDrop,
  initiativeTaskDrop,
  type InitiativeTaskMove,
  type InitiativeTaskRow,
  type InitiativeTaskRowStage,
  workerAsksHere,
} from "./initiativeTaskList.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";

export const INITIATIVE_BOARD_COLUMNS = [
  "todo",
  "queued",
  "blocked",
  "working",
  "needs-you",
  "in-review",
  "done",
] as const;
export type InitiativeBoardColumn = (typeof INITIATIVE_BOARD_COLUMNS)[number];

/** Only where the user approves tasks does any wait in a queue. Blocked shows only with a task. */
export const initiativeBoardColumns = (
  hasPlan: boolean,
  hasBlocked = false,
): ReadonlyArray<InitiativeBoardColumn> =>
  INITIATIVE_BOARD_COLUMNS.filter((column) =>
    column === "queued" ? hasPlan : column === "blocked" ? hasPlan && hasBlocked : true,
  );

type Rows = ReadonlyArray<InitiativeTaskRow>;

/** What the columns with an order of their own showed when a card was picked up. */
export interface HeldTasks {
  readonly todo: ReadonlyArray<InitiativeTaskId>;
  readonly queued: ReadonlyArray<InitiativeTaskId>;
  readonly blocked: ReadonlyArray<InitiativeTaskId>;
}

const NOTHING_HELD: HeldTasks = { todo: [], queued: [], blocked: [] };
type WorkerGroups = ReturnType<typeof groupInitiativeWorkers>;
type Worker = WorkerGroups[number]["workers"][number];

/** Whether a thread works on the task. A deleted one is gone, and no list has it. */
export const hasWorker = ({ worker }: InitiativeTaskRow["task"]) =>
  worker !== null && worker.gone !== "deleted";

const PLACES: Record<
  InitiativeTaskRowStage,
  InitiativeBoardColumn | "canceled" | "unknown" | "checking"
> = {
  todo: "todo",
  queued: "queued",
  blocked: "blocked",
  working: "working",
  "needs-you": "needs-you",
  "in-review": "in-review",
  done: "done",
  canceled: "canceled",
  unknown: "unknown",
  loading: "checking",
};

/** Work that stopped with nothing for a reviewer or a check to do. No column is for it. */
const isIdle = ({ stage, review }: InitiativeTaskRow) =>
  stage === "in-review" && review !== "awaiting";

/**
 * Where a task is on the board, for what changed since the user last looked. Null for no column.
 * A blocked one is where apps without that column have it, as they share what is saved of this.
 */
export const boardColumnOf = (
  row: InitiativeTaskRow,
): Exclude<InitiativeBoardColumn, "blocked"> | "canceled" | null => {
  const place = PLACES[row.stage];
  if (place === "blocked") return row.task.plan?.queued === true ? "queued" : "todo";
  return isIdle(row) || place === "unknown" || place === "checking" ? null : place;
};

/** Latest first. Those without a time come last, in the saved order. */
const byCompletion = (rows: Rows): Rows => {
  const timeOf = ({ completedAt }: InitiativeTaskRow) =>
    completedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(completedAt);
  return [...rows].sort((left, right) => {
    const [first, second] = [timeOf(left), timeOf(right)];
    return first === second ? 0 : second > first ? 1 : -1;
  });
};

/** Without the copies of a task that is queued or listed before: those that name the same issue. */
const withoutCopies = (todo: Rows, queued: Rows): Rows => {
  const seen = new Map<string, Array<InitiativeTaskIssue>>();
  /** Whether it is the first task with this issue. Looks only at those with the same key or id. */
  const isFirst = ({ task: { issue } }: InitiativeTaskRow) => {
    if (issue === null) return true;
    const { key, externalId } = issue;
    const names = [`key:${key.toLowerCase()}`, ...(externalId ? [`id:${externalId}`] : [])];
    const alike = names.flatMap((name) => seen.get(name) ?? []);
    if (alike.some((other) => isSameInitiativeIssue(other, issue))) return false;
    for (const name of names) seen.set(name, [...(seen.get(name) ?? []), issue]);
    return true;
  };
  for (const row of queued) isFirst(row);
  return todo.filter(isFirst);
};

/**
 * Where each task is on the board, in the saved order, except that Done has the latest first. During a drag, the tasks in `held` stay in
 * their column in that order, and are left out of where they went meanwhile.
 */
export function initiativeBoard(
  rows: Rows,
  {
    held = NOTHING_HELD,
    approving = [],
  }: {
    readonly held?: HeldTasks | undefined;
    /** The tasks dropped on Queued whose approval the list does not show yet. */
    readonly approving?: ReadonlyArray<InitiativeTaskId>;
  } = {},
) {
  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const heldIds = new Set([...held.todo, ...held.queued, ...held.blocked]);
  const approvingIds = new Set(approving);
  const rest = rows.filter(({ task }) => !heldIds.has(task.id));
  const placeOf = ({ stage, task }: InitiativeTaskRow) =>
    (stage === "todo" || stage === "blocked") && approvingIds.has(task.id)
      ? "queued"
      : PLACES[stage];
  const inPlace = (from: Rows, place: ReturnType<typeof placeOf>) =>
    from.filter((row) => placeOf(row) === place);
  const at = (place: ReturnType<typeof placeOf>) => inPlace(rest, place);
  // Among all rows, so that holding a card does not bring out its copies.
  const todo = new Set(
    withoutCopies(inPlace(rows, "todo"), [...inPlace(rows, "queued"), ...inPlace(rows, "blocked")]),
  );
  const inReview = at("in-review");
  const columns: Record<InitiativeBoardColumn, Rows> = {
    todo: [
      ...held.todo.flatMap((id) => byId.get(id) ?? []),
      ...rest.filter((row) => todo.has(row)),
    ],
    queued: [...held.queued.flatMap((id) => byId.get(id) ?? []), ...at("queued")],
    blocked: [...held.blocked.flatMap((id) => byId.get(id) ?? []), ...at("blocked")],
    working: at("working"),
    "needs-you": at("needs-you"),
    "in-review": inReview.filter((row) => !isIdle(row)),
    done: byCompletion(at("done")),
  };
  return {
    columns,
    canceled: at("canceled"),
    /** Stopped work that waits for no review or check, so it is in no column. */
    idle: inReview.filter(isIdle),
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
  | "unfinished"
  /** Its worker could not be started. */
  | "not-started"
  /** Tasks wait for approval. */
  | "plan"
  /** An autonomous run ended, and its interview can be done. */
  | "interview";

/**
 * Something that waits for the user: a task, a worker without an open one, the coordinator, the
 * plan, or the interview of an autonomous run.
 */
export interface NeedsYouEntry {
  readonly key: string;
  /** Null for what no thread asks: a task that could not start, the plan and the interview. */
  readonly threadId: ThreadId | null;
  readonly title: string;
  readonly row: InitiativeTaskRow | null;
  /** Null while the worker is being read again. */
  readonly reason: NeedsYouReason | null;
  readonly canAnswer: boolean;
  /** As in `InitiativeTaskRow`, also for a worker without a task. */
  readonly failedSetup: FailedSetup | null;
  /**
   * Since when it waits, as an ISO time. Without a thread that isn't known, and this is when its
   * task last changed.
   */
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
  /** Since when an interview is ready, as an ISO time. Null without one. */
  readonly interviewSince: string | null;
}): { readonly entries: ReadonlyArray<NeedsYouEntry>; readonly workersWithoutTask: number } {
  const { rows, workers: groups, coordinator, coordinatorAsking } = input;
  const listed = groups.flatMap(({ workers }) => workers);
  const byId = new Map(listed.map((worker) => [worker.shell.id, worker]));
  const linked = new Set(rows.flatMap(({ task }) => task.worker?.threadId ?? []));
  const shown = new Set<ThreadId>();
  const entries: Array<NeedsYouEntry> = [];
  for (const row of rows) {
    const { task, stage } = row;
    if (stage !== "needs-you") continue;
    if (task.worker === null || !hasWorker(task)) {
      entries.push({
        // Not `task:`, so a request of its next worker is another entry.
        key: `start:${task.id}`,
        threadId: null,
        title: task.title,
        row,
        reason: "not-started",
        canAnswer: false,
        failedSetup: null,
        since: task.updatedAt,
      });
      continue;
    }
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
      failedSetup: row.failedSetup,
      since: worker === undefined ? task.updatedAt : isoTime(workerAskedAtMs(worker)),
    });
    shown.add(threadId);
  }
  const finished = new Set(
    rows.flatMap((row) => (row.finished ? (row.task.worker?.threadId ?? []) : [])),
  );
  /** A failure asks for nothing once the work is finished, by this worker or its replacement. */
  const isObsolete = (worker: Worker) =>
    (worker.reason === "failed" || worker.reason === "limited") &&
    (finished.has(worker.shell.id) ||
      (!linked.has(worker.shell.id) && listed.some((next) => replacesFailedWorker(worker, next))));
  for (const worker of groups.find(({ group }) => group === "waiting")?.workers ?? []) {
    const { id, title } = worker.shell;
    if (shown.has(id) || isObsolete(worker)) continue;
    entries.push({
      key: `worker:${id}`,
      threadId: id,
      title: formatSubagentDisplayTitle(title),
      row: null,
      reason: workerReason(worker),
      canAnswer: workerAsksHere(worker),
      failedSetup: failedSetupOf(worker.shell),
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
      failedSetup: null,
      since: isoTime(Math.min(...askedAt)),
    });
  }
  const proposedAt = rows.flatMap(({ task }) =>
    awaitsApproval(task) ? [Date.parse(task.updatedAt)] : [],
  );
  if (proposedAt.length > 0) {
    entries.push({
      key: "plan",
      threadId: null,
      title: "",
      row: null,
      reason: "plan",
      canAnswer: false,
      failedSetup: null,
      since: isoTime(Math.min(...proposedAt)),
    });
  }
  if (input.interviewSince !== null) {
    entries.push({
      key: "interview",
      threadId: null,
      title: "",
      row: null,
      reason: "interview",
      canAnswer: false,
      failedSetup: null,
      since: input.interviewSince,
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
    ({ key, threadId }) =>
      threadId !== null && key !== "coordinator" && !shown.has(key) && !read.has(threadId),
  );
}

/** Whether a drag does not keep the entry's task in its old column. See `initiativeBoard`. */
export const isNotHeld =
  ({ todo, queued, blocked }: HeldTasks = NOTHING_HELD) =>
  ({ row }: NeedsYouEntry) =>
    row === null || ![todo, queued, blocked].some((ids) => ids.includes(row.task.id));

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

/** What comes before the first of `columnIds` in the whole order. Null for nothing. */
function beforeColumn(
  order: ReadonlyArray<InitiativeTaskId>,
  columnIds: ReadonlyArray<InitiativeTaskId>,
  id: InitiativeTaskId,
): InitiativeTaskId | null {
  // The top of a column can be far down the whole list, among the tasks of other columns.
  const others = order.filter((other) => other !== id);
  const first = others.findIndex((other) => columnIds.includes(other));
  return others[first - 1] ?? null;
}

/** Where to save a task dropped on another of its column, or null as in `initiativeTaskDrop`. */
export function initiativeBoardDrop(input: {
  /** All tasks. */
  readonly order: ReadonlyArray<InitiativeTaskId>;
  /** The tasks in the column now. */
  readonly columnIds: ReadonlyArray<InitiativeTaskId>;
  /** The order on screen, which can be older than `columnIds`. */
  readonly shownIds: ReadonlyArray<InitiativeTaskId>;
  readonly id: InitiativeTaskId;
  readonly overId: InitiativeTaskId;
}): { readonly after: InitiativeTaskId | null } | null {
  const { order, columnIds, shownIds, id, overId } = input;
  const drop = initiativeTaskDrop({ shownIds, openIds: columnIds, id, overId });
  if (drop === null || drop.after !== null) return drop;
  return { after: beforeColumn(order, columnIds, id) };
}

/**
 * Where to save a task of another column that was dropped in this one's gap. Null once any task
 * came to the column during the drag or its order changed: no place is then surely the one the user
 * saw. Without `after`, the task keeps its place.
 */
export function initiativeBoardPlace(input: {
  /** All tasks. */
  readonly order: ReadonlyArray<InitiativeTaskId>;
  /** The tasks in the column now. */
  readonly columnIds: ReadonlyArray<InitiativeTaskId>;
  /** Those it showed at pick-up. */
  readonly heldIds: ReadonlyArray<InitiativeTaskId>;
  readonly id: InitiativeTaskId;
  /** How many of `heldIds` are above the drop. */
  readonly gap: number;
}): { readonly after?: InitiativeTaskId | null } | null {
  const { order, heldIds, id, gap } = input;
  const now = input.columnIds.filter((other) => other !== id);
  const stayed = heldIds.filter((other) => now.includes(other));
  if (stayed.length !== now.length || stayed.some((other, index) => other !== now[index])) {
    return null;
  }
  if (now.length === 0) return {};
  const above = heldIds.slice(0, gap).findLast((other) => now.includes(other));
  return { after: above ?? beforeColumn(order, now, id) };
}

/**
 * What approving a task of To do in a gap of Queued does now. Approving one again would try to start
 * it again. One that the server refuses for its own state is sent whatever the queue did, so that
 * the user reads that reason. `after` is as in `initiativeBoardPlace`.
 */
export function initiativeBoardApproval(
  input: InitiativeQueueDrop & {
    /** All tasks in the order shown, with the user's own earlier moves. */
    readonly rows: Rows;
    /** The user's other approvals that count as queued, though their rows don't say so yet. */
    readonly approving: ReadonlyArray<InitiativeTaskId>;
    readonly id: InitiativeTaskId;
  },
):
  | { readonly kind: "already-approved" | "reordered" }
  | { readonly kind: "send"; readonly after: InitiativeTaskId | null | undefined } {
  const { rows, approving, id, fingerprint, heldIds, gap } = input;
  const task = rows.find((row) => row.task.id === id)?.task;
  if (task?.plan?.queued === true) return { kind: "already-approved" };
  const place = initiativeBoardPlace({
    order: rows.map((row) => row.task.id),
    columnIds: initiativeBoard(rows, { approving }).columns.queued.map((row) => row.task.id),
    heldIds,
    id,
    gap,
  });
  if (place !== null) return { kind: "send", after: place.after };
  const isRefused =
    task === undefined ||
    hasWorker(task) ||
    task.plan?.starting === true ||
    task.plan?.fingerprint !== fingerprint;
  return isRefused ? { kind: "send", after: undefined } : { kind: "reordered" };
}

/** The user's approvals among these moves. */
export const approvingMoves = (
  moves: ReadonlyArray<InitiativeTaskMove>,
): ReadonlyArray<InitiativeTaskId> =>
  moves.flatMap(({ id, approval }) => (approval === undefined ? [] : [id]));

/**
 * The saved rows with the user's own moves on top, in the order they were made. A drop on Queued
 * that is not sent yet is where it would be sent now, as the task above it can leave meanwhile.
 */
export function applyInitiativeBoardMoves(
  rows: Rows,
  moves: ReadonlyArray<InitiativeTaskMove>,
): Rows {
  const byId = new Map(rows.map((row) => [row.task.id, row]));
  return moves.reduce((current, move, index) => {
    const drop = move.approval?.drop;
    const approving = approvingMoves(moves.slice(0, index));
    const now = drop && initiativeBoardApproval({ rows: current, approving, id: move.id, ...drop });
    const after = now?.kind === "send" ? now.after : move.after;
    const tasks = current.map(({ task }) => task);
    return applyInitiativeTaskMoves(tasks, [{ ...move, after }]).flatMap(
      ({ id }) => byId.get(id) ?? [],
    );
  }, rows);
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
    const { stage, finished, doneBy, workerTitle, review, completedAt } = last;
    const kept = isReadAgain
      ? { ...row, stage, finished, doneBy, workerTitle, review, completedAt }
      : row;
    return Equal.equals(last, kept) ? last : kept;
  });
}
