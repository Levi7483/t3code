import { useAtomValue } from "@effect/atom-react";
import {
  isNotHeld,
  type NeedsYouEntry,
  type NeedsYouReason,
} from "@t3tools/client-runtime/initiative-board";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useNavigate } from "@tanstack/react-router";
import { msg, type Msg, T, useGT, useMessages } from "gt-react";
import { memo, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { initiativeNeedsYouAtom } from "~/state/initiativeBoard";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { AnsweredElsewhere } from "./AnsweredElsewhere";
import { BoardCardDetails, type OpenTask, TaskTitleButton } from "./BoardCard";
import { BOARD_CARD_CLASS, BoardColumnFrame } from "./BoardColumn";
import { STAGE_LABELS, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { TASKS_PAGE_COUNT } from "./InitiativeTaskList";
import { InitiativeTaskMenu } from "./InitiativeTaskMenu";
import { ShowMoreButton } from "./ShowMoreButton";
import { useArrivalOrder } from "./useArrivalOrder";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import { ignoreHeldEnter, useOpenRequest } from "./useOpenRequest";
import { WorkerRequests } from "./WorkerRequests";

const REASON_LABELS: Record<NeedsYouReason, string | Msg> = {
  approval: msg("Needs approval"),
  question: msg("Asks a question"),
  waits: msg("Waits for you"),
  failed: msg({ context: "a thread whose last run failed" })`Failed`,
  limited: msg("Hit a usage limit"),
  unfinished: msg("Didn't finish"),
};

const NO_ENTRIES: ReadonlyArray<NeedsYouEntry> = [];

const NO_KEYS: ReadonlyArray<string> = [];

const keyOf = ({ key }: NeedsYouEntry) => key;

/**
 * Longest wait first, until the workers were read: some that wait are known only then. From there
 * on, new ones go last, so nothing moves while it is being answered.
 */
function useNeedsYouOrder(
  entries: ReadonlyArray<NeedsYouEntry>,
  familyRead: ThreadFamilyRead,
  unread: ReadonlyArray<string>,
): ReadonlyArray<NeedsYouEntry> {
  const [fixedAt, setFixedAt] = useState<ThreadFamilyRead>("pending");
  if (fixedAt !== "settled" && familyRead !== "pending" && familyRead !== fixedAt) {
    setFixedAt(familyRead);
  }
  // A retry can bring workers that the failed read did not.
  const isFixed = fixedAt === "settled" || (fixedAt === "failed" && familyRead !== "settled");
  return useArrivalOrder(entries, keyOf, isFixed, unread);
}

/** All that waits for the user, answered right here with the rules of the Overview panel. */
export function NeedsYouColumn({
  threadRef,
  familyRead,
  held,
  canChange,
  changing,
  selected,
  takesDrops,
  layoutAbove,
  returnedTo,
  onOpen,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly familyRead: ThreadFamilyRead;
  /** The tasks a drag keeps in To do. */
  readonly held: ReadonlyArray<InitiativeTaskId> | undefined;
  /** Mount again when this changes, or closing the open request would look like an answer. */
  readonly canChange: boolean;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly selected: boolean;
  readonly takesDrops: boolean;
  /** Changes with what is above the columns, which moves them. */
  readonly layoutAbove: string;
  /** The task that was just open, which shows even past the limit. */
  readonly returnedTo: InitiativeTaskId | null;
  readonly onOpen: OpenTask;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId } = threadRef;
  const [limit, setLimit] = useState(TASKS_PAGE_COUNT);
  const needsYou = useAtomValue(initiativeNeedsYouAtom(threadKey(threadRef)));
  const ordered = useNeedsYouOrder(
    needsYou?.entries ?? NO_ENTRIES,
    familyRead,
    needsYou?.unread ?? NO_KEYS,
  );
  const coordinator = gt({ context: "an initiative's main chat" })`Coordinator`;
  const titleOf = ({ key, title }: NeedsYouEntry) => (key === "coordinator" ? coordinator : title);
  const entries = ordered.filter(isNotHeld(held));
  const shownWith = (openId: ThreadId | null) =>
    entries.filter(
      ({ canAnswer, threadId, row }, index) =>
        index < limit ||
        (canAnswer && openId === threadId) ||
        (row !== null && row.task.id === returnedTo),
    );
  const request = useOpenRequest({
    threadRef,
    asking: canChange
      ? ordered.flatMap((entry) =>
          entry.canAnswer ? [{ id: entry.threadId, title: titleOf(entry) }] : [],
        )
      : [],
    asked: null,
    // With its place, so that a card that comes between others counts and one at the end doesn't.
    onScreen: (openId) => [
      `above:${layoutAbove}`,
      ...shownWith(openId).map(({ key, canAnswer }, index) => `${index}:${canAnswer}:${key}`),
    ],
  });
  const shown = shownWith(request.openId);
  const workerName = useTaskWorkerNames(
    environmentId,
    shown.flatMap(({ row }) => row ?? []),
  );
  const openThread = useStableCallback(
    (threadId: ThreadId, target: EnvironmentId = environmentId) =>
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(target, threadId)),
      }),
  );
  const toggle = useStableCallback(request.toggle);
  return (
    <BoardColumnFrame
      column="needs-you"
      count={entries.length}
      selected={selected}
      takesDrops={takesDrops}
      guarded={request.guarded}
      onKeyDownCapture={ignoreHeldEnter}
    >
      <AnsweredElsewhere title={request.answeredElsewhere} onDismiss={request.dismiss} />
      <ul aria-label={m(STAGE_LABELS["needs-you"])} className="flex flex-col gap-2">
        {shown.map((entry) => {
          const { key, threadId, canAnswer, row } = entry;
          return (
            <NeedsYouCard
              key={key}
              threadRef={threadRef}
              entry={entry}
              title={titleOf(entry)}
              workerName={row === null ? null : workerName(row)}
              canChange={canChange}
              isChanging={row !== null && changing.includes(row.task.id)}
              request={canAnswer && request.openId === threadId ? request : null}
              onToggle={toggle}
              onOpen={onOpen}
              onOpenThread={openThread}
              onDecide={onDecide}
            />
          );
        })}
      </ul>
      <ShowMoreButton
        hidden={entries.length - shown.length}
        page={TASKS_PAGE_COUNT}
        onShow={() => setLimit(limit + TASKS_PAGE_COUNT)}
      />
    </BoardColumnFrame>
  );
}

