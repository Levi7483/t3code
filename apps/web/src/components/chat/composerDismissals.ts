import { createComposerDismissals } from "@t3tools/client-runtime/composer-dismissals";
import { useSyncExternalStore } from "react";

const key = "t3code:composer-dismissals:v1";
export const composerDismissals = createComposerDismissals(
  () => localStorage.getItem(key),
  (value) => localStorage.setItem(key, value),
);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) composerDismissals.reload();
  });
}

export function useComposerDismissals() {
  return useSyncExternalStore(composerDismissals.subscribe, composerDismissals.getSnapshot);
}
