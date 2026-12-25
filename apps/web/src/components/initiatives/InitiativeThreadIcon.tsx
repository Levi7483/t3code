import { T, useGT } from "gt-react";
import { TargetIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Marks a thread that coordinates an initiative, before its title in the sidebar. */
export function InitiativeThreadIcon() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`Initiative`}
          className="inline-flex h-5 shrink-0 items-center text-primary"
        />
      }
      side="top"
      label={<T>Initiative</T>}
    >
      <TargetIcon aria-hidden className="size-4" />
    </SharedTooltipTrigger>
  );
}
