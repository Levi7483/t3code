import { useAtomValue } from "@effect/atom-react";
import {
  canApproveUnproposed,
  initiativePlanGroups,
  overlappingTasks,
} from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import { initiativeTasksAtom } from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { PlanFacts, PlanWait } from "./PlanTaskInfo";
import { usePlanActions } from "./usePlanActions";

function placeOf(row: InitiativeTaskRow) {
  const { awaiting, problems, queued } = initiativePlanGroups([row.task]);
  if (awaiting.length > 0) return "awaiting";
  if (problems.length > 0) return "problem";
  if (queued.length > 0) return "queued";
  return canApproveUnproposed(row) ? "unproposed" : null;
}

/** Where an open task stands in the plan, and what it runs with. Nothing outside the plan. */
export function PlanPageInfo({
  threadRef,
  row,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
}) {
  const { refused } = usePlanActions(threadRef);
  const tasks = useAtomValue(initiativeTasksAtom(threadKey(threadRef))) ?? [];
  const place = placeOf(row);
  const { id, plan } = row.task;
  if (place === null || plan === undefined) return null;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-secondary-label">
      {place === "awaiting" && plan.approval !== "changed" ? (
        <p>
          <T>Waiting for your approval</T>
        </p>
      ) : place === "problem" ? (
        <p className="text-warning-foreground wrap-anywhere">{plan.problem}</p>
      ) : place === "queued" ? (
        <p className="wrap-anywhere">
          <PlanWait task={row.task} tasks={tasks} />
        </p>
      ) : null}
      <PlanFacts
        environmentId={threadRef.environmentId}
        plan={plan}
        titles={new Map(tasks.map((task) => [task.id, task.title]))}
        overlaps={overlappingTasks(tasks).get(id) ?? []}
        allFiles
      />
      {refused[id] === undefined ? null : (
        <p role="alert" className="text-destructive wrap-anywhere">
          {refused[id]}
        </p>
      )}
    </div>
  );
}

/** Approves or withdraws the open task. */
export function PlanPageActions({
  threadRef,
  row,
  drawnFingerprint,
  disabled,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  /** Of the task as the page shows it, null while the page shows no single version of it. */
  readonly drawnFingerprint: string | null;
  readonly disabled: boolean;
}) {
  const { pending, approve, withdraw } = usePlanActions(threadRef);
  const place = placeOf(row);
  const { id, plan } = row.task;
  const isPending = disabled || pending.includes(id);
  // Keyed, so that focus on one of them never passes to the other.
  return (
    <>
      {place === null || place === "queued" ? null : (
        <Button
          key="approve"
          size="sm"
          variant="outline"
          disabled={isPending || drawnFingerprint === null}
          onClick={() => {
            if (drawnFingerprint !== null) {
              void approve([{ id, fingerprint: drawnFingerprint }]);
            }
          }}
        >
          {place === "problem" ? (
            <T>Try again</T>
          ) : (
            <T context="verb, lets a task of an initiative start">Approve</T>
          )}
        </Button>
      )}
      {(place === "queued" || place === "problem") && plan?.starting !== true ? (
        <Button
          key="withdraw"
          size="sm"
          variant="outline"
          disabled={isPending}
          onClick={() => void withdraw(id)}
        >
          <T context="verb, takes a task out of the queue">Withdraw</T>
        </Button>
      ) : null}
    </>
  );
}

/** Whether the open task has a button that needs its text to be saved first. */
export const needsSavedText = (row: InitiativeTaskRow) => {
  const place = placeOf(row);
  return place !== null && place !== "queued";
};
