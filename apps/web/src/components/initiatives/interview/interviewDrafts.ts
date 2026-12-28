import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

/**
 * What the user entered in an interview and hasn't saved, by decision. Kept with the browser tab, so
 * that neither leaving the page nor a reload loses any of it.
 */
export const createInterviewDrafts = <Draft>(name: string) =>
  create<Readonly<Record<string, Draft | undefined>>>()(
    persist(() => ({}), {
      name: `t3code:interview-${name}:v1`,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window === "undefined" ? undefined : window.sessionStorage),
      ),
    }),
  );
