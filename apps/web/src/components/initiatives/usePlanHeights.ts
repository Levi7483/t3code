import { type RefObject, useEffect, useState } from "react";

import { observeResize } from "~/lib/observeResize";

/**
 * How high every `data-plan-part` in the view is, in no order. Any change of it moves something,
 * also when the parts are as high together as before. Known before the change is painted.
 */
export function usePlanHeights(viewRef: RefObject<HTMLElement | null>, partsKey: string) {
  const [heights, setHeights] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the DOM, whatever changed it
  useEffect(() => {
    const parts = [...(viewRef.current?.querySelectorAll<HTMLElement>("[data-plan-part]") ?? [])];
    return observeResize(parts, () =>
      setHeights(
        parts
          .map((part) => JSON.stringify([part.dataset.planPart, part.offsetHeight]))
          .toSorted()
          .join(),
      ),
    );
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Another set of parts has other elements to measure.
  }, [viewRef, partsKey]);
  return heights;
}
