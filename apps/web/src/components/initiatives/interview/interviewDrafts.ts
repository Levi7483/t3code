import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

/** A text that no longer fits must not leave an older one behind, which a reload would bring back. */
const tabStorage = (): StateStorage => {
  const storage = window.sessionStorage;
  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      try {
        storage.setItem(name, value);
      } catch {
        storage.removeItem(name);
      }
    },
    removeItem: (name) => storage.removeItem(name),
  };
};

/**
 * What the user entered in an interview and hasn't saved, by decision. Kept with the browser tab, so
 * that neither leaving the page nor a reload loses any of it.
 */
export const createInterviewDrafts = <Draft>(name: string) =>
  create<Readonly<Record<string, Draft | undefined>>>()(
    persist(() => ({}), {
      name: `t3code:interview-${name}:v1`,
      storage: createJSONStorage(tabStorage),
    }),
  );
