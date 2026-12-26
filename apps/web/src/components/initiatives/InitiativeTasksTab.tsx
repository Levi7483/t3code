import { useAtomValue } from "@effect/atom-react";
import {
  initiativeTaskDrop,
  type InitiativeTaskRow,
} from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { initiativeTaskRowsAtom } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { InitiativeTaskPage, NewTaskPage } from "./InitiativeTaskPage";
import { InitiativeTaskList, type TaskActions, TASKS_PAGE_COUNT } from "./InitiativeTaskList";
import { useInitiativeNotice } from "./initiativeNotices";
import { useInitiativeTaskDrafts } from "./initiativeTaskDrafts";
import { NotLoaded, PanelMessage } from "./PanelMessage";
import { type InitiativeTaskDecision, useInitiativeTaskChanges } from "./useInitiativeTaskChanges";
import { useMovesBy } from "./useMovesBy";

interface TasksTabProps {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  readonly onAnswer: TaskActions["onAnswer"];
}

export function InitiativeTasksTab(props: TasksTabProps) {
  const rows = useAtomValue(initiativeTaskRowsAtom(threadKey(props.threadRef)));
  return rows === null ? (
    <TasksNotLoaded threadRef={props.threadRef} />
  ) : (
    <LoadedTasks {...props} rows={rows} />
  );
}

function TasksNotLoaded({ threadRef }: Pick<TasksTabProps, "threadRef">) {
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  return <NotLoaded query={query} />;
}

/** Everything about a row that decides where it and its controls are. */
const layoutOf = ({ task, stage, finished, doneBy, canAnswer }: InitiativeTaskRow) =>
  JSON.stringify([
    task.id,
    finished,
    doneBy,
    canAnswer,
    task.resolution === null,
    task.worker && [task.worker.pullRequests.length, task.worker.gone, stage === "in-review"],
  ]);

function LoadedTasks({
  threadRef,
  initiative,
  onAnswer,
  rows,
}: TasksTabProps & { readonly rows: ReadonlyArray<InitiativeTaskRow> }) {
  const canOperate = useAtomValue(
    serverEnvironment.updateInitiativeTask.permissionAtom(threadRef.environmentId),
  );
  const archived = initiative.status === "archived";
  const canChange = canOperate && !archived;
  const { page, change } = useInitiativeTaskDrafts(threadRef);
  const changes = useInitiativeTaskChanges(
    threadRef,
    rows.map(({ task }) => task),
  );
  const [openLimit, setOpenLimit] = useState(TASKS_PAGE_COUNT);
  const [finishedLimit, setFinishedLimit] = useState(TASKS_PAGE_COUNT);
  const [finishedExpanded, setFinishedExpanded] = useState(false);

  const byId = new Map(rows.map((row) => [row.task.id, row]));
  const ordered = changes.tasks.flatMap(({ id }) => byId.get(id) ?? []);
  const open = ordered.filter(({ finished }) => !finished);
  const finished = ordered.filter((row) => row.finished);
  const openIds = open.map(({ task }) => task.id);
  const pageRow = page.kind === "task" ? byId.get(page.id) : undefined;
  const from = page.kind === "list" ? page.from : null;
  const upTo = (limit: number) => (row: InitiativeTaskRow, index: number) =>
    index < limit || row.task.id === from;
  const shownOpen = open.filter(upTo(openLimit));
  const shownFinished = finishedExpanded ? finished.filter(upTo(finishedLimit)) : [];
  const returnedTo =
    [...shownOpen, ...shownFinished].find(({ task }) => task.id === from)?.task.id ?? null;
  const shown =
    pageRow !== undefined ? [pageRow] : page.kind === "new" ? [] : [...shownOpen, ...shownFinished];

  const viewRef = useRef<HTMLDivElement>(null);
  const noticeMoves = useMovesBy(useInitiativeNotice(threadRef), viewRef);
  const clicks = useLandedClicks([
    `moved by the notice:${noticeMoves}`,
    `page:${page.kind}:${pageRow?.task.id ?? ""}`,
    `rows:${archived}:${finished.length > 0}:${open.length > shownOpen.length}:${shown.map(layoutOf).join()}`,
  ]);

  const decide = (id: InitiativeTaskId, decision: InitiativeTaskDecision) => {
    // The task changes sections, so focus goes to the list instead of to one of its rows.
    if (pageRow === undefined) change(() => ({ page: { kind: "list", from: null } }));
    changes.decide(id, decision);
  };
  const move: TaskActions["onMove"] = (id, overId, shownIds) => {
    const drop = initiativeTaskDrop({ shownIds, openIds, id, overId });
    if (drop === null) return;
    clicks.reset();
    changes.move(id, drop.after);
  };
  return (
    <div
      ref={viewRef}
      tabIndex={-1}
      data-tasks-view
      data-workspace-focus-default={page.kind === "new" || returnedTo !== null ? undefined : ""}
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto p-3 outline-none"
    >
      <LandedClickGuard guarded={clicks.moved} className="flex flex-1 flex-col gap-3">
        {archived ? (
          <p className="text-xs text-muted-foreground">
            <T>This initiative is archived. Unarchive it to continue.</T>
          </p>
        ) : null}
        {page.kind === "new" ? (
          <NewTaskPage threadRef={threadRef} canChange={canChange} />
        ) : pageRow !== undefined ? (
          <InitiativeTaskPage
            key={pageRow.task.id}
            threadRef={threadRef}
            row={pageRow}
            canChange={canChange}
            isChanging={changes.changing.includes(pageRow.task.id)}
            onDecide={(decision) => decide(pageRow.task.id, decision)}
          />
        ) : (
          <>
            {canChange ? (
              <div className="flex justify-end">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => change(() => ({ page: { kind: "new" } }))}
                >
                  <PlusIcon />
                  <T>New task</T>
                </Button>
              </div>
            ) : null}
            {rows.length === 0 ? (
              <PanelMessage>
                <T>No tasks yet</T>
              </PanelMessage>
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
                changing={changes.changing}
                canChange={canChange}
                returnedTo={returnedTo}
                onOpen={(id) => change(() => ({ page: { kind: "task", id } }))}
                onAnswer={onAnswer}
                onDecide={decide}
                onMove={move}
              />
            )}
          </>
        )}
      </LandedClickGuard>
    </div>
  );
}
