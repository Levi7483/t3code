import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  type InitiativeTaskId,
  type InitiativeTaskWorker,
  isOwnWorkMerged,
  ownPullRequests,
} from "@t3tools/contracts/initiativeTask";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { TaskHold } from "@t3tools/shared/initiativeHolds";

import {
  type groupInitiativeWorkers,
  type InitiativeReview,
  initiativeReview,
  initiativeWorkerCompletedAt,
  initiativeWorkerReview,
  type ReadBranchPullRequestState,
} from "./initiativeOverview.ts";
import {
  type InitiativeTaskStage,
  initiativeTaskStage,
  isSettledGone,
} from "./initiativeTaskStage.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";

type InitiativeWorker = ReturnType<typeof groupInitiativeWorkers>[number]["workers"][number];

/** `loading` while the worker may still turn up, `unknown` once it did not. */
export type InitiativeTaskRowStage = InitiativeTaskStage | "loading" | "unknown";

export interface InitiativeTaskRow {
  readonly task: InitiativeTask;
  readonly stage: InitiativeTaskRowStage;
  readonly finished: boolean;
  /** What its worker did to make it done. Null when a decision or its Linear issue finished it. */
  readonly doneBy: "settled" | "merged" | null;
  readonly canAnswer: boolean;
  /** Null while the worker's thread is not loaded. */
  readonly workerTitle: string | null;
  readonly failedSetup: FailedSetup | null;
  /**
   * Its worker's last turn failed, so the work may be incomplete. The server then holds back what
   * waits for the task until it is marked done, even once the worker is settled,
   * archived or deleted.
   */
  readonly heldByFailure: boolean;
  /** Its worker looks finished, but other tasks wait until someone marks it done. */
  readonly needsMarkDone: boolean;
  /** What work in the `in-review` stage waits for. Null in every other stage. */
  readonly review: InitiativeReview | null;
  /** When a done task became so, as an ISO time. Null while open, or if nothing recorded it. */
  readonly completedAt: string | null;
}

/** Merged pull requests finish the task of a worker that is gone, whatever came after them. */
const isGoneAfterFailure = (worker: InitiativeTaskWorker) =>
  worker.gone !== null && worker.lastTurnFailed === true && !isOwnWorkMerged(worker);

/** A worker's run whose workspace could not be set up, which the user can try again. */
export interface FailedSetup {
  readonly runId: RunId;
  /** What went wrong, as the worker's thread says it. */
  readonly reason: string | null;
  /** How many messages wait for it, where the server says so and any do. */
  readonly heldMessages?: number;
}

/** A run that failed before it had a workspace. A new message would skip its setup. */
export const failedSetupOf = ({
  status,
  lastError,
  lastErrorCode,
  latestRunId,
}: Pick<
  OrchestrationV2ThreadShell,
  "status" | "lastError" | "lastErrorCode" | "latestRunId"
>): FailedSetup | null =>
  status === "failed" &&
  lastErrorCode === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
  latestRunId !== null
    ? { runId: latestRunId, reason: lastError ?? null }
    : null;

/** Whether the panel can show what the worker asks; other waits have nothing to answer. */
export const workerAsksHere = ({ shell, reason, pendingSubagentRequest }: InitiativeWorker) =>
  reason === "approval" ||
  pendingSubagentRequest !== null ||
  (reason === "answer" && shell.pendingRuntimeRequest !== null);

