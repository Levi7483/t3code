import { useDroppable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { HeldTasks, InitiativeBoardColumn } from "@t3tools/client-runtime/initiative-board";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, GripVerticalIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useInitiativeHolds } from "~/state/initiativeTasks";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { BoardCard, type BoardCardActions } from "./BoardCard";
import { columnDropId, isSortedColumn, useQueueGap } from "./boardDrag";
import { STAGE_LABELS, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { TASKS_PAGE_COUNT } from "./InitiativeTaskList";
import { ShowMoreButton } from "./ShowMoreButton";
import { TaskHoldInfo } from "./TaskHold";
import { usePanelFocus } from "./usePanelFocus";
import type { usePlanActions } from "./usePlanActions";
import { usePlanHeights } from "./usePlanHeights";

export const BOARD_CARD_CLASS =
  "rounded-md border border-border/60 bg-card px-2 py-1.5 shadow-xs/5";

/** One column of the board, which keeps the focus while the user works in it. */
export function BoardColumnFrame({
  column,
  count,
  selected,
  takesDrops,
  outlinesDrop = false,
  guarded,
  hint = null,
  children,
  ...props
}: Pick<ComponentProps<"section">, "onKeyDownCapture"> & {
  readonly column: InitiativeBoardColumn;
  readonly count: number;
  /** Whether it is the one column of a narrow board. */
  readonly selected: boolean;
  readonly takesDrops: boolean;
  /** A drop goes to the column, and no place in it can be chosen. */
  readonly outlinesDrop?: boolean;
  /** Its cards moved a moment ago, so a click may have been meant for another one. */
  readonly guarded: boolean;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const ref = useRef<HTMLElement>(null);
  const focus = usePanelFocus(ref);
  const { isOver, setNodeRef } = useDroppable({
    id: columnDropId(column),
    disabled: !takesDrops,
  });
  const label = m(STAGE_LABELS[column]);
  return (
    <section
      ref={(node) => {
        ref.current = node;
        setNodeRef(node);
      }}
      aria-label={label}
      tabIndex={-1}
      data-board-column={column}
      className={cn(
        "relative min-h-0 min-w-0 flex-1 flex-col rounded-lg bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[40rem]:flex @min-[40rem]:min-w-64",
        selected ? "flex" : "hidden",
        outlinesDrop && isOver && "ring-2 ring-inset ring-ring",
      )}
      {...focus}
      {...props}
    >
      <h2 className="flex shrink-0 items-center gap-2 px-3 py-2 text-sm font-medium">
        {label}
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
      </h2>
      {hint}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <LandedClickGuard guarded={guarded} className="flex flex-col gap-2">
          {children}
        </LandedClickGuard>
      </div>
    </section>
  );
}

/** What a column needs to show where its tasks stand in the plan. */
export interface BoardPlan extends Pick<
  ReturnType<typeof usePlanActions>,
  "approvable" | "refused"
> {
  /** Of all the initiative's tasks. */
  readonly titles: ReadonlyMap<InitiativeTaskId, string>;
  /** The tasks dropped on Queued that the list does not show there yet. */
  readonly approving: ReadonlyArray<InitiativeTaskId>;
}

/** How many of the latest completions show before the older ones are expanded. */
const RECENT_DONE_COUNT = 5;

const NO_ROWS: ReadonlyArray<InitiativeTaskRow> = [];
const NO_IDS: ReadonlyArray<InitiativeTaskId> = [];

/**
 * Lies over a column with `children` right below its last card, or at the bottom edge where the
 * cards fill it. Moves no card.
 */
export function BelowCards({ children }: { readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the cards, whatever changed them
  useEffect(() => {
    const list = ref.current?.closest("[data-board-column]")?.querySelector("ul");
    if (list == null) return;
    return observeResize(list, () => setHeight(list.offsetHeight));
  }, []);
  return (
    <div
      ref={ref}
      className="pointer-events-none absolute inset-x-2 top-9 bottom-2 z-10 flex flex-col"
    >
      <div
        className="min-h-0 shrink"
        style={{ flexBasis: height === 0 ? 0 : `calc(${height}px + 0.5rem)` }}
      />
      {children}
    </div>
  );
}

interface TaskColumnProps extends BoardCardActions {
  readonly threadRef: ScopedThreadRef;
  readonly column: Exclude<InitiativeBoardColumn, "needs-you">;
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  /** The tasks of the group at the end. */
  readonly canceled: ReadonlyArray<InitiativeTaskRow>;
  readonly canChange: boolean;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly selected: boolean;
  readonly takesDrops: boolean;
  readonly outlinesDrop: boolean;
  readonly isDragging: boolean;
  /** Null where the user approves no tasks. */
  readonly plan: BoardPlan | null;
  /** Queued as a drag holds it, while a card of another column can be dropped between its cards. */
  readonly gapsOf: HeldTasks["queued"] | null;
  readonly hint: ReactNode;
  /** Changes with what is above the columns, which moves them. */
  readonly layoutAbove: string;
  /** The task that was just open, which shows even past the limit. */
  readonly returnedTo: InitiativeTaskId | null;
  /** How often the user moved a task here, which makes no click land on the wrong card. */
  readonly ownMoves: number;
}

export function TaskColumn({
  threadRef,
  column,
  rows: allRows,
  canceled,
  canChange,
  changing,
  selected,
  takesDrops,
  outlinesDrop,
  isDragging,
  plan,
  gapsOf,
  hint,
  layoutAbove,
  returnedTo,
  ownMoves,
  onOpen,
  onDecide,
  onMove,
  onApprove,
  onWithdraw,
  onTakeOffHold,
}: TaskColumnProps) {
  const gt = useGT();
  const m = useMessages();
  const [limit, setLimit] = useState(TASKS_PAGE_COUNT);
  const rows = column === "done" ? allRows.slice(0, RECENT_DONE_COUNT) : allRows;
  const older = column === "done" ? allRows.slice(RECENT_DONE_COUNT) : NO_ROWS;
  const [olderLimit, setOlderLimit] = useState(TASKS_PAGE_COUNT);
  const [olderExpanded, setOlderExpanded] = useState(false);
  const [canceledLimit, setCanceledLimit] = useState(TASKS_PAGE_COUNT);
  const [canceledExpanded, setCanceledExpanded] = useState(false);
  const dropped = column === "queued" ? (plan?.approving ?? NO_IDS) : NO_IDS;
  const [seenDropped, setSeenDropped] = useState(NO_IDS);
  if (dropped.join() !== seenDropped.join()) {
    setSeenDropped(dropped);
    // One card more for each, so that neither it nor the last one on screen goes behind Show more.
    const more = dropped.filter((id) => !seenDropped.includes(id)).length;
    if (rows.length > limit && more > 0) setLimit(Math.min(rows.length, limit + more));
  }
  const shown = rows.filter(({ task }, index) => index < limit || task.id === returnedTo);
  const shownOlder = olderExpanded
    ? older.filter(({ task }, index) => index < olderLimit || task.id === returnedTo)
    : NO_ROWS;
  const shownCanceled = canceledExpanded ? canceled.slice(0, canceledLimit) : [];
  const workerName = useTaskWorkerNames(threadRef.environmentId, [
    ...shown,
    ...shownOlder,
    ...shownCanceled,
  ]);
  const shownIds = shown.map(({ task }) => task.id);
  const listRef = useRef<HTMLUListElement>(null);
  const heights = usePlanHeights(listRef, `${plan !== null}:${shownIds.join()}`);
  const clicks = useLandedClicks([
    `above:${layoutAbove}`,
    `cards:${shownIds.join()}`,
    `older:${older.length > 0}:${shownOlder.map(({ task }) => task.id).join()}`,
    `canceled:${canceled.length > 0}:${shownCanceled.map(({ task }) => task.id).join()}`,
    ...(heights === null ? [] : [`heights:${heights}`]),
  ]);
  const [seenMoves, setSeenMoves] = useState(ownMoves);
  if (seenMoves !== ownMoves) {
    setSeenMoves(ownMoves);
    clicks.reset();
  }
  const isSorted = isSortedColumn(column);
  const isWaiting = column === "queued" || column === "blocked";
  const holds = useInitiativeHolds(threadKey(threadRef));
  const lastId = rows.at(-1)?.task.id;
  const approvableOf = ({ task }: InitiativeTaskRow) =>
    plan === null || task.plan === undefined ? null : plan.approvable(task);
  const card = (row: InitiativeTaskRow, index: number) => {
    const approvable = approvableOf(row);
    return (
      <BoardCard
        threadRef={threadRef}
        row={row}
        workerName={workerName(row)}
        canChange={canChange}
        isChanging={changing.includes(row.task.id)}
        canMove={isSorted}
        canMoveUp={isSorted && index > 0}
        canMoveDown={isSorted && row.task.id !== lastId}
        column={column}
        isApproving={plan?.approving.includes(row.task.id) === true}
        fingerprint={approvable?.version?.fingerprint ?? null}
        unsaved={approvable?.unsaved ?? null}
        refused={plan?.refused.get(row.task.id)}
        onOpen={onOpen}
        onDecide={onDecide}
        onMove={onMove}
        onApprove={onApprove}
        onWithdraw={onWithdraw}
        onTakeOffHold={onTakeOffHold}
      />
    );
  };
  const wait = ({ task, stage }: InitiativeTaskRow) => {
    const hold = holds.get(task.id);
    if (!isWaiting || plan === null || hold === undefined) return null;
    if ((stage !== "queued" && stage !== "blocked") || plan.approving.includes(task.id))
      return null;
    // The card itself asks to approve it again.
    if (hold.cause === "changed") return null;
    return (
      <div className="flex flex-col gap-0.5 text-xs text-secondary-label">
        <TaskHoldInfo
          threadRef={threadRef}
          task={task}
          hold={hold}
          titles={plan.titles}
          onOpen={onOpen}
        />
      </div>
    );
  };
  const canPickUp = (row: InitiativeTaskRow) => {
    if (!canChange || changing.includes(row.task.id) || row.task.plan?.starting === true) {
      return false;
    }
    if (isWaiting || isDragging || rows.length > 1) return true;
    const approvable = approvableOf(row);
    return approvable !== null && (approvable.version !== null || approvable.unsaved !== null);
  };
  // The one past the limit can't be sorted: its neighbors on screen are not those in the order.
  const sortableIds = isSorted ? shownIds.slice(0, limit) : [];
  const items = shown.map((row, index) => {
    const { id } = row.task;
    const part = plan === null ? undefined : id;
    return index < sortableIds.length ? (
      <SortableCard
        key={id}
        row={row}
        planPart={part}
        canMove={canPickUp(row)}
        line={
          gapsOf === null
            ? null
            : {
                above: gapsOf.indexOf(id),
                isFirst: index === 0,
                isLast: index === sortableIds.length - 1,
              }
        }
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {card(row, index)}
          {wait(row)}
        </div>
      </SortableCard>
    ) : (
      <li
        key={id}
        data-board-card
        data-plan-part={part}
        className={cn(BOARD_CARD_CLASS, "flex flex-col gap-1")}
      >
        {card(row, index)}
        {wait(row)}
      </li>
    );
  });
  const label = m(STAGE_LABELS[column]);
  return (
    <BoardColumnFrame
      column={column}
      count={allRows.length}
      selected={selected}
      takesDrops={takesDrops}
      outlinesDrop={outlinesDrop}
      guarded={clicks.moved}
      hint={hint}
    >
      <ul ref={listRef} aria-label={label} className="flex flex-col gap-2">
        {isSorted ? (
          <SortableContext id={column} items={sortableIds} strategy={verticalListSortingStrategy}>
            {items}
          </SortableContext>
        ) : (
          items
        )}
      </ul>
      <ShowMoreButton
        hidden={rows.length - shown.length}
        page={TASKS_PAGE_COUNT}
        onShow={() => {
          clicks.reset();
          setLimit(limit + TASKS_PAGE_COUNT);
        }}
      />
      {older.length === 0 ? null : (
        <>
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={olderExpanded}
            onClick={() => {
              clicks.reset();
              setOlderExpanded(!olderExpanded);
            }}
          >
            <ChevronDownIcon className={olderExpanded ? "rotate-180" : undefined} />
            {olderExpanded
              ? gt`Hide older completions`
              : gt`${plural(
                  { count: older.length },
                  {
                    one: part`Show ${{ count: older.length }} older completion`,
                    other: part`Show ${{ count: older.length }} older completions`,
                  },
                )}`}
          </Button>
          {shownOlder.length === 0 ? null : (
            <ul aria-label={gt`Older completions`} className="flex flex-col gap-2">
              {shownOlder.map((row, index) => (
                <li key={row.task.id} data-board-card className={BOARD_CARD_CLASS}>
                  {card(row, index)}
                </li>
              ))}
            </ul>
          )}
          <ShowMoreButton
            hidden={olderExpanded ? older.length - shownOlder.length : 0}
            page={TASKS_PAGE_COUNT}
            onShow={() => {
              clicks.reset();
              setOlderLimit(olderLimit + TASKS_PAGE_COUNT);
            }}
          />
        </>
      )}
      {canceled.length === 0 ? null : (
        <section className="flex flex-col gap-2">
          <h3>
            <CollapsibleSectionHeader
              variant="panel"
              expanded={canceledExpanded}
              onClick={() => {
                clicks.reset();
                setCanceledExpanded(!canceledExpanded);
              }}
              accessory={<span className="font-normal tabular-nums">{canceled.length}</span>}
            >
              {m(STAGE_LABELS.canceled)}
            </CollapsibleSectionHeader>
          </h3>
          {canceledExpanded ? (
            <>
              <ul aria-label={gt`Canceled tasks`} className="flex flex-col gap-2">
                {shownCanceled.map((row, index) => (
                  <li key={row.task.id} data-board-card className={BOARD_CARD_CLASS}>
                    {card(row, index)}
                  </li>
                ))}
              </ul>
              <ShowMoreButton
                hidden={canceled.length - shownCanceled.length}
                page={TASKS_PAGE_COUNT}
                onShow={() => {
                  clicks.reset();
                  setCanceledLimit(canceledLimit + TASKS_PAGE_COUNT);
                }}
              />
            </>
          ) : null}
        </section>
      )}
    </BoardColumnFrame>
  );
}

function SortableCard({
  row: { task },
  planPart,
  canMove,
  line,
  children,
}: {
  readonly row: InitiativeTaskRow;
  readonly planPart: InitiativeTaskId | undefined;
  readonly canMove: boolean;
  /** Null unless a card can be dropped above or below this one. `above` is the gap over it. */
  readonly line: {
    readonly above: number;
    readonly isFirst: boolean;
    readonly isLast: boolean;
  } | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { id, title } = task;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !canMove });
  const gap = useQueueGap();
  const edge =
    line === null || gap === null
      ? null
      : gap === line.above
        ? "above"
        : line.isLast && gap === line.above + 1
          ? "below"
          : null;
  return (
    <li
      ref={setNodeRef}
      data-board-card
      data-plan-part={planPart}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        BOARD_CARD_CLASS,
        "relative flex items-start gap-1",
        isDragging ? "opacity-40" : undefined,
        edge !== null &&
          "before:pointer-events-none before:absolute before:inset-x-0 before:h-0.5 before:rounded-full before:bg-ring",
        // Above the first card, the column would cut it off.
        edge === "above" && (line?.isFirst === true ? "before:-top-px" : "before:-top-1.5"),
        edge === "below" && "before:-bottom-1.5",
      )}
    >
      {canMove ? (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={gt`Reorder ${{ title }}`}
          className="-ml-1 flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
        >
          <GripVerticalIcon className="size-3.5" />
        </button>
      ) : null}
      {children}
    </li>
  );
}
