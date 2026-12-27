import { useAtomValue } from "@effect/atom-react";
import {
  canApproveUnproposed,
  initiativePlanGroups,
} from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import { initiativeTasksAtom, useInitiativeOverlaps } from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { ApproveButton } from "./ApproveButton";
import { factsLayout, PlanFacts, PlanOverlap, PlanWait } from "./PlanTaskInfo";
import { type PlanVersion, usePlanActions } from "./usePlanActions";

function placeOf(row: InitiativeTaskRow) {
  const { awaiting, problems, queued } = initiativePlanGroups([row.task]);
  if (awaiting.length > 0) return "awaiting";
  if (problems.length > 0) return "problem";
  if (queued.length > 0) return "queued";
  return canApproveUnproposed(row) ? "unproposed" : null;
}

/** Where the open task stands in the plan, and what its page shows of that. */
export function usePlanPage(threadRef: ScopedThreadRef, row: InitiativeTaskRow) {
  const { refused } = usePlanActions(threadRef);
  const key = threadKey(threadRef);
  const tasks = useAtomValue(initiativeTasksAtom(key)) ?? [];
  const overlaps = useInitiativeOverlaps(key).get(row.task.id) ?? [];
  const place = placeOf(row);
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const refusal = refused.get(row.task.id);
  return {
    place,
    /** Whether it has a button that needs its text to be saved first. */
    needsSavedText: place !== null && place !== "queued",
    tasks,
    titles,
    overlaps,
    refusal,
    /** Changes with what is above the page's fields and buttons. */
    layout: JSON.stringify([place, factsLayout(row.task, titles, overlaps), refusal]),
  };
}

type PlanPage = ReturnType<typeof usePlanPage>;

/** Where an open task stands, and what it runs with. Outside the plan, only what it overlaps with. */
export function PlanPageInfo({
  threadRef,
  row: { task },
  page: { place, tasks, titles, overlaps, refusal },
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly page: PlanPage;
}) {
  const { plan } = task;
  if (plan === undefined || (place === null && overlaps.length === 0)) return null;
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
          <PlanWait threadRef={threadRef} task={task} tasks={tasks} />
        </p>
      ) : null}
      {place === null ? (
        <PlanOverlap titles={titles} overlaps={overlaps} all />
      ) : (
        <PlanFacts
          environmentId={threadRef.environmentId}
          plan={plan}
          titles={titles}
          overlaps={overlaps}
          all
        />
      )}
      {place === null || refusal === undefined ? null : (
        <p role="alert" className="text-destructive wrap-anywhere">
          {refusal}
        </p>
      )}
    </div>
  );
}

/** Approves or withdraws the open task. */
export function PlanPageActions({
  threadRef,
  row,
  page: { place },
  version,
  disabled,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly page: PlanPage;
  /** Of the task as the page shows it, null while it can't be approved. */
  readonly version: PlanVersion | null;
  readonly disabled: boolean;
}) {
  const { busy, approve, withdraw } = usePlanActions(threadRef);
  const { id, plan } = row.task;
  // Keyed, so that focus on one of them never passes to the other.
  return (
    <>
      {place === null || place === "queued" ? null : (
        <ApproveButton
          key="approve"
          size="sm"
          versions={disabled || version === null ? null : [version]}
          onApprove={(versions) => void approve(versions)}
        >
          {place === "problem" ? (
            <T>Try again</T>
          ) : (
            <T context="verb, lets a task of an initiative start">Approve</T>
          )}
        </ApproveButton>
      )}
      {(place === "queued" || place === "problem") && plan?.starting !== true ? (
        <Button
          key="withdraw"
          size="sm"
          variant="outline"
          disabled={disabled || busy.includes(id)}
          onClick={() => void withdraw(id)}
        >
          <T context="verb, takes a task out of the queue">Withdraw</T>
        </Button>
      ) : null}
    </>
  );
}
