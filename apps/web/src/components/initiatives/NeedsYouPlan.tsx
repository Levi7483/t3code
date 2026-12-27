import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { part, plural, T, useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { initiativeTasksAtom } from "~/state/initiativeTasks";
import { LandedClickGuard } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ApproveButton } from "./ApproveButton";
import { BoardCardDetails, type OpenTask, TaskTitleButton } from "./BoardCard";
import { BOARD_CARD_CLASS } from "./BoardColumn";
import type { UnsavedPlace } from "./initiativeTaskDrafts";
import { InitiativeTaskMenu } from "./InitiativeTaskMenu";
import { PlanApproval } from "./PlanApproval";
import { UnsavedLine } from "./PlanTaskInfo";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import type { PlanVersion } from "./usePlanActions";

const CARD_CLASS = cn(BOARD_CARD_CLASS, "flex flex-col gap-1");

/** A task whose worker could not be started. Memoized as `NeedsYouCard`, with plain values only. */
export const NotStartedCard = memo(function NotStartedCard({
  threadRef,
  row,
  workerName,
  canChange,
  isChanging,
  guarded,
  fingerprint,
  unsaved,
  onOpen,
  onDecide,
  onApprove,
  onWithdraw,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly workerName: string | null;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  /** Something in the column moved a moment ago. */
  readonly guarded: boolean;
  /** Of the version that is tried again, null while it can't be. */
  readonly fingerprint: string | null;
  readonly unsaved: UnsavedPlace | null;
  readonly onOpen: OpenTask;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  readonly onApprove: (versions: ReadonlyArray<PlanVersion>) => void;
  readonly onWithdraw: (id: InitiativeTaskId) => void;
}) {
  const gt = useGT();
  const { id, title, plan } = row.task;
  return (
    <li data-board-card data-plan-part={id}>
      <LandedClickGuard guarded={guarded} className={CARD_CLASS}>
        <div className="flex min-h-6 min-w-0 items-start gap-1.5">
          <TaskTitleButton row={row} onOpen={onOpen} />
          {!canChange ? null : isChanging ? (
            <Spinner size="sm" />
          ) : (
            <InitiativeTaskMenu
              row={row}
              moves={null}
              onWithdraw={onWithdraw}
              onDecide={onDecide}
            />
          )}
        </div>
        <div className="flex flex-col items-start gap-1 text-xs">
          <div>
            <p className="text-warning-foreground">
              <T>Could not start</T>
            </p>
            <p className="wrap-anywhere">{plan?.problem}</p>
          </div>
          {canChange ? (
            <>
              <ApproveButton
                size="xs"
                aria-label={gt`Try again: ${{ title }}`}
                versions={fingerprint === null ? null : [{ id, fingerprint }]}
                onApprove={onApprove}
              >
                <T>Try again</T>
              </ApproveButton>
              {unsaved === null ? null : <UnsavedLine place={unsaved} />}
            </>
          ) : null}
        </div>
        <BoardCardDetails threadRef={threadRef} row={row} workerName={workerName} />
      </LandedClickGuard>
    </li>
  );
});

const waitingCount = (tasks: ReadonlyArray<InitiativeTask> | null) =>
  tasks?.filter(awaitsApproval).length ?? 0;

/** The tasks that wait for approval, approved or sent back right here. */
export function PlanCard({
  threadRef,
  canChange,
  guarded,
  opened,
  onToggle,
  onOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canChange: boolean;
  /** Something in the column moved a moment ago. */
  readonly guarded: boolean;
  readonly opened: boolean;
  readonly onToggle: () => void;
  readonly onOpen: OpenTask;
}) {
  const gt = useGT();
  const count = useAtomValue(initiativeTasksAtom(threadKey(threadRef)), waitingCount);
  return (
    <li data-board-card data-plan-part="plan">
      <LandedClickGuard guarded={guarded} className={CARD_CLASS}>
        <p className="py-0.5 text-sm font-medium">
          <T context="an initiative's proposed tasks">Plan</T>
        </p>
        <p className="text-xs text-warning-foreground">
          {gt`${plural(
            { count },
            {
              one: part`${{ count }} task waits for your approval`,
              other: part`${{ count }} tasks wait for your approval`,
            },
          )}`}
        </p>
        <div>
          <Button
            size="xs"
            variant={opened ? "ghost-muted" : "outline"}
            aria-expanded={opened}
            aria-label={opened ? gt`Hide: Plan` : gt`Review: Plan`}
            onClick={onToggle}
          >
            {opened ? (
              <T context="verb, collapses a plan">Hide</T>
            ) : (
              <T context="verb, opens a plan to approve it">Review</T>
            )}
          </Button>
        </div>
        {opened ? <OpenPlan threadRef={threadRef} canChange={canChange} onOpen={onOpen} /> : null}
      </LandedClickGuard>
    </li>
  );
}

/** Apart, so that the task list is read only while the plan is open. */
function OpenPlan({
  threadRef,
  canChange,
  onOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canChange: boolean;
  readonly onOpen: OpenTask;
}) {
  const tasks = useAtomValue(initiativeTasksAtom(threadKey(threadRef)));
  return tasks === null ? null : (
    <PlanApproval
      threadRef={threadRef}
      tasks={tasks}
      canChange={canChange}
      onOpenTask={onOpen}
      isHeadingHidden
    />
  );
}
