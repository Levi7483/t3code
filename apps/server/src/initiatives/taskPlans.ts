// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import {
  type InitiativeTask,
  type InitiativeTaskId,
  type InitiativeTaskOutcome,
  type InitiativeTaskPlan,
  type InitiativeTaskWait,
  type InitiativeWaitReason,
  isOwnWorkMerged,
} from "@t3tools/contracts/initiativeTask";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";

import type { SetupSpace } from "../project/SetupDiskSpace.ts";

export interface TaskPlanRow {
  readonly waitsFor: ReadonlyArray<InitiativeTaskId>;
  readonly expectedFiles: ReadonlyArray<string>;
  /** Not in the fingerprint: an approval doesn't cover why a task waits. */
  readonly waitReasons: ReadonlyArray<InitiativeWaitReason>;
  /** What it waited for when it was last approved. Null when that isn't known. */
  readonly approvedWaits: ReadonlyArray<InitiativeTaskId> | null;
  /** Null for the coordinator's. */
  readonly modelSelection: ModelSelection | null;
  readonly proposedAt: string | null;
  readonly approvedAt: string | null;
  /** Null once the approval has ended, which nothing but approving again undoes. */
  readonly approvedFingerprint: string | null;
  /** Goes up with each decision that ends, so a fingerprint from before it no longer fits. */
  readonly decision: number;
  readonly sentBackAt: string | null;
  /** Also the note of a hold. */
  readonly sentBackNote: string | null;
  /** Stays while a worker or an outcome hides the hold, which shows again after that. */
  readonly onHoldAt: string | null;
  readonly startCommandId: string | null;
  readonly problem: string | null;
  readonly retryAt: string | null;
  /** Of the worker the queue started for the task. */
  readonly commitsLeftOut: number | null;
  /** The decision whose changed answer this task carries out. */
  readonly reworkDecisionId: string | null;
  /** The pull request it updates, as saved. */
  readonly reworkPullRequest: string | null;
  readonly reworkRound: number | null;
  /** 1 when the user kept it from autonomous runs, as SQLite saves it. See `isLeftToUser`. */
  readonly userDecides: number;
  /** What the task's autonomous run made of it, or undefined when none had to do with it. */
  readonly run?: InitiativeTaskPlan["run"];
}

/**
 * Whether no autonomous run may approve it: the user kept it, or it no longer waits for something
 * that its last approval was given with, which only the user takes off.
 */
export const isLeftToUser = ({
  userDecides,
  approvedWaits,
  waitsFor,
}: Pick<TaskPlanRow, "userDecides" | "approvedWaits" | "waitsFor">) =>
  userDecides === 1 ||
  approvedWaits === null ||
  approvedWaits.some((approved) => !waitsFor.includes(approved));

export interface TaskFacts {
  readonly task: InitiativeTask;
  readonly outcome: InitiativeTaskOutcome | null;
  /** What `outcome` is to the tasks that wait for this one. */
  readonly outcomeForWaiting: InitiativeTaskOutcome | null;
  /** The worker's. Null without one, or before it ran. */
  readonly lastTurn: Pick<OrchestrationV2Run, "id" | "status"> | null;
}

export interface PlannedTask extends TaskFacts {
  readonly row: TaskPlanRow | undefined;
  readonly modelSelection: ModelSelection;
  /** Null when `needsFingerprint` says nothing depends on it. */
  readonly fingerprint: string | null;
}

/** An archived worker still has its task; a deleted one counts as none. */
export const hasLiveWorker = ({ worker }: Pick<InitiativeTask, "worker">) =>
  worker !== null && worker.gone !== "deleted";

interface OutcomeFacts {
  readonly resolution: InitiativeTaskOutcome | null;
  readonly worker: InitiativeTask["worker"];
  readonly lastTurnStatus: OrchestrationV2Run["status"] | null;
  readonly settledOverride: OrchestrationV2AppThread["settledOverride"];
  readonly linearOutcome: InitiativeTaskOutcome | null;
  /** Undefined unless the task carries out a changed answer. */
  readonly reworkState: string | null | undefined;
}

