import { type MouseEvent, type RefObject, useRef } from "react";

import { useLandedClicks } from "../../chat/LandedClickGuard";

/** How far the pointer may move between the clicks of a double-click. */
const SAME_SPOT_PX = 10;

/**
 * Saving an answer brings the next question under the pointer, where the second click of a
 * double-click would answer it. Ignores that click in `contentRef` for a moment after `step` changes.
 * Keys and screen readers don't point anywhere, and a click elsewhere is meant.
 */
export function useRepeatedClicks(step: string, contentRef: RefObject<HTMLElement | null>) {
  const { moved } = useLandedClicks([step]);
  const last = useRef<{ readonly x: number; readonly y: number } | null>(null);
  return (event: MouseEvent) => {
    // A key or a screen reader made it.
    if (event.detail === 0) return;
    const before = last.current;
    last.current = { x: event.clientX, y: event.clientY };
    if (!moved || before === null || !contentRef.current?.contains(event.target as Node)) return;
    if (Math.hypot(event.clientX - before.x, event.clientY - before.y) > SAME_SPOT_PX) return;
    event.preventDefault();
    event.stopPropagation();
  };
}
