import type { InitiativeFailure } from "@t3tools/client-runtime/initiative-failure";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

interface FailedHalt {
  readonly action: "pause" | "archive";
  readonly failure: InitiativeFailure;
}

// Outside the panel, which unmounts whenever another tab shows.
const useNotices = create<{
  readonly byThread: Readonly<Record<string, FailedHalt | undefined>>;
  readonly busy: Readonly<Record<string, boolean | undefined>>;
}>(() => ({ byThread: {}, busy: {} }));

/** The initiative's last pause or archive when it failed, until dismissed or a change succeeds. */
export const useInitiativeNotice = (ref: ScopedThreadRef) =>
  useNotices((state) => state.byThread[threadKey(ref)]);

export const setInitiativeNotice = (ref: ScopedThreadRef, notice: FailedHalt | undefined) =>
  useNotices.setState(({ byThread }) => ({ byThread: { ...byThread, [threadKey(ref)]: notice } }));

/** Whether the initiative is being changed, also when that began in a view that has closed since. */
export const useInitiativeBusy = (ref: ScopedThreadRef) =>
  useNotices((state) => state.busy[threadKey(ref)] === true);

export const setInitiativeBusy = (ref: ScopedThreadRef, busy: boolean) =>
  useNotices.setState((state) => ({
    busy: { ...state.busy, [threadKey(ref)]: busy || undefined },
  }));

const noticeAreas = new Map<string, number>();

/** Counts a mounted element that shows the initiative's notice, until the returned cleanup runs. */
export function addNoticeArea(key: string) {
  noticeAreas.set(key, (noticeAreas.get(key) ?? 0) + 1);
  return () => {
    const left = (noticeAreas.get(key) ?? 0) - 1;
    if (left > 0) noticeAreas.set(key, left);
    else noticeAreas.delete(key);
  };
}

export const hasNoticeArea = (ref: ScopedThreadRef) => noticeAreas.has(threadKey(ref));
