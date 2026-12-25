import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

interface InitiativeDraft {
  readonly instructions?: string | undefined;
  /** The edited text and the revision of MEMORY.md it was edited from. */
  readonly memory?: { readonly text: string; readonly revision: string } | undefined;
}

const NO_DRAFT: InitiativeDraft = {};

// Outside the panel, which unmounts whenever another tab shows.
const useDrafts = create<{ readonly byThread: Readonly<Record<string, InitiativeDraft>> }>(() => ({
  byThread: {},
}));

/** Unsaved edits to an initiative's instructions and memory, kept until saved or reloaded. */
export function useInitiativeDraft(ref: ScopedThreadRef) {
  const key = threadKey(ref);
  const draft = useDrafts((state) => state.byThread[key] ?? NO_DRAFT);
  const change = (next: InitiativeDraft) =>
    useDrafts.setState(({ byThread }) => ({
      byThread: { ...byThread, [key]: { ...byThread[key], ...next } },
    }));
  return [draft, change] as const;
}