/** The tasks in their saved order, each with what its worker shows right now. */
export function initiativeTaskRows(input: {
  readonly tasks: ReadonlyArray<InitiativeTask>;
  readonly workers: ReadonlyMap<ThreadId, InitiativeWorker>;
  readonly workersPending: boolean;
  readonly readPullRequestState: ReadBranchPullRequestState;
  /** See `taskHolds`. */
  readonly holds?: ReadonlyMap<InitiativeTaskId, TaskHold>;
}): ReadonlyArray<InitiativeTaskRow> {
  // The lookup is keyed by every field it gets, and a task's pull request also has a saved state.
  const readState: ReadBranchPullRequestState = ({ projectId, repository, number, url }) =>
    input.readPullRequestState({ projectId, repository, number, url });
  return input.tasks.map((task) => {
    const worker = task.worker === null ? undefined : input.workers.get(task.worker.threadId);
    const settled =
      task.worker !== null &&
      (task.worker.gone === null
        ? worker?.shell.settledOverride === "settled"
        : isSettledGone(task.worker));
    const stageOf = (of: InitiativeTask) =>
      initiativeTaskStage(
        of,
        worker?.shell ?? null,
        worker?.pendingSubagentRequest,
        // Nothing it could answer changes the stage of a settled worker that is gone.
        task.worker !== null && task.worker.gone !== null && settled ? undefined : readState,
        input.holds?.get(of.id),
      );
    const stage = stageOf(task) ?? (input.workersPending ? "loading" : "unknown");
    const { linear: _, ...withoutIssue } = task;
    const review = (): InitiativeReview => {
      if (task.worker === null) return "none";
      if (task.worker.gone === null && worker !== undefined) {
        return initiativeWorkerReview(worker.shell, readState, task.worker);
      }
      return initiativeReview(
        ownPullRequests(task.worker.pullRequests).map((pullRequest) => ({
          state:
            pullRequest.state === "merged"
              ? "merged"
              : (readState(pullRequest) ?? pullRequest.state),
        })),
      );
    };
    const failedSetup =
      stage !== "needs-you" || worker === undefined ? null : failedSetupOf(worker.shell);
    const heldMessages = task.worker?.heldMessages ?? 0;
    const heldByFailure =
      task.resolution === null &&
      stage !== "canceled" &&
      task.worker !== null &&
      (task.worker.gone === null
        ? worker?.shell.status === "failed" || worker?.shell.lastTurnFailed === true
        : isGoneAfterFailure(task.worker));
    return {
      task,
      stage,
      finished: stage === "done" || stage === "canceled",
      doneBy:
        stage !== "done" || task.resolution !== null || task.worker === null
          ? null
          : settled
            ? "settled"
            : // Its closed Linear issue can finish it too, once the worker is deleted.
              stageOf(withoutIssue) === "done"
              ? "merged"
              : null,
      canAnswer: stage === "needs-you" && worker !== undefined && workerAsksHere(worker),
      workerTitle: worker === undefined ? null : formatSubagentDisplayTitle(worker.shell.title),
      failedSetup:
        failedSetup === null || heldMessages === 0 ? failedSetup : { ...failedSetup, heldMessages },
      heldByFailure,
      // Settling the worker of a changed answer isn't enough either.
      needsMarkDone:
        heldByFailure ||
        (stage === "done" && task.resolution === null && task.plan?.run?.reworks === true),
      review: stage === "in-review" ? review() : null,
      completedAt:
        stage !== "done"
          ? null
          : (task.resolution?.at ??
            (worker === undefined ? null : initiativeWorkerCompletedAt(worker.shell))),
    };
  });
}

/** Where a card of To do was dropped in Queued, and the version it had when it was pressed. */
export interface InitiativeQueueDrop {
  readonly fingerprint: string;
  /** What Queued showed at pick-up, without the task. */
  readonly heldIds: ReadonlyArray<InitiativeTaskId>;
  /** How many of `heldIds` are above the drop. */
  readonly gap: number;
}

export interface InitiativeTaskMove {
  readonly id: InitiativeTaskId;
  /** The task it goes right behind; null for the top. Undefined keeps its place. */
  readonly after: InitiativeTaskId | null | undefined;
  /** The task's `updatedAt` in the reply, null until the server has accepted the move. */
  readonly savedAt: string | null;
  /** It also approves the task. That reply has no time, so it notes the read on screen by then. */
  readonly approval?: {
    readonly accepted: { readonly read: number | undefined } | null;
    /** Until it is sent, as what it does can still change. */
    readonly drop?: InitiativeQueueDrop;
  };
}

/** Whether the server has accepted the move, so that no later failure undoes it. */
export const isAnswered = ({ savedAt, approval }: InitiativeTaskMove): boolean =>
  approval === undefined ? savedAt !== null : approval.accepted !== null;

/** The saved list with the user's own moves on top, in the order they were made. */
export function applyInitiativeTaskMoves(
  tasks: ReadonlyArray<InitiativeTask>,
  moves: ReadonlyArray<InitiativeTaskMove>,
): ReadonlyArray<InitiativeTask> {
  return moves.reduce((current, { id, after }) => {
    if (after === undefined) return current;
    const moved = current.find((task) => task.id === id);
    const rest = current.filter((task) => task.id !== id);
    const place = rest.findIndex((task) => task.id === after) + 1;
    if (moved === undefined || (after !== null && place === 0)) return current;
    return [...rest.slice(0, place), moved, ...rest.slice(place)];
  }, tasks);
}

