import { useAtomValue } from "@effect/atom-react";
import { planWait } from "@t3tools/client-runtime/initiative-plan";
import { chosenTraitsLabel } from "@t3tools/client-runtime/model-traits";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskLinearMark,
  InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { type RefCallback, useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { useClientSettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import { initiativeQueueAtom } from "~/state/initiativeTasks";
import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import type { UnsavedPlace } from "./initiativeTaskDrafts";
import { addRefusalLine, useWorkerLimit } from "./usePlanActions";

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
    plan.modelSelection,
    plan.expectedFiles,
    plan.run,
    titlesOf(titles, plan.waitsFor),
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
  environmentId,
  plan,
  titles,
  overlaps,
  all,
}: {
  readonly environmentId: EnvironmentId;
  readonly plan: InitiativeTaskPlan;
  readonly titles: TaskTitles;
  readonly overlaps: ReadonlyArray<InitiativeTaskId>;
  /** Names every file and task. */
  readonly all: boolean;
}) {
  const gt = useGT();
  const files = shorten(plan.expectedFiles, all ? plan.expectedFiles.length : FILES_SHOWN);
  const waitsFor = titlesOf(titles, plan.waitsFor);
  const after = shorten(waitsFor, all ? waitsFor.length : NAMES_SHOWN);
  return (
    <>
      {plan.approval === "changed" ? (
        <p className="text-warning-foreground">
          <T>Changed since you approved it</T>
        </p>
      ) : null}
      <p className="wrap-anywhere">
        <PlanModel environmentId={environmentId} selection={plan.modelSelection} />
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
      <PlanOverlap titles={titles} overlaps={overlaps} all={all} />
      <PlanRun run={plan.run} all={all} />
    </>
  );
}

const ISSUE_WAITS: Record<InitiativeTaskLinearMark, string> = {
  moved: msg("Its Linear issue is in another project now"),
  archived: msg("Its Linear issue was archived"),
  deleted: msg("Its Linear issue was deleted"),
  "not-visible": msg("Its Linear issue can't be found"),
};

const PLAIN_WAITS = {
  "missing-task": msg("A task it waits for is no longer in this initiative"),
  paused: msg("Starts after you resume the initiative"),
  archived: msg("Nothing starts until you unarchive the initiative"),
  "queue-stopped": msg("The queue stopped"),
  "first-questions": msg("Starts once the coordinator's first questions are over"),
  "never-ran": msg("Starts after the coordinator has run at least once"),
  "shared-folder": msg("Waits until no other worker uses the project folder"),
  unknown: msg("Waiting to start"),
};

function RetryWait({ at, message }: { readonly at: string; readonly message: string }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowMinute();
  return (
    <>
      <span>{message}</span>{" "}
      <span>
        {Date.parse(at) <= Date.parse(`${now}Z`)
          ? gt`Trying again soon`
          : gt`Tries again at ${{ time: formatDateTimeTimestamp(at, timestampFormat) }}`}
      </span>
    </>
  );
}

function HeldWait({ until }: { readonly until: string | undefined }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return until === undefined
    ? gt`The coordinator is holding new tasks`
    : gt`The coordinator is holding new tasks until ${{ time: formatDateTimeTimestamp(until, timestampFormat) }}`;
}

function SlotWait({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const queue = useAtomValue(initiativeQueueAtom(threadKey(threadRef)));
  const { limit } = useWorkerLimit(threadRef, queue?.limit ?? 0);
  return queue !== null && limit === 0 ? (
    <T>Nothing starts while the worker limit is 0</T>
  ) : (
    <T>Waits for a free worker</T>
  );
}

/** Why a queued task has not started, or that it is starting. */
export function PlanWait({
  threadRef,
  task,
  tasks,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: InitiativeTask;
  readonly tasks: ReadonlyArray<InitiativeTask>;
}) {
  const gt = useGT();
  const m = useMessages();
  if (task.plan?.starting === true) return <T>Starting…</T>;
  const wait = planWait(task, tasks);
  switch (wait.kind) {
    case "tasks": {
      const { names, count } = shorten(wait.titles, NAMES_SHOWN);
      return gt`${plural(
        { count },
        {
          "=0": part`Waits for ${{ tasks: names }}`,
          one: part`Waits for ${{ tasks: names }} and ${{ count }} more`,
          other: part`Waits for ${{ tasks: names }} and ${{ count }} more`,
        },
      )}`;
    }
    case "base": {
      const task = wait.titles[0]!;
      switch (wait.reason) {
        case "several":
          return gt`The pull requests of ${{ task }} don't build on each other`;
        case "no-pull-request":
          return gt`Waits for a pull request from ${{ task }}`;
        case "not-pushed":
          return gt`Waits until everything from ${{ task }} is pushed`;
        case "closed":
          return gt`The pull request of ${{ task }} is no longer open`;
        case "no-branch":
          return gt`The branch of ${{ task }} isn't in this repository`;
        case "unread":
          return gt`T3 Code can't read the work of ${{ task }} yet`;
        case "not-in-line": {
          const { names, count } = shorten(wait.titles, NAMES_SHOWN);
          return gt`${plural(
            { count },
            {
              "=0": part`Waits until one branch has the work of ${{ tasks: names }}`,
              one: part`Waits until one branch has the work of ${{ tasks: names }} and ${{ count }} more`,
              other: part`Waits until one branch has the work of ${{ tasks: names }} and ${{ count }} more`,
            },
          )}`;
        }
      }
    }
    case "canceled-task":
      return gt`Waits for ${{ task: wait.title }}, which was canceled`;
    case "issue":
      return m(ISSUE_WAITS[wait.mark]);
    case "retry":
      return <RetryWait at={wait.at} message={wait.message} />;
    case "held":
      return <HeldWait until={wait.until} />;
    case "slot":
      return <SlotWait threadRef={threadRef} />;
    default:
      return m(PLAIN_WAITS[wait.kind]);
  }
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