/** Memoized, so that a change to one worker redraws only its own card. */
const NeedsYouCard = memo(function NeedsYouCard({
  threadRef,
  entry: { key, threadId, row, reason, since, canAnswer },
  title,
  workerName,
  canChange,
  isChanging,
  request,
  onToggle,
  onOpen,
  onOpenThread,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly entry: NeedsYouEntry;
  readonly title: string;
  readonly workerName: string | null;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  /** Null unless its requests are open. */
  readonly request: Pick<
    ReturnType<typeof useOpenRequest>,
    "requests" | "isNew" | "advanced"
  > | null;
  readonly onToggle: ReturnType<typeof useOpenRequest>["toggle"];
  readonly onOpen: OpenTask;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const opened = request !== null;
  return (
    <li data-board-card data-worker-row className={cn(BOARD_CARD_CLASS, "flex flex-col gap-1")}>
      <div className="flex min-h-6 min-w-0 items-start gap-1.5">
        {row !== null ? (
          <TaskTitleButton row={row} onOpen={onOpen} />
        ) : (
          <p
            className="min-w-0 flex-1 py-0.5 text-sm font-medium wrap-anywhere"
            dir={textDirection(title)}
          >
            {key.startsWith("worker:") ? (
              <InlineButton
                aria-label={gt`Open thread ${{ title }}`}
                onClick={() => onOpenThread(threadId)}
              >
                {title}
              </InlineButton>
            ) : (
              title
            )}
          </p>
        )}
        {row === null || !canChange ? null : isChanging ? (
          <Spinner size="sm" />
        ) : (
          <InitiativeTaskMenu row={row} moves={null} onDecide={onDecide} />
        )}
      </div>
      {reason === null ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
          <span className="text-warning-foreground">{m(REASON_LABELS[reason])}</span>
          <span className="text-secondary-label tabular-nums">
            <RelativeTime timestamp={since} />
          </span>
        </div>
      )}
      {row === null ? null : (
        <BoardCardDetails threadRef={threadRef} row={row} workerName={workerName} />
      )}
      {canChange && canAnswer ? (
        <div>
          <Button
            size="xs"
            variant={opened ? "ghost-muted" : "outline"}
            aria-expanded={opened}
            aria-label={opened ? gt`Hide request: ${{ title }}` : gt`Answer: ${{ title }}`}
            onClick={() => onToggle({ id: threadId, title }, !opened)}
          >
            {opened ? (
              <T context="verb, collapses a question">Hide</T>
            ) : (
              <T context="verb, opens a question to answer it">Answer</T>
            )}
          </Button>
        </div>
      ) : null}
      {request === null ? null : (
        <WorkerRequests
          worker={{ id: threadId, title: row?.workerTitle ?? title }}
          asking={request.requests}
          isNew={request.isNew}
          advanced={request.advanced}
          coordinatorRef={null}
          onOpenThread={onOpenThread}
        />
      )}
    </li>
  );
});
