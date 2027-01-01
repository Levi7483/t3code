import { useAtomValue } from "@effect/atom-react";
import {
  type Collision,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  type UniqueIdentifier,
  useDndContext,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  hasWorker,
  type HeldTasks,
  initiativeBoard,
  initiativeBoardApproval,
  type InitiativeBoardColumn,
  initiativeBoardColumns,
  initiativeBoardDrop,
  initiativeBoardPlace,
  isNotHeld,
} from "@t3tools/client-runtime/initiative-board";
import type { InitiativeReview } from "@t3tools/client-runtime/initiative-overview";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  awaitsApproval,
  canStartOn,
  waitOnceApproved,
} from "@t3tools/client-runtime/initiative-plan";
import type {
  InitiativeQueueDrop,
  InitiativeTaskRow,
} from "@t3tools/client-runtime/initiative-task-list";
import { mayContainStandaloneIssueLink } from "@t3tools/client-runtime/issue-links";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type {
  InitiativeQueue,
  InitiativeTask,
  InitiativeTaskId,
} from "@t3tools/contracts/initiativeTask";
import { taskHolds } from "@t3tools/shared/initiativeHolds";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { GripVerticalIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProject } from "~/state/entities";
import type { FoundExplanation } from "~/state/questionExplanations";
import { initiativeNeedsYouAtom } from "~/state/initiativeBoard";
import { useInitiativeRunStatus } from "~/state/initiativeRuns";
import {
  initiativeQueueAtom,
  useIdleCapacity,
  useInitiativeHolds,
  useInitiativePlanSupported,
} from "~/state/initiativeTasks";
import { useManagedPolicy } from "~/state/managedPolicy";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { threadFamilies } from "~/state/threads";
import { textDirection } from "~/textDirection";
import { Button, InlineButton } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { BoardCardActions } from "./BoardCard";
import { BelowCards, TaskColumn } from "./BoardColumn";
import {
  columnDropId,
  columnOfDropId,
  createBoardDrag,
  queueGapOf,
  type SortedColumn,
  useQueueGap,
} from "./boardDrag";
import { BoardSummary, useBoardSummary } from "./BoardSummary";
import { BoardTask } from "./BoardTask";
import { useBoardIssueTrackers } from "./boardIssueLinks";
import { type UnsavedPlace, useSavedNewTask } from "./initiativeTaskDrafts";
import { STAGE_LABELS } from "./InitiativeTaskInfo";
import { NeedsYouColumn } from "./NeedsYouColumn";
import { openInitiativeChat } from "./openInitiative";
import { PanelMessage, RetryLine } from "./PanelMessage";
import { UnsavedLine } from "./PlanTaskInfo";
import { QueueStopped } from "./QueueStopped";
import { IdleWorkers, TaskHoldInfo } from "./TaskHold";
import type { BoardTasks } from "./useBoardTasks";
import { useDisconnected } from "./useDisconnected";
import { useInitiativeTaskChanges } from "./useInitiativeTaskChanges";
import { useMovesBy } from "./useMovesBy";
import {
  NOT_SENT,
  type PlanVersion,
  showNotSent,
  useForgetDecided,
  usePlanActions,
  useWorkerLimit,
} from "./usePlanActions";

const useNeedsYou = (threadRef: ScopedThreadRef) =>
  useAtomValue(initiativeNeedsYouAtom(threadKey(threadRef)));

const idOf = ({ task }: InitiativeTaskRow) => task.id;

interface Drag {
  readonly id: InitiativeTaskId;
  readonly title: string;
  /** Where the card was when it was pressed, which is what a drop goes by. */
  readonly home: SortedColumn;
  /** Whether a drop on Queued approves it. Not for one that is approved already. */
  readonly approves: boolean;
  /** The columns with an order of their own at pick-up, so nothing moves away from under the dragged card. */
  readonly held: HeldTasks;
  /** What a drop on Queued approves: the version that was drawn when the card was pressed. */
  readonly version: PlanVersion | null;
  readonly unsaved: UnsavedPlace | null;
  /** The keyboard moves a card inside its own column only. */
  readonly byPointer: boolean;
}

