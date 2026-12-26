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
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { GripVerticalIcon, MoreHorizontalIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { TaskStage, TaskWorker, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { ShowMoreButton } from "./ShowMoreButton";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";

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
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
  /** Puts a task in the place of another, as seen in `shownIds`. */
  readonly onMove: (
    id: InitiativeTaskId,
    overId: InitiativeTaskId,
    shownIds: ReadonlyArray<InitiativeTaskId>,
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
  ...actions
}: TaskActions & {
  readonly threadRef: ScopedThreadRef;
  readonly rows: ReadonlyMap<InitiativeTaskId, InitiativeTaskRow>;
  readonly open: TaskSection;
  /** All open tasks in order, also those not on screen. */
  readonly openIds: ReadonlyArray<InitiativeTaskId>;
  readonly finished: TaskSection;
  readonly finishedExpanded: boolean;
  readonly onToggleFinished: () => void;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  readonly canChange: boolean;
  /** The task whose page was just left, which gets the focus. */
  readonly returnedTo: InitiativeTaskId | null;
}) {
  const gt = useGT();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // The order at pick-up, so nothing moves away from under a task being dragged.
  const [draggedIn, setDraggedIn] = useState<ReadonlyArray<InitiativeTaskId> | null>(null);
  const openRows = draggedIn === null ? open.shown : draggedIn.flatMap((id) => rows.get(id) ?? []);
  const finishedRows =
    draggedIn === null
      ? finished.shown
      : finished.shown.filter(({ task }) => !draggedIn.includes(task.id));
  const shownIds = openRows.map(idOf);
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
        onDragStart={() => setDraggedIn(shownIds)}
        onDragCancel={() => setDraggedIn(null)}
        onDragEnd={({ active, over }) => {
          setDraggedIn(null);
          if (over === null) return;
          actions.onMove(active.id as InitiativeTaskId, over.id as InitiativeTaskId, shownIds);
        }}
      >
        <SortableContext items={shownIds} strategy={verticalListSortingStrategy}>
          <ul aria-label={gt`Open tasks`}>
            {openRows.map((entry) => (
              <SortableTaskRow
                key={entry.task.id}
                {...row(entry)}
                canMove={canChange && (draggedIn !== null || openIds.length > 1)}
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
}

function SortableTaskRow({ canMove, ...props }: TaskRowProps & { readonly canMove: boolean }) {
  const gt = useGT();
  const { id, title } = props.row.task;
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
            aria-label={gt`Reorder ${{ title }}`}
            className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
          >
            <GripVerticalIcon className="size-3.5" />
          </button>
        ) : null
      }
    />
  );
}

/** Shows the row left or created, also when it reaches the list after the page has closed. */
function returnTo(title: HTMLButtonElement | null) {
  title?.closest("[data-task-row]")?.scrollIntoView({ block: "nearest" });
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
  onOpen,
  onAnswer,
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
        {!canChange ? null : isChanging ? (
          <Spinner size="sm" />
        ) : (
          <TaskMenu row={row} openIds={openIds} onDecide={onDecide} onMove={onMove} />
        )}
      </div>
      {worker === null ? null : (
        <div className={cn("pr-1 pb-0.5", handle ? "pl-8.5" : "pl-1")}>
          <TaskWorker threadRef={threadRef} row={row} name={workerName} />
        </div>
      )}
    </li>
  );
}

function TaskMenu({
  row: { task, finished },
  openIds,
  onDecide,
  onMove,
}: Pick<TaskRowProps, "row" | "openIds" | "onDecide" | "onMove">) {
  const gt = useGT();
  const { id, title, resolution, worker } = task;
  const place = openIds.indexOf(id);
  const moveTo = (over: number) => {
    const overId = openIds[over];
    if (overId !== undefined) onMove(id, overId, openIds);
  };
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Actions for ${{ title }}`} />}
      >
        <MoreHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {!finished ? (
          <>
            <MenuItem disabled={place <= 0} onClick={() => moveTo(0)}>
              <T>Move to top</T>
            </MenuItem>
            <MenuItem disabled={place <= 0} onClick={() => moveTo(place - 1)}>
              <T>Move up</T>
            </MenuItem>
            <MenuItem disabled={place === openIds.length - 1} onClick={() => moveTo(place + 1)}>
              <T>Move down</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={() => onDecide(id, { resolution: "done" })}>
              <T>Mark done</T>
            </MenuItem>
            <MenuItem onClick={() => onDecide(id, { resolution: "canceled" })}>
              <T>Cancel task</T>
            </MenuItem>
          </>
        ) : resolution !== null || worker === null ? (
          <MenuItem onClick={() => onDecide(id, { resolution: null })}>
            <T>Reopen</T>
          </MenuItem>
        ) : (
          <MenuItem onClick={() => onDecide(id, { worker: null })}>
            <T>Unlink worker</T>
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}
