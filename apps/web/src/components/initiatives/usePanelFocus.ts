import { type RefObject, useEffect, useRef } from "react";

/**
 * Keeps focus in the panel while the user works in it. A control that is removed or disabled
 * drops focus on the page, and the next keys would be typed into the coordinator's message box.
 */
export function usePanelFocus(panelRef: RefObject<HTMLElement | null>) {
  const working = useRef(false);
  const lastControl = useRef<HTMLElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows DOM focus, and controls that vanish or are disabled under it
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    const doc = panel.ownerDocument;
    const repair = () => {
      const active = doc.activeElement;
      if (!working.current || !panel.isConnected) return;
      if (active !== null && active !== doc.body && !active.matches(":disabled")) return;
      const last = lastControl.current;
      const connected = last?.isConnected === true ? last : null;
      // Never another control: Enter there would answer something nobody has read.
      const target =
        connected !== null && !connected.matches(":disabled")
          ? connected
          : (connected?.closest("form")?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
            panel.querySelector<HTMLElement>("[data-workspace-focus-default]") ??
            panel);
      target.focus({ preventScroll: true });
    };
    // Runs before React's handlers below, which also see the panel's menus, rendered elsewhere.
    const leave = () => {
      working.current = false;
    };
    const lose = (event: FocusEvent) => {
      if (event.relatedTarget === null) queueMicrotask(repair);
    };
    const observer = new MutationObserver(repair);
    observer.observe(panel, { subtree: true, childList: true, attributeFilter: ["disabled"] });
    doc.addEventListener("focusin", leave, true);
    doc.addEventListener("pointerdown", leave, true);
    doc.addEventListener("focusout", lose, true);
    return () => {
      observer.disconnect();
      doc.removeEventListener("focusin", leave, true);
      doc.removeEventListener("pointerdown", leave, true);
      doc.removeEventListener("focusout", lose, true);
    };
  }, [panelRef]);

  return {
    onFocusCapture: (event: { readonly target: EventTarget }) => {
      working.current = true;
      const { target } = event;
      if (target instanceof HTMLElement && panelRef.current?.contains(target)) {
        lastControl.current = target;
      }
    },
    onPointerDownCapture: () => {
      working.current = true;
    },
  };
}
