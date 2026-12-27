import {
  type InitiativeTask,
  type InitiativeTaskId,
  type InitiativeTaskLinearMark,
  type InitiativeTaskWait,
  ownPullRequests,
} from "@t3tools/contracts/initiativeTask";

import type { InitiativeTaskRow } from "./initiativeTaskList.ts";
import { initiativeTaskStage } from "./initiativeTaskStage.ts";

const hasLiveWorker = ({ worker }: InitiativeTask) => worker !== null && worker.gone !== "deleted";

const isOver = (stage: InitiativeTaskRow["stage"] | null) =>
  stage === "done" || stage === "canceled";

/** Whether the server no longer lets others wait for it. Its worker can still go on. */
function isFinished(task: InitiativeTask): boolean {
  const stage = initiativeTaskStage(task, null);
  if (stage !== null) return isOver(stage);
  // The thread of a live worker is not loaded here, so this goes by what the server says about it.
  const { worker } = task;
  if (worker === null) return false;
  const own = ownPullRequests(worker.pullRequests);
  return worker.resolved || (own.length > 0 && own.every(({ state }) => state === "merged"));
}

/** Whether the user still has to approve the task, or approve it again. */
export const awaitsApproval = (task: InitiativeTask): boolean =>
  (task.plan?.approval === "proposed" || task.plan?.approval === "changed") &&
  !hasLiveWorker(task) &&
  !isFinished(task);

/** Whether the user can approve a task that nobody proposed. */
export const canApproveUnproposed = ({ task: { plan }, stage }: InitiativeTaskRow): boolean =>
  stage === "todo" && plan?.approval === "none" && plan.fingerprint !== null;

/** Where each task of the plan stands, in the saved order. A task is in one group at most. */
export function initiativePlanGroups(tasks: ReadonlyArray<InitiativeTask>) {
  const awaiting: Array<InitiativeTask> = [];
  /** Only a person can fix why these could not start. */
  const problems: Array<InitiativeTask> = [];
  /** Also those being started. */
  const queued: Array<InitiativeTask> = [];
  for (const task of tasks) {
    if (awaitsApproval(task)) awaiting.push(task);
    else if (task.plan?.queued === true && !hasLiveWorker(task) && !isFinished(task)) {
      (task.plan.problem === undefined ? queued : problems).push(task);
    }
  }
  return { awaiting, problems, queued };
}

/** The path's segments. None for the whole project. */
function pathSegments(path: string): ReadonlyArray<string> {
  const segments = path
    .trim()
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const last = segments.at(-1);
  return last === "*" || last === "**" ? segments.slice(0, -1) : segments;
}

/**
 * The unfinished tasks that expect to change the same files as each task, where neither waits for
 * the other. Tasks that overlap with none are left out. A task is finished when its stage says so,
 * and where that is not known, when others no longer wait for it.
 * `stagesOf` is asked only about tasks that would overlap, as reading a stage can take requests.
 */
