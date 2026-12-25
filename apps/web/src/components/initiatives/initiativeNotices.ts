import type { InitiativeFailure } from "@t3tools/client-runtime/initiative-failure";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

interface FailedHalt {
  readonly action: "pause" | "archive";
  readonly failure: InitiativeFailure;
}

// Outside the panel, which unmounts whenever another tab shows.
const useNotices = create<{ readonly byThread: Readonly<Record<string, FailedHalt | undefined>> }>(
  () => ({ byThread: {} }),
);

/** The initiative's last pause or archive when it failed, until dismissed or a change succeeds. */
export const useInitiativeNotice = (ref: ScopedThreadRef) =>
  useNotices((state) => state.byThread[threadKey(ref)]);

export const setInitiativeNotice = (ref: ScopedThreadRef, notice: FailedHalt | undefined) =>
  useNotices.setState(({ byThread }) => ({ byThread: { ...byThread, [threadKey(ref)]: notice } }));
