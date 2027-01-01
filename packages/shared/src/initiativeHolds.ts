import {
  type InitiativeTask,
  InitiativeTaskId,
  type InitiativeTaskListResult,
  type InitiativeTaskPlan,
  type InitiativeTaskWait,
  isOwnWorkMerged,
  ownPullRequests,
} from "@t3tools/contracts/initiativeTask";
import * as Schema from "effect/Schema";

/** Why an approved task hasn't started. Those that begin with `task-` are about `taskId`. */
export const TaskHoldCause = Schema.Literals([
  "slot",
  "starting",
  /** It is about to start, or the server didn't say why it waits. */
  "unknown",
  "finding-base",
  "worker-limit",
  "usage-limit",
  "start-failed",
  /** It is tried again, and an older server doesn't say what went wrong. */
  "retry",
  "disk-space",
  "paused",
  "archived",
  "queue-stopped",
  "first-questions",
  "never-ran",
  "shared-folder",
  "issue",
  /** No one branch has the work it builds on. */
  "no-base",
  /** It changed since it was approved. */
  "changed",
  "task-canceled",
  /** It is no longer in the initiative. */
  "task-removed",
  "task-asks",
  "task-working",
  "task-limited",
  "task-setup-failed",
  "task-failed",
  "task-stopped",
  /** Its pull request is open. */
  "task-unmerged",
  /** Its worker finished, and nothing says that the task is done. */
  "task-unchecked",
  /** It has a worker, and an older server doesn't say what that does. */
  "task-open",
  "task-problem",
  "task-sent-back",
  "task-changed",
  "task-unapproved",
  /** It is queued or starting. */
  "task-queued",
  "task-blocked",
  /** They wait for each other. */
  "task-loop",
]);
export type TaskHoldCause = typeof TaskHoldCause.Type;

/** What ends the hold. */
export const TaskHoldRemedy = Schema.Literals([
  "wait",
  "approve",
  "answer",
  "retry-setup",
  "open-worker",
  "merge",
  "mark-done",
  "fix-problem",
  "remove-dependency",
  "free-space",
  "raise-limit",
  "resume",
  "restore",
  "continue",
  "answer-coordinator",
  "message-coordinator",
  "check-issue",
]);
export type TaskHoldRemedy = typeof TaskHoldRemedy.Type;

