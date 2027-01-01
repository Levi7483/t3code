import { useAtomValue } from "@effect/atom-react";
import {
  canApproveUnproposed,
  initiativePlanGroups,
} from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T } from "gt-react";

import {
  initiativeTasksAtom,
  useInitiativeHolds,
  useInitiativeOverlaps,
} from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { ApproveButton } from "./ApproveButton";
import { HoldNote } from "./PlanOnHold";
import { factsLayout, PlanFacts, PlanOverlap, PlanRefusal } from "./PlanTaskInfo";
import { TaskHoldInfo } from "./TaskHold";
import { type PlanVersion, usePlanActions } from "./usePlanActions";

function placeOf(row: InitiativeTaskRow) {
  const { awaiting, problems, queued, onHold } = initiativePlanGroups([row.task]);
  if (awaiting.length > 0) return "awaiting";
  if (problems.length > 0) return "problem";
  if (queued.length > 0) return "queued";
  if (onHold.length > 0) return "on-hold";
  return canApproveUnproposed(row) ? "unproposed" : null;
}

/** Where the open task stands in the plan, and what its page shows of that. */
export function usePlanPage(threadRef: ScopedThreadRef, row: InitiativeTaskRow) {
  const { refused } = usePlanActions(threadRef);
  const key = threadKey(threadRef);
  const tasks = useAtomValue(initiativeTasksAtom(key)) ?? [];
  const overlaps = useInitiativeOverlaps(key).get(row.task.id) ?? [];
  const hold = useInitiativeHolds(key).get(row.task.id);
  const place = placeOf(row);
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const refusal = refused.get(row.task.id);
  return {
    place,
    /** Whether it has a button that needs its text to be saved first. */
    needsSavedText: place !== null && place !== "queued",
    hold,
    titles,
    overlaps,
    refusal,
    /** Changes with what is above the page's fields and buttons. */
    layout: JSON.stringify([place, factsLayout(row.task, titles, overlaps), refusal, hold]),
  };
}

type PlanPage = ReturnType<typeof usePlanPage>;

/** Where an open task stands, and what it runs with. Outside the plan, only what it overlaps with. */
export function PlanPageInfo({
  threadRef,
  row: { task },
  page: { place, hold, titles, overlaps, refusal },
  onOpenTask,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly page: PlanPage;
  readonly onOpenTask: (id: InitiativeTaskId) => void;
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
      ) : place === "on-hold" ? (
        <>
          <p>
            <T>On hold</T>
          </p>
          <HoldNote task={task} />
        </>
      ) : place === "queued" && hold !== undefined ? (
        <TaskHoldInfo
          threadRef={threadRef}
          task={task}
          hold={hold}
          titles={titles}
          onOpen={onOpenTask}
          hasReason={false}
        />
      ) : null}
      {place === null ? (
        <PlanOverlap titles={titles} overlaps={overlaps} all />
      ) : (
        <PlanFacts
          threadRef={threadRef}
          id={task.id}
          plan={plan}
          titles={titles}
          overlaps={overlaps}
          all
          onOpen={onOpenTask}
        />
      )}
      {place === null || refusal === undefined ? null : (
        <PlanRefusal threadRef={threadRef} id={task.id} reason={refusal} />
      )}
    </div>
  );
}

/** Approves or withdraws the open task, or takes it off hold. */
export function PlanPageActions({
  threadRef,
  row,
  page: { place },
  version,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly page: PlanPage;
  /** Of the task as the page shows it, null while it can't be approved. */
  readonly version: PlanVersion | null;
}) {
  const { busy, approve, withdraw, takeOffHold } = usePlanActions(threadRef);
  const { id, plan } = row.task;
  // Keyed, so that focus on one of them never passes to the other.
  return (
    <>
      {place === null || place === "queued" ? null : (
        <ApproveButton
          key="approve"
          size="sm"
          versions={version && [version]}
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
          disabled={busy.includes(id)}
          onClick={() => void withdraw(id)}
        >
          <T context="verb, takes a task out of the queue">Withdraw</T>
        </Button>
      ) : null}
      {place === "on-hold" ? (
        <Button
          key="take-off-hold"
          size="sm"
          variant="outline"
          disabled={busy.includes(id)}
          onClick={() => void takeOffHold(id)}
        >
          <T>Take off hold</T>
        </Button>
      ) : null}
    </>
  );
}
