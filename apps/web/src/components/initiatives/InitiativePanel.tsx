import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  describeInitiativeFailure,
  type InitiativeAction,
} from "@t3tools/client-runtime/initiative-failure";
import type {
  groupInitiativeWorkers,
  InitiativeGroup,
} from "@t3tools/client-runtime/initiative-overview";
import { workerAsksHere } from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_INSTRUCTIONS_MAX_CHARS,
  type Initiative,
  type InitiativeDetails,
} from "@t3tools/contracts/initiative";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useNavigate } from "@tanstack/react-router";
import {
  getMessages,
  msg,
  type Msg,
  part,
  plural,
  T,
  useGT,
  useLocale,
  useMessages,
} from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { APP_VERSION } from "~/branding";
import { useThreadActions } from "~/hooks/useThreadActions";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useInitiative,
  useInitiativeLinearSupported,
  useWaitingLinearSuggestions,
} from "~/state/initiatives";
import { initiativeWorkerGroupsAtom, useInitiativeTasksSupported } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";
import { RelativeTime } from "../RelativeTime";
import { ScheduledTaskEditorDialog, ScheduledTaskRow } from "../settings/ScheduledTasksSettings";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { useRequestResponses } from "../chat/requestResponses";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  resolveSidebarThreadStatus,
  type SidebarProviderEntry,
  SidebarProviderStack,
  ThreadTopStatusLabel,
} from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useAskingRequests, WorkerRequests } from "./WorkerRequests";
import { InitiativeStatusBadge } from "./InitiativeStatusBadge";
import { LinearTab } from "./LinearTab";
import { useInitiativeDraft } from "./initiativeDrafts";
import { InitiativeNotice } from "./InitiativeNotice";
import { useInitiativeNotice } from "./initiativeNotices";
import { InitiativeTasksTab } from "./InitiativeTasksTab";
import { PanelMessage } from "./PanelMessage";
import { SettledWorkers } from "./SettledWorkers";
import { showInitiativeFailure } from "./showInitiativeFailure";
import { useArrivalOrder } from "./useArrivalOrder";
import { useMovesBy } from "./useMovesBy";
import { usePanelFocus } from "./usePanelFocus";
import { INITIATIVE_FAILURE_TITLES, useInitiativeActions } from "./useInitiativeActions";

const TABS = ["threads", "tasks", "memory", "instructions", "scheduled", "linear"] as const;
type Tab = (typeof TABS)[number];

const TAB_LABELS: Record<Tab, string | Msg> = {
  threads: msg("Threads"),
  tasks: msg({ context: "an initiative's pieces of work" })`Tasks`,
  memory: msg({ context: "an initiative's shared notes" })`Memory`,
  instructions: msg("Instructions"),
  scheduled: msg("Scheduled tasks"),
  linear: "Linear",
};

const GROUP_LABELS: Record<Exclude<InitiativeGroup, "resolved">, string | Msg> = {
  waiting: msg("Waiting on you"),
  ready: msg("Ready for review"),
  working: msg({ context: "threads that are running" })`Working`,
  idle: msg({ context: "threads that finished their work" })`Done`,
};

/** A worker whose request the user asked to see. */
interface AskedWorker {
  readonly id: ThreadId;
  readonly title: string;
}

export function InitiativePanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const initiative = useInitiative(threadRef);
  if (initiative === undefined) {
    return (
      <PanelMessage>
        <Spinner size="sm" />
      </PanelMessage>
    );
  }
  if (initiative === null) {
    return (
      <PanelMessage>
        <T>This thread does not coordinate an initiative.</T>
      </PanelMessage>
    );
  }
  return <InitiativeOverview threadRef={threadRef} initiative={initiative} />;
}

