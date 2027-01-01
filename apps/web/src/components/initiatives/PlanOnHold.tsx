import { initiativePlanGroups } from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";

import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import type { PlanSectionProps } from "./PlanApproval";
import { PlanSection } from "./PlanQueue";
import { PlanTaskTitle } from "./PlanTaskInfo";
import { usePlanActions } from "./usePlanActions";

/** The user's note to themselves. Nothing without one. */
export function HoldNote({ task: { plan } }: { readonly task: InitiativeTask }) {
  const note = plan?.onHold?.note ?? "";
  return note === "" ? null : (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(note)}>
      {note}
    </p>
  );
}

/** The proposals that the user put on hold. Its host guards landed clicks. */
export function PlanOnHold({
  threadRef,
  tasks,
  canChange,
  onOpenTask,
  renderMenu,
  returned = null,
}: PlanSectionProps) {
  const gt = useGT();
  const { busy, approvable, takeOffHold } = usePlanActions(threadRef);
  const { onHold } = initiativePlanGroups(tasks);
  const ids = onHold.map(({ id }) => id);
  return onHold.length === 0 ? null : (
    <PlanSection title={gt`On hold (${{ count: onHold.length }})`}>
      {onHold.map((task) => {
        const { id, title } = task;
        return (
          <li key={id} data-plan-part={id} className="rounded-md px-1 py-1 hover:bg-accent/50">
            <div className="flex min-w-0 items-start gap-1.5">
              <PlanTaskTitle
                task={task}
                onOpen={onOpenTask}
                returnedRef={returned?.id === id ? returned.ref : undefined}
              />
              {canChange ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy.includes(id)}
                  aria-label={gt`Take off hold: ${{ title }}`}
                  onClick={() => void takeOffHold(id)}
                >
                  <T>Take off hold</T>
                </Button>
              ) : null}
              {renderMenu?.(task, ids, approvable(task).version)}
            </div>
            <div className="px-1 pb-0.5 text-xs text-secondary-label">
              <HoldNote task={task} />
            </div>
          </li>
        );
      })}
    </PlanSection>
  );
}
