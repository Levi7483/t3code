import { createCorrection, type TaskFieldEdit } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";

interface NewTaskDraft {
  /** Chosen by the first save, so that saving again adds nothing. */
  readonly id: InitiativeTaskId | null;
  readonly title: string;
  readonly description: string;
  /** The text of every attempt to save it. */
  readonly sent: ReadonlyArray<{ readonly title: string; readonly description: string }>;
  readonly saving: boolean;
}

interface TaskEdit {
  readonly title?: TaskFieldEdit | undefined;
  readonly description?: TaskFieldEdit | undefined;
  readonly saving?: boolean;
}

interface InitiativeTaskDrafts {
  readonly page:
    | {
        readonly kind: "list";
        /** The task whose page was just left or that was just created. */
        readonly from: InitiativeTaskId | null;
      }
    | { readonly kind: "new" }
    | { readonly kind: "task"; readonly id: InitiativeTaskId };
  readonly newTask: NewTaskDraft;
  /** The task that the last finished save of a new one added. */
  readonly created: InitiativeTaskId | null;
  readonly edits: Readonly<Record<InitiativeTaskId, TaskEdit | undefined>>;
}

export const NO_NEW_TASK: NewTaskDraft = {
  id: null,
  title: "",
  description: "",
  sent: [],
  saving: false,
};

/** The text as it is sent. */
export const newTaskText = ({ title, description }: NewTaskDraft) => ({
  title: title.trim(),
  description,
});

const NOTHING_OPEN: InitiativeTaskDrafts = {
  page: { kind: "list", from: null },
  newTask: NO_NEW_TASK,
  created: null,
  edits: {},
};

// Outside the panel, which unmounts whenever another tab or thread shows.
const useDrafts = create<{
  readonly byThread: Readonly<Record<string, InitiativeTaskDrafts | undefined>>;
}>(() => ({ byThread: {} }));

function changeDrafts(
  key: string,
  update: (current: InitiativeTaskDrafts) => Partial<InitiativeTaskDrafts>,
) {
  useDrafts.setState(({ byThread }) => {
    const current = byThread[key] ?? NOTHING_OPEN;
    return { byThread: { ...byThread, [key]: { ...current, ...update(current) } } };
  });
}

/** The Tasks tab's open page and unsaved text. A change gets the newest state, also after a save. */
export function useInitiativeTaskDrafts(ref: ScopedThreadRef) {
  const key = threadKey(ref);
  const drafts = useDrafts((state) => state.byThread[key] ?? NOTHING_OPEN);
  const change = (update: (current: InitiativeTaskDrafts) => Partial<InitiativeTaskDrafts>) =>
    changeDrafts(key, update);
  const changeEdit = (id: InitiativeTaskId, update: (edit: TaskEdit) => TaskEdit) =>
    change(({ edits }) => ({ edits: { ...edits, [id]: update(edits[id] ?? {}) } }));
  return { ...drafts, change, changeEdit };
}

/** Finds the new task on the list when its reply was lost, but it was saved just as in the form. */
export function useSavedNewTask(
  ref: ScopedThreadRef,
  isListed: (id: InitiativeTaskId) => boolean,
  onSaved?: (id: InitiativeTaskId) => void,
): InitiativeTaskId | null {
  const key = threadKey(ref);
  // Only the answer, so that typing redraws nothing here.
  const savedId = useDrafts(({ byThread }) => {
    const { newTask } = byThread[key] ?? NOTHING_OPEN;
    return newTask.id !== null &&
      !newTask.saving &&
      isListed(newTask.id) &&
      createCorrection(newTask.sent, newTaskText(newTask)) === null
      ? newTask.id
      : null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's list decides when the draft is done, or its next text would replace the saved task's
  useEffect(() => {
    if (savedId === null) return;
    changeDrafts(key, () => ({ newTask: NO_NEW_TASK, created: savedId }));
    onSaved?.(savedId);
  });
  return savedId;
}

/** Calls back when a save of a new task ends while this is mounted, wherever it was started. */
export function useCreatedTask(ref: ScopedThreadRef, onCreated: (id: InitiativeTaskId) => void) {
  const key = threadKey(ref);
  const created = useDrafts(({ byThread }) => byThread[key]?.created ?? null);
  const seen = useRef(created);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save can end after the page that started it is gone, so only the store can tell
  useLayoutEffect(() => {
    if (created === seen.current) return;
    seen.current = created;
    if (created !== null) onCreated(created);
  });
}