export const taskOutcome = ({
  resolution,
  worker,
  lastTurnStatus,
  settledOverride,
  linearOutcome,
  reworkState,
}: OutcomeFacts): InitiativeTaskOutcome | null => {
  if (resolution !== null) return resolution;
  if (reworkState !== undefined) return reworkState === "done" ? "done" : null;
  if (worker !== null) {
    const merged = isOwnWorkMerged(worker);
    if (worker.gone !== null) {
      if (merged || (worker.resolved && lastTurnStatus !== "failed")) return "done";
    } else {
      switch (lastTurnStatus) {
        case "preparing":
        case "starting":
        case "running":
        case "waiting":
        case "failed":
          return null;
        default:
          return worker.resolved || (merged && settledOverride !== "active") ? "done" : null;
      }
    }
  }
  return hasLiveWorker({ worker }) ? null : linearOutcome;
};

/**
 * A completed Linear issue finishes the task of a deleted worker, but says nothing about what a
 * worker that failed left undone, so the tasks that wait for it stay on hold.
 */
export const taskOutcomeForWaiting = (facts: OutcomeFacts): InitiativeTaskOutcome | null => {
  const { resolution, reworkState, worker, lastTurnStatus } = facts;
  const outcome = taskOutcome(facts);
  const isHeld =
    outcome === "done" &&
    resolution === null &&
    reworkState === undefined &&
    worker !== null &&
    lastTurnStatus === "failed" &&
    !isOwnWorkMerged(worker);
  return isHeld ? null : outcome;
};

/** Names exactly what an approval covers. */
export const fingerprintOf = ({
  createdAt,
  title,
  description,
  issue,
  waitsFor,
  modelSelection: { instanceId, model, options = [] },
  decision,
  reworkDecisionId,
  reworkPullRequest,
}: {
  /** Tells the task from one that had its id before and was removed. */
  readonly createdAt: string;
  readonly title: string;
  readonly description: string;
  /** What tells the issue from others, without what a refresh may add to it. */
  readonly issue: ReadonlyArray<string> | null;
  readonly waitsFor: ReadonlyArray<InitiativeTaskId>;
  readonly modelSelection: ModelSelection;
  readonly decision: number;
  readonly reworkDecisionId: string | null;
  readonly reworkPullRequest: string | null;
}) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        createdAt,
        title,
        description,
        issue,
        [...new Set(waitsFor)].toSorted(),
        instanceId,
        model,
        options
          .map(({ id, value }) => [id, value] as const)
          .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        decision,
        // Approvals from before there was rework have none of this in their fingerprint.
        ...(reworkDecisionId === null && reworkPullRequest === null
          ? []
          : [reworkDecisionId, reworkPullRequest]),
      ]),
    )
    .digest("hex");

export const needsFingerprint = (
  { task, outcome }: Pick<TaskFacts, "task" | "outcome">,
  row: TaskPlanRow | undefined,
) => !hasLiveWorker(task) && (outcome === null || (row?.approvedAt ?? null) !== null);

export const approvalOf = ({
  task,
  row,
  fingerprint,
}: PlannedTask): InitiativeTaskPlan["approval"] => {
  if (row === undefined || hasLiveWorker(task)) return "none";
  if (row.approvedAt === null) return row.proposedAt === null ? "none" : "proposed";
  return row.approvedFingerprint !== null && row.approvedFingerprint === fingerprint
    ? "approved"
    : "changed";
};

/** The fingerprint a client may approve with. */
export const shownFingerprint = ({ task, outcome, fingerprint }: PlannedTask) =>
  hasLiveWorker(task) || outcome !== null ? null : fingerprint;

export type TaskBase =
  | "ready"
  | InitiativeTaskWait
  /** Where it starts isn't known yet, so it doesn't start, even if all it waits for is done. */
  | { readonly kind: "looking"; readonly waitsFor: ReadonlyArray<InitiativeTaskId> };

export type TaskBases = ReadonlyMap<InitiativeTaskId, TaskBase>;

