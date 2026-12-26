import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";

import type { groupInitiativeWorkers, ReadBranchPullRequestState } from "./initiativeOverview.ts";
import { type InitiativeTaskStage, initiativeTaskStage } from "./initiativeTaskStage.ts";
import { formatSubagentDisplayTitle } from "./state/subagentDisplay.ts";

type InitiativeWorker = ReturnType<typeof groupInitiativeWorkers>[number]["workers"][number];

/** `loading` while the worker may still turn up, `unknown` once it did not. */
export type InitiativeTaskRowStage = InitiativeTaskStage | "loading" | "unknown";

export interface InitiativeTaskRow {
  readonly task: InitiativeTask;
  readonly stage: InitiativeTaskRowStage;
  readonly finished: boolean;
  /** What made it done, when nobody marked it so. */
  readonly doneBy: "settled" | "merged" | null;
  readonly canAnswer: boolean;
  /** Null while the worker's thread is not loaded. */
  readonly workerTitle: string | null;
}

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
        : task.worker.resolved);
    const stage =
      initiativeTaskStage(
        task,
        worker?.shell ?? null,
        worker?.pendingSubagentRequest,
        // Nothing it could answer changes the stage of a settled worker that is gone.
        task.worker !== null && task.worker.gone !== null && settled ? undefined : readState,
      ) ?? (input.workersPending ? "loading" : "unknown");
    return {
      task,
      stage,
      finished: stage === "done" || stage === "canceled",
      doneBy: stage !== "done" || task.resolution !== null ? null : settled ? "settled" : "merged",
      canAnswer: stage === "needs-you" && worker !== undefined && workerAsksHere(worker),
      workerTitle: worker === undefined ? null : formatSubagentDisplayTitle(worker.shell.title),
    };
  });
}

export interface InitiativeTaskMove {
  readonly id: InitiativeTaskId;
  /** The task it goes right behind; null for the top. */
  readonly after: InitiativeTaskId | null;
  /** The task's `updatedAt` in the reply, null until the server has accepted the move. */
  readonly savedAt: string | null;
}

/** The saved list with the user's own moves on top, in the order they were made. */
export function applyInitiativeTaskMoves(
  tasks: ReadonlyArray<InitiativeTask>,
  moves: ReadonlyArray<InitiativeTaskMove>,
): ReadonlyArray<InitiativeTask> {
  return moves.reduce((current, { id, after }) => {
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
): ReadonlyArray<Move> {
  return moves.filter(({ id, savedAt }) => {
    if (savedAt === null) return true;
    const task = tasks.find((entry) => entry.id === id);
    return task !== undefined && Date.parse(task.updatedAt) < Date.parse(savedAt);
  });
}

/** Where to save a task dropped on another, or null when that changes nothing. */
export function initiativeTaskDrop(input: {
  /** The order on screen, which can be older than `openIds`. */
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
  return after === (openIds[from - 1] ?? null) ? null : { after };
}

export interface TaskFieldDraft {
  readonly text: string;
  /** The saved values the user started from or replaced, and what they saved, newest last. */
  readonly seen: ReadonlyArray<string>;
}

/** What a field shows for the text being edited and the value saved now. */
export function readTaskField(draft: TaskFieldDraft | undefined, current: string) {
  if (draft === undefined) return { text: current, dirty: false, changed: false, finished: false };
  const { text, seen } = draft;
  const newest = seen.at(-1);
  const isNews = !seen.includes(current);
  // The list can lag behind a save, so an older value that matches the text settles nothing.
  if (text === current ? isNews || current === newest : isNews && text === newest) {
    return { text: current, dirty: false, changed: false, finished: true };
  }
  const dirty = text !== newest;
  return { text, dirty, changed: dirty && isNews, finished: false };
}

export function editTaskField(
  draft: TaskFieldDraft | undefined,
  current: string,
  text: string,
): TaskFieldDraft {
  return draft === undefined || readTaskField(draft, current).finished
    ? { text, seen: [current] }
    : { ...draft, text };
}

/** The draft once its text was saved over `current`. It stays until the list shows that text. */
export function savedTaskField({ text, seen }: TaskFieldDraft, current: string): TaskFieldDraft {
  return { text, seen: [...seen, current, text] };
}

/** The draft if it has text that was never saved. */
export const unsavedTaskField = (draft: TaskFieldDraft | undefined) =>
  draft !== undefined && draft.text !== draft.seen.at(-1) ? draft : undefined;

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
