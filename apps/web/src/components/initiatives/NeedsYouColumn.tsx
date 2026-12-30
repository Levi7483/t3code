import { useAtomValue } from "@effect/atom-react";
import {
  type HeldTasks,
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
import { memo, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { initiativeNeedsYouAtom } from "~/state/initiativeBoard";
import type { FoundExplanation } from "~/state/questionExplanations";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useExplanationPlace } from "../chat/explanationPlace";
import { useLandedClicks } from "../chat/LandedClickGuard";
import { RelativeTime } from "../RelativeTime";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { AnsweredElsewhere } from "./AnsweredElsewhere";
import { BoardCardDetails, type OpenTask, TaskTitleButton } from "./BoardCard";
import { BOARD_CARD_CLASS, BoardColumnFrame } from "./BoardColumn";
import { STAGE_LABELS, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { TASKS_PAGE_COUNT } from "./InitiativeTaskList";
import { InitiativeTaskMenu } from "./InitiativeTaskMenu";
import { NotStartedCard, PlanCard } from "./NeedsYouPlan";
import { RetrySetupButton, SetupProblem } from "./RetrySetupButton";
import { InterviewCard } from "./RunCard";
import { ShowMoreButton } from "./ShowMoreButton";
import { useArrivalOrder } from "./useArrivalOrder";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import type { usePlanActions, PlanVersion } from "./usePlanActions";
import { usePlanHeights } from "./usePlanHeights";
import { type AskingThread, ignoreHeldEnter, useOpenRequest } from "./useOpenRequest";
import { isExplainedRequest, useAskingRequests, WorkerRequests } from "./WorkerRequests";

/** Why a thread waits. What no thread asks has a card of its own. */
type ThreadReason = Exclude<NeedsYouReason, "not-started" | "plan" | "interview">;

const REASON_LABELS: Record<ThreadReason, string | Msg> = {
  approval: msg("Needs approval"),
  question: msg("Asks a question"),
  waits: msg("Waits for you"),
  failed: msg({ context: "a thread whose last run failed" })`Failed`,
  limited: msg("Hit a usage limit"),
  unfinished: msg("Didn't finish"),
};

const NO_ENTRIES: ReadonlyArray<NeedsYouEntry> = [];

const keyOf = ({ key }: NeedsYouEntry) => key;

/**
 * Longest wait first, until the workers were read: some that wait are known only then. From there
 * on, new ones go last, so nothing moves while it is being answered.
 */
function useNeedsYouOrder(
  entries: ReadonlyArray<NeedsYouEntry>,
  familyRead: ThreadFamilyRead,
  unread: ReadonlyArray<NeedsYouEntry>,
): ReadonlyArray<NeedsYouEntry> {
  const [fixedAt, setFixedAt] = useState<ThreadFamilyRead>("pending");
  if (fixedAt !== "settled" && familyRead !== "pending" && familyRead !== fixedAt) {
    setFixedAt(familyRead);
  }
  // A retry can bring workers that the failed read did not.
  const isFixed = fixedAt === "settled" || (fixedAt === "failed" && familyRead !== "settled");
  return useArrivalOrder(entries, keyOf, isFixed, unread.map(keyOf));
}

/**
 * Which of `asking` the explained question can be answered at. None once it is no longer open, even
 * if the same thread asks something else by then.
 */
function useExplainedAsker(
  { environmentId, threadId }: ScopedThreadRef,
  explanation: FoundExplanation | null,
  asking: ReadonlyArray<AskingThread>,
) {
  const askerId = explanation?.askedIn.find((id) => asking.some((asker) => asker.id === id));
  const { cards, others } = useAskingRequests(
    askerId === undefined ? null : scopeThreadRef(environmentId, askerId),
    askerId === threadId ? "own" : "family",
  );
  if (explanation === null) return null;
  const isAsked =
    cards.some((card) => isExplainedRequest(explanation, card)) ||
    // Still loading, or just answered.
    others.some(({ id }) => id === explanation.askingRef.threadId);
  return {
    explanationId: explanation.id,
    askerId: askerId !== undefined && isAsked ? askerId : null,
  };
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
  explanation,
  approvable,
  onOpen,
  onDecide,
  onApprove,
  onWithdraw,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly familyRead: ThreadFamilyRead;
  /** The tasks a drag keeps in their old column. */
  readonly held: HeldTasks | undefined;
  /** Mount again when this changes, or closing the open request would look like an answer. */
  readonly canChange: boolean;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly selected: boolean;
  readonly takesDrops: boolean;
  /** Changes with what is above the columns, which moves them. */
  readonly layoutAbove: string;
  /** The task that was just open, which shows even past the limit. */
  readonly returnedTo: InitiativeTaskId | null;
  /** The one beside the board, next to which only its own question may be answered. */
  readonly explanation: FoundExplanation | null;
  readonly approvable: ReturnType<typeof usePlanActions>["approvable"];
  readonly onOpen: OpenTask;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  readonly onApprove: (versions: ReadonlyArray<PlanVersion>) => void;
  readonly onWithdraw: (id: InitiativeTaskId) => void;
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
    needsYou?.unread ?? NO_ENTRIES,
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
  const asking = canChange
    ? ordered.flatMap((entry) =>
        entry.canAnswer && entry.threadId !== null
          ? [{ id: entry.threadId, title: titleOf(entry) }]
          : [],
      )
    : [];
  const explained = useExplainedAsker(threadRef, explanation, asking);
  const request = useOpenRequest({
    threadRef,
    asking,
    asked: null,
    only: explained,
    // With its place, so that a card that comes between others counts and one at the end doesn't.
    onScreen: (openId) => [
      `above:${layoutAbove}`,
      ...shownWith(openId).map(
        ({ key, canAnswer, failedSetup }, index) =>
          `${index}:${canAnswer}:${JSON.stringify(failedSetup)}:${key}`,
      ),
    ],
  });
  const shown = shownWith(request.openId);
  const [planOpened, setPlanOpened] = useState(false);
  if (planOpened && !ordered.some(({ key }) => key === "plan")) setPlanOpened(false);
  const listRef = useRef<HTMLUListElement>(null);
  const heights = usePlanHeights(listRef, shown.map(keyOf).join());
  const planClicks = useLandedClicks(heights === null ? [] : [heights]);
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
  const place = useExplanationPlace();
  const toggle = useStableCallback<Parameters<typeof request.toggle>, void>((thread, opened) => {
    if (opened) setPlanOpened(false);
    if (opened && explained !== null && explained.askerId !== thread.id) place?.close();
    request.toggle(thread, opened);
  });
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
      <ul ref={listRef} aria-label={m(STAGE_LABELS["needs-you"])} className="flex flex-col gap-2">
        {shown.map((entry) => {
          const { key, threadId, canAnswer, row, reason } = entry;
          if (reason === "plan") {
            return (
              <PlanCard
                key={key}
                threadRef={threadRef}
                canChange={canChange}
                guarded={planClicks.moved}
                opened={planOpened}
                onToggle={() => {
                  if (!planOpened) request.close();
                  setPlanOpened(!planOpened);
                }}
                onOpen={onOpen}
              />
            );
          }
          if (reason === "interview") {
            return <InterviewCard key={key} threadRef={threadRef} guarded={planClicks.moved} />;
          }
          if (reason === "not-started") {
            if (row === null) return null;
            const { version, unsaved } = approvable(row.task);
            return (
              <NotStartedCard
                key={key}
                threadRef={threadRef}
                row={row}
                workerName={workerName(row)}
                canChange={canChange}
                isChanging={changing.includes(row.task.id)}
                guarded={planClicks.moved}
                fingerprint={version?.fingerprint ?? null}
                unsaved={unsaved}
                onOpen={onOpen}
                onDecide={onDecide}
                onApprove={onApprove}
                onWithdraw={onWithdraw}
              />
            );
          }
          if (threadId === null) return null;
          return (
            <NeedsYouCard
              key={key}
              threadRef={threadRef}
              entry={request.answeredThreads.has(threadId) ? { ...entry, canAnswer: false } : entry}
              threadId={threadId}
              reason={reason}
              title={titleOf(entry)}
              workerName={row === null ? null : workerName(row)}
              canChange={canChange}
              isChanging={row !== null && changing.includes(row.task.id)}
              request={canAnswer && request.openId === threadId ? request : null}
              explanation={explained?.askerId === threadId ? explanation : null}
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
  entry: { key, row, since, canAnswer, failedSetup },
  threadId,
  reason,
  title,
  workerName,
  canChange,
  isChanging,
  request,
  explanation,
  onToggle,
  onOpen,
  onOpenThread,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly entry: NeedsYouEntry;
  readonly threadId: ThreadId;
  /** Null while the worker is being read again. */
  readonly reason: ThreadReason | null;
  readonly title: string;
  readonly workerName: string | null;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  /** Null unless its requests are open. */
  readonly request: Pick<
    ReturnType<typeof useOpenRequest>,
    "requests" | "isNew" | "advanced"
  > | null;
  /** The one beside the board, when it is about a question here. */
  readonly explanation: FoundExplanation | null;
  readonly onToggle: ReturnType<typeof useOpenRequest>["toggle"];
  readonly onOpen: OpenTask;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const opened = request !== null;
  const place = useExplanationPlace();
  const asked = request?.requests ?? null;
  const shown =
    asked === null || explanation === null
      ? asked
      : {
          cards: asked.cards.filter((card) => isExplainedRequest(explanation, card)),
          others: asked.others.filter(({ id }) => id === explanation.askingRef.threadId),
        };
  const hidesSome =
    asked !== null &&
    shown !== null &&
    shown.cards.length + shown.others.length < asked.cards.length + asked.others.length;
  return (
    <li
      data-board-card
      data-worker-row
      data-plan-part={key}
      className={cn(BOARD_CARD_CLASS, "flex flex-col gap-1")}
    >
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
      {failedSetup === null ? null : (
        <div className="text-xs">
          <SetupProblem failedSetup={failedSetup} />
        </div>
      )}
      {canChange && failedSetup !== null ? (
        <div>
          <RetrySetupButton
            workerRef={scopeThreadRef(threadRef.environmentId, threadId)}
            runId={failedSetup.runId}
            title={title}
          />
        </div>
      ) : null}
      {request === null || shown === null ? null : (
        <WorkerRequests
          worker={{ id: threadId, title: row?.workerTitle ?? title }}
          asking={shown}
          isNew={request.isNew}
          advanced={request.advanced}
          coordinatorRef={null}
          onOpenThread={onOpenThread}
        />
      )}
      {hidesSome ? (
        <div>
          <Button size="xs" variant="ghost-muted" onClick={() => place?.close()}>
            <T>Close the explanation to see its other requests</T>
          </Button>
        </div>
      ) : null}
    </li>
  );
});