export const planTasks = ({
  tasks,
  initiative,
  bases,
  now,
}: {
  /** All of the initiative's tasks. */
  readonly tasks: ReadonlyArray<PlannedTask>;
  readonly initiative: {
    readonly archived: boolean;
    readonly paused: boolean;
    readonly queueStopped: boolean;
    /** The coordinator's own hold, while it is in force. */
    readonly hold: { readonly until: string | null } | null;
    /** Its autonomous run is still at the coordinator's first questions. */
    readonly firstQuestions: boolean;
    /** Linear no longer has the linked project, or hides it. */
    readonly linearProjectGone: boolean;
  };
  /** What work that isn't merged yet means for a task. Those left out wait until all is done. */
  readonly bases?: TaskBases | undefined;
  readonly now: string;
}): ReadonlyMap<InitiativeTaskId, InitiativeTaskPlan> => {
  const outcomes = new Map(
    tasks.map(({ task, outcomeForWaiting }) => [task.id, outcomeForWaiting]),
  );

  const isOpen = (id: InitiativeTaskId) => outcomes.get(id) !== "done";

  /** What holds a task back apart from the tasks it waits for and where it starts. */
  const otherWaitOf = (row: TaskPlanRow): InitiativeTaskWait | null => {
    if (row.retryAt !== null && row.retryAt > now) {
      return {
        kind: "retry",
        at: row.retryAt,
        message: row.problem ?? "",
        cause: "start-failed",
      };
    }
    if (initiative.archived) return { kind: "archived" };
    if (initiative.paused) return { kind: "paused" };
    if (initiative.queueStopped) return { kind: "queue-stopped" };
    if (initiative.hold !== null) {
      const { until } = initiative.hold;
      return { kind: "held", ...(until === null ? {} : { until }) };
    }
    return initiative.firstQuestions ? { kind: "first-questions" } : null;
  };

  const waitOf = (task: InitiativeTask, row: TaskPlanRow): InitiativeTaskWait | null => {
    const mark = task.linear?.mark ?? null;
    if (mark !== null) return { kind: "issue", mark };
    if (initiative.linearProjectGone && task.linear !== undefined) {
      return { kind: "issue", mark: "not-visible" };
    }
    const canceled = row.waitsFor.find((id) => outcomes.get(id) === "canceled");
    if (canceled !== undefined) {
      return { kind: "canceled-task", taskId: canceled };
    }
    const base = bases?.get(task.id);
    const looking = typeof base === "object" && base.kind === "looking" ? base : null;
    const other = otherWaitOf(row);
    if (base === undefined || looking !== null) {
      const taskIds = row.waitsFor.filter(isOpen);
      if (taskIds.length > 0) {
        return {
          kind: "tasks",
          taskIds,
          ...(looking === null || other !== null ? {} : { findingBase: true }),
        };
      }
    } else if (base !== "ready" && base.kind !== "looking") {
      return base;
    }
    if (other !== null || looking === null) return other;
    return looking.waitsFor.length === 0
      ? { kind: "finding-base" }
      : { kind: "tasks", taskIds: looking.waitsFor, findingBase: true };
  };

  return new Map(
    tasks.map((planned) => {
      const { task, outcome, row, modelSelection } = planned;
      const approval = approvalOf(planned);
      const queued = approval === "approved" && outcome === null;
      const starting = (row?.startCommandId ?? null) !== null && !hasLiveWorker(task);
      const problem = queued && row?.retryAt === null ? row.problem : null;
      const waiting =
        queued && !starting && problem === null && row !== undefined ? waitOf(task, row) : null;
      const commitsLeftOut = (hasLiveWorker(task) ? row?.commitsLeftOut : null) ?? 0;
      const plan: InitiativeTaskPlan = {
        approval,
        fingerprint: shownFingerprint(planned),
        waitsFor: row?.waitsFor ?? [],
        ...(row === undefined || row.waitsFor.length === 0
          ? {}
          : { openWaits: row.waitsFor.filter(isOpen) }),
        ...(row === undefined || row.waitReasons.length === 0
          ? {}
          : { waitReasons: row.waitReasons }),
        expectedFiles: row?.expectedFiles ?? [],
        modelSelection,
        queued,
        starting,
        ...(problem === null ? {} : { problem }),
        ...(waiting === null ? {} : { waiting }),
        ...(row === undefined || row.sentBackAt === null
          ? {}
          : { sentBack: { at: row.sentBackAt, note: row.sentBackNote ?? "" } }),
        ...(row === undefined || row.onHoldAt === null || hasLiveWorker(task) || outcome !== null
          ? {}
          : { onHold: { at: row.onHoldAt, note: row.sentBackNote ?? "" } }),
        ...(commitsLeftOut > 0 ? { commitsLeftOut } : {}),
        ...(row?.run === undefined ? {} : { run: row.run }),
      };
      return [task.id, plan];
    }),
  );
};