/** Codes only, which each reader puts in its own words. */
export const TaskHold = Schema.Struct({
  /** Queued waits only for a worker, or is starting. Anything else is blocked. */
  state: Schema.Literals(["queued", "blocked"]),
  cause: TaskHoldCause,
  /** The task it waits for. Of several, the first that needs the user, or else the first. */
  taskId: Schema.optionalKey(InitiativeTaskId),
  /** How many others it waits for too. */
  more: Schema.Int,
  /** Where the chain starts that `taskId` is in. `remedy` and `by` are about this one. */
  rootId: Schema.optionalKey(InitiativeTaskId),
  remedy: TaskHoldRemedy,
  by: Schema.Literals(["automatic", "user"]),
  /** When it is tried again. */
  at: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type TaskHold = typeof TaskHold.Type;

export interface IdleCapacity {
  readonly limit: number;
  readonly running: number;
  readonly free: number;
  /** What the user can do, and the tasks that this lets start, those nearest to the root first. */
  readonly actions: ReadonlyArray<{
    readonly rootId: InitiativeTaskId;
    readonly remedy: TaskHoldRemedy;
    readonly unblocks: ReadonlyArray<InitiativeTaskId>;
  }>;
}

type PlannedTask = InitiativeTask & { readonly plan: InitiativeTaskPlan };
type Worker = NonNullable<InitiativeTask["worker"]>;
/** Of a task that others wait for: why it isn't done, and what that needs. */
type Standing = Omit<TaskHold, "state" | "more" | "taskId">;

/** The path's segments. None for the whole project. */
export const pathSegments = (path: string): ReadonlyArray<string> => {
  const segments = path
    .trim()
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const last = segments.at(-1);
  return last === "*" || last === "**" ? segments.slice(0, -1) : segments;
};

/** Whether a path of one is, or is in, a path of the other. */
export const pathsOverlap = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): boolean => {
  const others = right.map(pathSegments);
  return left.map(pathSegments).some((path) =>
    others.some((other) => {
      const [outer, inner] = path.length <= other.length ? [path, other] : [other, path];
      return outer.every((segment, index) => segment === inner[index]);
    }),
  );
};

const liveWorker = ({ worker }: InitiativeTask) =>
  worker === null || worker.gone === "deleted" ? null : worker;

/** Not finished, and without a worker. */
const isUnstarted = (task: InitiativeTask): task is PlannedTask =>
  task.plan !== undefined && task.plan.fingerprint !== null && liveWorker(task) === null;

const automatic = (cause: TaskHoldCause) => ({ cause, remedy: "wait", by: "automatic" }) as const;
const user = (cause: TaskHoldCause, remedy: TaskHoldRemedy) =>
  ({ cause, remedy, by: "user" }) as const;

const standingOfWorker = (
  { state, lastTurnFailed, pullRequests, resolved }: Worker,
  plan: InitiativeTaskPlan | undefined,
  findingBase: boolean,
): Standing => {
  switch (state) {
    case "asks":
      return user("task-asks", "answer");
    case "working":
      return automatic("task-working");
    case "limited":
      return automatic("task-limited");
    case "setup-failed":
      return user("task-setup-failed", "retry-setup");
    case "stopped":
      return user("task-stopped", "open-worker");
    default:
  }
  if (state === "failed" || lastTurnFailed === true) return user("task-failed", "open-worker");
  if (findingBase && state === "finished") return automatic("finding-base");
  const isOut = ownPullRequests(pullRequests).some(
    (own) => own.state === "open" || own.state === null,
  );
  if (isOut && plan?.run?.reworks !== true) return user("task-unmerged", "merge");
  return state === "finished" || resolved || isOwnWorkMerged({ pullRequests })
    ? user("task-unchecked", "mark-done")
    : automatic("task-open");
};

const standingOfApproval = (plan: InitiativeTaskPlan | undefined, hadWorker: boolean): Standing => {
  if (plan?.approval === "changed") return user("task-changed", "approve");
  if (plan?.sentBack !== undefined) return user("task-sent-back", "approve");
  return hadWorker && plan?.approval !== "proposed"
    ? user("task-unchecked", "mark-done")
    : user("task-unapproved", "approve");
};

/** What holds back a task that waits for none, or null when it waits for tasks. */
const otherHold = (
  { id }: PlannedTask,
  waiting: Exclude<InitiativeTaskWait, { readonly kind: "tasks" }> | undefined,
  limit: number,
): TaskHold => {
  const blocked = { state: "blocked", more: 0 } as const;
  const queued = { state: "queued", more: 0 } as const;
  switch (waiting?.kind) {
    case undefined:
      return { ...queued, ...automatic("unknown") };
    case "slot":
      return limit > 0
        ? { ...queued, ...automatic("slot") }
        : { ...blocked, ...user("worker-limit", "raise-limit") };
    case "finding-base":
      return { ...blocked, ...automatic("finding-base") };
    case "shared-folder":
      return { ...blocked, ...automatic("shared-folder") };
    case "retry": {
      const { cause, at, message } = waiting;
      const when = { ...blocked, at, message };
      return cause === "disk-space"
        ? { ...when, ...user("disk-space", "free-space") }
        : { ...when, ...automatic(cause ?? "retry") };
    }
    case "paused":
      return { ...blocked, ...user("paused", "resume") };
    case "archived":
      return { ...blocked, ...user("archived", "restore") };
    case "queue-stopped":
      return { ...blocked, ...user("queue-stopped", "continue") };
    case "first-questions":
      return { ...blocked, ...user("first-questions", "answer-coordinator") };
    case "never-ran":
      return { ...blocked, ...user("never-ran", "message-coordinator") };
    case "issue":
      return { ...blocked, ...user("issue", "check-issue") };
    case "canceled-task":
      return {
        ...blocked,
        ...user("task-canceled", "remove-dependency"),
        taskId: waiting.taskId,
      };
    case "base": {
      const [taskId] = waiting.taskIds;
      return {
        ...blocked,
        ...automatic("no-base"),
        ...(taskId === undefined || taskId === id ? {} : { taskId }),
      };
    }
  }
};

/**
 * What holds back each task that is approved, or that changed since. Goes by what the queue says of
 * it, and decides nothing itself.
 */
export const taskHolds = ({
  tasks,
  queue,
}: InitiativeTaskListResult): ReadonlyMap<InitiativeTaskId, TaskHold> => {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  /** Null for a task that nothing of this is said of. */
  const known = new Map<InitiativeTaskId, TaskHold | null>();

  const beingFound = new Set<InitiativeTaskId>();

  const standingOf = (id: InitiativeTaskId, findingBase: boolean): Standing => {
    const task = byId.get(id);
    if (task === undefined) return user("task-removed", "remove-dependency");
    const worker = liveWorker(task);
    if (worker !== null) {
      const standing = standingOfWorker(worker, task.plan, findingBase);
      return standing.cause === "finding-base" ? standing : { ...standing, rootId: id };
    }
    if (task.plan?.problem !== undefined && task.plan.queued) {
      return { ...user("task-problem", "fix-problem"), rootId: id };
    }
    if (beingFound.has(id)) return user("task-loop", "remove-dependency");
    const hold = holdOf(task);
    if (hold === null) {
      return { ...standingOfApproval(task.plan, task.worker !== null), rootId: id };
    }
    if (hold.state === "queued") return { ...automatic("task-queued"), rootId: id };
    if (hold.cause === "changed") return { ...user("task-changed", "approve"), rootId: id };
    const { remedy, by, rootId = id, at, message } = hold;
    return {
      cause: "task-blocked",
      remedy,
      by,
      rootId,
      ...(at === undefined ? {} : { at }),
      ...(message === undefined ? {} : { message }),
    };
  };

  const findHold = (task: PlannedTask): TaskHold | null => {
    const { approval, queued, starting, problem, waiting, openWaits } = task.plan;
    if (starting) return { state: "queued", more: 0, ...automatic("starting") };
    if (approval === "changed") {
      return { state: "blocked", more: 0, ...user("changed", "approve") };
    }
    if (!queued || problem !== undefined) return null;
    if (waiting?.kind !== "tasks") return otherHold(task, waiting, queue?.limit ?? Infinity);
    const findingBase = waiting.findingBase === true;
    const standings = waiting.taskIds
      .filter((id) => openWaits?.includes(id) ?? true)
      .map((id) => ({ taskId: id, ...standingOf(id, findingBase) }));
    const shown = standings.find(({ by }) => by === "user") ?? standings[0];
    if (shown === undefined || shown.cause === "finding-base") {
      return { state: "blocked", more: 0, ...automatic("finding-base") };
    }
    return { state: "blocked", more: standings.length - 1, ...shown };
  };

  const holdOf = (task: InitiativeTask): TaskHold | null => {
    const found = known.get(task.id);
    if (found !== undefined) return found;
    if (!isUnstarted(task)) return null;
    beingFound.add(task.id);
    const hold = findHold(task);
    beingFound.delete(task.id);
    known.set(task.id, hold);
    return hold;
  };

  return new Map(
    tasks.flatMap((task) => {
      const hold = holdOf(task);
      return hold === null ? [] : [[task.id, hold] as const];
    }),
  );
};

/**
 * What each unfinished task may no longer have to wait for, by the files it expects to change and
 * the reasons it was given. A mark for the reader: it starts nothing and removes nothing.
 */
export const outOfDateWaits = ({
  tasks,
}: InitiativeTaskListResult): ReadonlyMap<InitiativeTaskId, ReadonlyArray<InitiativeTaskId>> => {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return new Map(
    tasks.filter(isUnstarted).flatMap(({ id, plan }) => {
      const { openWaits, waiting, waitReasons = [], expectedFiles } = plan;
      const open = openWaits ?? (waiting?.kind === "tasks" ? waiting.taskIds : []);
      const marked = open.filter((other) => {
        const task = byId.get(other);
        if (task === undefined || task.resolution !== null) return false;
        const reason = waitReasons.find(({ taskId }) => taskId === other);
        if (reason?.kind === "needs-code") return false;
        // A side that names no files is taken to change those of the reason.
        const filesOf = (files: ReadonlyArray<string>) =>
          files.length === 0 ? (reason?.files ?? []) : files;
        return !pathsOverlap(filesOf(expectedFiles), filesOf(task.plan?.expectedFiles ?? []));
      });
      return marked.length === 0 ? [] : [[id, marked] as const];
    }),
  );
};

/** What keeps free workers idle and what the user can do, or null when there is nothing to say. */
export const idleCapacity = (list: InitiativeTaskListResult): IdleCapacity | null => {
  const { queue } = list;
  if (queue?.running === undefined || queue.stopped !== null) return null;
  const { limit, running } = queue;
  const free = limit - running;
  const holds = taskHolds(list);
  const isSilent = [...holds.values()].some(
    ({ state, cause }) =>
      state === "queued" || ["paused", "archived", "queue-stopped"].includes(cause),
  );
  if (free <= 0 || holds.size === 0 || isSilent) return null;

  const depthOf = (id: InitiativeTaskId): number => {
    const hold = holds.get(id);
    return hold?.taskId === undefined || hold.rootId === undefined || hold.rootId === id
      ? 0
      : 1 + depthOf(hold.taskId);
  };
  const actions = new Map<
    InitiativeTaskId,
    { readonly remedy: TaskHoldRemedy; readonly unblocks: Array<InitiativeTaskId> }
  >();
  for (const { id } of list.tasks) {
    const hold = holds.get(id);
    if (hold === undefined || hold.by !== "user") continue;
    const rootId = hold.rootId ?? id;
    const action = actions.get(rootId) ?? { remedy: hold.remedy, unblocks: [] };
    if (rootId !== id) action.unblocks.push(id);
    actions.set(rootId, action);
  }
  return {
    limit,
    running,
    free,
    actions: [...actions].map(([rootId, { remedy, unblocks }]) => ({
      rootId,
      remedy,
      unblocks: [...unblocks].sort((left, right) => depthOf(left) - depthOf(right)),
    })),
  };
};
