import { initiativePlanGroups } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INITIATIVE_SEND_BACK_NOTE_MAX_CHARS } from "@t3tools/contracts/initiativePlan";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT, useLocale } from "gt-react";
import { type ReactNode, type RefCallback, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  useInitiativeHoldsSupported,
  useInitiativeOverlaps,
  useShownTaskDetails,
} from "~/state/initiativeTasks";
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
  /**
   * A task's own menu. `sectionIds` has the tasks it can be moved among. `version` is what the row
   * shows, null while that can't be approved.
   */
  readonly renderMenu?: (
    task: InitiativeTask,
    sectionIds: ReadonlyArray<InitiativeTaskId>,
    version: PlanVersion | null,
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
  const key = threadKey(threadRef);
  const plan = usePlanActions(threadRef);
  const canHold = useInitiativeHoldsSupported(threadRef.environmentId);
  const [opened, setOpened] = useState<ReadonlyArray<InitiativeTaskId>>([]);
  const [startedChoosing, setStartedChoosing] = useState(false);
  const { awaiting } = initiativePlanGroups(tasks);
  const ids = awaiting.map(({ id }) => id);
  const details = useShownTaskDetails(
    key,
    ids.filter((id) => opened.includes(id)),
  );
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const overlaps = useInitiativeOverlaps(key);
  const { busy, refused } = plan;
  const form = canChange ? plan.form : null;
  const chosenIds = ids.filter(
    (id) => form?.ids.includes(id) && (form.sending || !busy.includes(id)),
  );
  const rows = awaiting.map((task) => {
    const shown = { fingerprint: details.get(task.id)?.fingerprint ?? null };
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
      refused.get(task.id),
      details.get(task.id)?.state,
      details.get(task.id)?.fingerprint,
    ]),
  ]);
  const clicks = useLandedClicks([layout]);

  if (awaiting.length === 0) return null;

  // Approve all leaves out the tasks that something else was just decided about.
  const undecided = rows.filter(({ task }) => !busy.includes(task.id));
  const all = undecided.flatMap(({ approvable }) => approvable.version ?? []);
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
                disabled={ids.some((id) => busy.includes(id))}
                onClick={() => {
                  setStartedChoosing(true);
                  plan.setForm({ ids, note: "" });
                }}
              >
                <T context="verb, declines proposed tasks">Send back</T>
              </Button>
              <ApproveButton
                size="xs"
                versions={all.length > 0 && all.length === undecided.length ? all : null}
                onApprove={approve}
              >
                <T>Approve all</T>
              </ApproveButton>
            </div>
          ) : null}
        </div>
        {canDecide && undecided.some(({ approvable }) => approvable.unsaved !== null) ? (
          <p className="px-2 text-xs text-muted-foreground">
            <T>You can't approve all while a task has unsaved changes.</T>
          </p>
        ) : null}
        {form === null ? null : (
          <SendBackForm
            count={chosenIds.length}
            note={form.note}
            sending={form.sending}
            autoFocus={startedChoosing}
            canHold={canHold}
            onNote={(note) => plan.setForm({ ids: form.ids, note })}
            onCancel={() => {
              focusHeading();
              setStartedChoosing(false);
              plan.setForm(null);
            }}
            onSend={(hold) => {
              focusHeading();
              setStartedChoosing(false);
              // Chosen in this view, but decided elsewhere since. A hold takes all or nothing.
              const gone = tasks
                .map(({ id }) => id)
                .filter((id) => form.ids.includes(id) && !chosenIds.includes(id));
              void plan.sendBack(chosenIds, form.note, hold, gone);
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
                    chosen: chosenIds.includes(id),
                    disabled: form.sending || busy.includes(id),
                    onChange: (chosen) =>
                      plan.setForm({
                        ids: chosen ? [...form.ids, id] : form.ids.filter((other) => other !== id),
                        note: form.note,
                      }),
                  }
                }
                approve={canDecide ? { ...approvable, onApprove: approve } : null}
                refused={refused.get(id)}
                menu={renderMenu?.(task, ids, approvable.version)}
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
  canHold,
  onNote,
  onCancel,
  onSend,
}: {
  readonly count: number;
  readonly note: string;
  readonly sending: boolean;
  readonly autoFocus: boolean;
  readonly canHold: boolean;
  readonly onNote: (note: string) => void;
  readonly onCancel: () => void;
  /** With `hold`, the tasks wait for the user and nobody is told. */
  readonly onSend: (hold: boolean) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  // Counted the way the server counts.
  const length = note.trim().length;
  const tooLong = length > INITIATIVE_SEND_BACK_NOTE_MAX_CHARS;
  const max = INITIATIVE_SEND_BACK_NOTE_MAX_CHARS.toLocaleString(locale);
  const canSend = count > 0 && !tooLong && !sending;
  return (
    <form
      className="flex flex-col gap-2 rounded-md bg-muted/50 p-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) onSend(false);
      }}
    >
      <label className="flex flex-col gap-1">
        <T>Note (optional)</T>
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
        {canHold ? (
          <Button size="xs" variant="outline" disabled={!canSend} onClick={() => onSend(true)}>
            {gt({ context: "verb, sets this many tasks aside" })`Put on hold (${{ count }})`}
          </Button>
        ) : null}
        <Button type="submit" size="xs" variant="outline" disabled={!canSend}>
          {gt({
            context: "verb, sends this many tasks back to be changed",
          })`Ask for changes (${{ count }})`}
        </Button>
      </div>
    </form>
  );
}
