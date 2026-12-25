import { type ReactNode, useEffect, useState } from "react";

const LANDED_CLICK_GUARD_MS = 500;

interface Change {
  readonly arrived: ReadonlyArray<string>;
  readonly left: boolean;
}

interface Watched {
  readonly visible: ReadonlyArray<string>;
  /** The changes of the last moment, oldest first. Each ends on its own. */
  readonly recent: ReadonlyArray<Change>;
}

const NOTHING_WATCHED: Watched = { visible: [], recent: [] };

/**
 * Watches everything that can take another's place on screen. For a moment after one leaves, the
 * rest may have moved under the pointer, so the remains of a double-click must not activate them.
 */
export function useLandedClicks(visible: ReadonlyArray<string>) {
  const [watched, setWatched] = useState(NOTHING_WATCHED);
  const arrived = visible.filter((id) => !watched.visible.includes(id));
  const left = watched.visible.some((id) => !visible.includes(id));
  if (arrived.length > 0 || left) {
    setWatched({ visible, recent: [...watched.recent, { arrived, left }] });
  }
  const latest = watched.recent.at(-1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that ends each change; a later change must not cancel it
  useEffect(() => {
    if (latest === undefined) return;
    setTimeout(
      () =>
        setWatched((current) => ({
          ...current,
          recent: current.recent.slice(current.recent.indexOf(latest) + 1),
        })),
      LANDED_CLICK_GUARD_MS,
    );
  }, [latest]);
  return {
    /** Something left, so anything may have moved. */
    moved: watched.recent.some((change) => change.left),
    /** It appeared a moment ago. */
    isNew: (id: string) => watched.recent.some((change) => change.arrived.includes(id)),
    /** The user rearranged the list, so nothing moved unexpectedly. */
    reset: () => setWatched(NOTHING_WATCHED),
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
