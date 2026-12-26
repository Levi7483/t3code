import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";
import { SquareKanbanIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { openInitiativeBoard } from "./openInitiative";

export function OpenBoardButton({
  threadRef,
  label,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Names the button for screen readers. */
  readonly label: string;
}) {
  const navigate = useNavigate();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={label}
          onClick={() => openInitiativeBoard(navigate, threadRef)}
        />
      }
      side="top"
      label={<T>Open board</T>}
    >
      <SquareKanbanIcon />
    </SharedTooltipTrigger>
  );
}