function InitiativeOverview({
  threadRef,
  initiative,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [pickedTab, setTab] = useState<Tab>("threads");
  const [asked, setAsked] = useState<AskedWorker | null>(null);
  const tasksSupported = useInitiativeTasksSupported(threadRef.environmentId);
  const linearSupported = useInitiativeLinearSupported(threadRef.environmentId);
  const tabs = TABS.filter(
    (entry) => (entry !== "tasks" || tasksSupported) && (entry !== "linear" || linearSupported),
  );
  const tab = tabs.includes(pickedTab) ? pickedTab : "threads";
  // Kept between the two tabs that show workers, so going from one to the other never drops them.
  useOpenThreadFamily(tab === "threads" || tab === "tasks" ? threadRef : null, true);
  const { busy, disabled, noticeAreaRef, change, confirmAndDelete } = useInitiativeActions(
    threadRef.environmentId,
    initiative,
  );
  const { name, status } = initiative;
  const panelFocus = usePanelFocus(noticeAreaRef);
  const waiting = useWaitingLinearSuggestions(threadRef);
  return (
    <div
      ref={noticeAreaRef}
      tabIndex={-1}
      data-keeps-typing
      className="flex min-h-0 flex-1 flex-col outline-none"
      {...panelFocus}
    >
      <div className="flex shrink-0 flex-col gap-3 border-b border-border/60 p-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 truncate text-sm font-medium" dir={textDirection(name)}>
            {name}
          </h2>
          <InitiativeStatusBadge status={status} />
          <span className="flex-1" />
          {busy ? <Spinner size="sm" /> : null}
          {status === "archived" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => void change("unarchive")}
            >
              <ArchiveRestoreIcon />
              <T>Unarchive</T>
            </Button>
          ) : status === "paused" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => void change("resume")}
            >
              <PlayIcon />
              <T context="start an initiative's chats again">Resume</T>
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => void change("pause")}
            >
              <PauseIcon />
              <T context="stop an initiative's chats">Pause</T>
            </Button>
          )}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={gt`More actions`}
                />
              }
            >
              <MoreHorizontalIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {status === "archived" ? null : (
                <MenuItem onClick={() => void change("archive")}>
                  <ArchiveIcon />
                  <T>Archive</T>
                </MenuItem>
              )}
              <MenuItem
                variant="destructive"
                onClick={async () => {
                  if (await confirmAndDelete()) void navigate({ to: "/initiatives" });
                }}
              >
                <Trash2Icon />
                <T>Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
        <InitiativeNotice
          threadRef={threadRef}
          busy={busy}
          disabled={disabled}
          onRetry={(action) => void change(action)}
        />
        <ToggleGroup
          aria-label={gt`Initiative section`}
          className="max-w-full flex-wrap"
          value={[tab]}
          onValueChange={(next) => {
            const picked = TABS.find((entry) => entry === next[0]);
            if (!picked) return;
            setAsked(null);
            setTab(picked);
          }}
        >
          {tabs.map((entry) => (
            <Toggle
              key={entry}
              value={entry}
              aria-label={
                entry === "linear" && waiting > 0
                  ? gt`${plural(
                      { waiting },
                      {
                        one: part`Linear, ${{ waiting }} suggestion waiting`,
                        other: part`Linear, ${{ waiting }} suggestions waiting`,
                      },
                    )}`
                  : undefined
              }
            >
              {m(TAB_LABELS[entry])}
              {entry === "linear" && waiting > 0 ? (
                <span className="text-xs text-muted-foreground tabular-nums">{waiting}</span>
              ) : null}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {tab === "threads" ? (
        <WorkersTab threadRef={threadRef} asked={asked} />
      ) : tab === "tasks" ? (
        <InitiativeTasksTab
          threadRef={threadRef}
          initiative={initiative}
          onAnswer={(worker) => {
            setAsked(worker);
            setTab("threads");
          }}
        />
      ) : tab === "scheduled" ? (
        <ScheduledTasksTab threadRef={threadRef} initiative={initiative} />
      ) : tab === "linear" ? (
        <LinearTab threadRef={threadRef} initiative={initiative} />
      ) : (
        <SharedTextTab threadRef={threadRef} tab={tab} />
      )}
    </div>
  );
}

function WorkersTab({
  threadRef,
  asked,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly asked: AskedWorker | null;
}) {
  const { environmentId, threadId } = threadRef;
  const familyRead = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const groups = useAtomValue(initiativeWorkerGroupsAtom(threadKey(threadRef)));

  if (groups.length === 0) {
    return (
      <PanelMessage>
        {familyRead === "pending" ? (
          <Spinner size="sm" />
        ) : familyRead === "failed" ? (
          <>
            <T>Could not load the workers.</T>
            <Button
              size="xs"
              variant="outline"
              onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
            >
              <T>Retry</T>
            </Button>
          </>
        ) : (
          <T>No workers yet</T>
        )}
      </PanelMessage>
    );
  }
  return <WorkerGroups threadRef={threadRef} groups={groups} asked={asked} />;
}

type WorkerGroup = ReturnType<typeof groupInitiativeWorkers>[number];
type Worker = WorkerGroup["workers"][number];

interface OpenWorker {
  readonly id: ThreadId;
  readonly title: string;
  /** The requests it last showed, to say what became of them once the worker is gone. */
  readonly shown: ReadonlyArray<{ readonly key: string; readonly isQuestion: boolean }>;
  /** The ones among them that were answered here. */
  readonly answered: ReadonlyArray<string>;
  /** It opened because the previous worker was answered here. */
  readonly advanced: boolean;
}

const openWorkerOf = ({ shell }: Worker, advanced: boolean): OpenWorker => ({
  id: shell.id,
  title: formatSubagentDisplayTitle(shell.title),
  shown: [],
  answered: [],
  advanced,
});

/** Holding Enter down answers one request, not the ones that follow it. */
function ignoreHeldEnter(event: KeyboardEvent) {
  if (event.repeat && event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
  }
}

function WorkerGroups({
  threadRef,
  groups: sortedGroups,
  asked: initiallyAsked,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly groups: ReadonlyArray<WorkerGroup>;
  /** Opens first. Read only when this mounts. */
  readonly asked: AskedWorker | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId } = threadRef;
  // One request is open at a time, so only the threads behind it are loaded.
  const waiting = useArrivalOrder(
    sortedGroups.find(({ group }) => group === "waiting")?.workers ?? [],
    ({ shell }) => shell.id,
  );
  const groups = sortedGroups.map((entry) =>
    entry.group === "waiting" ? { ...entry, workers: waiting } : entry,
  );
  const asking = waiting.filter(workerAsksHere);
  const next = (advanced: boolean) =>
    asking[0] === undefined ? null : openWorkerOf(asking[0], advanced);
  // Until the user opens or closes a request here.
  const [asked, setAsked] = useState(initiallyAsked);
  const [open, setOpen] = useState(() => {
    const worker = asking.find(({ shell }) => shell.id === asked?.id);
    return worker === undefined ? next(false) : openWorkerOf(worker, false);
  });
  const [closedByUser, setClosedByUser] = useState(false);
  const [resolvedElsewhere, setResolvedElsewhere] = useState(() =>
    asked === null || asking.some(({ shell }) => shell.id === asked.id) ? null : asked.title,
  );
  const requests = useAskingRequests(open && scopeThreadRef(environmentId, open.id));
  const listRef = useRef<HTMLDivElement>(null);
  const noticeMoves = useMovesBy(useInitiativeNotice(threadRef), listRef);
  const clicks = useLandedClicks([
    // The notice above this list moved everything here, as if something had left.
    `moved by the notice:${noticeMoves}`,
    ...(asked === null ? [] : [`asked:${asked.id}`]),
    ...asking.map(({ shell }) => shell.id),
    ...requests.cards.map(({ key }) => key),
  ]);
  // A response is dropped with its request, so what was answered here is noted while it is there.
  const responses = useRequestResponses(
    useShallow((state) => requests.cards.map(({ key }) => state[key]?.status)),
  );

  if (open === null) {
    if (!closedByUser && asking.length > 0) setOpen(next(false));
  } else if (!asking.some(({ shell }) => shell.id === open.id)) {
    const elsewhere =
      open.shown.some(({ key, isQuestion }) => isQuestion && !open.answered.includes(key)) ||
      // The user came for this one, and it was gone before it could be shown.
      (open.shown.length === 0 && open.id === asked?.id);
    setResolvedElsewhere(elsewhere ? open.title : null);
    setOpen(next(open.answered.length > 0));
  } else if (requests.cards.length > 0) {
    const shown = requests.cards.map(({ key, approval }) => ({
      key,
      isQuestion: approval === null,
    }));
    const failed = shown.filter((_, index) => responses[index] === "failed");
    const answered = [
      ...open.answered.filter((key) => !failed.some((card) => card.key === key)),
      ...shown.flatMap(({ key }, index) =>
        (responses[index] === "sending" || responses[index] === "sent") &&
        !open.answered.includes(key)
          ? [key]
          : [],
      ),
    ];
    if (
      answered.join() !== open.answered.join() ||
      shown.map(({ key }) => key).join() !== open.shown.map(({ key }) => key).join()
    ) {
      setOpen({ ...open, shown, answered });
    }
  }

  const openThread = (threadId: ThreadId, target: EnvironmentId = environmentId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(target, threadId)),
    });
  return (
    <div
      ref={listRef}
      tabIndex={-1}
      // Where focus goes when the control in use is gone: the open requests, or here, not Pause.
      data-workspace-focus-default={open === null ? "" : undefined}
      onKeyDownCapture={ignoreHeldEnter}
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto p-3 outline-none"
    >
      <LandedClickGuard
        // The second click of a double-click on Answer lands here.
        guarded={clicks.moved || (asked !== null && clicks.isNew(`asked:${asked.id}`))}
        className="space-y-4"
      >
        {resolvedElsewhere === null ? null : (
          <div className="flex items-start gap-2 rounded-md bg-muted/50 py-1.5 pr-1 pl-2 text-xs text-muted-foreground">
            <p role="status" className="min-w-0 flex-1 py-1 wrap-anywhere">
              {gt`${{ title: resolvedElsewhere }} no longer needs your answer. It was answered elsewhere, or the agent moved on.`}
            </p>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Dismiss`}
              onClick={() => setResolvedElsewhere(null)}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {groups.map(({ group, workers: rows }) => {
          const renderWorker = (worker: Worker) => (
            <WorkerRow
              key={worker.shell.id}
              threadRef={threadRef}
              worker={worker}
              group={group}
              asking={open?.id === worker.shell.id ? requests : null}
              asked={worker.shell.id === asked?.id}
              isNew={clicks.isNew}
              advanced={open !== null && (open.advanced || open.answered.length > 0)}
              onToggle={(opened) => {
                setAsked(null);
                setClosedByUser(!opened);
                setResolvedElsewhere(null);
                setOpen(opened ? openWorkerOf(worker, false) : null);
                clicks.reset();
              }}
              onOpenThread={openThread}
            />
          );
          return group === "resolved" ? (
            <SettledWorkers key={group} workers={rows} renderWorker={renderWorker} />
          ) : (
            <section key={group} className="space-y-1">
              <h3 className="px-2 text-xs font-medium text-muted-foreground">
                {m(GROUP_LABELS[group])} ({rows.length})
              </h3>
              {rows.map(renderWorker)}
            </section>
          );
        })}
      </LandedClickGuard>
    </div>
  );
}

function scrollIntoView(row: HTMLElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

const NO_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

function WorkerRow({
  threadRef: coordinatorRef,
  worker,
  group,
  asking,
  asked,
  isNew,
  advanced,
  onToggle,
  onOpenThread,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly worker: Worker;
  readonly group: InitiativeGroup;
  /** What it asks, while its requests are open. */
  readonly asking: ReturnType<typeof useAskingRequests> | null;
  /** The user came to answer this one, so it scrolls into view with its request. */
  readonly asked: boolean;
  readonly isNew: (key: string) => boolean;
  readonly advanced: boolean;
  readonly onToggle: (open: boolean) => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const isOpen = asking !== null;
  const { environmentId } = coordinatorRef;
  const { shell, reason, pendingSubagentRequest, activityAt } = worker;
  const { settleThread, unsettleThread } = useThreadActions();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // The row moves group at once. Until the server has the change, there is nothing to undo yet.
  const saving = useAtomValue(threadEnvironment.pendingThreadIdsAtom(environmentId), (pending) =>
    pending.has(shell.id),
  );
  const providerEntries =
    useAtomValue(sidebarProviderEntriesAtom).get(environmentId) ?? NO_PROVIDER_ENTRIES;
  const threadRef = scopeThreadRef(environmentId, shell.id);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  // The thread's own status can hide the failure, and reading the thread does not deal with it.
  const failed = reason === "failed";
  const thread = presentThreadShell(
    environmentId,
    failed ? { ...shell, status: "failed" } : shell,
    pendingSubagentRequest,
  );
  const { title } = thread;
  const { status, topStatus } = resolveSidebarThreadStatus(
    thread,
    failed ? undefined : resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
    null,
    gt,
  );
  const pullRequest = typeof reason === "object" ? reason?.pullRequest : undefined;
  const stopped =
    group === "idle" && (shell.status === "interrupted" || shell.status === "cancelled");
  const resolve = async (resolved: boolean) => {
    const result = await (resolved ? settleThread(threadRef) : unsettleThread(threadRef));
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not update the thread`,
        description: atomCommandFailureMessage(result, await getMessages()),
      }),
    );
  };
  return (
    <div
      ref={asked && asking !== null && asking.cards.length > 0 ? scrollIntoView : undefined}
      data-worker-row
      className={cn("rounded-md", isOpen ? "bg-sidebar-row-active" : undefined)}
    >
      <div
        className={cn(
          "flex min-w-0 items-center gap-1 rounded-md pr-2 hover:bg-accent/50",
          // The worker's name stays in view while its question scrolls.
          isOpen ? "sticky -top-3 z-10 bg-popover hover:bg-popover" : undefined,
        )}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => onOpenThread(shell.id)}
        >
          <span className="flex h-5 w-full min-w-0 items-center gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-sm",
                group === "resolved" ? "text-muted-foreground" : "font-medium",
              )}
              dir={textDirection(title)}
            >
              {title}
            </span>
            <span className="shrink-0 text-xs text-secondary-label tabular-nums">
              {topStatus ? (
                <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
              ) : (
                <RelativeTime timestamp={activityAt} />
              )}
            </span>
          </span>
          <span className="flex h-4 w-full min-w-0 items-center gap-1.5 text-xs text-secondary-label">
            <SidebarProviderStack thread={thread} providerEntryByInstanceId={providerEntries} />
            {pullRequest === undefined ? null : (
              <span className="flex shrink-0 items-center gap-1">
                <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
                {gt`PR #${{ number: String(pullRequest) }}`}
              </span>
            )}
            {stopped ? (
              <span className="shrink-0">
                <T context="a thread whose last run was stopped">Stopped</T>
              </span>
            ) : null}
            {thread.branch ? (
              <span className="flex min-w-0 items-center gap-1">
                <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
                <MiddleTruncate value={thread.branch} className="flex min-w-0" />
              </span>
            ) : null}
            {topStatus ? (
              <span className="ml-auto shrink-0 tabular-nums">
                <RelativeTime timestamp={activityAt} />
              </span>
            ) : null}
          </span>
        </button>
        {saving ? (
          <Spinner size="sm" />
        ) : workerAsksHere(worker) ? (
          <Button
            size="xs"
            variant={isOpen ? "ghost-muted" : "outline"}
            aria-expanded={isOpen}
            aria-label={isOpen ? gt`Hide request: ${{ title }}` : gt`Answer: ${{ title }}`}
            onClick={() => onToggle(!isOpen)}
          >
            {isOpen ? (
              <T context="verb, collapses a question">Hide</T>
            ) : (
              <T context="verb, opens a question to answer it">Answer</T>
            )}
          </Button>
        ) : group === "ready" || group === "idle" ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canOperate}
            aria-label={gt`Settle: ${{ title }}`}
            onClick={() => void resolve(true)}
          >
            <T>Settle</T>
          </Button>
        ) : group === "resolved" ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canOperate}
            aria-label={gt`Reopen: ${{ title }}`}
            onClick={() => void resolve(false)}
          >
            <T>Reopen</T>
          </Button>
        ) : null}
      </div>
      {asking !== null ? (
        <WorkerRequests
          asking={asking}
          isNew={isNew}
          advanced={advanced}
          worker={thread}
          coordinatorRef={coordinatorRef}
          onOpenThread={onOpenThread}
        />
      ) : null}
    </div>
  );
}

