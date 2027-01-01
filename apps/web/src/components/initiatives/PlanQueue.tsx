import { initiativePlanGroups } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { type ReactNode, useId } from "react";

import { useInitiativeHolds, useInitiativeOverlaps } from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { ApproveButton } from "./ApproveButton";
import { TaskStage } from "./InitiativeTaskInfo";
import type { PlanSectionProps } from "./PlanApproval";
import { PlanOverlap, PlanTaskTitle, UnsavedLine } from "./PlanTaskInfo";
import { TaskHoldInfo } from "./TaskHold";
import { usePlanActions } from "./usePlanActions";

export function PlanSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section>
      <h3 id={headingId} className="px-2 text-xs font-medium text-muted-foreground">
        {title}
      </h3>
      <ul aria-labelledby={headingId}>{children}</ul>
    </section>
  );
}

/** The approved tasks that could not start, then the others. Its host guards landed clicks. */
export function PlanQueue({
  threadRef,
  tasks,
  canChange,
  onOpenTask,
  renderMenu,
  returned = null,
}: PlanSectionProps) {
  const gt = useGT();
  const { busy, approvable, approve, withdraw } = usePlanActions(threadRef);
  const key = threadKey(threadRef);
  const holds = useInitiativeHolds(key);
  const { problems, queued, blocked } = initiativePlanGroups(tasks, holds);
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const overlaps = useInitiativeOverlaps(key);
  const problemIds = problems.map(({ id }) => id);
  const taskTitle = (task: InitiativeTask) => (
    <PlanTaskTitle
      task={task}
      onOpen={onOpenTask}
      returnedRef={returned?.id === task.id ? returned.ref : undefined}
    />
  );
  const overlap = ({ id }: InitiativeTask) => (
    <PlanOverlap titles={titles} overlaps={overlaps.get(id) ?? []} />
  );
  const withdrawButton = ({ id, title, plan }: InitiativeTask) =>
    canChange && plan?.starting !== true ? (
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={busy.includes(id)}
        aria-label={gt`Withdraw: ${{ title }}`}
        onClick={() => void withdraw(id)}
      >
        <T context="verb, takes a task out of the queue">Withdraw</T>
      </Button>
    ) : null;
  const waitingTasks = (group: ReadonlyArray<InitiativeTask>) => {
    const ids = group.map(({ id }) => id);
    return group.map((task) => {
      const hold = holds.get(task.id);
      return (
        <li
          key={task.id}
          data-plan-part={task.id}
          className="rounded-md px-1 py-1 hover:bg-accent/50"
        >
          <div className="flex min-w-0 items-start gap-1.5">
            {taskTitle(task)}
            {withdrawButton(task)}
            {renderMenu?.(task, ids, approvable(task).version)}
          </div>
          <div className="flex flex-col gap-0.5 px-1 pb-0.5 text-xs text-secondary-label">
            {hold === undefined ? null : (
              <TaskHoldInfo
                threadRef={threadRef}
                task={task}
                hold={hold}
                titles={titles}
                onOpen={onOpenTask}
              />
            )}
            {overlap(task)}
          </div>
        </li>
      );
    });
  };
  return (
    <>
      {problems.length === 0 ? null : (
        <PlanSection title={gt`Could not start (${{ count: problems.length }})`}>
          {problems.map((task) => {
            const { id, title, plan } = task;
            const { version, unsaved } = approvable(task);
            return (
              <li key={id} data-plan-part={id} className="rounded-md px-1 py-1 hover:bg-accent/50">
                <div className="flex min-w-0 items-start gap-1.5">
                  {taskTitle(task)}
                  <span className="flex h-6 items-center">
                    <TaskStage stage="needs-you" />
                  </span>
                  {renderMenu?.(task, problemIds, approvable(task).version)}
                </div>
                <div className="flex flex-col gap-1 px-1 pb-0.5 text-xs">
                  <p className="text-warning-foreground wrap-anywhere">{plan?.problem}</p>
                  {overlap(task)}
                  {canChange && unsaved !== null ? <UnsavedLine place={unsaved} /> : null}
                  {canChange ? (
                    <div className="flex flex-wrap gap-1.5">
                      <ApproveButton
                        size="xs"
                        aria-label={gt`Try again: ${{ title }}`}
                        versions={version && [version]}
                        onApprove={(versions) => void approve(versions)}
                      >
                        <T>Try again</T>
                      </ApproveButton>
                      {withdrawButton(task)}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </PlanSection>
      )}
      {queued.length === 0 ? null : (
        <PlanSection title={gt`Queued (${{ count: queued.length }})`}>
          {waitingTasks(queued)}
        </PlanSection>
      )}
      {blocked.length === 0 ? null : (
        <PlanSection title={gt`Blocked (${{ count: blocked.length }})`}>
          {waitingTasks(blocked)}
        </PlanSection>
      )}
    </>
  );
}
