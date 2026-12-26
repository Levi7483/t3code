import {
  createCorrection,
  readTaskField,
  type TaskFieldEdit,
} from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";

import { initiativeTasksAtom, useShownTaskDetails } from "~/state/initiativeTasks";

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
  readonly edits: ReadonlyMap<InitiativeTaskId, TaskEdit>;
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
  edits: new Map(),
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
    change(({ edits }) => ({ edits: new Map(edits).set(id, update(edits.get(id) ?? {})) }));
  return { ...drafts, change, changeEdit };
}

/** Where a task has text of this window that is not saved. */
export type UnsavedPlace = "page" | "new-task";

const isTyped = (edit: TaskFieldEdit | undefined) =>
  edit?.draft !== undefined && edit.draft.text !== edit.draft.base;

/**
 * The tasks of a plan with text that is not saved yet, or is being saved, also while their page is
 * closed. Without plan approval no task has a plan, and nothing is watched.
 */
export function useUnsavedTasks(ref: ScopedThreadRef): ReadonlyMap<InitiativeTaskId, UnsavedPlace> {
  const key = threadKey(ref);
  const tasks = useAtomValue(initiativeTasksAtom(key)) ?? [];
  const planned = tasks.filter(({ plan }) => plan !== undefined);
  // Both selectors return text, so that typing redraws nothing until the answer changes.
  const described = useDrafts(({ byThread }) =>
    JSON.stringify(
      planned.flatMap(({ id }) => (isTyped(byThread[key]?.edits.get(id)?.description) ? [id] : [])),
    ),
  );
  const details = useShownTaskDetails(key, JSON.parse(described) as Array<InitiativeTaskId>);
  const unsaved = useDrafts(({ byThread }) => {
    const { edits, newTask } = byThread[key] ?? NOTHING_OPEN;
    const places = planned.flatMap(({ id, title, updatedAt }) => {
      const edit = edits.get(id);
      if (edit !== undefined) {
        const saved = details.get(id);
        const isUnsaved =
          edit.saving === true ||
          readTaskField(edit.title, { text: title, updatedAt }).dirty ||
          (isTyped(edit.description) &&
            // Unknown until the saved description has loaded.
            (saved === undefined ||
              saved.description === null ||
              readTaskField(edit.description, {
                text: saved.description,
                updatedAt: saved.updatedAt ?? updatedAt,
              }).dirty));
        if (isUnsaved) return [[id, "page"]];
      }
      const isNew =
        newTask.id === id &&
        (newTask.saving || createCorrection(newTask.sent, newTaskText(newTask)) !== null);
      return isNew ? [[id, "new-task"]] : [];
    });
    return JSON.stringify(places);
  });
  return new Map(JSON.parse(unsaved) as Array<[InitiativeTaskId, UnsavedPlace]>);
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
