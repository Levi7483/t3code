import { type RefObject, useLayoutEffect } from "react";

import { observeResize } from "~/lib/observeResize";

/**
 * Keeps the explained card where it is on screen while the page gets narrower or wider, which gives
 * every card another height. Without one on screen, it keeps the topmost card.
 */
export function useSteadyCards(scrollerRef: RefObject<HTMLElement | null>) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- where the cards were can only be read from the DOM before its width changes
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const content = scroller?.firstElementChild;
    if (!scroller || !content) return;
    let width = scroller.clientWidth;
    let onScreen: ReadonlyArray<{ readonly card: Element; readonly top: number }> = [];
    const note = () => {
      const view = scroller.getBoundingClientRect();
      const cards: Array<(typeof onScreen)[number]> = [];
      for (const card of scroller.querySelectorAll("article")) {
        const { top, bottom } = card.getBoundingClientRect();
        if (top >= view.bottom) break;
        if (bottom > view.top) cards.push({ card, top: top - view.top });
      }
      onScreen = cards;
    };
    // Together, so the old places are used before the new ones are noted.
    const stopObserving = observeResize([scroller, content], () => {
      if (scroller.clientWidth !== width) {
        width = scroller.clientWidth;
        const held = onScreen.find(({ card }) => card.ariaCurrent === "true") ?? onScreen[0];
        if (held?.card.isConnected) {
          const top = held.card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          scroller.scrollTop += top - held.top;
        }
      }
      note();
    });
    const onScroll = () => {
      // The browser scrolls by itself once the width has changed, before that is reported above.
      if (scroller.clientWidth === width) note();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      stopObserving();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scrollerRef]);
}
