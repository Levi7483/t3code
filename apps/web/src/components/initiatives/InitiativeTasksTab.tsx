import { useAtomValue } from "@effect/atom-react";
import {
  canApproveUnproposed,
  initiativePlanGroups,
} from "@t3tools/client-runtime/initiative-plan";
import {
  initiativeTaskDrop,
  type InitiativeTaskRow,
} from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useWaitingLinearSuggestions } from "~/state/initiatives";
import {
  initiativeQueueAtom,
  initiativeTaskRowsAtom,
  useInitiativeHolds,
  useInitiativeOverlaps,
  useInitiativePlanSupported,
} from "~/state/initiativeTasks";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { threadFamilies } from "~/state/threads";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { InitiativeTaskPage, NewTaskPage } from "./InitiativeTaskPage";
import {
  InitiativeTaskList,
  returnTo,
  type TaskActions,
  TASKS_PAGE_COUNT,
} from "./InitiativeTaskList";
import { InitiativeTaskMenu } from "./InitiativeTaskMenu";
import { useInitiativeNotice } from "./initiativeNotices";
import { useInitiativeTaskDrafts, useSavedNewTask } from "./initiativeTaskDrafts";
import { NotLoaded, PanelMessage, RetryLine, UpdatesStopped } from "./PanelMessage";
import { PlanApproval } from "./PlanApproval";
import { PlanOnHold } from "./PlanOnHold";
import { PlanQueue } from "./PlanQueue";
import { factsLayout } from "./PlanTaskInfo";
import { QueueStopped } from "./QueueStopped";
import { CoordinatorQueueControls } from "./CoordinatorQueueControls";
import { type InitiativeTaskDecision, useInitiativeTaskChanges } from "./useInitiativeTaskChanges";
import { useMovesBy } from "./useMovesBy";
import { type PlanVersion, useForgetDecided, usePlanActions } from "./usePlanActions";
import { usePlanHeights } from "./usePlanHeights";
import { useScrollJumps } from "./useScrollJumps";
import { WorkerLimit } from "./WorkerLimit";

interface TasksTabProps {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  readonly onAnswer: TaskActions["onAnswer"];
}

export function InitiativeTasksTab(props: TasksTabProps) {
  const rows = useAtomValue(initiativeTaskRowsAtom(threadKey(props.threadRef)));
  const { environmentId, threadId } = props.threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  return rows === null ? (
    <NotLoaded query={query} />
  ) : (
    <LoadedTasks {...props} rows={rows} query={query} />
  );
}

/** Everything about a row that decides where it and its controls are. */
export const layoutOf = ({
  task,
  stage,
  finished,
  doneBy,
  canAnswer,
  failedSetup,
}: InitiativeTaskRow) =>
  JSON.stringify([
    task.id,
    finished,
    doneBy,
    canAnswer,
    failedSetup,
    task.resolution === null,
    task.plan && [
      task.plan.approval,
      task.plan.queued,
      task.plan.starting,
      task.plan.problem,
      task.plan.waiting,
      task.plan.commitsLeftOut,
      task.plan.onHold,
    ],
    task.worker && [task.worker.pullRequests.length, task.worker.gone, stage === "in-review"],
  ]);

