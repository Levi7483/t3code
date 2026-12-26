import { T } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export function PanelMessage({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

interface Query {
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

/** Says why something on screen is incomplete or no longer updated. */
export function RetryLine({
  isPending = false,
  onRetry,
  label,
  children,
}: {
  readonly isPending?: boolean;
  readonly onRetry: () => void;
  readonly label?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <p className="min-w-0 flex-1 text-sm text-warning-foreground" role="status">
        {children}
      </p>
      <Button size="xs" variant="outline" disabled={isPending} onClick={onRetry}>
        {label ?? <T>Retry</T>}
      </Button>
    </div>
  );
}

/** Next to what did load, once its updates have stopped with an error. */
export function UpdatesStopped({
  query: { error, isPending, refresh },
}: {
  readonly query: Query;
}) {
  return error === null ? null : (
    <RetryLine isPending={isPending} onRetry={refresh}>
      {error}
    </RetryLine>
  );
}

/** In place of what is still loading, or why it could not be loaded. */
export function NotLoaded({ query: { error, isPending, refresh } }: { readonly query: Query }) {
  return (
    <PanelMessage>
      {error === null || isPending ? (
        <Spinner size="sm" />
      ) : (
        <>
          <p>{error}</p>
          <Button size="xs" variant="outline" onClick={refresh}>
            <T>Retry</T>
          </Button>
        </>
      )}
    </PanelMessage>
  );
}
