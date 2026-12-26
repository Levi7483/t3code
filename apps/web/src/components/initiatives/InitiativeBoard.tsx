import { useAtomValue } from "@effect/atom-react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  INITIATIVE_BOARD_COLUMNS,
  initiativeBoard,
  type InitiativeBoardColumn,
  initiativeBoardDrop,
  isNotHeld,
} from "@t3tools/client-runtime/initiative-board";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import { mayContainStandaloneIssueLink } from "@t3tools/client-runtime/issue-links";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { GripVerticalIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { initiativeNeedsYouAtom } from "~/state/initiativeBoard";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { threadFamilies } from "~/state/threads";
import { textDirection } from "~/textDirection";
import { Button, InlineButton } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { BoardCardActions } from "./BoardCard";
import { TaskColumn } from "./BoardColumn";
import { columnDropId, columnOfDropId, createBoardDrag } from "./boardDrag";
import { BoardSummary, useBoardSummary } from "./BoardSummary";
import { BoardTask } from "./BoardTask";
import { useBoardIssueTrackers } from "./boardIssueLinks";
import { useSavedNewTask } from "./initiativeTaskDrafts";
import { STAGE_LABELS } from "./InitiativeTaskInfo";
import { NeedsYouColumn } from "./NeedsYouColumn";
import { openInitiativeChat } from "./openInitiative";
import { PanelMessage, RetryLine } from "./PanelMessage";
import type { BoardTasks } from "./useBoardTasks";
import { useDisconnected } from "./useDisconnected";
import { useInitiativeTaskChanges } from "./useInitiativeTaskChanges";
import { useMovesBy } from "./useMovesBy";

const useNeedsYou = (threadRef: ScopedThreadRef) =>
  useAtomValue(initiativeNeedsYouAtom(threadKey(threadRef)));

const idOf = ({ task }: InitiativeTaskRow) => task.id;

interface Drag {
  readonly id: InitiativeTaskId;
  /** To do at pick-up, so nothing moves away from under the dragged card. */
  readonly held: ReadonlyArray<InitiativeTaskId>;
  /** The keyboard moves a card inside To do only. */
  readonly byPointer: boolean;
}

export function InitiativeBoard({
  threadRef,
  initiative,
  initiativeQuery,
  rows,
  query,
  canChange,
  tasks,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  /** Where `initiative` comes from. */
  readonly initiativeQuery: EnvironmentQueryView<unknown>;
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  readonly query: EnvironmentQueryView<unknown>;
  readonly canChange: boolean;
  readonly tasks: BoardTasks;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const familyAtom = threadFamilies.familyAtom(environmentId, threadId);
  const familyRead = threadFamilyRead(useAtomValue(familyAtom));
  const familyError = useEnvironmentQuery(familyAtom).error;
  const workersError = familyRead === "failed" ? familyError : null;
  const needsYou = useNeedsYou(threadRef);
  const portalContainer = usePortalContainer();
  const changes = useInitiativeTaskChanges(
    threadRef,
    rows.map(({ task }) => task),
  );
  const [drag, setDrag] = useState<Drag | null>(null);
  const [{ moveByOne, findTarget, start }] = useState(createBoardDrag);
  const needsYouCount = needsYou?.entries.filter(isNotHeld(drag?.held)).length ?? 0;
  const [doneHint, setDoneHint] = useState(false);
  const [ownMoves, setOwnMoves] = useState(0);
  const [firstColumn, setFirstColumn] = useState<InitiativeBoardColumn | null>(null);

  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const ordered = changes.tasks.flatMap(({ id }) => byId.get(id) ?? []);
  const { columns, canceled, unknown, checking } = initiativeBoard(ordered, drag?.held);

  const summary = useBoardSummary(threadRef, ordered, { canChange });
  const columnsRef = useRef<HTMLDivElement>(null);
  const summaryMoves = useMovesBy(summary.layout, columnsRef);

  const bestColumn = needsYouCount > 0 ? "needs-you" : "todo";
  // Fixed from then on, so that answering the last question does not switch the column.
  if (firstColumn === null && familyRead !== "pending") setFirstColumn(bestColumn);
  const selected = tasks.picked ?? firstColumn ?? bestColumn;

  const move = (
    id: InitiativeTaskId,
    findOver: (todoIds: ReadonlyArray<InitiativeTaskId>) => InitiativeTaskId | undefined,
    onScreen?: ReadonlyArray<InitiativeTaskId>,
  ) => {
    const todoIds = initiativeBoard(ordered).columns.todo.map(idOf);
    const overId = findOver(todoIds);
    if (overId === undefined) return;
    const drop = initiativeBoardDrop({
      order: ordered.map(idOf),
      todoIds,
      shownIds: onScreen ?? todoIds,
      id,
      overId,
    });
    if (drop === null) return;
    setOwnMoves(ownMoves + 1);
    changes.move(id, drop.after);
  };
  const moveInMenu = useStableCallback<Parameters<BoardCardActions["onMove"]>, void>((id, to) =>
    move(id, (todoIds) => {
      const place = todoIds.indexOf(id);
      return todoIds[to === "top" ? 0 : to === "up" ? place - 1 : place + 1];
    }),
  );
  const decide = useStableCallback(changes.decide);
  const openTask = useStableCallback((id: InitiativeTaskId) => tasks.show({ task: id }, selected));
  const isOpen = tasks.open !== null;
  useBoardIssueTrackers(
    environmentId,
    rows.some(({ task: { issue } }) => issue !== null && mayContainStandaloneIssueLink(issue.url)),
  );
  useSavedNewTask(threadRef, (id) => byId.has(id));

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: moveByOne }),
  );
  const nameOf = (id: string | number) => {
    const column = columnOfDropId(id);
    return column === undefined
      ? (byId.get(id as InitiativeTaskId)?.task.title ?? "")
      : m(STAGE_LABELS[column]);
  };
  const draggedTitle = drag === null ? null : nameOf(drag.id);

  const isEmpty = rows.length === 0;
  const shownColumns = INITIATIVE_BOARD_COLUMNS.filter(
    (column) => !isEmpty || (column === "needs-you" && needsYouCount > 0),
  );
  const aboveTask = JSON.stringify([
    initiative.status,
    initiativeQuery.error,
    query.error,
    workersError,
    checking > 0,
    unknown.length,
    familyRead !== "pending" && (needsYou?.workersWithoutTask ?? 0) > 0,
    summaryMoves,
  ]);
  // The open task takes some or all of the columns' width.
  const layoutAbove = `${isOpen}:${aboveTask}`;
  const takesDrops = drag?.byPointer === true;
  const countOf = (column: InitiativeBoardColumn) =>
    column === "needs-you" ? needsYouCount : columns[column].length;
  return (
    <div
      className="@container flex min-h-0 flex-1 flex-col gap-3 p-3"
      onPointerDownCapture={() => setDoneHint(false)}
      onKeyDownCapture={() => setDoneHint(false)}
    >
      <BoardSummary
        summary={summary}
        rows={ordered}
        onOpen={openTask}
        onLostFocus={tasks.focusBoard}
      />
      <BoardStrip
        threadRef={threadRef}
        status={initiative.status}
        queries={[initiativeQuery, query, summary.query]}
        familyRead={familyRead}
        workersError={workersError}
        checking={checking}
        unknown={unknown}
        workersWithoutTask={needsYou?.workersWithoutTask ?? 0}
      />
      {isEmpty ? null : (
        <div className={isOpen ? "hidden" : "@min-[40rem]:hidden"}>
          <Select<InitiativeBoardColumn>
            value={selected}
            onValueChange={(column) => {
              if (column !== null) tasks.pick(column);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt({ context: "part of a board" })`Column`}>
              <SelectValue>
                {m(STAGE_LABELS[selected])} ({countOf(selected)})
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {INITIATIVE_BOARD_COLUMNS.map((column) => (
                <SelectItem key={column} value={column}>
                  {m(STAGE_LABELS[column])} ({countOf(column)})
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
      <div ref={columnsRef} className="flex min-h-0 flex-1 gap-3">
        <DndContext
          sensors={sensors}
          accessibility={{
            screenReaderInstructions: {
              draggable: gt`To pick up a task, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
            },
            announcements: {
              onDragStart: ({ active }) => gt`Picked up ${{ item: nameOf(active.id) }}.`,
              onDragOver: ({ active, over }) =>
                over === null
                  ? undefined
                  : over.id === active.id
                    ? gt`${{ item: nameOf(active.id) }} is back in its place.`
                    : gt`${{ item: nameOf(active.id) }} is over ${{ target: nameOf(over.id) }}.`,
              onDragMove: () => undefined,
              onDragEnd: ({ active, over }) =>
                over === null || over.id === active.id || columnOfDropId(over.id) !== undefined
                  ? gt`Put ${{ item: nameOf(active.id) }} back.`
                  : gt`Dropped ${{ item: nameOf(active.id) }} at ${{ target: nameOf(over.id) }}.`,
              onDragCancel: ({ active }) => gt`Put ${{ item: nameOf(active.id) }} back.`,
            },
          }}
          collisionDetection={findTarget}
          onDragStart={({ active, activatorEvent }) => {
            setDoneHint(false);
            start();
            setDrag({
              id: active.id as InitiativeTaskId,
              held: columns.todo.map(idOf),
              byPointer: activatorEvent.type !== "keydown",
            });
          }}
          onDragOver={({ over }) => setDoneHint(over?.id === columnDropId("done"))}
          onDragCancel={() => {
            setDrag(null);
            setDoneHint(false);
          }}
          onDragEnd={({ active, over }) => {
            setDrag(null);
            if (over === null || columnOfDropId(over.id) !== undefined) return;
            move(
              active.id as InitiativeTaskId,
              () => over.id as InitiativeTaskId,
              // Not what To do shows now, which has tasks that came during the drag at its end.
              drag?.held,
            );
          }}
        >
          <div
            className={cn(
              "min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto @min-[56rem]:flex",
              isOpen ? "hidden" : "flex",
            )}
          >
            {shownColumns.map((column) =>
              column === "needs-you" ? (
                <NeedsYouColumn
                  key={`${column}:${canChange}`}
                  threadRef={threadRef}
                  familyRead={familyRead}
                  held={drag?.held}
                  canChange={canChange}
                  changing={changes.changing}
                  selected={isEmpty || selected === column}
                  takesDrops={takesDrops}
                  layoutAbove={layoutAbove}
                  returnedTo={tasks.returnedTo}
                  onOpen={openTask}
                  onDecide={decide}
                />
              ) : (
                <TaskColumn
                  key={column}
                  threadRef={threadRef}
                  column={column}
                  rows={columns[column]}
                  canceled={column === "done" ? canceled : NO_ROWS}
                  canChange={canChange}
                  changing={changes.changing}
                  selected={selected === column}
                  takesDrops={takesDrops}
                  isDragging={drag !== null}
                  hint={
                    column === "done" && doneHint ? (
                      <p
                        role="status"
                        className="absolute inset-x-2 top-9 z-10 rounded-md border bg-popover p-2 text-xs shadow-md"
                      >
                        <T>Use Mark done in the card's menu.</T>
                      </p>
                    ) : null
                  }
                  layoutAbove={layoutAbove}
                  returnedTo={tasks.returnedTo}
                  ownMoves={ownMoves}
                  onOpen={openTask}
                  onDecide={decide}
                  onMove={moveInMenu}
                />
              ),
            )}
            {isEmpty ? (
              <PanelMessage>
                <p>
                  <T>No tasks yet</T>
                </p>
                {canChange ? <NewTaskButton onClick={() => tasks.show({ new: true })} /> : null}
              </PanelMessage>
            ) : null}
          </div>
          {/* Columns cut off what scrolls out of them, so the dragged card is drawn outside. */}
          {createPortal(
            <DragOverlay dropAnimation={null} zIndex={100}>
              {draggedTitle === null ? null : (
                <div className="flex items-start gap-1 rounded-md border bg-popover px-2 py-1.5 text-sm font-medium shadow-md">
                  <GripVerticalIcon
                    aria-hidden
                    className="mt-1 size-3.5 shrink-0 text-icon-muted"
                  />
                  <span className="min-w-0 wrap-anywhere" dir={textDirection(draggedTitle)}>
                    {draggedTitle}
                  </span>
                </div>
              )}
            </DragOverlay>,
            portalContainer ?? document.body,
          )}
        </DndContext>
        <BoardTask
          threadRef={threadRef}
          tasks={tasks}
          row={tasks.open?.kind === "task" ? byId.get(tasks.open.id) : undefined}
          canChange={canChange}
          changing={changes.changing}
          layoutAbove={aboveTask}
          onDecide={decide}
        />
      </div>
    </div>
  );
}

export function NewTaskButton({
  isInHeader = false,
  onClick,
}: {
  /** Shows only its icon in a narrow window. */
  readonly isInHeader?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button size="sm" variant="outline" data-new-task onClick={onClick}>
      <PlusIcon />
      <span className={isInHeader ? "max-sm:sr-only" : undefined}>
        <T>New task</T>
      </span>
    </Button>
  );
}

const NO_ROWS: ReadonlyArray<InitiativeTaskRow> = [];

/** What the columns can't say: the state of the initiative, and what is missing from them. */
function BoardStrip({
  threadRef,
  status,
  queries,
  familyRead,
  workersError,
  checking,
  unknown,
  workersWithoutTask,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: Initiative["status"];
  /** What the board is drawn from. */
  readonly queries: ReadonlyArray<EnvironmentQueryView<unknown>>;
  readonly familyRead: ReturnType<typeof threadFamilyRead>;
  /** Why the workers could not be loaded. */
  readonly workersError: string | null;
  readonly checking: number;
  readonly unknown: ReadonlyArray<InitiativeTaskRow>;
  readonly workersWithoutTask: number;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  const disconnected = useDisconnected(environmentId);
  const failed = queries.filter(({ error }) => error !== null);
  const readWorkers = () => threadFamilies.refresh(appAtomRegistry, environmentId, threadId);
  const tryAgain = <T>Try again</T>;
  const statusUnknown = <T>Status unknown</T>;
  // Wrong while some may still turn up.
  const unlinked = familyRead === "pending" ? 0 : workersWithoutTask;
  const unlinkedText = gt`${plural(
    { count: unlinked },
    {
      one: part`${{ count: unlinked }} worker without a task`,
      other: part`${{ count: unlinked }} workers without a task`,
    },
  )}`;
  const lines = [
    status === "archived" ? (
      <p key="status" className="text-sm text-muted-foreground">
        <T>This initiative is archived. Unarchive it to continue.</T>
      </p>
    ) : status === "paused" ? (
      <p key="status" className="text-sm text-muted-foreground">
        <T>This initiative is paused.</T>
      </p>
    ) : null,
    ...[...new Set(failed.map(({ error }) => error))].map((error) => {
      const alike = failed.filter((query) => query.error === error);
      return (
        <RetryLine
          key={`list:${error}`}
          isPending={alike.some(({ isPending }) => isPending)}
          onRetry={() => {
            for (const { refresh } of alike) refresh();
          }}
          label={tryAgain}
        >
          {error}
        </RetryLine>
      );
    }),
    familyRead === "failed" ? (
      <RetryLine key="workers" onRetry={readWorkers} label={tryAgain}>
        <T>Could not load the workers.</T> {workersError}
      </RetryLine>
    ) : null,
    checking === 0 ? null : disconnected !== null ? (
      <p key="checking" role="status" className="text-sm text-warning-foreground">
        <T>This environment isn't connected.</T> {disconnected.reason}
      </p>
    ) : (
      <p key="checking" role="status" className="text-sm text-muted-foreground">
        {gt`${plural(
          { count: checking },
          {
            one: part`Checking ${{ count: checking }} task…`,
            other: part`Checking ${{ count: checking }} tasks…`,
          },
        )}`}
      </p>
    ),
    unknown.length === 0 ? null : (
      <div key="unknown" className="text-sm">
        {/* The line above has the same button. */}
        {familyRead === "failed" ? (
          <p className="text-warning-foreground">{statusUnknown}</p>
        ) : (
          <RetryLine isPending={familyRead === "pending"} onRetry={readWorkers} label={tryAgain}>
            {statusUnknown}
          </RetryLine>
        )}
        <ul className="max-h-24 overflow-y-auto text-muted-foreground">
          {unknown.map(({ task: { id, title } }) => (
            <li key={id} className="truncate" dir={textDirection(title)}>
              {title}
            </li>
          ))}
        </ul>
      </div>
    ),
    unlinked === 0 ? null : (
      <div key="unlinked" className="text-sm">
        {/* The chat of an archived initiative can't be opened. */}
        {status === "archived" ? (
          <p className="text-muted-foreground">{unlinkedText}</p>
        ) : (
          <InlineButton tone="muted" onClick={() => openInitiativeChat(navigate, threadRef)}>
            {unlinkedText}
          </InlineButton>
        )}
      </div>
    ),
  ].filter((line) => line !== null);
  return lines.length === 0 ? null : <div className="flex flex-col gap-2">{lines}</div>;
}