/** The moves the list does not show yet. A reply can arrive before the list that has its change. */
export function unlandedInitiativeTaskMoves<Move extends InitiativeTaskMove>(
  tasks: ReadonlyArray<InitiativeTask>,
  moves: ReadonlyArray<Move>,
  /** Which read of the list `tasks` is. */
  read?: number,
): ReadonlyArray<Move> {
  return moves.filter(({ id, savedAt, approval }) => {
    if (approval !== undefined) {
      return approval.accepted === null || read === undefined || approval.accepted.read === read;
    }
    if (savedAt === null) return true;
    const task = tasks.find((entry) => entry.id === id);
    return task !== undefined && Date.parse(task.updatedAt) < Date.parse(savedAt);
  });
}

/**
 * Where to save a task dropped on another, or null when that changes nothing, or when the two tasks
 * it was dropped between are no longer next to each other.
 */
export function initiativeTaskDrop(input: {
  /** The order the user saw, which can be older than `openIds`. */
  readonly shownIds: ReadonlyArray<InitiativeTaskId>;
  readonly openIds: ReadonlyArray<InitiativeTaskId>;
  readonly id: InitiativeTaskId;
  readonly overId: InitiativeTaskId;
}): { readonly after: InitiativeTaskId | null } | null {
  const { shownIds, openIds, id, overId } = input;
  const place = shownIds.indexOf(overId);
  const from = openIds.indexOf(id);
  if (id === overId || place === -1 || from === -1) return null;
  const above = shownIds.filter((shown) => shown !== id).slice(0, place);
  const after = above.findLast((shown) => openIds.includes(shown)) ?? null;
  if (after === (openIds[from - 1] ?? null)) return null;
  // The task below the drop. Those that opened or finished meanwhile don't count.
  const below = (ids: typeof openIds, others: typeof openIds) => {
    const both = ids.filter((other) => other !== id && others.includes(other));
    return both[after === null ? 0 : both.indexOf(after) + 1];
  };
  return below(shownIds, openIds) === below(openIds, shownIds) ? { after } : null;
}

/** A field's value on the server, with the task's `updatedAt` from the same read. */
export interface TaskFieldValue {
  readonly text: string;
  readonly updatedAt: string;
}

export interface TaskFieldEdit {
  /** What the user typed, and the value it was typed over. */
  readonly draft?: { readonly text: string; readonly base: string } | undefined;
  /** The last text saved here, and the task's `updatedAt` in the reply. */
  readonly saved?: TaskFieldValue | undefined;
}

/**
 * The text saved here until the server's value is later than that save. At the same time the save
 * still counts: an older server's description has only the list's time, and can arrive after it.
 */
const currentText = (edit: TaskFieldEdit | undefined, server: TaskFieldValue) =>
  edit?.saved !== undefined && Date.parse(server.updatedAt) <= Date.parse(edit.saved.updatedAt)
    ? edit.saved.text
    : server.text;

/** What a field shows, and whether its value changed under the text being edited. */
export function readTaskField(edit: TaskFieldEdit | undefined, server: TaskFieldValue) {
  const current = currentText(edit, server);
  const draft = edit?.draft;
  if (draft === undefined || draft.text === current || draft.text === draft.base) {
    return { text: current, dirty: false, changed: false };
  }
  return { text: draft.text, dirty: true, changed: current !== draft.base };
}

export function editTaskField(
  edit: TaskFieldEdit | undefined,
  server: TaskFieldValue,
  text: string,
): TaskFieldEdit {
  const base = readTaskField(edit, server).dirty ? edit?.draft?.base : undefined;
  return { ...edit, draft: { text, base: base ?? currentText(edit, server) } };
}

interface TaskText {
  readonly title: string;
  readonly description: string;
}

/**
 * What to correct after a create, which may have returned the task of an earlier attempt. `sent` has
 * the text of every attempt made with the same id. A text they all sent is left out, because the
 * saved one can only differ if someone else changed it.
 */
export function createCorrection(
  sent: ReadonlyArray<TaskText>,
  now: TaskText,
): Partial<TaskText> | null {
  const title = sent.some((attempt) => attempt.title !== now.title);
  const description = sent.some((attempt) => attempt.description !== now.description);
  if (!title && !description) return null;
  return {
    ...(title ? { title: now.title } : {}),
    ...(description ? { description: now.description } : {}),
  };
}