/** What letting the dragged card go does. */
type Drop =
  | { readonly kind: "nothing" | "already-approved" | "reordered" | "withdraw" }
  | { readonly kind: "move"; readonly after: InitiativeTaskId | null }
  | {
      readonly kind: "approve";
      readonly after: InitiativeTaskId | null | undefined;
      readonly drop: InitiativeQueueDrop;
    };

export function InitiativeBoard({
  threadRef,
  initiative,
  initiativeQuery,
  rows,
  query,
  canChange,
  tasks,
  explanation,
  onHold,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  /** Where `initiative` comes from. */
  readonly initiativeQuery: EnvironmentQueryView<unknown>;
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  readonly query: EnvironmentQueryView<unknown>;
  readonly canChange: boolean;
  readonly tasks: BoardTasks;
  /** The one open beside the board. */
  readonly explanation: FoundExplanation | null;
  /** Says what the drag under way keeps where it was, and that nothing is once it ends. */
  readonly onHold: (held: HeldTasks | undefined) => void;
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
  const changes = useInitiativeTaskChanges(threadRef, rows);
  const hasPlan = useInitiativePlanSupported(environmentId);
  const queue = useAtomValue(initiativeQueueAtom(threadKey(threadRef)));
  const plan = usePlanActions(threadRef);
  useForgetDecided(threadRef);
  const runStatus = useInitiativeRunStatus(threadRef);
  const workerLimit = useWorkerLimit(threadRef, queue?.limit ?? 0);
  const repository = useProject({
    environmentId,
    projectId: initiative.projectId,
  })?.repositoryIdentity;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const minute = useNowMinute();
  const managedPolicy = useManagedPolicy(environmentId);
  const disconnected = useDisconnected(environmentId);
  const [drag, setDrag] = useState<Drag | null>(null);
  const held = drag?.held;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dnd-kit reports no end of a drag when the board goes during it
  useEffect(() => () => onHold(undefined), [onHold]);
  const pressed = useRef<Pick<Drag, "id" | "home" | "approves" | "version" | "unsaved"> | null>(
    null,
  );
  const [{ moveByOne, findTarget, start }] = useState(createBoardDrag);
  const needsYouCount = needsYou?.entries.filter(isNotHeld(held)).length ?? 0;
  const [doneHint, setDoneHint] = useState(false);
  const [ownMoves, setOwnMoves] = useState(0);
  const [firstColumn, setFirstColumn] = useState<InitiativeBoardColumn | null>(null);

  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const ordered = changes.rows;
  const orderedTasks = ordered.map(({ task }) => task);
  // Once its stage has moved on, a task is where that says.
  const approving = changes.approving.filter((id) => {
    const stage = byId.get(id)?.stage;
    return stage === "todo" || stage === "queued" || stage === "blocked";
  });
  const { columns, canceled, idle, unknown, checking } = initiativeBoard(ordered, {
    held,
    approving,
  });
  // Neither comes nor goes during a drag, which would move the columns under the card.
  const hasBlocked = (held?.blocked ?? columns.blocked).length > 0;
  const boardColumns = initiativeBoardColumns(hasPlan, hasBlocked);

  const summary = useBoardSummary(threadRef, ordered, { canChange });
  const columnsRef = useRef<HTMLDivElement>(null);
  const summaryMoves = useMovesBy(summary.layout, columnsRef);

  const bestColumn = needsYouCount > 0 ? "needs-you" : "todo";
  // Fixed from then on, so that answering the last question does not switch the column.
  if (firstColumn === null && familyRead !== "pending") setFirstColumn(bestColumn);
  const selected =
    [tasks.picked, firstColumn].find(
      (column) => column !== null && boardColumns.includes(column),
    ) ?? bestColumn;

  const order = ordered.map(idOf);
  /** The columns as they are now, whatever the drag holds. */
  const now = drag === null ? columns : initiativeBoard(ordered, { approving }).columns;
  const idsNow = {
    todo: now.todo.map(idOf),
    queued: now.queued.map(idOf),
    blocked: now.blocked.map(idOf),
  };
  const move = (id: InitiativeTaskId, after: InitiativeTaskId | null) => {
    setOwnMoves(ownMoves + 1);
    changes.move(id, after);
  };
  const moveInMenu = useStableCallback<Parameters<BoardCardActions["onMove"]>, void>((id, to) => {
    const columnIds =
      [idsNow.queued, idsNow.blocked].find((ids) => ids.includes(id)) ?? idsNow.todo;
    const place = columnIds.indexOf(id);
    const overId = columnIds[to === "top" ? 0 : to === "up" ? place - 1 : place + 1];
    if (overId === undefined) return;
    const drop = initiativeBoardDrop({ order, columnIds, shownIds: columnIds, id, overId });
    if (drop !== null) move(id, drop.after);
  });
  /** Not the dragged card itself, when it came to Queued between the press and the pick-up. */
  const heldIds = drag === null ? [] : drag.held.queued.filter((id) => id !== drag.id);
  const dropAt = (
    over: { readonly id: UniqueIdentifier } | null,
    collisions: ReadonlyArray<Collision> | null,
  ): Drop => {
    if (drag === null || over === null || plan.busy.includes(drag.id)) return { kind: "nothing" };
    const { id, home, approves, version } = drag;
    const task = byId.get(id)?.task;
    const isHome = idsNow[home].includes(id);
    const column = columnOfDropId(over.id);
    if (column === undefined) {
      if (!isHome || task?.plan?.starting === true) return { kind: "nothing" };
      const place = initiativeBoardDrop({
        order,
        columnIds: idsNow[home],
        // Not what the column shows now, which has tasks that came during the drag at its end.
        shownIds: drag.held[home],
        id,
        overId: over.id as InitiativeTaskId,
      });
      return place === null ? { kind: "nothing" } : { kind: "move", ...place };
    }
    if (column === "todo" && home !== "todo") {
      // The server says why it can't, except that it would end the approval of a task that changed
      // while the user held it.
      const isWithdrawal =
        task === undefined ||
        hasWorker(task) ||
        idsNow.queued.includes(id) ||
        (idsNow.blocked.includes(id) && (task.plan?.queued === true || approves));
      return { kind: isWithdrawal ? "withdraw" : "nothing" };
    }
    if (!approves) return { kind: "nothing" };
    const gap = queueGapOf(collisions);
    if (gap === null) return { kind: "nothing" };
    if (version === null) {
      return { kind: task?.plan?.queued === true ? "already-approved" : "nothing" };
    }
    const drop = { fingerprint: version.fingerprint, heldIds, gap };
    const now = initiativeBoardApproval({ rows: ordered, approving, id, ...drop });
    return now.kind === "send" ? { kind: "approve", after: now.after, drop } : now;
  };
  const endDrag = () => {
    setDrag(null);
    onHold(undefined);
  };
  // Before the drag starts, and never read again: a newer version is not the one on screen.
  const press = (id: InitiativeTaskId) => {
    const task = byId.get(id)?.task;
    const drawn = hasPlan && task !== undefined ? plan.approvable(task) : null;
    const home =
      (["queued", "blocked"] as const).find((column) =>
        columns[column].some((row) => row.task.id === id),
      ) ?? "todo";
    pressed.current = {
      id,
      home,
      approves: home === "todo" || (home === "blocked" && task?.plan?.approval === "changed"),
      version: drawn?.version ?? null,
      unsaved: drawn?.unsaved ?? null,
    };
    return pressed.current;
  };
  /** Whether the last drop did something. Set before dnd-kit announces the drop. */
  const landed = useRef(false);
  const draggedRow = drag === null ? undefined : byId.get(drag.id);
  const isApprovable =
    draggedRow?.stage === "todo" ||
    (draggedRow?.stage === "blocked" && awaitsApproval(draggedRow.task));
  const canLand =
    drag !== null &&
    drag.approves &&
    drag.version !== null &&
    canChange &&
    draggedRow !== undefined &&
    isApprovable &&
    draggedRow.task.plan?.starting === false &&
    initiativeBoardPlace({ order, columnIds: idsNow.queued, heldIds, id: drag.id, gap: 0 }) !==
      null;
  /** What Queued says about the dragged card while it is over this gap. */
  const describeGap = (gap: number): ReactNode => {
    if (drag === null || !canChange) return null;
    if (drag.unsaved !== null) return <UnsavedLine place={drag.unsaved} />;
    const task = draggedRow?.task;
    if (drag.version === null || queue === null || task?.plan === undefined) return null;
    if (draggedRow === undefined || !isApprovable || task.plan.starting) return null;
    if (!canLand) return m(NOT_SENT.reordered);
    const place = initiativeBoardPlace({
      order,
      columnIds: idsNow.queued,
      heldIds,
      id: drag.id,
      gap,
    });
    const others = order.filter((id) => id !== drag.id);
    const after = place?.after;
    const above = new Set(
      others.slice(
        0,
        after === undefined
          ? order.indexOf(drag.id)
          : after === null
            ? 0
            : others.indexOf(after) + 1,
      ),
    );
    const wait = waitOnceApproved({
      row: draggedRow,
      rows: ordered,
      above: [...now.queued, ...now.blocked].flatMap(({ task }) =>
        above.has(task.id) ? [task] : [],
      ),
      queue: { ...queue, limit: workerLimit.limit },
      paused: initiative.status === "paused",
      isSavingLimit: workerLimit.isSaving,
      othersUnanswered: plan.approving.some((id) => id !== drag.id),
      isUpToDate: disconnected === null && query.error === null && initiativeQuery.error === null,
      workersRead: familyRead === "settled",
      mayShareFolder: repository == null,
      runState: runStatus?.run?.state ?? null,
      // Whether a worker fits under an administrator's limit is for the server to say.
      canStartOnModel:
        managedPolicy?.limits?.maxRuntimeMode === undefined &&
        canStartOn({
          selection: task.plan.modelSelection,
          providers,
          settings,
          projectId: initiative.projectId,
          now: toServerClock(environmentId, Date.parse(`${minute}Z`)),
        }),
    });
    if (wait === "now") return <T>Starts now</T>;
    if (wait === "unsure") return <T>Starts as soon as it can</T>;
    const { problem: _, ...planned } = task.plan;
    const approved: InitiativeTask = {
      ...task,
      plan: {
        ...planned,
        approval: "approved",
        queued: true,
        waiting: wait,
        ...(wait.kind === "tasks" ? { openWaits: wait.taskIds } : {}),
      },
    };
    const hold = taskHolds({
      tasks: orderedTasks.map((other) => (other.id === approved.id ? approved : other)),
      queue: { ...queue, limit: workerLimit.limit },
    }).get(approved.id);
    return hold === undefined ? null : (
      <TaskHoldInfo
        threadRef={threadRef}
        task={approved}
        hold={hold}
        titles={titles}
        onOpen={undefined}
      />
    );
  };
  const approve = useStableCallback(
    (versions: ReadonlyArray<PlanVersion>) => void plan.approve(versions),
  );
  const withdraw = useStableCallback((id: InitiativeTaskId) => void plan.withdraw(id));
  const takeOffHold = useStableCallback((id: InitiativeTaskId) => void plan.takeOffHold(id));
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
      ? (byId.get(id as InitiativeTaskId)?.task.title ?? (id === drag?.id ? drag.title : ""))
      : m(STAGE_LABELS[column]);
  };
  const draggedTitle = drag === null ? null : nameOf(drag.id);

  const isEmpty = rows.length === 0;
  const shownColumns = boardColumns.filter(
    (column) => !isEmpty || (column === "needs-you" && needsYouCount > 0),
  );
  const idleCapacity = useIdleCapacity(threadKey(threadRef));
  const idleWorkers = initiative.status === "active" ? idleCapacity : null;
  const titles = new Map(orderedTasks.map(({ id, title }) => [id, title]));
  const aboveTask = JSON.stringify([
    initiative.status,
    initiativeQuery.error,
    query.error,
    workersError,
    checking > 0,
    unknown.length,
    idle.map(({ task, review }) => [task.id, review]),
    familyRead !== "pending" && (needsYou?.workersWithoutTask ?? 0) > 0,
    summaryMoves,
    queue?.stopped?.at,
    idleWorkers,
  ]);
  // The open task takes some or all of the columns' width, and an explanation some.
  const layoutAbove = `${hasBlocked}:${isOpen}:${explanation !== null}:${aboveTask}`;
  const takesDrops = drag?.byPointer === true;
  const boardPlan = hasPlan
    ? { titles, approving, approvable: plan.approvable, refused: plan.refused }
    : null;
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
        idle={idle}
        onOpen={openTask}
        workersWithoutTask={needsYou?.workersWithoutTask ?? 0}
        queue={queue}
        idleWorkers={idleWorkers}
        titles={titles}
        canChange={canChange}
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
              {boardColumns.map((column) => (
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
                over === null || !landed.current
                  ? gt`Put ${{ item: nameOf(active.id) }} back.`
                  : gt`Dropped ${{ item: nameOf(active.id) }} at ${{ target: nameOf(over.id) }}.`,
              onDragCancel: ({ active }) => gt`Put ${{ item: nameOf(active.id) }} back.`,
            },
          }}
          collisionDetection={findTarget}
          onDragPending={({ id, offset }) => {
            if (offset === undefined) press(id as InitiativeTaskId);
          }}
          onDragStart={({ active, activatorEvent }) => {
            const id = active.id as InitiativeTaskId;
            const byPointer = activatorEvent.type !== "keydown";
            // The keyboard reports no press of its own, and an earlier one can be out of date.
            const { home, approves, version, unsaved } =
              byPointer && pressed.current?.id === id ? pressed.current : press(id);
            const shown = {
              todo: columns.todo.map(idOf),
              queued: columns.queued.map(idOf),
              blocked: columns.blocked.map(idOf),
            };
            setDoneHint(false);
            start(
              home,
              shown.queued.filter((other) => other !== id),
            );
            onHold(shown);
            setDrag({
              id,
              title: nameOf(id),
              home,
              approves,
              held: shown,
              version,
              unsaved,
              byPointer,
            });
          }}
          onDragOver={({ over }) => setDoneHint(over?.id === columnDropId("done"))}
          onDragCancel={() => {
            endDrag();
            setDoneHint(false);
          }}
          onDragEnd={({ active, over, collisions }) => {
            const id = active.id as InitiativeTaskId;
            const drop = dropAt(over, collisions);
            landed.current =
              drop.kind === "move" || drop.kind === "approve" || drop.kind === "withdraw";
            endDrag();
            if (drop.kind === "move") {
              move(id, drop.after);
            } else if (drop.kind === "approve") {
              setOwnMoves(ownMoves + 1);
              void plan.approveAt(id, drop.after, drop.drop);
            } else if (drop.kind === "withdraw") {
              withdraw(id);
            } else if (drop.kind !== "nothing") {
              void showNotSent(drop.kind);
            }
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
                  held={held}
                  canChange={canChange}
                  changing={plan.busy}
                  selected={isEmpty || selected === column}
                  takesDrops={takesDrops}
                  layoutAbove={layoutAbove}
                  returnedTo={tasks.returnedTo}
                  explanation={explanation}
                  approvable={plan.approvable}
                  onOpen={openTask}
                  onDecide={decide}
                  onApprove={approve}
                  onWithdraw={withdraw}
                />
              ) : (
                <TaskColumn
                  key={column}
                  threadRef={threadRef}
                  column={column}
                  rows={columns[column]}
                  canceled={column === "done" ? canceled : NO_ROWS}
                  canChange={canChange}
                  changing={plan.busy}
                  selected={selected === column}
                  takesDrops={takesDrops}
                  outlinesDrop={
                    column === "todo" && drag !== null && drag.home !== "todo" && canChange
                  }
                  isDragging={drag !== null}
                  plan={boardPlan}
                  gapsOf={column === "queued" && canLand ? heldIds : null}
                  hint={
                    column === "done" && doneHint ? (
                      <p
                        role="status"
                        className="absolute inset-x-2 top-9 z-10 rounded-md border bg-popover p-2 text-xs shadow-md"
                      >
                        <T>Use Mark done in the card's menu.</T>
                      </p>
                    ) : column === "queued" && drag?.approves === true ? (
                      <QueuedHint describe={describeGap} />
                    ) : null
                  }
                  layoutAbove={layoutAbove}
                  returnedTo={tasks.returnedTo}
                  ownMoves={ownMoves}
                  onOpen={openTask}
                  onDecide={decide}
                  onMove={moveInMenu}
                  onApprove={approve}
                  onWithdraw={withdraw}
                  onTakeOffHold={takeOffHold}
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
          changing={plan.busy}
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

/** Says what letting the card go over Queued does. */
function QueuedHint({ describe }: { readonly describe: (gap: number) => ReactNode }) {
  const { over } = useDndContext();
  const gap = useQueueGap();
  const text = over === null || gap === null ? null : describe(gap);
  return text === null ? null : (
    <BelowCards>
      <div
        role="status"
        className="shrink-0 rounded-md border bg-popover p-2 text-xs wrap-anywhere shadow-md"
      >
        {text}
      </div>
    </BelowCards>
  );
}

const NO_ROWS: ReadonlyArray<InitiativeTaskRow> = [];

const REVIEW_LABELS: Record<Exclude<InitiativeReview, "awaiting">, string> = {
  ready: msg("Ready to merge"),
  unknown: msg("Pull request status unknown"),
  none: msg("No open pull request"),
};

/** Work that stopped without anything for a reviewer or a check to do, and why it is here. */
function IdleTasks({
  rows,
  onOpen,
}: {
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  readonly onOpen: (id: InitiativeTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = gt`${plural(
    { count: rows.length },
    {
      one: part`${{ count: rows.length }} stopped task without a review under way`,
      other: part`${{ count: rows.length }} stopped tasks without a review under way`,
    },
  )}`;
  return (
    <section aria-label={label} className="text-sm">
      <p>{label}</p>
      <ul className="max-h-24 overflow-y-auto">
        {rows.map(({ task: { id, title }, review }) => (
          <li key={id} className="flex min-w-0 items-baseline gap-1.5">
            <InlineButton
              tone="muted"
              className="min-w-0 shrink"
              data-task-title={id}
              onClick={() => onOpen(id)}
            >
              <span className="truncate" dir={textDirection(title)}>
                {title}
              </span>
            </InlineButton>
            <span className="shrink-0 text-xs text-secondary-label">
              {m(REVIEW_LABELS[review === null || review === "awaiting" ? "none" : review])}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What the columns can't say: the state of the initiative, and what is missing from them. */
function BoardStrip({
  threadRef,
  status,
  queries,
  familyRead,
  workersError,
  checking,
  unknown,
  idle,
  onOpen,
  workersWithoutTask,
  queue,
  idleWorkers,
  titles,
  canChange,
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
  /** Stopped work that no column is for. */
  readonly idle: ReadonlyArray<InitiativeTaskRow>;
  readonly onOpen: (id: InitiativeTaskId) => void;
  readonly workersWithoutTask: number;
  readonly queue: InitiativeQueue | null;
  /** Null unless workers are free and no approved task can start. */
  readonly idleWorkers: ReturnType<typeof useIdleCapacity>;
  readonly titles: ReadonlyMap<InitiativeTaskId, string>;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  const disconnected = useDisconnected(environmentId);
  const holds = useInitiativeHolds(threadKey(threadRef));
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
    queue === null || queue.stopped === null ? null : (
      <QueueStopped key="queue" threadRef={threadRef} queue={queue} canChange={canChange} />
    ),
    idleWorkers === null ? null : (
      <IdleWorkers
        key="idle-workers"
        environmentId={environmentId}
        idle={idleWorkers}
        holds={holds}
        titles={titles}
        onOpen={onOpen}
      />
    ),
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
    idle.length === 0 ? null : <IdleTasks key="idle" rows={idle} onOpen={onOpen} />,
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
