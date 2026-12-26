import { initiativePlanGroups, overlappingTasks } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INITIATIVE_SEND_BACK_NOTE_MAX_CHARS } from "@t3tools/contracts/initiativePlan";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT, useLocale } from "gt-react";
import { type ReactNode, type RefCallback, useEffect, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { useShownTaskDetails } from "~/state/initiativeTasks";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { ApproveButton } from "./ApproveButton";
import { factsLayout } from "./PlanTaskInfo";
import { PlanTaskRow } from "./PlanTaskRow";
import { type PlanVersion, usePlanActions } from "./usePlanActions";

export interface PlanSectionProps {
  readonly threadRef: ScopedThreadRef;
  /** All of the initiative's, in order. */
  readonly tasks: ReadonlyArray<InitiativeTask>;
  readonly canChange: boolean;
  readonly onOpenTask?: (id: InitiativeTaskId) => void;
  /** A task's own menu. `sectionIds` has the tasks it can be moved among. */
  readonly renderMenu?: (
    task: InitiativeTask,
    sectionIds: ReadonlyArray<InitiativeTaskId>,
  ) => ReactNode;
  /** The task whose page was just left. `ref` gives its title the focus. */
  readonly returned?: {
    readonly id: InitiativeTaskId;
    readonly ref: RefCallback<HTMLButtonElement>;
  } | null;
}

/** The tasks that wait for the user's approval, to approve or send back. Nothing when none does. */
export function PlanApproval({
  threadRef,
  tasks,
  canChange,
  onOpenTask,
  renderMenu,
  returned = null,
  isHeadingHidden = false,
}: PlanSectionProps & {
  /** For a host that says the same above it. Screen readers still get the heading. */
  readonly isHeadingHidden?: boolean;
}) {
  const gt = useGT();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const plan = usePlanActions(threadRef);
  const [opened, setOpened] = useState<ReadonlyArray<InitiativeTaskId>>([]);
  const [startedChoosing, setStartedChoosing] = useState(false);
  const { awaiting } = initiativePlanGroups(tasks);
  const ids = awaiting.map(({ id }) => id);
  const details = useShownTaskDetails(
    threadKey(threadRef),
    ids.filter((id) => opened.includes(id)),
  );
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const overlaps = overlappingTasks(tasks);
  const { pending, refused } = plan;
  const form = canChange ? plan.form : null;
  const rows = awaiting.map((task) => {
    const shown = { fingerprint: details[task.id]?.fingerprint ?? null };
    return {
      task,
      overlaps: overlaps.get(task.id) ?? [],
      approvable: plan.approvable(task, opened.includes(task.id) ? shown : undefined),
    };
  });

  // Whatever moves the rows, or changes what a click would approve.
  const layout = JSON.stringify([
    form !== null,
    canChange,
    rows.map(({ task, overlaps: others, approvable }) => [
      task.id,
      task.title,
      task.plan?.fingerprint,
      factsLayout(task, titles, others),
      approvable.unsaved,
      refused[task.id],
      details[task.id]?.state,
      details[task.id]?.fingerprint,
    ]),
  ]);
  const clicks = useLandedClicks([layout]);

  const isOutdated =
    Object.keys(refused).some((id) => !ids.includes(id as InitiativeTaskId)) ||
    (plan.form?.sending === false && ids.length === 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's list decides which tasks still wait, and a refusal must not come back with one that left
  useEffect(() => {
    if (isOutdated) plan.forget(ids);
  });

  if (awaiting.length === 0) return null;

  const all = rows.flatMap(({ approvable }) => approvable.version ?? []);
  const canDecide = canChange && form === null;
  /** The button used is about to go or to be disabled, and the next keys must not go elsewhere. */
  const focusHeading = () => headingRef.current?.focus({ preventScroll: true });
  const approve = (chosen: ReadonlyArray<PlanVersion>) => {
    focusHeading();
    void plan.approve(chosen);
  };
  return (
    <section aria-labelledby={headingId}>
      <LandedClickGuard
        guarded={clicks.moved || clicks.isNew(layout)}
        className="flex flex-col gap-1"
      >
        <div className={cn("flex flex-wrap items-center gap-1.5", canDecide && "min-h-6")}>
          <h3
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
            className={
              isHeadingHidden
                ? "sr-only"
                : "min-w-0 flex-1 basis-40 px-2 text-xs font-medium text-muted-foreground outline-none"
            }
          >
            {gt`Waiting for your approval (${{ count: awaiting.length }})`}
          </h3>
          {canDecide ? (
            <div className="ml-auto flex gap-1.5">
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={ids.some((id) => pending.includes(id))}
                onClick={() => {
                  setStartedChoosing(true);
                  plan.setForm({ ids, note: "" });
                }}
              >
                <T context="verb, declines proposed tasks">Send back</T>
              </Button>
              <ApproveButton
                size="xs"
                versions={all.length === rows.length ? all : null}
                onApprove={approve}
              >
                <T>Approve all</T>
              </ApproveButton>
            </div>
          ) : null}
        </div>
        {canDecide && rows.some(({ approvable }) => approvable.unsaved !== null) ? (
          <p className="px-2 text-xs text-muted-foreground">
            <T>You can't approve all while a task has unsaved changes.</T>
          </p>
        ) : null}
        {form === null ? null : (
          <SendBackForm
            count={ids.filter((id) => form.ids.includes(id)).length}
            note={form.note}
            sending={form.sending}
            autoFocus={startedChoosing}
            onNote={(note) => plan.setForm({ ids: form.ids, note })}
            onCancel={() => {
              focusHeading();
              setStartedChoosing(false);
              plan.setForm(null);
            }}
            onSend={() => {
              focusHeading();
              setStartedChoosing(false);
              void plan.sendBack(
                ids.filter((id) => form.ids.includes(id)),
                form.note,
              );
            }}
          />
        )}
        <ul aria-labelledby={headingId}>
          {rows.map(({ task, overlaps: others, approvable }) => {
            const { id } = task;
            return (
              <PlanTaskRow
                key={id}
                threadRef={threadRef}
                task={task}
                titles={titles}
                overlaps={others}
                opened={opened.includes(id)}
                onToggle={() =>
                  setOpened((current) =>
                    current.includes(id)
                      ? current.filter((other) => other !== id)
                      : [...current, id],
                  )
                }
                onOpenTask={onOpenTask}
                returnedRef={returned?.id === id ? returned.ref : undefined}
                choice={
                  form && {
                    chosen: form.ids.includes(id),
                    disabled: form.sending,
                    onChange: (chosen) =>
                      plan.setForm({
                        ids: chosen ? [...form.ids, id] : form.ids.filter((other) => other !== id),
                        note: form.note,
                      }),
                  }
                }
                approve={canDecide ? { ...approvable, onApprove: approve } : null}
                refused={refused[id]}
                menu={renderMenu?.(task, ids)}
              />
            );
          })}
        </ul>
      </LandedClickGuard>
    </section>
  );
}

function SendBackForm({
  count,
  note,
  sending,
  autoFocus,
  onNote,
  onCancel,
  onSend,
}: {
  readonly count: number;
  readonly note: string;
  readonly sending: boolean;
  readonly autoFocus: boolean;
  readonly onNote: (note: string) => void;
  readonly onCancel: () => void;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  // Counted the way the server counts.
  const length = note.trim().length;
  const tooLong = length > INITIATIVE_SEND_BACK_NOTE_MAX_CHARS;
  const max = INITIATIVE_SEND_BACK_NOTE_MAX_CHARS.toLocaleString(locale);
  return (
    <form
      className="flex flex-col gap-2 rounded-md bg-muted/50 p-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        if (count > 0 && !tooLong && !sending) onSend();
      }}
    >
      <label className="flex flex-col gap-1">
        <T>Note for the coordinator (optional)</T>
        <Textarea
          size="sm"
          rows={2}
          autoFocus={autoFocus}
          aria-invalid={tooLong}
          readOnly={sending}
          value={note}
          onChange={(event) => onNote(event.target.value)}
        />
      </label>
      {tooLong ? (
        <p className="text-sm text-destructive" role="alert">
          {gt`The note can be at most ${{ max }} characters. It has ${{ length: length.toLocaleString(locale) }}.`}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="xs" variant="ghost-muted" disabled={sending} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          size="xs"
          variant="outline"
          disabled={count === 0 || tooLong || sending}
        >
          {gt({ context: "verb, declines this many tasks" })`Send back (${{ count }})`}
        </Button>
      </div>
    </form>
  );
}
