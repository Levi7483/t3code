import { initiativePlanGroups } from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { type ReactNode, useId } from "react";

import { Button } from "../ui/button";
import { TaskStage } from "./InitiativeTaskInfo";
import type { PlanSectionProps } from "./PlanApproval";
import { PlanTaskTitle, PlanWait } from "./PlanTaskInfo";
import { usePlanActions } from "./usePlanActions";

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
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

/** The approved tasks that could not start, then those that will. Its host guards landed clicks. */
export function PlanQueue({
  threadRef,
  tasks,
  canChange,
  onOpenTask,
  renderMenu,
}: PlanSectionProps) {
  const gt = useGT();
  const { pending, approve, withdraw } = usePlanActions(threadRef);
  const { problems, queued } = initiativePlanGroups(tasks);
  const problemIds = problems.map(({ id }) => id);
  const queuedIds = queued.map(({ id }) => id);
  const withdrawButton = ({ id, title, plan }: InitiativeTask) =>
    canChange && plan?.starting !== true ? (
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={pending.includes(id)}
        aria-label={gt`Withdraw: ${{ title }}`}
        onClick={() => void withdraw(id)}
      >
        <T context="verb, takes a task out of the queue">Withdraw</T>
      </Button>
    ) : null;
  return (
    <>
      {problems.length === 0 ? null : (
        <Section title={gt`Could not start (${{ count: problems.length }})`}>
          {problems.map((task) => {
            const { id, title, plan } = task;
            const fingerprint = plan?.fingerprint ?? null;
            return (
              <li key={id} className="rounded-md px-1 py-1 hover:bg-accent/50">
                <div className="flex min-w-0 items-start gap-1.5">
                  <PlanTaskTitle task={task} onOpen={onOpenTask} />
                  <span className="flex h-6 items-center">
                    <TaskStage stage="needs-you" />
                  </span>
                  {renderMenu?.(task, problemIds)}
                </div>
                <div className="flex flex-col gap-1 px-1 pb-0.5 text-xs">
                  <p className="text-warning-foreground wrap-anywhere">{plan?.problem}</p>
                  {canChange ? (
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={fingerprint === null || pending.includes(id)}
                        aria-label={gt`Try again: ${{ title }}`}
                        onClick={() => {
                          if (fingerprint !== null) void approve([{ id, fingerprint }]);
                        }}
                      >
                        <T>Try again</T>
                      </Button>
                      {withdrawButton(task)}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </Section>
      )}
      {queued.length === 0 ? null : (
        <Section title={gt`Queued (${{ count: queued.length }})`}>
          {queued.map((task) => (
            <li key={task.id} className="rounded-md px-1 py-1 hover:bg-accent/50">
              <div className="flex min-w-0 items-start gap-1.5">
                <PlanTaskTitle task={task} onOpen={onOpenTask} />
                {withdrawButton(task)}
                {renderMenu?.(task, queuedIds)}
              </div>
              <p className="px-1 pb-0.5 text-xs text-secondary-label wrap-anywhere">
                <PlanWait task={task} tasks={tasks} />
              </p>
            </li>
          ))}
        </Section>
      )}
    </>
  );
}
