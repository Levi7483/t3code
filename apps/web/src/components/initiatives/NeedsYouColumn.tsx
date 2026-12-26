import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouEntry, NeedsYouReason } from "@t3tools/client-runtime/initiative-board";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useNavigate } from "@tanstack/react-router";
import { msg, type Msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { initiativeNeedsYouAtom } from "~/state/initiativeBoard";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { AnsweredElsewhere } from "./AnsweredElsewhere";
import { BoardCardDetails } from "./BoardCard";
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

/** All that waits for the user, answered right here with the rules of the Overview panel. */
export function NeedsYouColumn({
  threadRef,
  canChange,
  changing,
  selected,
  takesDrops,
  layoutAbove,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Mount again when this changes, or closing the open request would look like an answer. */
  readonly canChange: boolean;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly selected: boolean;
  readonly takesDrops: boolean;
  /** Changes with what is above the columns, which moves them. */
  readonly layoutAbove: string;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId } = threadRef;
  const [limit, setLimit] = useState(TASKS_PAGE_COUNT);
  const needsYou = useAtomValue(initiativeNeedsYouAtom(threadKey(threadRef)));
  const entries = useArrivalOrder(needsYou?.entries ?? NO_ENTRIES, ({ key }) => key).map((entry) =>
    entry.key === "coordinator"
      ? { ...entry, title: gt({ context: "an initiative's main chat" })`Coordinator` }
      : entry,
  );
  const asking = canChange
    ? entries.flatMap(({ threadId: id, title, canAnswer }) => (canAnswer ? [{ id, title }] : []))
    : [];
  const request = useOpenRequest({
    threadRef,
    asking,
    asked: null,
    moved: [`above:${layoutAbove}`, ...entries.map(({ key }) => key)],
  });
  const isOpen = ({ threadId, canAnswer }: NeedsYouEntry) =>
    canAnswer && request.openId === threadId;
  const shown = entries.filter((entry, index) => index < limit || isOpen(entry));
  const workerName = useTaskWorkerNames(
    environmentId,
    shown.flatMap(({ row }) => row ?? []),
  );
  const openThread = (threadId: ThreadId, target: EnvironmentId = environmentId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(target, threadId)),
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
      <ul aria-label={m(STAGE_LABELS["needs-you"])} className="flex flex-col gap-2">
        {shown.map((entry) => {
          const { key, threadId, title, row, reason, since } = entry;
          const opened = isOpen(entry);
          return (
            <li
              key={key}
              data-board-card
              data-worker-row
              className={cn(BOARD_CARD_CLASS, "flex flex-col gap-1")}
            >
              <div className="flex min-h-6 min-w-0 items-start gap-1.5">
                <p
                  className="min-w-0 flex-1 py-0.5 text-sm font-medium wrap-anywhere"
                  dir={textDirection(title)}
                >
                  {key.startsWith("worker:") ? (
                    <InlineButton
                      aria-label={gt`Open thread ${{ title }}`}
                      onClick={() => openThread(threadId)}
                    >
                      {title}
                    </InlineButton>
                  ) : (
                    title
                  )}
                </p>
                {row === null || !canChange ? null : changing.includes(row.task.id) ? (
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
                <BoardCardDetails threadRef={threadRef} row={row} workerName={workerName(row)} />
              )}
              {canChange && entry.canAnswer ? (
                <div>
                  <Button
                    size="xs"
                    variant={opened ? "ghost-muted" : "outline"}
                    aria-expanded={opened}
                    aria-label={opened ? gt`Hide request: ${{ title }}` : gt`Answer: ${{ title }}`}
                    onClick={() => request.toggle({ id: threadId, title }, !opened)}
                  >
                    {opened ? (
                      <T context="verb, collapses a question">Hide</T>
                    ) : (
                      <T context="verb, opens a question to answer it">Answer</T>
                    )}
                  </Button>
                </div>
              ) : null}
              {opened ? (
                <WorkerRequests
                  worker={{ id: threadId, title: row?.workerTitle ?? title }}
                  asking={request.requests}
                  isNew={request.isNew}
                  advanced={request.advanced}
                  coordinatorRef={null}
                  onOpenThread={openThread}
                />
              ) : null}
            </li>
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
