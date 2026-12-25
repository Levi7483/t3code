import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

/**
 * How often a change of `cause` moved the element up or down. Counted before the move is painted.
 * Other moves do not count, such as the user resizing the panel.
 */
export function useMovesBy(cause: unknown, elementRef: RefObject<HTMLElement | null>): number {
  const [moves, setMoves] = useState(0);
  const last = useRef<{ readonly cause: unknown; readonly top: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the DOM once `cause` has changed it, before paint
  useLayoutEffect(() => {
    const top = elementRef.current?.offsetTop;
    if (top === undefined) return;
    const previous = last.current;
    last.current = { cause, top };
    if (previous !== null && previous.cause !== cause && previous.top !== top) {
      setMoves((count) => count + 1);
    }
  }, [cause, elementRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a resize moves the element too, and the next change is compared with where it is by then
  useEffect(() => {
    const element = elementRef.current;
    if (element === null) return;
    return observeResize(element, () => {
      if (last.current !== null) last.current = { ...last.current, top: element.offsetTop };
    });
  }, [elementRef]);

  return moves;
}
