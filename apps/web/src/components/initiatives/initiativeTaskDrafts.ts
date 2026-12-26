import type { TaskFieldDraft } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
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
  readonly title?: TaskFieldDraft | undefined;
  readonly description?: TaskFieldDraft | undefined;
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
  edits: {},
};

// Outside the panel, which unmounts whenever another tab or thread shows.
const useDrafts = create<{
  readonly byThread: Readonly<Record<string, InitiativeTaskDrafts | undefined>>;
}>(() => ({ byThread: {} }));

/** The Tasks tab's open page and unsaved text. A change gets the newest state, also after a save. */
export function useInitiativeTaskDrafts(ref: ScopedThreadRef) {
  const key = threadKey(ref);
  const drafts = useDrafts((state) => state.byThread[key] ?? NOTHING_OPEN);
  const change = (update: (current: InitiativeTaskDrafts) => Partial<InitiativeTaskDrafts>) =>
    useDrafts.setState(({ byThread }) => {
      const current = byThread[key] ?? NOTHING_OPEN;
      return { byThread: { ...byThread, [key]: { ...current, ...update(current) } } };
    });
  const changeEdit = (id: InitiativeTaskId, update: (edit: TaskEdit) => TaskEdit) =>
    change(({ edits }) => ({ edits: { ...edits, [id]: update(edits[id] ?? {}) } }));
  return { ...drafts, change, changeEdit };
}
