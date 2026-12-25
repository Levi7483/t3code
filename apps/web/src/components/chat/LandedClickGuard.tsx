import { type ReactNode, useEffect, useState } from "react";

const LANDED_CLICK_GUARD_MS = 500;

/**
 * Ignores clicks and Enter for a moment after a request takes the place of an answered one, so
 * the rest of a double-click cannot answer a request nobody has read.
 */
export function LandedClickGuard({
  after,
  arrived,
  children,
}: {
  /** What stands above the request. When that goes, the request moves into its place. */
  readonly after: string | null;
  /** The request appeared by itself, rather than because the user opened it. */
  readonly arrived: boolean;
  readonly children: ReactNode;
}) {
  const [settledAfter, setSettledAfter] = useState(arrived ? undefined : after);
  const guarded = settledAfter !== after;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that ends the landed click guard
  useEffect(() => {
    if (!guarded) return;
    const timeout = setTimeout(() => setSettledAfter(after), LANDED_CLICK_GUARD_MS);
    return () => clearTimeout(timeout);
  }, [after, guarded]);
  return (
    <div
      className={guarded ? "pointer-events-none" : undefined}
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
