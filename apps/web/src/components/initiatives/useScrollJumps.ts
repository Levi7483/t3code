import { type RefObject, useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { observeResize } from "~/lib/observeResize";

/**
 * How often the browser scrolled the view by itself as its content changed size, for instance back
 * to the top when the content now fits. Counted before the jump is painted. The user resizing the
 * panel does not count.
 */
export function useScrollJumps(
  viewRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
): number {
  const [jumps, setJumps] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the DOM's scroll place, whatever changed it
  useEffect(() => {
    const view = viewRef.current;
    const content = contentRef.current;
    if (view === null || content === null) return;
    const read = () => ({
      top: view.scrollTop,
      height: content.offsetHeight,
      width: content.offsetWidth,
    });
    let last = read();
    // The jump's scroll event can come before or after the resize is reported.
    const compare = () => {
      const now = read();
      const jumped = now.top !== last.top && now.height !== last.height && now.width === last.width;
      last = now;
      if (jumped) setJumps((count) => count + 1);
    };
    const onScroll = () => flushSync(compare);
    view.addEventListener("scroll", onScroll, { passive: true });
    const stop = observeResize(content, compare);
    return () => {
      view.removeEventListener("scroll", onScroll);
      stop();
    };
  }, [viewRef, contentRef]);
  return jumps;
}
