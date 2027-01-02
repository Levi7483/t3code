import type { InitiativeBoardColumn } from "@t3tools/client-runtime/initiative-board";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ApproveButton } from "./ApproveButton";
import { useOpenBoardIssueLink } from "./boardIssueLinks";
import type { UnsavedPlace } from "./initiativeTaskDrafts";
import { TaskWorker } from "./InitiativeTaskInfo";
import { InitiativeTaskMenu, type InitiativeTaskMenuMove } from "./InitiativeTaskMenu";
import { LinearLabels } from "./LinearLabels";
import { HoldNote } from "./PlanOnHold";
import { PlanRefusal, UnsavedLine } from "./PlanTaskInfo";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import type { PlanVersion } from "./usePlanActions";

export type OpenTask = (id: InitiativeTaskId) => void;

export interface BoardCardActions {
  readonly onOpen: OpenTask;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  readonly onMove: (id: InitiativeTaskId, to: InitiativeTaskMenuMove) => void;
  readonly onApprove: (versions: ReadonlyArray<PlanVersion>) => void;
  readonly onWithdraw: (id: InitiativeTaskId) => void;
  readonly onTakeOffHold: (id: InitiativeTaskId) => void;
}

/** Opens the task beside the board. Focus comes back here when it closes. */
export function TaskTitleButton({
  row: { task, finished },
  onOpen,
}: {
  readonly row: InitiativeTaskRow;
  readonly onOpen: OpenTask;
}) {
  return (
    <button
      type="button"
      data-task-title={task.id}
      className={cn(
        "min-w-0 flex-1 cursor-pointer rounded-sm py-0.5 text-left text-sm wrap-anywhere hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        finished ? "text-muted-foreground" : "font-medium",
      )}
      dir={textDirection(task.title)}
      onClick={() => onOpen(task.id)}
    >
      {task.title}
    </button>
  );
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
  const openIssueLink = useOpenBoardIssueLink(threadRef);
  const { issue, worker } = row.task;
  if (issue === null && worker === null) return null;
  return (
    <div className="flex flex-col items-start gap-0.5 text-xs">
      {issue === null ? null : (
        <div className="flex flex-wrap items-center gap-x-2">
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
          <LinearLabels task={row.task} />
        </div>
      )}
      <TaskWorker threadRef={threadRef} row={row} name={workerName} hasPanel={false} />
    </div>
  );
}

/** That a task waits for the user's approval, and why it can't be approved now. */
function CardApproval({
  threadRef,
  row: { task },
  version,
  unsaved,
  refused,
  canChange,
  onApprove,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly version: PlanVersion | null;
  readonly unsaved: UnsavedPlace | null;
  readonly refused: string | undefined;
  readonly canChange: boolean;
  readonly onApprove: BoardCardActions["onApprove"];
}) {
  const gt = useGT();
  const { title } = task;
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      <div>
        <p className="text-secondary-label">
          <T>Waiting for your approval</T>
        </p>
        {task.plan?.approval === "changed" ? (
          <p className="text-warning-foreground">
            <T>Changed since you approved it</T>
          </p>
        ) : null}
      </div>
      {canChange ? (
        <>
          <ApproveButton
            size="xs"
            aria-label={gt`Approve: ${{ title }}`}
            versions={version && [version]}
            onApprove={onApprove}
          >
            <T context="verb, lets a task of an initiative start">Approve</T>
          </ApproveButton>
          {unsaved === null ? null : <UnsavedLine place={unsaved} />}
        </>
      ) : null}
      {refused === undefined ? null : (
        <PlanRefusal threadRef={threadRef} id={task.id} reason={refused} />
      )}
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
  column,
  isApproving,
  fingerprint,
  unsaved,
  refused,
  onOpen,
  onDecide,
  onMove,
  onApprove,
  onWithdraw,
  onTakeOffHold,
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
  readonly column: InitiativeBoardColumn;
  /** It was dropped on Queued, and the list does not show that yet. */
  readonly isApproving: boolean;
  /** Of the version that approving it now approves, null while it can't be approved. */
  readonly fingerprint: string | null;
  readonly unsaved: UnsavedPlace | null;
  /** Why it was refused last. */
  readonly refused: string | undefined;
}) {
  const { id, plan } = row.task;
  const version = fingerprint === null ? null : { id, fingerprint };
  const isWaiting = column === "queued" || column === "blocked";
  const canApprove =
    plan?.starting === false &&
    column !== "queued" &&
    (row.stage === "todo" || (row.stage === "blocked" && awaitsApproval(row.task)));
  const isOnHold = plan?.onHold !== undefined && row.stage === "todo";
  const approve = (chosen: PlanVersion) => onApprove([chosen]);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-h-6 min-w-0 items-start gap-1.5">
        <TaskTitleButton row={row} onOpen={onOpen} />
        {!canChange ? null : isChanging ? (
          <Spinner size="sm" />
        ) : (
          <InitiativeTaskMenu
            row={row}
            moves={
              canMove ? { up: canMoveUp, down: canMoveDown, onMove: (to) => onMove(id, to) } : null
            }
            approve={canApprove ? { version, onApprove: approve } : undefined}
            startWithout={
              plan === undefined ? undefined : { threadRef, version, onApprove: approve }
            }
            onWithdraw={isWaiting && plan?.starting === false ? onWithdraw : undefined}
            onTakeOffHold={isOnHold ? onTakeOffHold : undefined}
            onDecide={onDecide}
          />
        )}
      </div>
      <BoardCardDetails threadRef={threadRef} row={row} workerName={workerName} />
      {isApproving ? null : awaitsApproval(row.task) ? (
        <CardApproval
          threadRef={threadRef}
          row={row}
          version={version}
          unsaved={unsaved}
          refused={refused}
          canChange={canChange}
          onApprove={onApprove}
        />
      ) : plan?.starting === true && !isWaiting ? (
        <p className="text-xs text-secondary-label">
          <T>Starting…</T>
        </p>
      ) : isOnHold ? (
        <div className="text-xs text-secondary-label">
          <p>
            <T>On hold</T>
          </p>
          <HoldNote task={row.task} />
        </div>
      ) : null}
    </div>
  );
});
