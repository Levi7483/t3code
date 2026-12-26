import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { memo } from "react";

import { useOpenIssueLink } from "~/lib/openIssueLink";
import { cn } from "~/lib/utils";
import { ISSUES_PANEL_REF } from "~/rightPanelStore";
import { textDirection } from "~/textDirection";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { TaskWorker } from "./InitiativeTaskInfo";
import { InitiativeTaskMenu, type InitiativeTaskMenuMove } from "./InitiativeTaskMenu";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";

export interface BoardCardActions {
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  readonly onMove: (id: InitiativeTaskId, to: InitiativeTaskMenuMove) => void;
}

/** A task's worker, pull requests and issue. */
export function BoardCardDetails({
  threadRef,
  row,
  workerName,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly workerName: string | null;
}) {
  // The board has no right panel, so links open on the pages of issues and pull requests.
  const openIssueLink = useOpenIssueLink(threadRef, ISSUES_PANEL_REF);
  const { issue, worker } = row.task;
  if (issue === null && worker === null) return null;
  return (
    <div className="flex flex-col items-start gap-0.5 text-xs">
      {issue === null ? null : (
        <InlineButton
          tone="muted"
          render={
            <a
              href={issue.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => openIssueLink(event, issue.url)}
            />
          }
        >
          {issue.key}
        </InlineButton>
      )}
      <TaskWorker threadRef={threadRef} row={row} name={workerName} hasPanel={false} />
    </div>
  );
}

/** What a task's card shows. Memoized, so that a change to one task redraws only its own card. */
export const BoardCard = memo(function BoardCard({
  threadRef,
  row,
  workerName,
  canChange,
  isChanging,
  canMove,
  canMoveUp,
  canMoveDown,
  onDecide,
  onMove,
}: BoardCardActions & {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly workerName: string | null;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  /** Whether its column can be reordered. */
  readonly canMove: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}) {
  const { id, title } = row.task;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-h-6 min-w-0 items-start gap-1.5">
        <p
          className={cn(
            "min-w-0 flex-1 py-0.5 text-sm wrap-anywhere",
            row.finished ? "text-muted-foreground" : "font-medium",
          )}
          dir={textDirection(title)}
        >
          {title}
        </p>
        {!canChange ? null : isChanging ? (
          <Spinner size="sm" />
        ) : (
          <InitiativeTaskMenu
            row={row}
            moves={
              canMove ? { up: canMoveUp, down: canMoveDown, onMove: (to) => onMove(id, to) } : null
            }
            onDecide={onDecide}
          />
        )}
      </div>
      <BoardCardDetails threadRef={threadRef} row={row} workerName={workerName} />
    </div>
  );
});