/** For tasks that need no worktree, and where the disk doesn't matter. */
export const UNLIMITED_SPACE: SetupSpace = { setups: Infinity, wait: { at: "", message: "" } };

export interface QueueFacts {
  /** The coordinator has run. */
  readonly hasRun: boolean;
  /** Workers share the project folder, and one uses it. */
  readonly folderInUse: boolean;
  /** How many more workers may run. */
  readonly room: number;
  /** When the model's used-up limit resets, or null when it isn't used up or that isn't known. */
  readonly limitOf: (
    selection: ModelSelection,
  ) => { readonly at: string; readonly message: string } | null;
  /** How many more worktrees fit on the disk, and what a task that has to wait says. */
  readonly setupSpace: SetupSpace;
}

/** Why the queue can't start this task now, or null when it can. */
export const startBlocker = (
  plan: InitiativeTaskPlan,
  { hasRun, folderInUse, room, limitOf, setupSpace }: QueueFacts,
): InitiativeTaskWait | "not-startable" | null => {
  if (!plan.queued || plan.starting || plan.problem !== undefined) return "not-startable";
  if (plan.waiting !== undefined) return plan.waiting;
  if (!hasRun) return { kind: "never-ran" };
  const limit = limitOf(plan.modelSelection);
  if (limit !== null) return { kind: "retry", ...limit, cause: "usage-limit" };
  if (folderInUse) return { kind: "shared-folder" };
  // Before the slots, since a free one wouldn't help.
  if (setupSpace.setups <= 0) return { kind: "retry", ...setupSpace.wait, cause: "disk-space" };
  return room <= 0 ? { kind: "slot" } : null;
};

/** How a worker's first turn ended. */
export interface WorkerOutcome {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly outcome: "succeeded" | "failed";
  readonly at: string;
  readonly createdAt: string;
}

/** The earliest two failures with no other outcome between them, the older one first. */
export const twoFailuresInARow = (
  outcomes: ReadonlyArray<WorkerOutcome>,
): readonly [WorkerOutcome, WorkerOutcome] | null => {
  const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const ordered = outcomes.toSorted(
    (left, right) =>
      compare(left.at, right.at) ||
      compare(left.createdAt, right.createdAt) ||
      compare(left.threadId, right.threadId),
  );
  for (const [index, second] of ordered.entries()) {
    const first = ordered[index - 1];
    if (first?.outcome === "failed" && second.outcome === "failed") return [first, second];
  }
  return null;
};

/** The first tasks found, starting from `from`, that wait for each other in a circle. */
export const findWaitLoop = (
  waits: ReadonlyMap<InitiativeTaskId, ReadonlyArray<InitiativeTaskId>>,
  from: ReadonlyArray<InitiativeTaskId>,
): ReadonlyArray<InitiativeTaskId> | null => {
  const visited = new Set<InitiativeTaskId>();
  for (const start of from) {
    if (visited.has(start)) continue;
    visited.add(start);
    // The way from `start` to the task being looked at, each with how many waits were followed.
    const path = [{ id: start, followed: 0 }];
    while (path.length > 0) {
      const current = path[path.length - 1]!;
      const next = waits.get(current.id)?.[current.followed];
      if (next === undefined) {
        path.pop();
        continue;
      }
      current.followed += 1;
      const at = path.findIndex(({ id }) => id === next);
      if (at !== -1) return path.slice(at).map(({ id }) => id);
      if (visited.has(next)) continue;
      visited.add(next);
      path.push({ id: next, followed: 0 });
    }
  }
  return null;
};
