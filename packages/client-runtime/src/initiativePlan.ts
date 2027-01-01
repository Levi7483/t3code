import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { queueLimitInEffect } from "@t3tools/contracts/initiativeQueue";
import type { InitiativeRunState } from "@t3tools/contracts/initiativeRun";
import {
  type InitiativeQueue,
  type InitiativeTask,
  type InitiativeTaskId,
  type InitiativeTaskLinearMark,
  type InitiativeTaskWait,
  isOwnWorkMerged,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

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
  return worker.resolved || isOwnWorkMerged(worker);
}

/**
 * Whether the user still has to approve the task, or approve it again. Not while its worker is
 * being started, when the server refuses that even for a text that has changed since.
 */
export const awaitsApproval = (task: InitiativeTask): boolean =>
  task.plan?.starting !== true &&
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
    else if (
      (task.plan?.queued === true || task.plan?.starting === true) &&
      !hasLiveWorker(task) &&
      !isFinished(task)
    ) {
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
  | { readonly kind: "held"; readonly until?: string }
  | {
      readonly kind:
        | "archived"
        | "paused"
        | "queue-stopped"
        | "first-questions"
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
    case "held":
      return waiting;
    default:
      return { kind: waiting.kind };
  }
}

/** Whether the provider lists the model and each option, so that the server won't refuse them. */
function offersSelection({ models }: ServerProvider, { model, options = [] }: ModelSelection) {
  if (new Set(options.map(({ id }) => id)).size < options.length) return false;
  const offered = models.find(({ slug }) => slug === model);
  if (offered === undefined) return models.length === 0;
  const descriptors = offered.capabilities?.optionDescriptors;
  return (
    descriptors === undefined ||
    options.every(({ id, value }) => {
      const descriptor = descriptors.find((candidate) => candidate.id === id);
      // Whether a worker may have an agent's own mode depends on its coordinator's access.
      if (descriptor === undefined || descriptor.role === "mode") return false;
      return descriptor.type === "boolean"
        ? typeof value === "boolean"
        : descriptor.options.some((choice) => choice.id === value);
    })
  );
}

/** Whether nothing known about the task's provider would hold its worker back or refuse it. */
export function canStartOn({
  selection,
  providers,
  settings,
  projectId,
  now,
}: {
  readonly selection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings | null;
  readonly projectId: ProjectId;
  readonly now: number;
}): boolean {
  const { instanceId, model } = selection;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider !== undefined &&
    settings !== null &&
    isProviderAvailable(provider) &&
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated" &&
    offersSelection(provider, selection) &&
    resolveProjectProviderInstanceEnabled(settings, projectId, instanceId) &&
    exhaustedUsageWindow(provider, now, model) === undefined
  );
}

/** Whether a task that others wait for is done, by what the server goes by. */
function countsAsDone(
  { task, stage, heldByFailure }: InitiativeTaskRow,
  workersRead: boolean,
): "done" | "not-done" | "unsure" {
  if (!isFinished(task)) return "not-done";
  if (initiativeTaskStage(task, null) !== null) return heldByFailure ? "not-done" : "done";
  // Whether a live worker is still done only its own thread can tell.
  if (!workersRead) return "unsure";
  if (heldByFailure) return "not-done";
  return stage === "done" ? "done" : "unsure";
}

/** What a task would wait for once approved. "unsure" wherever the server may see it otherwise. */
export function waitOnceApproved(input: {
  readonly row: InitiativeTaskRow;
  /** Every task of the initiative. */
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  /** The queued tasks it would come behind. */
  readonly above: ReadonlyArray<InitiativeTask>;
  readonly queue: InitiativeQueue;
  readonly paused: boolean;
  readonly isSavingLimit: boolean;
  /** Whether another task's approval is under way or not in the list yet: it may start first. */
  readonly othersUnanswered: boolean;
  /** Whether the list and the initiative are as the server has them. */
  readonly isUpToDate: boolean;
  readonly workersRead: boolean;
  /**
   * Whether workers may have no folder of their own. Then one at a time runs in the project, and
   * this initiative can't tell whether another one's does.
   */
  readonly mayShareFolder: boolean;
  /** See `canStartOn`. */
  readonly canStartOnModel: boolean;
  /** Of the initiative's autonomous run, if it has one. */
  readonly runState: InitiativeRunState | null;
}): InitiativeTaskWait | "now" | "unsure" {
  const { row, rows, above, queue } = input;
  const mark = row.task.linear?.mark ?? null;
  if (mark !== null) return { kind: "issue", mark };

  const byId = new Map(rows.map((other) => [other.task.id, other]));
  const waitsFor = (row.task.plan?.waitsFor ?? []).map((id) => {
    const other = byId.get(id);
    return {
      id,
      isCanceled: other !== undefined && initiativeTaskStage(other.task, null) === "canceled",
      outcome: other === undefined ? "not-done" : countsAsDone(other, input.workersRead),
    };
  });
  const canceled = waitsFor.find(({ isCanceled }) => isCanceled);
  if (canceled !== undefined) return { kind: "canceled-task", taskId: canceled.id };
  // Then it can start on a branch that isn't merged yet, which only the server finds.
  const mayStack =
    row.task.plan?.run?.reworks === true ||
    (input.runState === "running" && !input.paused && waitsFor.length > 0);
  if (!mayStack) {
    const taskIds = waitsFor.flatMap(({ id, outcome }) => (outcome === "not-done" ? [id] : []));
    if (taskIds.length > 0) return { kind: "tasks", taskIds };
    if (waitsFor.some(({ outcome }) => outcome === "unsure")) return "unsure";
  }

  if (input.paused) return { kind: "paused" };
  if (queue.stopped !== null) return { kind: "queue-stopped" };
  const hold = queue.coordinator?.hold ?? null;
  if (hold !== null) {
    // A change of the limit ends the hold.
    if (input.isSavingLimit) return "unsure";
    return { kind: "held", ...(hold.until === null ? {} : { until: hold.until }) };
  }
  if (input.runState === "first-questions") return { kind: "first-questions" };
  if (mayStack) return "unsure";
  if (input.isSavingLimit) return "unsure";
  const { running } = queue;
  const limit = queueLimitInEffect(queue);
  if (limit === 0 || (running !== undefined && running >= limit)) return { kind: "slot" };
  if (running === undefined || !input.isUpToDate || input.othersUnanswered) return "unsure";

  // One without a reason may have one that only a newer version knows.
  const startFirst = above.filter(
    ({ plan }) =>
      plan?.starting !== true &&
      plan?.problem === undefined &&
      (plan?.waiting === undefined ||
        plan.waiting.kind === "slot" ||
        plan.waiting.kind === "retry"),
  ).length;
  const hasFreeWorker = startFirst < limit - running;
  // Linear can have lost the whole project, which only the server knows.
  const isIssueSure = row.task.linear === undefined;
  // The queue starts workers from the coordinator's last turn, so it needs to have had one.
  const coordinatorWorked =
    running > 0 || rows.some(({ task }) => task.plan?.approval === "proposed");
  return hasFreeWorker &&
    !input.mayShareFolder &&
    input.canStartOnModel &&
    isIssueSure &&
    coordinatorWorked
    ? "now"
    : "unsure";
}
