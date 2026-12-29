import { useAtomValue } from "@effect/atom-react";
import {
  type HeldTasks,
  initiativeBoardColumns,
  isNotHeld,
  type NeedsYouEntry,
} from "@t3tools/client-runtime/initiative-board";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { MessageSquareIcon, SquareKanbanIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  initiativeBoardRowsAtom,
  initiativeBoardSupportedAtom,
  initiativeNeedsYouAtom,
} from "~/state/initiativeBoard";
import { useInitiative } from "~/state/initiatives";
import { initiativeQueueAtom, useInitiativePlanSupported } from "~/state/initiativeTasks";
import { environmentUnreachableAtom } from "~/state/presentation";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { PageEmptyState } from "../PageEmptyState";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BoardWorkers } from "./BoardWorkers";
import { ExplanationBeside } from "./ExplanationBeside";
import { InitiativeBoard, NewTaskButton } from "./InitiativeBoard";
import { openInitiativeChat } from "./openInitiative";
import { type BoardSearch, useBoardTasks } from "./useBoardTasks";
import { RunCard } from "./RunCard";
import { useDisconnected } from "./useDisconnected";
import { useExplanationInAddress } from "./useExplanationInAddress";

type BoardInitiative =
  | { readonly kind: "loading" | "missing" | "unsupported" }
  | { readonly kind: "disconnected"; readonly reason: string }
  | { readonly kind: "failed"; readonly query: EnvironmentQueryView<unknown> }
  | {
      readonly kind: "ready";
      readonly initiative: Initiative;
      readonly query: EnvironmentQueryView<unknown>;
    };

/** The initiative, or why there is no board for it. Asks a server only for what it knows. */
function useBoardInitiative(threadRef: ScopedThreadRef): BoardInitiative {
  const { environmentId } = threadRef;
  const unreachable = useAtomValue(environmentUnreachableAtom(environmentId));
  const supported = useAtomValue(initiativeBoardSupportedAtom(environmentId));
  const disconnected = useDisconnected(environmentId);
  const query = useEnvironmentQuery(
    supported === true ? serverEnvironment.initiativesLive({ environmentId, input: {} }) : null,
  );
  const initiative = useInitiative(threadRef);
  if (unreachable) return { kind: "missing" };
  if (supported === false) return { kind: "unsupported" };
  if (supported === null || initiative === undefined) {
    if (disconnected !== null) return { kind: "disconnected", ...disconnected };
    return supported === null || query.error === null || query.isPending
      ? { kind: "loading" }
      : { kind: "failed", query };
  }
  return initiative === null ? { kind: "missing" } : { kind: "ready", initiative, query };
}