function SharedTextTab({
  threadRef,
  tab,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly tab: "memory" | "instructions";
}) {
  const m = useMessages();
  const details = useEnvironmentQuery(
    serverEnvironment.initiativeDetailsLive({
      environmentId: threadRef.environmentId,
      input: { id: threadRef.threadId },
    }),
    m,
  );
  if (details.data === null) {
    return <PanelMessage>{details.error ?? <Spinner size="sm" />}</PanelMessage>;
  }
  return tab === "memory" ? (
    <MemoryTab threadRef={threadRef} details={details.data} />
  ) : (
    <InstructionsTab threadRef={threadRef} details={details.data} />
  );
}

/** Runs one save at a time and shows why one failed. */
function useSave(
  action: Extract<InitiativeAction, "save-instructions" | "save-memory">,
  initiativeId: ThreadId,
) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const save = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setSaving(true);
    const result = await command();
    setSaving(false);
    if (result._tag !== "Failure") return true;
    const messages = await getMessages();
    const failure = describeInitiativeFailure(
      {
        action,
        initiativeId,
        cause: result.cause,
        appVersion: APP_VERSION,
        time: new Date().toISOString(),
      },
      messages,
    );
    showInitiativeFailure(
      failure.kind === "lost" ? messages(INITIATIVE_FAILURE_TITLES.lost) : gt`Could not save`,
      failure,
    );
    return false;
  };
  return { saving, save };
}

