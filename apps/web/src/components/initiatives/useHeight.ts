import { useEffect, useState } from "react";

import { observeResize } from "~/lib/observeResize";

/** How high the element is, null while there is none. A change is known before it is painted. */
export function useHeight(element: HTMLElement | null): number | null {
  const [height, setHeight] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the DOM, whatever changed it
  useEffect(() => {
    if (element === null) return;
    const stop = observeResize(element, () => setHeight(element.offsetHeight));
    return () => {
      stop();
      setHeight(null);
    };
  }, [element]);
  return height;
}
