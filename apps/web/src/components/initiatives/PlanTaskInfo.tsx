import { useAtomValue } from "@effect/atom-react";
import { chosenTraitsLabel } from "@t3tools/client-runtime/model-traits";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatModelSlugName } from "@t3tools/shared/model";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type RefCallback, useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import type { UnsavedPlace } from "./initiativeTaskDrafts";
import { ExplainedWaits, useExplainedWaits } from "./TaskHold";
import { addRefusalLine } from "./usePlanActions";

const FILES_SHOWN = 3;
const NAMES_SHOWN = 2;

const shorten = (all: ReadonlyArray<string>, shown: number) => ({
  names: all.slice(0, shown).join(", "),
  count: Math.max(0, all.length - shown),
});

/** A task's title in full, as approving it approves all of the title. */
export function PlanTaskTitle({
  task: { id, title },
  onOpen,
  returnedRef,
}: {
  readonly task: InitiativeTask;
  /** Set when the task's page was just left, which gives the title the focus. */
  readonly returnedRef?: RefCallback<HTMLButtonElement> | undefined;
  readonly onOpen: ((id: InitiativeTaskId) => void) | undefined;
}) {
  const dir = textDirection(title);
  return onOpen === undefined ? (
    <span className="min-w-0 flex-1 px-1 py-0.5 text-sm font-medium wrap-anywhere" dir={dir}>
      {title}
    </span>
  ) : (
    <button
      type="button"
      ref={returnedRef}
      data-workspace-focus-default={returnedRef === undefined ? undefined : ""}
      className="min-w-0 flex-1 cursor-pointer rounded-sm px-1 py-0.5 text-left text-sm font-medium wrap-anywhere focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      dir={dir}
      onClick={() => onOpen(id)}
    >
      {title}
    </button>
  );
}

function PlanModel({
  environmentId,
  selection,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
}) {
  const m = useMessages();
  const { instanceId, model } = selection;
  const provider = useAtomValue(
    providersIgnoringCheckedAtAtom(environmentId),
    (providers) => providers.find((entry) => entry.instanceId === instanceId) ?? null,
  );
  const known = provider?.models.find(({ slug }) => slug === model);
  const name =
    known === undefined
      ? formatModelSlugName(model)
      : getTriggerDisplayModelName(known, provider?.driver);
  const traits = chosenTraitsLabel(selection, known?.capabilities, m);
  return <span>{traits === "" ? name : `${name} · ${traits}`}</span>;
}

type TaskTitles = ReadonlyMap<InitiativeTaskId, string>;

const titlesOf = (titles: TaskTitles, ids: ReadonlyArray<InitiativeTaskId>) =>
  ids.flatMap((id) => titles.get(id) ?? []);

/** Everything that decides how many lines a task's facts take. Null for a task without any. */
export const factsLayout = (
  { plan }: InitiativeTask,
  titles: TaskTitles,
  overlaps: ReadonlyArray<InitiativeTaskId>,
) =>
  plan && [
    plan.approval,
    plan.onHold,
    plan.modelSelection,
    plan.expectedFiles,
    plan.run,
    titlesOf(titles, plan.waitsFor),
    plan.openWaits,
    plan.waitReasons,
    titlesOf(titles, overlaps),
  ];

/** Names the tasks that may change the same files. Nothing when there are none. */
export function PlanOverlap({
  titles,
  overlaps,
  all = false,
}: {
  readonly titles: TaskTitles;
  readonly overlaps: ReadonlyArray<InitiativeTaskId>;
  readonly all?: boolean;
}) {
  const gt = useGT();
  const named = titlesOf(titles, overlaps);
  const overlap = shorten(named, all ? named.length : NAMES_SHOWN);
  return overlap.names === "" ? null : (
    <p className="text-warning-foreground wrap-anywhere">
      {gt`${plural(
        { count: overlap.count },
        {
          "=0": part`May change the same files as ${{ tasks: overlap.names }}`,
          one: part`May change the same files as ${{ tasks: overlap.names }} and ${{ count: overlap.count }} more`,
          other: part`May change the same files as ${{ tasks: overlap.names }} and ${{ count: overlap.count }} more`,
        },
      )}`}
    </p>
  );
}

