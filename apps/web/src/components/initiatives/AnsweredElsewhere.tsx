import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { Button } from "../ui/button";

/** Says why the request that was open is gone, when it was not answered here. */
export function AnsweredElsewhere({
  title,
  onDismiss,
}: {
  readonly title: string | null;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  return title === null ? null : (
    <div className="flex items-start gap-2 rounded-md bg-muted/50 py-1.5 pr-1 pl-2 text-xs text-muted-foreground">
      <p role="status" className="min-w-0 flex-1 py-1 wrap-anywhere">
        {gt`${{ title }} no longer needs your answer. It was answered elsewhere, or the agent moved on.`}
      </p>
      <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Dismiss`} onClick={onDismiss}>
        <XIcon />
      </Button>
    </div>
  );
}
