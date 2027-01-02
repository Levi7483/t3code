import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskLinearMark,
  InitiativeTaskPlan,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import type {
  IdleCapacity,
  TaskHold,
  TaskHoldCause,
  TaskHoldRemedy,
} from "@t3tools/shared/initiativeHolds";
import { msg, Num, T, useGT, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import {
  initiativeTasksAtom,
  useCanRemoveDependencies,
  useInitiativeHolds,
  useOutOfDateWaits,
} from "~/state/initiativeTasks";
import { textDirection } from "~/textDirection";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { InlineButton } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import { STAGE_LABELS } from "./InitiativeTaskInfo";
import type { PlanVersion } from "./usePlanActions";

type TaskTitles = ReadonlyMap<InitiativeTaskId, string>;
type OnOpen = ((id: InitiativeTaskId) => void) | undefined;
type PrerequisiteCause = Extract<TaskHoldCause, `task-${string}`>;

const ISSUE_WAITS: Record<InitiativeTaskLinearMark, string> = {
  moved: msg("Its Linear issue is in another project now"),
  archived: msg("Its Linear issue was archived"),
  deleted: msg("Its Linear issue was deleted"),
  "not-visible": msg("Its Linear issue can't be found"),
};

const BASE_WAITS: Record<Extract<InitiativeTaskWait, { kind: "base" }>["reason"], string> = {
  several: msg("Its pull requests don't build on each other."),
  "no-pull-request": msg("It has no pull request yet."),
  "not-pushed": msg("Not all of it is pushed."),
  closed: msg("Its pull request is no longer open."),
  "no-branch": msg("Its branch isn't in this repository."),
  unread: msg("T3 Code can't read it yet."),
  "not-in-line": msg("No branch has all of it."),
};

/** What holds back a task itself. The others need more than a fixed text. */
const OWN_CAUSES: Record<
  Exclude<TaskHoldCause, PrerequisiteCause | "issue" | "no-base" | "coordinator-hold">,
  string | null
> = {
  slot: msg("Waits for a free worker"),
  starting: msg("Starting…"),
  unknown: msg("Waiting to start"),
  "finding-base": msg("Finding the branch to start from"),
  "worker-limit": msg("Nothing starts while the worker limit is 0"),
  // The server says these in full.
  "usage-limit": null,
  "start-failed": null,
  retry: null,
  "disk-space": null,
  paused: msg("Starts after you resume the initiative"),
  archived: msg("Nothing starts until you unarchive the initiative"),
  "queue-stopped": msg("The queue stopped"),
  "first-questions": msg("Starts once the coordinator's first questions are over"),
  "never-ran": msg("Starts after the coordinator has run at least once"),
  "shared-folder": msg("Waits until no other worker uses the project folder"),
  changed: msg("Changed since you approved it"),
};

/** Why the task that is waited for isn't done. */
const PREREQUISITES: Record<PrerequisiteCause, string | null> = {
  "task-canceled": msg("It was canceled."),
  // There is no name to say it of.
  "task-removed": null,
  "task-asks": msg("Its worker asks you something."),
  "task-working": msg("Its worker is working."),
  "task-limited": msg("Its worker hit a usage limit. T3 Code resumes it when the limit ends."),
  "task-setup-failed": msg("Its worker could not be set up."),
  "task-failed": msg("Its worker failed."),
  "task-stopped": msg("Its worker was stopped."),
  "task-unmerged": msg("Its pull request has to be merged."),
  "task-unchecked": msg("Work on it has ended, but it isn't marked done."),
  "task-open": msg("It isn't done yet."),
  "task-problem": msg("Its worker could not be started."),
  "task-sent-back": msg("You sent it back."),
  "task-on-hold": msg("You put it on hold."),
  "task-changed": msg("It changed since you approved it."),
  "task-unapproved": msg("It isn't approved."),
  "task-queued": msg("It is in the queue."),
  "task-blocked": msg("It is blocked too."),
  "task-loop": msg("They wait for each other."),
};

/** What the user can do. "It" is the task where the chain starts. */
const REMEDIES: Record<Exclude<TaskHoldRemedy, "wait" | "remove-dependency">, string> = {
  approve: msg("Approve it."),
  answer: msg("Answer its worker."),
  "retry-setup": msg("Try its setup again."),
  "open-worker": msg("Open its worker."),
  merge: msg("Merge its pull request, or mark it done."),
  "mark-done": msg("Check it and mark it done."),
  "fix-problem": msg("Open it to see why."),
  "free-space": msg("Free up disk space."),
  "raise-limit": msg("Raise the worker limit."),
  resume: msg("Resume the initiative."),
  restore: msg("Unarchive the initiative."),
  continue: msg("Select Continue."),
  "lift-hold": msg("Select Lift in the Tasks tab to end the coordinator's hold."),
  "answer-coordinator": msg("If the coordinator asks something, answer it."),
  "message-coordinator": msg("Send the coordinator a message."),
  "check-issue": msg("Check the issue in Linear."),
};

/** These hold back every task alike, so no task is named with them. */
const SHARED_REMEDIES: ReadonlyArray<TaskHoldRemedy> = [
  "free-space",
  "lift-hold",
  "answer-coordinator",
  "message-coordinator",
];

/** A task's title, which opens the task where that is possible. */
function TaskLink({
  id,
  titles,
  onOpen,
}: {
  readonly id: InitiativeTaskId;
  readonly titles: TaskTitles;
  readonly onOpen: OnOpen;
}) {
  const title = titles.get(id) ?? "";
  const dir = textDirection(title);
  return onOpen === undefined ? (
    <bdi className="font-medium" dir={dir}>
      {title}
    </bdi>
  ) : (
    <InlineButton
      className="inline text-start whitespace-normal wrap-anywhere"
      dir={dir}
      onClick={() => onOpen(id)}
    >
      {title}
    </InlineButton>
  );
}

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

/** What the user can do about the task that `its` names, null when there is nothing to do. */
function useRemedy(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const canRemove = useCanRemoveDependencies(environmentId);
  return (remedy: TaskHoldRemedy, isOwn: boolean): string | null => {
    if (remedy === "wait") return null;
    if (remedy !== "remove-dependency") return m(REMEDIES[remedy]);
    if (!canRemove) return gt`Ask the coordinator to remove this dependency.`;
    return isOwn
      ? gt`Select Start without waiting in this task's menu.`
      : gt`Select Start without waiting in its menu.`;
  };
}

/** Why a task waits for another one, and whether it may no longer have to. */
function WaitReason({
  reason,
  isOutOfDate,
}: {
  readonly reason: NonNullable<InitiativeTaskPlan["waitReasons"]>[number] | undefined;
  readonly isOutOfDate: boolean;
}) {
  return (
    <>
      {reason === undefined ? null : (
        <p className="wrap-anywhere">
          {reason.kind === "needs-code" ? (
            <T>
              Needs its code:{" "}
              <Var>
                <bdi dir={textDirection(reason.why ?? "")}>{reason.why}</bdi>
              </Var>
            </T>
          ) : (
            <T>
              Changes the same files:{" "}
              <Var>
                <bdi dir="ltr">{(reason.files ?? []).join(", ")}</bdi>
              </Var>
            </T>
          )}
        </p>
      )}
      {isOutOfDate ? (
        <p>
          <T>This dependency may be out of date.</T>
        </p>
      ) : null}
    </>
  );
}

const reasonOf = (plan: InitiativeTaskPlan | undefined, id: InitiativeTaskId) =>
  plan?.waitReasons?.find(({ taskId }) => taskId === id);

/** The open waits of a task that have something to say, each with that. */
export function useExplainedWaits(
  threadRef: ScopedThreadRef,
  id: InitiativeTaskId,
  plan: InitiativeTaskPlan,
  titles: TaskTitles,
) {
  const outOfDate = useOutOfDateWaits(threadKey(threadRef)).get(id) ?? [];
  return (plan.openWaits ?? plan.waitsFor).flatMap((other) => {
    const reason = reasonOf(plan, other);
    const isOutOfDate = outOfDate.includes(other);
    return titles.has(other) && (reason !== undefined || isOutOfDate)
      ? [{ id: other, reason, isOutOfDate }]
      : [];
  });
}

export function ExplainedWaits({
  waits,
  titles,
  onOpen,
}: {
  readonly waits: ReturnType<typeof useExplainedWaits>;
  readonly titles: TaskTitles;
  readonly onOpen: OnOpen;
}) {
  const gt = useGT();
  const label = gt({
    context: "heading above the tasks that have to be done first",
  })`Waits for`;
  return waits.length === 0 ? null : (
    <div>
      <p aria-hidden>{label}</p>
      <ul aria-label={label} className="flex flex-col gap-0.5 ps-2">
        {waits.map(({ id, reason, isOutOfDate }) => (
          <li key={id}>
            <TaskLink id={id} titles={titles} onOpen={onOpen} />
            <WaitReason reason={reason} isOutOfDate={isOutOfDate} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What has to come first, in one line. */
function HoldCause({
  hold: { cause, taskId, more, at, message },
  waiting,
  titles,
  onOpen,
}: {
  readonly hold: TaskHold;
  readonly waiting: InitiativeTaskWait | undefined;
  readonly titles: TaskTitles;
  readonly onOpen: OnOpen;
}): ReactNode {
  const m = useMessages();
  if (cause === "issue") {
    return waiting?.kind === "issue" ? m(ISSUE_WAITS[waiting.mark]) : null;
  }
  if (cause === "coordinator-hold") {
    return <HeldWait until={at} />;
  }
  const isNamed = taskId !== undefined && titles.has(taskId);
  if (cause === "no-base") {
    const ids = waiting?.kind === "base" ? waiting.taskIds.filter((id) => titles.has(id)) : [];
    if (ids.length === 0) return <T>A task it waits for is no longer in this initiative</T>;
    const names = ids.map((id, index) => (
      <span key={id}>
        {index === 0 ? null : ", "}
        <TaskLink id={id} titles={titles} onOpen={onOpen} />
      </span>
    ));
    return (
      <T>
        Needs the work of <Var>{names}</Var>
      </T>
    );
  }
  if (cause in PREREQUISITES) {
    if (!isNamed) {
      return more === 0 ? (
        <T>A task it waits for is no longer in this initiative</T>
      ) : (
        <T>
          A task it waits for is no longer in this initiative. It waits for <Num>{more}</Num> more.
        </T>
      );
    }
    const link = <TaskLink id={taskId} titles={titles} onOpen={onOpen} />;
    return more === 0 ? (
      <T>
        Waits for <Var>{link}</Var>
      </T>
    ) : (
      <T>
        Waits for <Var>{link}</Var> and <Num>{more}</Num> more
      </T>
    );
  }
  if (at !== undefined && message !== undefined) return <RetryWait at={at} message={message} />;
  const text = OWN_CAUSES[cause as keyof typeof OWN_CAUSES];
  return text === null ? null : m(text);
}

/** How the task that is waited for stands, where its chain starts, and what ends all of it. */
function HoldRemedy({
  environmentId,
  hold,
  waiting,
  titles,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly hold: TaskHold;
  readonly waiting: InitiativeTaskWait | undefined;
  readonly titles: TaskTitles;
  readonly onOpen: OnOpen;
}) {
  const m = useMessages();
  const gt = useGT();
  const remedyOf = useRemedy(environmentId);
  const { cause, taskId, rootId, remedy, at, message } = hold;
  const standing = cause in PREREQUISITES ? PREREQUISITES[cause as PrerequisiteCause] : null;
  // Their cause says it already.
  const isSaid = cause === "paused" || cause === "archived";
  const toDo = isSaid
    ? null
    : cause === "task-unmerged"
      ? gt`Merge it, or mark the task done.`
      : cause === "task-asks"
        ? gt`Answer it.`
        : remedyOf(remedy, cause !== "task-blocked");
  const parts: ReadonlyArray<ReactNode> = [
    standing === null ? null : m(standing),
    cause === "no-base" && waiting?.kind === "base" ? m(BASE_WAITS[waiting.reason]) : null,
    cause === "no-base" ? (
      <T>T3 Code keeps looking, and tells the coordinator if this lasts.</T>
    ) : null,
    cause === "task-blocked" && rootId !== undefined && rootId !== taskId && titles.has(rootId) ? (
      <T>
        The chain starts at{" "}
        <Var>
          <TaskLink id={rootId} titles={titles} onOpen={onOpen} />
        </Var>
        .
      </T>
    ) : null,
    toDo,
    // Last, since it has no full stop.
    cause === "task-blocked" && at !== undefined && message !== undefined ? (
      <RetryWait at={at} message={message} />
    ) : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : (
    <p className="wrap-anywhere">
      {parts.map((part, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- the parts have a fixed order and no state
        <span key={index}>
          {index === 0 ? null : " "}
          {part}
        </span>
      ))}
    </p>
  );
}

/**
 * What keeps an approved task from starting, and for a blocked one also what ends that and whether
 * the user has to do it. Says what `hold` says, and decides nothing.
 */
export function TaskHoldInfo({
  threadRef,
  task: { id, plan },
  hold,
  titles,
  onOpen,
  hasReason = true,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: InitiativeTask;
  readonly hold: TaskHold;
  readonly titles: TaskTitles;
  /** Undefined where a name can't be selected. */
  readonly onOpen: OnOpen;
  /** False where the reasons for all its waits show. */
  readonly hasReason?: boolean;
}) {
  const m = useMessages();
  const outOfDate = useOutOfDateWaits(threadKey(threadRef)).get(id) ?? [];
  const { state, by, taskId } = hold;
  const cause = (
    <p className="wrap-anywhere">
      <HoldCause hold={hold} waiting={plan?.waiting} titles={titles} onOpen={onOpen} />
    </p>
  );
  if (state === "queued") return cause;
  return (
    <>
      {by === "user" ? (
        <p className="font-medium text-warning-foreground">{m(STAGE_LABELS["needs-you"])}</p>
      ) : by === "unknown" ? null : (
        <p className="font-medium text-muted-foreground">
          <T context="a blocked task that starts without the user doing anything">Automatic</T>
        </p>
      )}
      {cause}
      <HoldRemedy
        environmentId={threadRef.environmentId}
        hold={hold}
        waiting={plan?.waiting}
        titles={titles}
        onOpen={onOpen}
      />
      {hasReason && taskId !== undefined && titles.has(taskId) ? (
        <WaitReason reason={reasonOf(plan, taskId)} isOutOfDate={outOfDate.includes(taskId)} />
      ) : null}
    </>
  );
}

/** That workers are free while no approved task can start, and what would change that. */
export function IdleWorkers({
  environmentId,
  idle: { limit, free, actions },
  holds,
  titles,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly idle: IdleCapacity;
  readonly holds: ReadonlyMap<InitiativeTaskId, TaskHold>;
  readonly titles: TaskTitles;
  readonly onOpen: OnOpen;
}) {
  const gt = useGT();
  const remedyOf = useRemedy(environmentId);
  const namesOf = (ids: ReadonlyArray<InitiativeTaskId>) =>
    ids.flatMap((id) => titles.get(id) ?? []);
  const inARow = (ids: ReadonlyArray<InitiativeTaskId>) =>
    ids.every((id, index) => index === 0 || holds.get(id)?.taskId === ids[index - 1]);
  const own = actions.filter(({ remedy }) => !SHARED_REMEDIES.includes(remedy));
  return (
    <section aria-label={gt`Free workers`} className="text-sm">
      <p>
        {gt`Free workers: ${{ free: String(free) }} of ${{ limit: String(limit) }}. No approved task can start yet.`}
      </p>
      {actions.length === 0 ? null : (
        <ul className="max-h-24 overflow-y-auto text-xs text-secondary-label">
          {SHARED_REMEDIES.map((remedy) => {
            const ids = actions
              .filter((action) => action.remedy === remedy)
              .flatMap(({ rootId, unblocks }) => [rootId, ...unblocks]);
            return ids.length === 0 ? null : (
              <li key={remedy} className="wrap-anywhere">
                {remedyOf(remedy, false)}{" "}
                {gt`Waiting for this: ${{ tasks: namesOf(ids).join(", ") }}.`}
              </li>
            );
          })}
          {own.map(({ rootId, remedy, unblocks }) => {
            const names = namesOf(unblocks);
            const tasks =
              names.length > 1 && inARow(unblocks)
                ? names.reduce((before, next) => gt`${{ before }}, then ${{ next }}`)
                : names.join(", ");
            return (
              <li key={rootId} className="wrap-anywhere">
                <TaskLink id={rootId} titles={titles} onOpen={onOpen} />{" "}
                <span>{remedyOf(remedy, false)}</span>
                {names.length === 0 ? null : <> {gt`Waiting behind it: ${{ tasks }}.`}</>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** What a task's menu needs to take a dependency off the task. */
export interface StartWithout {
  readonly threadRef: ScopedThreadRef;
  /** Of the task as it is drawn, null while it can't be approved. */
  readonly version: PlanVersion | null;
  readonly onApprove: (version: PlanVersion) => void;
}

/** One menu item for each task that a blocked one waits for. Mounted only while the menu is open. */
export function StartWithoutItems({
  task: { id, plan },
  chosen,
  startWithout: { threadRef, version, onApprove },
}: {
  readonly task: InitiativeTask;
  /** The version that was drawn when the menu opened. */
  readonly chosen: PlanVersion | null;
  readonly startWithout: StartWithout;
}) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const canRemove = useCanRemoveDependencies(threadRef.environmentId);
  const hold = useInitiativeHolds(key).get(id);
  const tasks = useAtomValue(initiativeTasksAtom(key)) ?? [];
  const waiting = plan?.waiting;
  const waits =
    plan?.openWaits ??
    (waiting?.kind === "tasks"
      ? waiting.taskIds
      : waiting?.kind === "canceled-task"
        ? [waiting.taskId]
        : []);
  if (!canRemove || hold?.state !== "blocked" || waits.length === 0) return null;
  return (
    <>
      {waits.map((other) => {
        const title = tasks.find((entry) => entry.id === other)?.title;
        return (
          <MenuItem
            key={other}
            disabled={chosen === null || version === null}
            onClick={() => {
              if (chosen !== null) onApprove({ ...chosen, withoutWaitingFor: other });
            }}
          >
            {title === undefined
              ? gt`Start without waiting for the removed task`
              : gt`Start without waiting for ${{ task: title }}`}
          </MenuItem>
        );
      })}
      <MenuSeparator />
    </>
  );
}