export function InitiativeBoardPage({
  threadRef,
  search,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly search: BoardSearch;
}) {
  const found = useBoardInitiative(threadRef);
  const hasPlan = useInitiativePlanSupported(threadRef.environmentId);
  if (found.kind === "ready") {
    return (
      <LoadedInitiative
        threadRef={threadRef}
        search={search}
        initiative={found.initiative}
        initiativeQuery={found.query}
      />
    );
  }
  return (
    <BoardPageFrame name={null}>
      {found.kind === "loading" ? (
        <BoardLoading hasPlan={hasPlan} />
      ) : found.kind === "failed" ? (
        <BoardFailed query={found.query} />
      ) : found.kind === "disconnected" ? (
        <BoardDisconnected reason={found.reason} />
      ) : (
        <div className="flex min-h-0 flex-1 items-center p-6">
          {found.kind === "missing" ? (
            <PageEmptyState
              icon={<SquareKanbanIcon />}
              title={<T>Initiative not found</T>}
              description={
                <T>It was deleted, the link is wrong, or its environment isn't connected here.</T>
              }
            >
              <Button size="sm" render={<Link to="/initiatives" />}>
                <T>Open initiatives</T>
              </Button>
            </PageEmptyState>
          ) : (
            <PageEmptyState
              icon={<SquareKanbanIcon />}
              title={<T>The board isn't available</T>}
              description={<T>Update T3 Code on this environment to use it.</T>}
            />
          )}
        </div>
      )}
    </BoardPageFrame>
  );
}

function LoadedInitiative({
  threadRef,
  search,
  initiative,
  initiativeQuery,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly search: BoardSearch;
  readonly initiative: Initiative;
  readonly initiativeQuery: EnvironmentQueryView<unknown>;
}) {
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  // Without it, workers that settled a while ago are not known.
  useOpenThreadFamily(threadRef, true);
  const rows = useAtomValue(initiativeBoardRowsAtom(threadKey(threadRef)));
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  const disconnected = useDisconnected(environmentId);
  const hasPlan = useInitiativePlanSupported(environmentId);
  const showsWorkers = useAtomValue(
    initiativeQueueAtom(threadKey(threadRef)),
    (queue) => queue !== null,
  );
  /** What a drag keeps where it was, here because the header counts without it too. */
  const [held, setHeld] = useState<HeldTasks>();
  const contentRef = useRef<HTMLDivElement>(null);
  const canOperate = useAtomValue(
    serverEnvironment.updateInitiativeTask.permissionAtom(environmentId),
  );
  const canChange = canOperate && initiative.status !== "archived";
  const tasks = useBoardTasks(threadRef, search, canChange, contentRef);
  // It can leave room for one column only, which is then the one with the question.
  const explanation = useExplanationInAddress(threadRef, search, {
    isHere: ({ askedIn }) => askedIn.includes(threadId),
    onShow: () => tasks.pick("needs-you"),
  });
  return (
    <BoardPageFrame
      name={initiative.name}
      isCrowded={showsWorkers}
      actions={
        <>
          <NeedsYouButton threadRef={threadRef} held={held} onClick={tasks.showNeedsYou} />
          <BoardWorkers threadRef={threadRef} canChange={canChange} />
          {rows !== null && canChange ? (
            <NewTaskButton isInHeader onClick={() => tasks.show({ new: true })} />
          ) : null}
          {/* The chat of an archived initiative is archived too. */}
          {initiative.status === "archived" ? null : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => openInitiativeChat(navigate, threadRef)}
            >
              {showsWorkers ? <MessageSquareIcon className="sm:hidden" /> : null}
              <span className={showsWorkers ? "max-sm:sr-only" : undefined}>
                <T>Open chat</T>
              </span>
            </Button>
          )}
        </>
      }
    >
      <ExplanationBeside place={explanation}>
        <div ref={contentRef} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          <RunCard threadRef={threadRef} className="mx-4 mt-3 shrink-0" />
          {rows !== null ? (
            <InitiativeBoard
              threadRef={threadRef}
              initiative={initiative}
              initiativeQuery={initiativeQuery}
              rows={rows}
              query={query}
              canChange={canChange}
              tasks={tasks}
              explanation={explanation.open}
              onHold={setHeld}
            />
          ) : disconnected !== null ? (
            <BoardDisconnected reason={disconnected.reason} />
          ) : query.error === null || query.isPending ? (
            <BoardLoading hasPlan={hasPlan} />
          ) : (
            <BoardFailed query={query} />
          )}
        </div>
      </ExplanationBeside>
    </BoardPageFrame>
  );
}

function NeedsYouButton({
  threadRef,
  held,
  onClick,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly held: HeldTasks | undefined;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const count = useAtomValue(
    initiativeNeedsYouAtom(threadKey(threadRef)),
    (needsYou: { readonly entries: ReadonlyArray<NeedsYouEntry> } | null) =>
      needsYou?.entries.filter(isNotHeld(held)).length ?? 0,
  );
  return count === 0 ? null : (
    <Button size="sm" variant="warning-outline" onClick={onClick}>
      {gt`${plural(
        { count },
        { one: part`${{ count }} needs you`, other: part`${{ count }} need you` },
      )}`}
    </Button>
  );
}

function BoardPageFrame({
  name,
  isCrowded = false,
  actions,
  children,
}: {
  /** The initiative's, null while there is none. */
  readonly name: string | null;
  /** With so many actions that a narrow header has room for the initiative's name only. */
  readonly isCrowded?: boolean;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps("initiative-board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Initiatives breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem className={isCrowded ? "max-sm:hidden" : ""}>
              <Link to="/initiatives" className="hover:text-foreground">
                <T>Initiatives</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            {name === null ? null : (
              <>
                <WorkspaceBreadcrumbSeparator className={isCrowded ? "max-sm:hidden" : ""} />
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate" dir={textDirection(name)}>
                    {name}
                  </h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          {actions}
        </WorkspacePageHeader>
        {children}
      </div>
    </SidebarInset>
  );
}

function BoardLoading({ hasPlan }: { readonly hasPlan: boolean }) {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading the board`}
      className="flex min-h-0 flex-1 gap-3 overflow-hidden p-3"
    >
      {initiativeBoardColumns(hasPlan).map((column) => (
        <div key={column} className="min-w-64 flex-1 rounded-lg bg-muted/40" />
      ))}
    </div>
  );
}

function BoardDisconnected({ reason }: { readonly reason: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center p-6">
      <PageEmptyState
        icon={<SquareKanbanIcon />}
        title={<T>This environment isn't connected.</T>}
        description={reason}
      >
        <Button size="sm" render={<Link to="/settings/connections" />}>
          <T>Open Environments</T>
        </Button>
      </PageEmptyState>
    </div>
  );
}

function BoardFailed({
  query: { error, refresh },
}: {
  readonly query: EnvironmentQueryView<unknown>;
}) {
  return (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm"
    >
      <p className="text-muted-foreground">{error}</p>
      <Button size="sm" variant="outline" onClick={refresh}>
        <T>Try again</T>
      </Button>
    </div>
  );
}
