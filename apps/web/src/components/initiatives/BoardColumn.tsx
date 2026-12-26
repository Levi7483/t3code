import { useDroppable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { InitiativeBoardColumn } from "@t3tools/client-runtime/initiative-board";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useGT, useMessages } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { BoardCard, type BoardCardActions } from "./BoardCard";
import { columnDropId } from "./boardDrag";
import { STAGE_LABELS, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { TASKS_PAGE_COUNT } from "./InitiativeTaskList";
import { ShowMoreButton } from "./ShowMoreButton";
import { usePanelFocus } from "./usePanelFocus";

export const BOARD_CARD_CLASS =
  "rounded-md border border-border/60 bg-card px-2 py-1.5 shadow-xs/5";

/** One column of the board, which keeps the focus while the user works in it. */
export function BoardColumnFrame({
  column,
  count,
  selected,
  takesDrops,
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
  /** Its cards moved a moment ago, so a click may have been meant for another one. */
  readonly guarded: boolean;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const ref = useRef<HTMLElement>(null);
  const focus = usePanelFocus(ref);
  const { setNodeRef } = useDroppable({ id: columnDropId(column), disabled: !takesDrops });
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
  readonly isDragging: boolean;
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
  rows,
  canceled,
  canChange,
  changing,
  selected,
  takesDrops,
  isDragging,
  hint,
  layoutAbove,
  returnedTo,
  ownMoves,
  onOpen,
  onDecide,
  onMove,
}: TaskColumnProps) {
  const gt = useGT();
  const m = useMessages();
  const [limit, setLimit] = useState(TASKS_PAGE_COUNT);
  const [canceledLimit, setCanceledLimit] = useState(TASKS_PAGE_COUNT);
  const [canceledExpanded, setCanceledExpanded] = useState(false);
  const shown = rows.filter(({ task }, index) => index < limit || task.id === returnedTo);
  const shownCanceled = canceledExpanded ? canceled.slice(0, canceledLimit) : [];
  const workerName = useTaskWorkerNames(threadRef.environmentId, [...shown, ...shownCanceled]);
  const shownIds = shown.map(({ task }) => task.id);
  const clicks = useLandedClicks([
    `above:${layoutAbove}`,
    `cards:${shownIds.join()}`,
    `canceled:${canceled.length > 0}:${shownCanceled.map(({ task }) => task.id).join()}`,
  ]);
  const [seenMoves, setSeenMoves] = useState(ownMoves);
  if (seenMoves !== ownMoves) {
    setSeenMoves(ownMoves);
    clicks.reset();
  }
  const isTodo = column === "todo";
  const lastId = rows.at(-1)?.task.id;
  const card = (row: InitiativeTaskRow, index: number) => (
    <BoardCard
      threadRef={threadRef}
      row={row}
      workerName={workerName(row)}
      canChange={canChange}
      isChanging={changing.includes(row.task.id)}
      canMove={isTodo}
      canMoveUp={isTodo && index > 0}
      canMoveDown={isTodo && row.task.id !== lastId}
      onOpen={onOpen}
      onDecide={onDecide}
      onMove={onMove}
    />
  );
  // The one past the limit can't be sorted: its neighbors on screen are not those in the order.
  const sortableIds = isTodo ? shownIds.slice(0, limit) : [];
  const items = shown.map((row, index) =>
    index < sortableIds.length ? (
      <SortableCard
        key={row.task.id}
        row={row}
        canMove={canChange && (isDragging || rows.length > 1)}
      >
        {card(row, index)}
      </SortableCard>
    ) : (
      <li key={row.task.id} data-board-card className={BOARD_CARD_CLASS}>
        {card(row, index)}
      </li>
    ),
  );
  const label = m(STAGE_LABELS[column]);
  return (
    <BoardColumnFrame
      column={column}
      count={rows.length}
      selected={selected}
      takesDrops={takesDrops}
      guarded={clicks.moved}
      hint={hint}
    >
      <ul aria-label={label} className="flex flex-col gap-2">
        {isTodo ? (
          <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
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
  canMove,
  children,
}: {
  readonly row: InitiativeTaskRow;
  readonly canMove: boolean;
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
  return (
    <li
      ref={setNodeRef}
      data-board-card
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        BOARD_CARD_CLASS,
        "flex items-start gap-1",
        isDragging ? "opacity-40" : undefined,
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
