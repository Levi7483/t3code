import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { MoreHorizontalIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";

export type InitiativeTaskMenuMove = "top" | "up" | "down";

/** What can be done with a task without opening it. */
export function InitiativeTaskMenu({
  row: { task, finished },
  moves,
  onApprove,
  onDecide,
}: {
  readonly row: InitiativeTaskRow;
  /** Null where tasks have no order of their own. */
  readonly moves: {
    readonly up: boolean;
    readonly down: boolean;
    readonly onMove: (to: InitiativeTaskMenuMove) => void;
  } | null;
  /** Undefined for a task that nobody has to approve, or that waits elsewhere. */
  readonly onApprove?: (() => void) | undefined;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const { id, title, resolution } = task;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Actions for ${{ title }}`} />}
      >
        <MoreHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {!finished ? (
          <>
            {onApprove === undefined ? null : (
              <>
                <MenuItem onClick={onApprove}>
                  <T context="verb, lets a task of an initiative start">Approve</T>
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            {moves === null ? null : (
              <>
                <MenuItem disabled={!moves.up} onClick={() => moves.onMove("top")}>
                  <T>Move to top</T>
                </MenuItem>
                <MenuItem disabled={!moves.up} onClick={() => moves.onMove("up")}>
                  <T>Move up</T>
                </MenuItem>
                <MenuItem disabled={!moves.down} onClick={() => moves.onMove("down")}>
                  <T>Move down</T>
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            <MenuItem onClick={() => onDecide(id, { resolution: "done" })}>
              <T>Mark done</T>
            </MenuItem>
            <MenuItem onClick={() => onDecide(id, { resolution: "canceled" })}>
              <T>Cancel task</T>
            </MenuItem>
          </>
        ) : resolution !== null ? (
          <MenuItem onClick={() => onDecide(id, { resolution: null })}>
            <T>Reopen</T>
          </MenuItem>
        ) : (
          <MenuItem onClick={() => onDecide(id, { worker: null })}>
            <T>Unlink worker</T>
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}