export function overlappingTasks(
  tasks: ReadonlyArray<InitiativeTask>,
  stagesOf: (
    tasks: ReadonlyArray<InitiativeTask>,
  ) => ReadonlyMap<InitiativeTaskId, InitiativeTaskRow["stage"]> = () => new Map(),
): ReadonlyMap<InitiativeTaskId, ReadonlyArray<InitiativeTaskId>> {
  const planned = tasks.filter(
    (task) => task.plan !== undefined && !isOver(initiativeTaskStage(task, null)),
  );
  const paths = planned.map(({ id, plan }) => ({
    id,
    paths: (plan?.expectedFiles ?? []).map(pathSegments),
  }));
  const tasksAt = new Map<string, Set<InitiativeTaskId>>();
  for (const { id, paths: own } of paths) {
    for (const segments of own) {
      const path = segments.join("/");
      tasksAt.set(path, (tasksAt.get(path) ?? new Set()).add(id));
    }
  }

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const waits = new Map<InitiativeTaskId, ReadonlySet<InitiativeTaskId>>();
  /** The tasks it still waits for, also through others. */
  const waitsFor = (id: InitiativeTaskId) => {
    const known = waits.get(id);
    if (known !== undefined) return known;
    const found = new Set<InitiativeTaskId>();
    const next = [...(byId.get(id)?.plan?.waitsFor ?? [])];
    for (let other = next.pop(); other !== undefined; other = next.pop()) {
      const task = byId.get(other);
      if (task === undefined || found.has(other) || isFinished(task)) continue;
      found.add(other);
      next.push(...(task.plan?.waitsFor ?? []));
    }
    waits.set(id, found);
    return found;
  };

  const overlaps = new Map<InitiativeTaskId, Set<InitiativeTaskId>>();
  const mark = (id: InitiativeTaskId, other: InitiativeTaskId) =>
    overlaps.set(id, (overlaps.get(id) ?? new Set()).add(other));
  for (const { id, paths: own } of paths) {
    for (const segments of own) {
      // The path itself and every folder it is in, up to the whole project.
      for (let length = 0; length <= segments.length; length += 1) {
        for (const other of tasksAt.get(segments.slice(0, length).join("/")) ?? []) {
          if (other === id || overlaps.get(id)?.has(other) === true) continue;
          if (waitsFor(id).has(other) || waitsFor(other).has(id)) continue;
          mark(id, other);
          mark(other, id);
        }
      }
    }
  }
  if (overlaps.size === 0) return new Map();
  const marked = planned.filter(({ id }) => overlaps.has(id));
  const stages = stagesOf(marked);
  const unfinished = marked.filter((task) => {
    const stage = stages.get(task.id) ?? "unknown";
    return stage === "unknown" || stage === "loading" ? !isFinished(task) : !isOver(stage);
  });
  return new Map(
    unfinished.flatMap(({ id }) => {
      const others = unfinished.flatMap((task) =>
        overlaps.get(id)?.has(task.id) === true ? [task.id] : [],
      );
      return others.length === 0 ? [] : [[id, others]];
    }),
  );
}

/** Why a queued task has not started, with the titles of the tasks it names. */
type InitiativePlanWait =
  | { readonly kind: "tasks"; readonly titles: ReadonlyArray<string> }
  | {
      readonly kind: "base";
      readonly reason: Extract<InitiativeTaskWait, { readonly kind: "base" }>["reason"];
      readonly titles: ReadonlyArray<string>;
    }
  /** What it waits for is no longer in the initiative. */
  | { readonly kind: "missing-task" }
  | { readonly kind: "canceled-task"; readonly title: string }
  | { readonly kind: "issue"; readonly mark: InitiativeTaskLinearMark }
  | { readonly kind: "retry"; readonly at: string; readonly message: string }
  | {
      readonly kind:
        | "archived"
        | "paused"
        | "queue-stopped"
        | "slot"
        | "never-ran"
        | "shared-folder"
        | "unknown";
    };

export function planWait(
  task: InitiativeTask,
  tasks: ReadonlyArray<InitiativeTask>,
): InitiativePlanWait {
  const waiting = task.plan?.waiting;
  if (waiting === undefined) return { kind: "unknown" };
  const titleOf = (id: InitiativeTaskId) => tasks.find((entry) => entry.id === id)?.title;
  switch (waiting.kind) {
    case "tasks": {
      const titles = waiting.taskIds.flatMap((id) => titleOf(id) ?? []);
      return titles.length === 0 ? { kind: "missing-task" } : { kind: "tasks", titles };
    }
    case "base": {
      const titles = waiting.taskIds.flatMap((id) => titleOf(id) ?? []);
      return titles.length === 0
        ? { kind: "missing-task" }
        : { kind: "base", reason: waiting.reason, titles };
    }
    case "canceled-task": {
      const title = titleOf(waiting.taskId);
      return title === undefined ? { kind: "missing-task" } : { kind: "canceled-task", title };
    }
    case "issue":
    case "retry":
      return waiting;
    default:
      return { kind: waiting.kind };
  }
}
