import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "~/state/threads";
import { TestQueueLabel } from "../sidebar/SidebarThreadRow";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  InitiativeTaskRow,
  InitiativeTaskRowStage,
} from "@t3tools/client-runtime/initiative-task-list";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskLinearMark } from "@t3tools/contracts/initiativeTask";
import { useNavigate } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { InlineButton } from "../ui/button";

export const STAGE_LABELS: Record<Exclude<InitiativeTaskRowStage, "loading">, string | Msg> = {
  todo: msg({ context: "stage of an initiative's task" })`To do`,
  queued: msg({ context: "stage of an initiative's task" })`Queued`,
  blocked: msg({ context: "stage of an initiative's task" })`Blocked`,
  working: msg({ context: "stage of an initiative's task" })`Working`,
  "needs-you": msg({ context: "stage of an initiative's task" })`Needs you`,
  "in-review": msg({ context: "stage of an initiative's task" })`In review`,
  done: msg({ context: "stage of an initiative's task" })`Done`,
  canceled: msg({ context: "stage of an initiative's task" })`Canceled`,
  unknown: msg({ context: "stage of an initiative's task" })`Unknown`,
};

export const LINEAR_MARK_LABELS: Record<InitiativeTaskLinearMark, string> = {
  archived: msg("Archived in Linear"),
  deleted: msg("Deleted in Linear"),
  moved: msg("No longer in this project"),
  "not-visible": msg("Deleted in Linear, or hidden from this key"),
};

export function TaskStage({ stage }: { readonly stage: InitiativeTaskRowStage }) {
  const gt = useGT();
  const m = useMessages();
  if (stage === "loading") {
    return (
      <span
        role="img"
        aria-label={gt`Loading status`}
        className="h-3 w-12 shrink-0 rounded-sm bg-muted"
      />
    );
  }
  return (
    <span
      className={cn(
        "shrink-0 text-xs",
        stage === "needs-you" ? "text-warning-foreground" : "text-secondary-label",
      )}
    >
      {m(STAGE_LABELS[stage])}
    </span>
  );
}

/** Names the workers of these tasks. Null until known, and for a deleted one. */
export function useTaskWorkerNames(
  environmentId: EnvironmentId,
  rows: ReadonlyArray<InitiativeTaskRow>,
) {
  const unnamed = rows.flatMap(({ task: { worker }, workerTitle }) =>
    worker === null || worker.gone === "deleted" || workerTitle !== null ? [] : [worker.threadId],
  );
  // Sorted, so that moving a task asks for nothing new.
  const threadIds = [...new Set(unnamed)].toSorted();
  const titles = useEnvironmentQuery(
    threadIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({ environmentId, input: { threadIds } }),
  ).data;
  return ({ task: { worker }, workerTitle }: InitiativeTaskRow): string | null => {
    const title = worker === null ? undefined : titles?.[worker.threadId]?.trim();
    return workerTitle ?? (title ? formatSubagentDisplayTitle(title) : null);
  };
}

function Detail({ children }: { readonly children: ReactNode }) {
  return (
    <span className="flex max-w-full min-w-0 items-center gap-1.5">
      <span aria-hidden>·</span>
      {children}
    </span>
  );
}

function WorkerTestQueue({ threadRef }: { threadRef: ScopedThreadRef }) {
  const queue = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => shell?.testQueue,
  );
  return queue ? <TestQueueLabel environmentId={threadRef.environmentId} queue={queue} /> : null;
}

/** A task's worker, its pull requests and what it decided. Nothing for a task without a worker. */
export function TaskWorker({
  threadRef,
  row: { task, stage, doneBy },
  name,
  hasPanel = true,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly name: string | null;
  /** Whether the coordinator's right panel is on screen, to open pull requests in. */
  readonly hasPanel?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(hasPanel ? threadRef : undefined, threadRef.environmentId);
  const { worker } = task;
  if (worker === null) return null;
  const title = name ?? gt({ context: "a thread that works on a task" })`Worker`;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-secondary-label">
      {worker.gone === "deleted" ? (
        <span>
          <T>Deleted worker</T>
        </span>
      ) : (
        <InlineButton
          tone="muted"
          className="max-w-full min-w-0 shrink"
          aria-label={gt`Open thread ${{ title }}`}
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(threadRef.environmentId, worker.threadId),
              ),
            })
          }
        >
          <span className="truncate" dir={textDirection(title)}>
            {title}
          </span>
        </InlineButton>
      )}
      {worker.gone === null ? (
        <WorkerTestQueue threadRef={scopeThreadRef(threadRef.environmentId, worker.threadId)} />
      ) : null}
      {worker.gone === "archived" ? (
        <Detail>
          <T context="a thread that was archived">Archived</T>
        </Detail>
      ) : null}
      {worker.pullRequests.map(({ url, number }) => (
        <Detail key={url}>
          <InlineButton
            tone="muted"
            render={
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openPrLink(event, url)}
              />
            }
          >
            {gt`PR #${{ number: String(number) }}`}
          </InlineButton>
        </Detail>
      ))}
      {stage === "in-review" && worker.pullRequests.length === 0 ? (
        <Detail>
          <T context="no pull request">No PR</T>
        </Detail>
      ) : null}
      {task.plan?.commitsLeftOut === undefined ? null : (
        <span className="basis-full">
          {gt`${plural(
            { count: task.plan.commitsLeftOut },
            {
              one: part`Started without ${{ count: task.plan.commitsLeftOut }} commit that isn't pushed`,
              other: part`Started without ${{ count: task.plan.commitsLeftOut }} commits that aren't pushed`,
            },
          )}`}
        </span>
      )}
      {doneBy === null ? null : (
        <span className="basis-full">
          {doneBy === "settled" ? (
            <T>Done because its worker is settled.</T>
          ) : (
            <T>Done because all its worker's pull requests are merged.</T>
          )}
        </span>
      )}
    </div>
  );
}
