import { type ComponentProps, useRef } from "react";

import { Button } from "../ui/button";
import type { PlanVersion } from "./usePlanActions";

/**
 * Approves the versions that were on screen when the press began. A newer one that arrives before
 * the pointer or key is up is not approved: the server refuses the older one.
 */
export function ApproveButton({
  versions,
  onApprove,
  ...button
}: Pick<ComponentProps<typeof Button>, "size" | "aria-label" | "children"> & {
  /** Null while it can't be approved. */
  readonly versions: ReadonlyArray<PlanVersion> | null;
  readonly onApprove: (versions: ReadonlyArray<PlanVersion>) => void;
}) {
  const pressed = useRef<ReadonlyArray<PlanVersion> | null>(null);
  return (
    <Button
      {...button}
      variant="outline"
      disabled={versions === null}
      onPointerDown={() => {
        pressed.current = versions;
      }}
      onKeyDown={(event) => {
        const presses = event.key === "Enter" || event.key === " ";
        if (presses && !event.repeat) pressed.current = versions;
      }}
      onClick={() => {
        const chosen = pressed.current ?? versions;
        pressed.current = null;
        if (chosen !== null) onApprove(chosen);
      }}
    />
  );
}