function MemoryTab({
  threadRef,
  details,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly details: InitiativeDetails;
}) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const [{ memory: draft }, changeDraft] = useInitiativeDraft(threadRef);
  const saveMemory = useAtomCommand(serverEnvironment.saveInitiativeMemory, {
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    serverEnvironment.saveInitiativeMemory.permissionAtom(environmentId),
  );
  const { saving, save } = useSave("save-memory", threadId);
  const dirty = draft !== undefined && draft.text !== details.memory;
  const changed = dirty && !saving && draft.revision !== details.memoryRevision;
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <p className="text-xs text-muted-foreground">
        <T>
          MEMORY.md, the notes that every worker starts with. The coordinator and its workers add to
          it.
        </T>
      </p>
      <Textarea
        aria-label={gt`Initiative memory`}
        rows={16}
        disabled={saving}
        readOnly={!canOperate}
        value={draft?.text ?? details.memory}
        onChange={(event) => {
          const text = event.target.value;
          changeDraft({
            memory:
              text === details.memory
                ? undefined
                : { text, revision: draft?.revision ?? details.memoryRevision },
          });
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        {changed ? (
          <>
            <p className="text-sm text-warning-foreground" role="status">
              <T>MEMORY.md changed</T>
            </p>
            <Button
              size="sm"
              variant="outline"
              title={gt`Drops your edits and shows the new text.`}
              onClick={() => changeDraft({ memory: undefined })}
            >
              <T context="show the newer text of a file">Reload</T>
            </Button>
          </>
        ) : null}
        <span className="flex-1" />
        <Button
          size="sm"
          disabled={!dirty || changed || saving || !canOperate}
          onClick={async () => {
            if (draft === undefined) return;
            const input = { id: threadId, text: draft.text, expectedRevision: draft.revision };
            if (await save(() => saveMemory({ environmentId, input }))) {
              changeDraft({ memory: undefined });
            }
          }}
        >
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}

function InstructionsTab({
  threadRef,
  details,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly details: InitiativeDetails;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { environmentId, threadId } = threadRef;
  const [{ instructions: draft }, changeDraft] = useInitiativeDraft(threadRef);
  const setInstructions = useAtomCommand(serverEnvironment.setInitiativeInstructions, {
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    serverEnvironment.setInitiativeInstructions.permissionAtom(environmentId),
  );
  const { saving, save } = useSave("save-instructions", threadId);
  const text = draft ?? details.instructions;
  const max = INITIATIVE_INSTRUCTIONS_MAX_CHARS.toLocaleString(locale);
  const tooLong = text.length > INITIATIVE_INSTRUCTIONS_MAX_CHARS;
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <p className="text-xs text-muted-foreground">
        <T>Rules for this initiative. Workers started after you save get the new text.</T>
      </p>
      <Textarea
        aria-label={gt`Initiative instructions`}
        aria-invalid={tooLong}
        rows={16}
        disabled={saving}
        readOnly={!canOperate}
        value={text}
        onChange={(event) =>
          changeDraft({
            instructions:
              event.target.value === details.instructions ? undefined : event.target.value,
          })
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        {tooLong ? (
          <p className="text-sm text-destructive" role="alert">
            {gt`Instructions can be at most ${{ max }} characters.`}
          </p>
        ) : null}
        <span className="flex-1" />
        <span className="text-xs text-muted-foreground tabular-nums">
          {text.length.toLocaleString(locale)} / {max}
        </span>
        <Button
          size="sm"
          disabled={text === details.instructions || tooLong || saving || !canOperate}
          onClick={async () => {
            const input = { id: threadId, instructions: text };
            if (await save(() => setInstructions({ environmentId, input }))) {
              changeDraft({ instructions: undefined });
            }
          }}
        >
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}

function ScheduledTasksTab({
  threadRef,
  initiative,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
}) {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const { projectId } = initiative;
  const [editor, setEditor] = useState<{ readonly task: ScheduledTask | null } | null>(null);
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    m,
  );
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const group = useSettingsProjectGroups().find(({ memberProjects }) =>
    memberProjects.some(
      (member) => member.environmentId === environmentId && member.id === projectId,
    ),
  );
  const tasks = query.data?.tasks.filter((task) => task.threadId === threadId) ?? [];
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          <T>Each task sends its prompt to this chat. None run while the initiative is paused.</T>
        </p>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate}
          onClick={() => setEditor({ task: null })}
        >
          <PlusIcon />
          <T>New task</T>
        </Button>
      </div>
      {query.data === null ? (
        <PanelMessage>{query.error ?? <Spinner size="sm" />}</PanelMessage>
      ) : tasks.length === 0 ? (
        <PanelMessage>
          <T>No scheduled tasks yet</T>
        </PanelMessage>
      ) : (
        <SettingsGroup>
          {tasks.map((task) => (
            <ScheduledTaskRow
              key={task.id}
              environmentId={environmentId}
              task={task}
              timeZone={query.data?.timeZone}
              onEdit={() => setEditor({ task })}
            />
          ))}
        </SettingsGroup>
      )}
      {editor === null ? null : (
        <SettingsScopeProvider
          search={{ machine: environmentId, ...(group ? { project: group.projectKey } : {}) }}
          onChange={() => {}}
        >
          <ScheduledTaskEditorDialog
            initialEnvironmentId={environmentId}
            finalFocus={undefined}
            task={editor.task}
            template={{
              projectId,
              threadId,
              savedThreadId: threadId,
              threadMode: "continue",
            }}
            onClose={() => setEditor(null)}
          />
        </SettingsScopeProvider>
      )}
    </div>
  );
}
