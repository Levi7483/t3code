import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

/** The initiative whose start form is open, by thread. One at a time, as it is a dialog. */
export const useRunForm = create<{ readonly openFor: string | null }>(() => ({ openFor: null }));

export const openRunForm = (threadRef: ScopedThreadRef) =>
  useRunForm.setState({ openFor: threadKey(threadRef) });

export const closeRunForm = () => useRunForm.setState({ openFor: null });
