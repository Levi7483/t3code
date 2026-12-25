import { type ReactNode, useEffect, useState } from "react";

const LANDED_CLICK_GUARD_MS = 500;

/**
 * Watches the ordered list of everything that can take another's place on screen. For a moment
 * after one leaves, the rest may have moved under the pointer, so the remains of a double-click
 * must not activate them.
 */
export function useLandedClicks(visible: ReadonlyArray<string>) {
  const [settled, setSettled] = useState<ReadonlyArray<string>>([]);
  const changed =
    settled.length !== visible.length || settled.some((id, index) => id !== visible[index]);
  const key = JSON.stringify(visible);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that ends the landed click guard, restarted by every change
  useEffect(() => {
    if (!changed) return;
    const timeout = setTimeout(
      () => setSettled(JSON.parse(key) as ReadonlyArray<string>),
      LANDED_CLICK_GUARD_MS,
    );
    return () => clearTimeout(timeout);
  }, [changed, key]);
  return {
    /** Something left, so anything may have moved. */
    moved: settled.some((id) => !visible.includes(id)),
    /** It appeared a moment ago. */
    isNew: (id: string) => !settled.includes(id),
    /** The user rearranged the list, so nothing moved unexpectedly. */
    reset: () => setSettled([]),
  };
}

/** Ignores clicks, and Enter on a control, while `guarded`. Typing goes on. */
export function LandedClickGuard({
  guarded,
  className = "",
  children,
}: {
  readonly guarded: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={guarded ? `pointer-events-none ${className}` : className}
      onClickCapture={(event) => {
        if (!guarded) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}
