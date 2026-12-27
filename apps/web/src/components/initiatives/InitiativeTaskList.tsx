import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { canApproveUnproposed } from "@t3tools/client-runtime/initiative-plan";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Spinner } from "../ui/spinner";
import { TaskStage, TaskWorker, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { InitiativeTaskMenu } from "./InitiativeTaskMenu";
import { PlanOverlap, UnsavedLine } from "./PlanTaskInfo";
import { RetrySetupButton, SetupProblem } from "./RetrySetupButton";
import { ShowMoreButton } from "./ShowMoreButton";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import type { PlanApprovable, PlanVersion } from "./usePlanActions";

export const TASKS_PAGE_COUNT = 50;

/** The tasks of one section: those on screen, and how many more there are. */
export interface TaskSection {
  readonly shown: ReadonlyArray<InitiativeTaskRow>;
  readonly total: number;
  readonly onShowMore: () => void;
}

export interface TaskActions {
  readonly onOpen: (id: InitiativeTaskId) => void;
  readonly onAnswer: (worker: { readonly id: ThreadId; readonly title: string }) => void;
  readonly onApprove: (version: PlanVersion) => void;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  /** Puts a task in the place of another, in the order the user saw: that of all open tasks. */
  readonly onMove: (
    id: InitiativeTaskId,
    overId: InitiativeTaskId,
    seenIds: ReadonlyArray<InitiativeTaskId>,
  ) => void;
}

const idOf = ({ task }: InitiativeTaskRow) => task.id;

export function InitiativeTaskList({
  threadRef,
  rows,
  open,
  openIds,
  finished,
  finishedExpanded,
  onToggleFinished,
  changing,
  canChange,
  returnedTo,
  titles,
  overlaps,
  approvable,
  ...actions
}: TaskActions & {
  readonly threadRef: ScopedThreadRef;
  readonly rows: ReadonlyMap<InitiativeTaskId, InitiativeTaskRow>;
  readonly open: TaskSection;
  /** All tasks of the open list in order, also those not on screen. */
  readonly openIds: ReadonlyArray<InitiativeTaskId>;
  readonly finished: TaskSection;
  readonly finishedExpanded: boolean;
  readonly onToggleFinished: () => void;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly canChange: boolean;
  /** The task whose page was just left, which gets the focus. */
  readonly returnedTo: InitiativeTaskId | null;
  readonly titles: ReadonlyMap<InitiativeTaskId, string>;
  readonly overlaps: ReadonlyMap<InitiativeTaskId, ReadonlyArray<InitiativeTaskId>>;
  readonly approvable: (task: InitiativeTaskRow["task"]) => PlanApprovable;
}) {
  const gt = useGT();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const current = { shownIds: open.shown.map(idOf), openIds };
  // The order at pick-up, so nothing moves away from under a task being dragged.
  const [draggedIn, setDraggedIn] = useState<typeof current | null>(null);
  const seen = draggedIn ?? current;
  // A task shown from further down can't be sorted: the one above it on screen is not the one above
  // it in the order.
  const sortableIds = seen.shownIds.filter((id, index) => seen.openIds[index] === id);
  const openRows = seen.shownIds.flatMap((id) => rows.get(id) ?? []);
  const finishedRows =
    draggedIn === null
      ? finished.shown
      : finished.shown.filter(({ task }) => !draggedIn.shownIds.includes(task.id));
  const workerName = useTaskWorkerNames(threadRef.environmentId, [...openRows, ...finishedRows]);
  const titleOf = (id: string | number) => rows.get(id as InitiativeTaskId)?.task.title ?? "";
  const row = (entry: InitiativeTaskRow) => ({
    threadRef,
    row: entry,
    workerName: workerName(entry),
    isReturnedTo: entry.task.id === returnedTo,
    isChanging: changing.includes(entry.task.id),
    canChange,
    openIds,
    titles,
    overlaps: overlaps.get(entry.task.id) ?? [],
    approval: canChange && canApproveUnproposed(entry) ? approvable(entry.task) : null,
    ...actions,
  });
  return (
    <>
      <DndContext
        sensors={sensors}
        accessibility={{
          screenReaderInstructions: {
            draggable: gt`To pick up a task, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
          },
          announcements: {
            onDragStart: ({ active }) => gt`Picked up ${{ item: titleOf(active.id) }}.`,
            onDragOver: ({ active, over }) =>
              over === null
                ? undefined
                : over.id === active.id
                  ? gt`${{ item: titleOf(active.id) }} is back in its place.`
                  : gt`${{ item: titleOf(active.id) }} is over ${{ target: titleOf(over.id) }}.`,
            onDragMove: () => undefined,
            onDragEnd: ({ active, over }) =>
              over === null || over.id === active.id
                ? gt`Put ${{ item: titleOf(active.id) }} back.`
                : gt`Dropped ${{ item: titleOf(active.id) }} at ${{ target: titleOf(over.id) }}.`,
            onDragCancel: ({ active }) => gt`Put ${{ item: titleOf(active.id) }} back.`,
          },
        }}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragStart={() => setDraggedIn(current)}
        onDragCancel={() => setDraggedIn(null)}
        onDragEnd={({ active, over }) => {
          setDraggedIn(null);
          if (over === null || changing.includes(active.id as InitiativeTaskId)) return;
          actions.onMove(active.id as InitiativeTaskId, over.id as InitiativeTaskId, seen.openIds);
        }}
      >
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
          <ul aria-label={gt`Open tasks`}>
            {openRows.map((entry) => (
              <SortableTaskRow
                key={entry.task.id}
                {...row(entry)}
                canMove={
                  canChange &&
                  sortableIds.includes(entry.task.id) &&
                  (draggedIn !== null || openIds.length > 1)
                }
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      <ShowMoreButton
        hidden={open.total - open.shown.length}
        page={TASKS_PAGE_COUNT}
        onShow={open.onShowMore}
      />
      {finished.total === 0 ? null : (
        <section>
          <h3>
            <CollapsibleSectionHeader
              variant="panel"
              expanded={finishedExpanded}
              onClick={onToggleFinished}
              accessory={<span className="font-normal tabular-nums">{finished.total}</span>}
            >
              <T context="tasks that are done or canceled">Finished</T>
            </CollapsibleSectionHeader>
          </h3>
          {finishedExpanded ? (
            <>
              <ul aria-label={gt`Finished tasks`}>
                {finishedRows.map((entry) => (
                  <TaskRow key={entry.task.id} {...row(entry)} />
                ))}
              </ul>
              <ShowMoreButton
                hidden={finished.total - finished.shown.length}
                page={TASKS_PAGE_COUNT}
                onShow={finished.onShowMore}
              />
            </>
          ) : null}
        </section>
      )}
    </>
  );
}

interface TaskRowProps extends TaskActions {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly workerName: string | null;
  readonly isReturnedTo: boolean;
  readonly isChanging: boolean;
  readonly canChange: boolean;
  readonly openIds: ReadonlyArray<InitiativeTaskId>;
  readonly titles: ReadonlyMap<InitiativeTaskId, string>;
  readonly overlaps: ReadonlyArray<InitiativeTaskId>;
  /** Null for a task that nobody has to approve. */
  readonly approval: PlanApprovable | null;
}

function SortableTaskRow({ canMove, ...props }: TaskRowProps & { readonly canMove: boolean }) {
  const gt = useGT();
  const { isChanging } = props;
  const { id, title } = props.row.task;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: { draggable: !canMove || isChanging, droppable: !canMove } });
  return (
    <TaskRow
      {...props}
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={isDragging ? "relative z-10 bg-background shadow-md" : undefined}
      handle={
        canMove ? (
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            disabled={isChanging}
            aria-label={gt`Reorder ${{ title }}`}
            className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing disabled:pointer-events-none disabled:opacity-50"
          >
            <GripVerticalIcon className="size-3.5" />
          </button>
        ) : null
      }
    />
  );
}

/** Shows the row left or created, also when it reaches the list after the page has closed. */
export function returnTo(title: HTMLButtonElement | null) {
  title?.closest("li")?.scrollIntoView({ block: "nearest" });
  const list = title?.closest("[data-tasks-view]");
  if (list && list === list.ownerDocument.activeElement) title?.focus({ preventScroll: true });
}

function TaskRow({
  threadRef,
  row,
  workerName,
  isReturnedTo,
  isChanging,
  canChange,
  openIds,
  titles,
  overlaps,
  approval,
  onOpen,
  onAnswer,
  onApprove,
  onDecide,
  onMove,
  handle,
  className,
  ...item
}: TaskRowProps &
  Pick<ComponentProps<"li">, "ref" | "style" | "className"> & { readonly handle?: ReactNode }) {
  const gt = useGT();
  const { task, stage } = row;
  const { id, title, worker } = task;
  const place = openIds.indexOf(id);
  return (
    <li
      {...item}
      data-task-row
      className={cn("rounded-md px-1 py-1 hover:bg-accent/50", className)}
    >
      <div className="flex min-h-6 min-w-0 items-center gap-1.5">
        {handle}
        <button
          type="button"
          ref={isReturnedTo ? returnTo : undefined}
          data-workspace-focus-default={isReturnedTo ? "" : undefined}
          className={cn(
            "min-w-0 flex-1 cursor-pointer truncate rounded-sm px-1 text-left text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            row.finished ? "text-muted-foreground" : "font-medium",
          )}
          dir={textDirection(title)}
          onClick={() => onOpen(id)}
        >
          {title}
        </button>
        <TaskStage stage={stage} />
        {row.canAnswer && worker !== null && workerName !== null ? (
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Answer: ${{ title: workerName }}`}
            onClick={() => onAnswer({ id: worker.threadId, title: workerName })}
          >
            <T context="verb, opens a question to answer it">Answer</T>
          </Button>
        ) : null}
        {canChange && row.failedSetup !== null && worker !== null ? (
          <RetrySetupButton
            workerRef={scopeThreadRef(threadRef.environmentId, worker.threadId)}
            runId={row.failedSetup.runId}
            title={title}
          />
        ) : null}
        {!canChange ? null : isChanging ? (
          <Spinner size="sm" />
        ) : (
          <InitiativeTaskMenu
            row={row}
            moves={{
              up: place > 0,
              down: place < openIds.length - 1,
              onMove: (to) => {
                const overId = openIds[to === "top" ? 0 : to === "up" ? place - 1 : place + 1];
                if (overId !== undefined) onMove(id, overId, openIds);
              },
            }}
            approve={approval === null ? undefined : { version: approval.version, onApprove }}
            onDecide={onDecide}
          />
        )}
      </div>
      {worker === null ? null : (
        <div className={cn("pr-1 pb-0.5", handle ? "pl-8.5" : "pl-1")}>
          <TaskWorker threadRef={threadRef} row={row} name={workerName} />
        </div>
      )}
      <div className={cn("pr-1 text-xs", handle ? "pl-8.5" : "pl-1")}>
        <SetupProblem failedSetup={row.failedSetup} />
        <PlanOverlap titles={titles} overlaps={overlaps} />
        {approval === null || approval.unsaved === null ? null : (
          <UnsavedLine place={approval.unsaved} />
        )}
      </div>
    </li>
  );
}