function LoadedTasks({
  threadRef,
  initiative,
  onAnswer,
  rows,
  query,
}: TasksTabProps & {
  readonly rows: ReadonlyArray<InitiativeTaskRow>;
  readonly query: EnvironmentQueryView<unknown>;
}) {
  const { environmentId, threadId } = threadRef;
  const canOperate = useAtomValue(
    serverEnvironment.updateInitiativeTask.permissionAtom(environmentId),
  );
  const archived = initiative.status === "archived";
  const canChange = canOperate && !archived;
  const showsBanner = useClientSettings((settings) => settings.showInitiativeApprovalBanner);
  const canShowBanner = useInitiativePlanSupported(environmentId) && !archived && !showsBanner;
  const { page, change } = useInitiativeTaskDrafts(threadRef);
  const changes = useInitiativeTaskChanges(threadRef, rows);
  const [openLimit, setOpenLimit] = useState(TASKS_PAGE_COUNT);
  const [finishedLimit, setFinishedLimit] = useState(TASKS_PAGE_COUNT);
  const [finishedExpanded, setFinishedExpanded] = useState(false);

  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const ordered = changes.rows;
  const tasks = ordered.map(({ task }) => task);
  const queue = useAtomValue(initiativeQueueAtom(threadKey(threadRef)));
  const plan = usePlanActions(threadRef);
  useForgetDecided(threadRef);
  const holds = useInitiativeHolds(threadKey(threadRef));
  const { awaiting, problems, queued, blocked, onHold } = initiativePlanGroups(tasks, holds);
  const planned = [...awaiting, ...problems, ...queued, ...blocked, ...onHold];
  const plannedIds = new Set(planned.map(({ id }) => id));
  const listed = ordered.filter(({ task }) => !plannedIds.has(task.id));
  const open = listed.filter(({ finished }) => !finished);
  const finished = listed.filter((row) => row.finished);
  const openIds = open.map(({ task }) => task.id);
  const pageRow = page.kind === "task" ? byId.get(page.id) : undefined;
  const from = page.kind === "list" ? page.from : null;
  const upTo = (limit: number) => (row: InitiativeTaskRow, index: number) =>
    index < limit || row.task.id === from;
  const shownOpen = open.filter(upTo(openLimit));
  const shownFinished = finishedExpanded ? finished.filter(upTo(finishedLimit)) : [];
  const returnedTo =
    [...planned, ...[...shownOpen, ...shownFinished].map(({ task }) => task)].find(
      ({ id }) => id === from,
    )?.id ?? null;
  const shown =
    pageRow !== undefined ? [pageRow] : page.kind === "new" ? [] : [...shownOpen, ...shownFinished];
  const familyRead = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const workersMissing = familyRead === "failed" && shown.some(({ stage }) => stage === "unknown");

  const createdId = useSavedNewTask(
    threadRef,
    (id) => byId.has(id),
    (id) =>
      change((current) => ({
        page: current.page.kind === "new" ? { kind: "list", from: id } : current.page,
      })),
  );
  // The page is about to go to it, also when someone has finished it by now.
  const goesToFinished =
    page.kind === "new" && createdId !== null && byId.get(createdId)?.finished === true;
  if (goesToFinished && !finishedExpanded) setFinishedExpanded(true);

  const plannedShown =
    page.kind === "new" || pageRow !== undefined
      ? []
      : planned.flatMap(({ id }) => byId.get(id) ?? []);
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const overlaps = useInitiativeOverlaps(threadKey(threadRef));
  // What decides how high a listed row is, as it moves the rows below. An open task's page has its
  // own.
  const lines =
    pageRow !== undefined
      ? []
      : shown.map(({ task }) => [
          factsLayout(task, titles, overlaps.get(task.id) ?? []),
          plan.approvable(task).unsaved,
        ]);
  const viewRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollJumps = useScrollJumps(viewRef, contentRef);
  const planHeights = usePlanHeights(
    viewRef,
    JSON.stringify([
      page.kind,
      pageRow?.task.id,
      queue === null,
      queue?.stopped == null,
      ...[awaiting, problems, queued, blocked, onHold].map((group) => group.map(({ id }) => id)),
    ]),
  );
  const noticeMoves = useMovesBy(useInitiativeNotice(threadRef), viewRef);
  // Their number on the Linear tab can wrap the tabs above this view.
  const suggestionMoves = useMovesBy(useWaitingLinearSuggestions(threadRef), viewRef);
  const above = [
    `moved by the notice:${noticeMoves}`,
    `moved by suggestions:${suggestionMoves}`,
    `problems:${workersMissing}:${query.error ?? ""}`,
    `page:${page.kind}:${pageRow?.task.id ?? ""}`,
    `access:${archived}:${canChange}`,
  ];
  // The worker limit and what is above it stay where they are when the plan below them moves, unless
  // that scrolls the view. What is below has guards for every change of its own.
  const topClicks = useLandedClicks([...above, `moved by scrolling:${scrollJumps}`]);
  const clicks = useLandedClicks([
    ...above,
    `plan:${queue?.stopped?.at ?? ""}:${plannedShown.map(layoutOf).join()}`,
    `lines:${JSON.stringify(lines)}`,
    `banner:${canShowBanner}`,
    ...(planHeights === null ? [] : [`plan heights:${planHeights}`]),
    `rows:${finished.length > 0}:${open.length > shownOpen.length}:${shown.map(layoutOf).join()}`,
  ]);

  const decide = (id: InitiativeTaskId, decision: InitiativeTaskDecision) => {
    // The task changes sections, so focus goes to the list instead of to one of its rows.
    if (pageRow === undefined) change(() => ({ page: { kind: "list", from: null } }));
    changes.decide(id, decision);
  };
  const move: TaskActions["onMove"] = (id, overId, seenIds) => {
    // Placed among all unfinished tasks, as the other sections share their order.
    const unfinishedIds = ordered.flatMap((row) =>
      row.finished && !plannedIds.has(row.task.id) ? [] : [row.task.id],
    );
    const drop = initiativeTaskDrop({ shownIds: seenIds, openIds: unfinishedIds, id, overId });
    if (drop === null) return;
    clicks.reset();
    changes.move(id, drop.after);
  };
  const openTask = (id: InitiativeTaskId) => change(() => ({ page: { kind: "task", id } }));
  // Once for each return: a task that is approved moves to another group, and must not take the
  // view there with it.
  const returnedFrom = useRef<unknown>(null);
  const planSection = {
    returned:
      returnedTo === null
        ? null
        : {
            id: returnedTo,
            ref: (title: HTMLButtonElement | null) => {
              if (title === null || returnedFrom.current === page) return;
              returnedFrom.current = page;
              returnTo(title);
            },
          },
    threadRef,
    tasks,
    canChange,
    onOpenTask: openTask,
    renderMenu: (
      { id }: InitiativeTask,
      sectionIds: ReadonlyArray<InitiativeTaskId>,
      version: PlanVersion | null,
    ) => {
      const row = byId.get(id);
      if (!canChange || row === undefined) return null;
      if (plan.busy.includes(id)) return <Spinner size="sm" />;
      const place = sectionIds.indexOf(id);
      const onApprove = (chosen: PlanVersion) => void plan.approve([chosen]);
      return (
        <InitiativeTaskMenu
          row={{ ...row, finished: false }}
          moves={{
            up: place > 0,
            down: place < sectionIds.length - 1,
            onMove: (to) => {
              const overId = sectionIds[to === "top" ? 0 : to === "up" ? place - 1 : place + 1];
              if (overId !== undefined) move(id, overId, sectionIds);
            },
          }}
          approve={canApproveUnproposed(row) ? { version, onApprove } : undefined}
          startWithout={{ threadRef, version, onApprove }}
          onDecide={decide}
        />
      );
    },
  };
  return (
    <div
      ref={viewRef}
      tabIndex={-1}
      data-tasks-view
      data-workspace-focus-default={page.kind === "new" || returnedTo !== null ? undefined : ""}
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto p-3 outline-none"
    >
      <div ref={contentRef} className="flex flex-1 flex-col gap-3">
        <LandedClickGuard guarded={topClicks.moved} className="contents">
          {archived ? (
            <p className="text-xs text-muted-foreground">
              <T>This initiative is archived. Unarchive it to continue.</T>
            </p>
          ) : null}
          <UpdatesStopped query={query} />
          {workersMissing ? (
            <RetryLine
              onRetry={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
            >
              <T>Could not load the workers.</T>
            </RetryLine>
          ) : null}
          {queue === null || page.kind === "new" || pageRow !== undefined ? null : (
            <div data-plan-part="limit" className="flex flex-col gap-2">
              <WorkerLimit threadRef={threadRef} queue={queue} canChange={canChange} />
              {queue.coordinator === undefined ? null : (
                <CoordinatorQueueControls
                  threadRef={threadRef}
                  controls={queue.coordinator}
                  canChange={canChange}
                />
              )}
            </div>
          )}
        </LandedClickGuard>
        <LandedClickGuard guarded={clicks.moved} className="contents">
          {page.kind === "new" ? (
            <NewTaskPage
              threadRef={threadRef}
              canChange={canChange}
              onBack={() => change(() => ({ page: { kind: "list", from: null } }))}
              onCreated={(id) =>
                change((current) => ({
                  page: current.page.kind === "task" ? current.page : { kind: "list", from: id },
                }))
              }
            />
          ) : pageRow !== undefined ? (
            <InitiativeTaskPage
              key={pageRow.task.id}
              threadRef={threadRef}
              row={pageRow}
              canChange={canChange}
              isChanging={plan.busy.includes(pageRow.task.id)}
              onDecide={(decision) => decide(pageRow.task.id, decision)}
              onOpenTask={openTask}
              onBack={() => change(() => ({ page: { kind: "list", from: pageRow.task.id } }))}
            />
          ) : (
            <>
              {queue?.stopped == null && planned.length === 0 ? null : (
                <div data-plan-part="plan" className="flex flex-col gap-3">
                  {queue === null ? null : (
                    <QueueStopped threadRef={threadRef} queue={queue} canChange={canChange} />
                  )}
                  <PlanApproval {...planSection} />
                  <PlanQueue {...planSection} />
                  <PlanOnHold {...planSection} />
                </div>
              )}
              {canChange || canShowBanner ? (
                <div className="flex flex-wrap justify-end gap-1.5">
                  {canShowBanner ? (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() =>
                        void updateClientSettings({ showInitiativeApprovalBanner: true })
                      }
                    >
                      <T>Show approval banner</T>
                    </Button>
                  ) : null}
                  {canChange ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => change(() => ({ page: { kind: "new" } }))}
                    >
                      <PlusIcon />
                      <T>New task</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {rows.length === 0 ? (
                query.error === null ? (
                  <PanelMessage>
                    <T>No tasks yet</T>
                  </PanelMessage>
                ) : null
              ) : (
                <InitiativeTaskList
                  threadRef={threadRef}
                  rows={byId}
                  open={{
                    shown: shownOpen,
                    total: open.length,
                    onShowMore: () => {
                      clicks.reset();
                      setOpenLimit(openLimit + TASKS_PAGE_COUNT);
                    },
                  }}
                  openIds={openIds}
                  finished={{
                    shown: shownFinished,
                    total: finished.length,
                    onShowMore: () => {
                      clicks.reset();
                      setFinishedLimit(finishedLimit + TASKS_PAGE_COUNT);
                    },
                  }}
                  finishedExpanded={finishedExpanded}
                  onToggleFinished={() => {
                    clicks.reset();
                    setFinishedExpanded(!finishedExpanded);
                  }}
                  changing={plan.busy}
                  canChange={canChange}
                  returnedTo={returnedTo}
                  onOpen={openTask}
                  onAnswer={onAnswer}
                  titles={titles}
                  overlaps={overlaps}
                  approvable={plan.approvable}
                  onApprove={(version) => void plan.approve([version])}
                  onDecide={decide}
                  onMove={move}
                />
              )}
            </>
          )}
        </LandedClickGuard>
      </div>
    </div>
  );
}