/** Why a task can't be approved while the user has text for it that is not saved. */
export function UnsavedLine({ place }: { readonly place: UnsavedPlace }) {
  return (
    <p className="text-muted-foreground">
      {place === "page" ? (
        <T>It has unsaved changes on its page in the Tasks tab.</T>
      ) : (
        <T>It has unsaved changes in the New task form.</T>
      )}
    </p>
  );
}

/** What an autonomous run made of a task: why it approved it, or why the user has to. */
function PlanRun({ run, all }: { readonly run: InitiativeTaskPlan["run"]; readonly all: boolean }) {
  const gt = useGT();
  if (run === undefined) return null;
  const [text, note] = run.approved
    ? [gt`Approved by the run`, run.reason]
    : run.reworks
      ? [gt`Carries out an answer you changed`, null]
      : run.check === "outside"
        ? [gt`The second model finds it outside the goal`, run.checkNote]
        : run.check === "failed"
          ? [gt`The second model's check failed, so you decide`, run.checkNote]
          : run.fit === "outside"
            ? [gt`Outside the run's goal`, run.reason]
            : [null, null];
  return text === null ? null : (
    <p className={cn("wrap-anywhere", !all && "line-clamp-2")}>
      {text}
      {note === null || note === "" ? null : (
        <>
          <span aria-hidden> · </span>
          <span dir={textDirection(note)}>{note}</span>
        </>
      )}
    </p>
  );
}

/** What a task runs with, what it expects to change, and how that fits with the other tasks. */
export function PlanFacts({
  threadRef,
  id,
  plan,
  titles,
  overlaps,
  all,
  onOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly id: InitiativeTaskId;
  readonly plan: InitiativeTaskPlan;
  readonly titles: TaskTitles;
  readonly overlaps: ReadonlyArray<InitiativeTaskId>;
  /** Names every file and task, and says why it waits for each. */
  readonly all: boolean;
  readonly onOpen: ((id: InitiativeTaskId) => void) | undefined;
}) {
  const gt = useGT();
  const files = shorten(plan.expectedFiles, all ? plan.expectedFiles.length : FILES_SHOWN);
  const explained = useExplainedWaits(threadRef, id, plan, titles);
  const waitsFor = titlesOf(
    titles,
    all
      ? plan.waitsFor.filter((other) => !explained.some((wait) => wait.id === other))
      : plan.waitsFor,
  );
  const after = shorten(waitsFor, all ? waitsFor.length : NAMES_SHOWN);
  return (
    <>
      {plan.approval === "changed" ? (
        <p className="text-warning-foreground">
          <T>Changed since you approved it</T>
        </p>
      ) : null}
      <p className="wrap-anywhere">
        <PlanModel environmentId={threadRef.environmentId} selection={plan.modelSelection} />
        {files.names === "" ? null : (
          <>
            <span aria-hidden> · </span>
            <span dir="ltr">
              {gt`${plural(
                { count: files.count },
                {
                  "=0": part`${{ files: files.names }}`,
                  one: part`${{ files: files.names }} and ${{ count: files.count }} more`,
                  other: part`${{ files: files.names }} and ${{ count: files.count }} more`,
                },
              )}`}
            </span>
          </>
        )}
      </p>
      {after.names === "" ? null : (
        <p className="wrap-anywhere">
          {gt({ context: "a task that starts once other tasks are done" })`${plural(
            { count: after.count },
            {
              "=0": part`After ${{ tasks: after.names }}`,
              one: part`After ${{ tasks: after.names }} and ${{ count: after.count }} more`,
              other: part`After ${{ tasks: after.names }} and ${{ count: after.count }} more`,
            },
          )}`}
        </p>
      )}
      {all ? <ExplainedWaits waits={explained} titles={titles} onOpen={onOpen} /> : null}
      <PlanOverlap titles={titles} overlaps={overlaps} all={all} />
      <PlanRun run={plan.run} all={all} />
    </>
  );
}

/** Why a task was refused last. */
export function PlanRefusal({
  threadRef,
  id,
  reason,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly id: InitiativeTaskId;
  readonly reason: string;
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  const key = threadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the DOM knows whether a hidden column or page keeps the user from reading it
  useEffect(
    () => (ref.current === null ? undefined : addRefusalLine(key, id, ref.current)),
    [key, id],
  );
  return (
    <p ref={ref} role="alert" className="text-destructive wrap-anywhere">
      {reason}
    </p>
  );
}
