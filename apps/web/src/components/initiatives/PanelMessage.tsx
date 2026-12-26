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

/** In place of what is still loading, or why it could not be loaded. */
export function NotLoaded({
  query: { error, isPending, refresh },
}: {
  readonly query: {
    readonly error: string | null;
    readonly isPending: boolean;
    readonly refresh: () => void;
  };
}) {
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
