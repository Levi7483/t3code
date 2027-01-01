import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { MoreHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { type StartWithout, StartWithoutItems } from "./TaskHold";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import type { PlanVersion } from "./usePlanActions";

export type InitiativeTaskMenuMove = "top" | "up" | "down";

/** What can be done with a task without opening it. */
export function InitiativeTaskMenu({
  row: { task, finished, doneBy, needsMarkDone },
  moves,
  approve,
  startWithout,
  onWithdraw,
  onTakeOffHold,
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
  readonly approve?:
    | {
        /** Null while it can't be approved. */
        readonly version: PlanVersion | null;
        readonly onApprove: (version: PlanVersion) => void;
      }
    | undefined;
  /** Undefined where the user approves no tasks. */
  readonly startWithout?: StartWithout | undefined;
  /** Undefined for a task that can't be taken out of the queue. */
  readonly onWithdraw?: ((id: InitiativeTaskId) => void) | undefined;
  /** Undefined for a task that isn't on hold, or has its own button for it. */
  readonly onTakeOffHold?: ((id: InitiativeTaskId) => void) | undefined;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const { id, title } = task;
  // Of the task as it was when the menu opened. A newer one is not what the user chose to approve.
  const [version, setVersion] = useState<PlanVersion | null>(null);
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) setVersion(approve?.version ?? startWithout?.version ?? null);
      }}
    >
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Actions for ${{ title }}`} />}
      >
        <MoreHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {!finished ? (
          <>
            {approve === undefined ? null : (
              <>
                <MenuItem
                  disabled={version === null || approve.version === null}
                  onClick={() => {
                    if (version !== null) approve.onApprove(version);
                  }}
                >
                  <T context="verb, lets a task of an initiative start">Approve</T>
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            {startWithout === undefined ? null : (
              <StartWithoutItems task={task} chosen={version} startWithout={startWithout} />
            )}
            {onWithdraw === undefined ? null : (
              <>
                <MenuItem onClick={() => onWithdraw(id)}>
                  <T context="verb, takes a task out of the queue">Withdraw</T>
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            {onTakeOffHold === undefined ? null : (
              <>
                <MenuItem onClick={() => onTakeOffHold(id)}>
                  <T>Take off hold</T>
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
        ) : (
          <>
            {needsMarkDone ? (
              <MenuItem onClick={() => onDecide(id, { resolution: "done" })}>
                <T>Mark done</T>
              </MenuItem>
            ) : null}
            {doneBy === null ? (
              <MenuItem onClick={() => onDecide(id, { resolution: null })}>
                <T>Reopen</T>
              </MenuItem>
            ) : (
              <MenuItem onClick={() => onDecide(id, { worker: null })}>
                <T>Unlink worker</T>
              </MenuItem>
            )}
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}
