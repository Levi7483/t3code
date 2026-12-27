import { getMessages, msg, mSource } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { isPlainTextQuestionId } from "@t3tools/shared/plainTextQuestion";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { isWindowsPlatform } from "../lib/utils";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { decidesOnItsOwn, readRunEnd } from "../state/initiativeRuns";
import { initiativeIdsAtom } from "../state/initiatives";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { RUN_END_REASONS } from "./initiatives/runEndReasons";
import { toastManager } from "./ui/toast";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
  /** A worker's question, which stays on screen when its coordinator's next run ends. */
  readonly workerQuestion?: boolean;
  /** Its workers' questions that are open now. */
  readonly questionIds?: ReadonlyArray<string>;
  /** Its autonomous run ended by itself. The turn that shows this is only what came after. */
  readonly runEnd?: Awaited<ReturnType<typeof readRunEnd>>;
}

/** A thread's own notifications replace each other, and never one of a worker's question. */
const notificationTags = (environmentId: EnvironmentId, threadId: ThreadId) => {
  const own = threadNotificationTag(environmentId, threadId);
  return { own, workerQuestion: `${own}-question` };
};

/** How long an initiative that runs on its own gets to answer a question before the user hears of it. */
const RUN_ANSWER_GRACE_MS = 4_000;

type ToastId = ReturnType<typeof toastManager.add>;

const RESTING_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** No run is working or queued, and no background work holds the last run's completion. */
const isAtRest = (thread: OrchestrationV2ThreadShell) =>
  RESTING_STATUSES.has(thread.status) && (thread.pendingBackgroundTasks ?? []).length === 0;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  /** Workers' questions already alerted, or open when the environment's threads were first seen. */
  seenQuestions: Set<string> | null;
  /** The ends of autonomous runs already alerted. */
  readonly seenRunEnds: Set<string>;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      notification: Notification;
      visitedAtMs: number;
    }
  >();
  const badged = new Set<string>();
  const macDesktop = window.desktopBridge?.getClientPlatform() === "darwin";
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let notificationSequence = 0;
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`);

  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  /** Whether the main window shows the thread: on its own route, or a side chat as the open panel tab. */
  const isOnScreen = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const active = activeThread();
    if (active.environmentId !== environmentId || active.threadId === undefined) return false;
    if (active.threadId === thread.id) return true;
    if (thread.lineage.sideChat !== true) return false;
    const activeRef = { environmentId, threadId: active.threadId };
    if (isThreadPoppedOut(activeRef)) return false;
    const surface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeRef,
    );
    return surface?.kind === "thread" && surface.threadId === thread.id;
  };
  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  const forgetNotification = (tag: string, notification: Notification) => {
    if (pending.get(tag)?.notification !== notification) return;
    pending.delete(tag);
    if (badged.delete(tag)) setNotificationBadge(badged.size);
  };
  const trackNotification = (
    environmentId: EnvironmentId,
    thread: EnvironmentThreadShell,
    tag: string,
    notification: Notification,
  ) => {
    pending.get(tag)?.notification.close();
    pending.set(tag, {
      environmentId,
      threadId: thread.id,
      notification,
      visitedAtMs: visitedAtMs(thread),
    });
    badged.add(tag);
    setNotificationBadge(badged.size);
    if (macDesktop) {
      notification.addEventListener("close", () => forgetNotification(tag, notification));
    }
  };
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    for (const tag of Object.values(notificationTags(environmentId, thread.id))) {
      const entry = pending.get(tag);
      if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) continue;
      // Refocusing the already-open thread also marks it visited.
      if (macDesktop) {
        if (
          (document.hasFocus() && isOnScreen(environmentId, thread)) ||
          isThreadPopoutFocused(entry)
        )
          continue;
      }
      entry.notification.close();
      forgetNotification(tag, entry.notification);
    }
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const closeMatchingNotifications = (shouldClose: (key: string) => boolean) => {
    closeToasts(shouldClose);
    const count = badged.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  };
  const closeOpenedThreadNotifications = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    if (macDesktop) {
      for (const tag of Object.values(notificationTags(environmentId, threadId))) {
        const entry = pending.get(tag);
        if (entry && !badged.has(tag)) {
          entry.notification.close();
          forgetNotification(tag, entry.notification);
        }
      }
    }
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeMatchingNotifications(shouldClose);
  };
  const clearBadge = () => {
    badged.clear();
    setNotificationBadge(0);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    clearBadge();
  };
  // macOS can focus T3 before Notification Center finishes delivery. Withdrawing then
  // leaves an empty banner with no click target. Let the user open or dismiss it.
  const clearOnFocus = macDesktop ? clearBadge : clearPending;

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    m: MessageResolver,
  ) => {
    const { thread, status, runEnd = null } = state;
    if (
      !inProjectScope(environmentId, thread) ||
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode, inAppNotificationsEnabled, notificationsOnlyWhenNeeded } =
      getClientSettings();
    // Only when needed quiets sounds and system notifications for finished turns; toasts are their own setting.
    const mode =
      kind === "completion" &&
      runEnd === null &&
      !resolveThreadAlertKinds(notificationsOnlyWhenNeeded).notifyOnCompletion
        ? "off"
        : notificationMode;
    const body =
      runEnd === null ? thread.title : `${thread.title}: ${m(RUN_END_REASONS[runEnd.reason])}`;
    const title =
      runEnd !== null
        ? m(msg("Autonomous run ended"))
        : kind === "completion"
          ? m(msg("Thread completed"))
          : status === "approval"
            ? m(msg("Approval needed"))
            : status === "limited"
              ? m(msg("Usage limit reached"))
              : status === "failed"
                ? m(msg("Thread failed"))
                : status === "request"
                  ? m(msg("Guest request"))
                  : m(msg("Input needed"));
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const threadRef = { environmentId, threadId: thread.id };
    // A thread watched in its own focused window needs no toast or OS notification.
    if (isThreadPopoutFocused(threadRef)) return;
    const openThread = () =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: resolveThreadOpenRoute(threadRef, thread, false),
      });
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      // The main window has only a placeholder for a popped-out thread.
      (!isOnScreen(environmentId, thread) || isThreadPoppedOut(threadRef))
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            openThread();
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const windows = isWindowsPlatform(navigator.platform);
    const tags = notificationTags(environmentId, thread.id);
    const tag = state.workerQuestion ? tags.workerQuestion : tags.own;
    try {
      const notification = new Notification(title, {
        body,
        // Closing the previous banner must not withdraw its replacement with the same native ID.
        tag: windows || macDesktop ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && windows,
      });
      trackNotification(environmentId, thread, tag, notification);
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(tag, notification);
        if (revealThreadPopout(threadRef)) return;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openThread();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  /** False for a question that the initiative answered itself in the meantime. */
  const leftForUser = async (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    state: NotificationState,
  ) => {
    const threadId = state.thread.id;
    const isQuestion = state.status === "input";
    if (!isQuestion || !registry.get(initiativeIdsAtom(environmentId)).has(threadId)) return true;
    if (!(await decidesOnItsOwn(registry, { environmentId, threadId }))) return true;
    await new Promise((resolve) => setTimeout(resolve, RUN_ANSWER_GRACE_MS));
    const current = entry.previous.get(threadId);
    return state.workerQuestion
      ? state.questionIds?.some((id) => current?.questionIds?.includes(id)) === true
      : current?.attention === state.attention;
  };

  const unseenRunEnd = async (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    { thread }: NotificationState,
  ) => {
    const ref = { environmentId, threadId: thread.id };
    const runEnd = await readRunEnd(registry, ref, visitedAtMs(thread));
    const key = `${thread.id} ${runEnd?.at}`;
    if (runEnd === null || entry.seenRunEnds.has(key)) return null;
    entry.seenRunEnds.add(key);
    return runEnd;
  };

  const announce = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    state: NotificationState,
    kind: ThreadNotificationKind,
  ) =>
    void leftForUser(environmentId, entry, state).then(async (isLeft) => {
      const m = await getMessages();
      const isInitiative = registry.get(initiativeIdsAtom(environmentId)).has(state.thread.id);
      const runEnd =
        isInitiative && (kind === "completion" || ["limited", "failed"].includes(state.status))
          ? await unseenRunEnd(environmentId, entry, state)
          : null;
      if (!isLeft || watched.get(environmentId) !== entry) return;
      const current = entry.previous.get(state.thread.id);
      if (current && visitedAtMs(current.thread) <= visitedAtMs(state.thread)) {
        present(environmentId, { ...state, runEnd }, kind, m);
      }
    });

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const seenQuestions = (entry.seenQuestions ??= new Set(
      threads.flatMap(({ pendingRuntimeRequest }) => pendingRuntimeRequest?.id ?? []),
    ));
    const workerQuestionIds = (threadId: ThreadId) =>
      registry.get(initiativeIdsAtom(environmentId)).has(threadId)
        ? registry
            .get(environmentThreadShells.childThreadInputsAtom({ environmentId, threadId }))
            .flatMap(({ source }) =>
              source.pendingRuntimeRequest?.kind === "user_input" &&
              (source.lineage.parentThreadId === threadId ||
                isPlainTextQuestionId(source.pendingRuntimeRequest.id))
                ? [source.pendingRuntimeRequest.id]
                : [],
            )
        : [];
    const asked: Array<NotificationState> = [];
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      const sideChat = rawThread.lineage.sideChat === true;
      if (
        !sideChat &&
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      // A side chat first seen at rest has nothing to announce, so it is tracked from its next run.
      if (sideChat && prior === undefined && isAtRest(rawThread)) continue;
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const questionIds = subagentRequest === "user_input" ? workerQuestionIds(rawThread.id) : [];
      // A worker's question can stay open across many of its coordinator's runs, so it alerts
      // by its own id and the coordinator's runs alert as if it weren't there.
      const thread = presentThreadShell(
        environmentId,
        rawThread,
        questionIds.length > 0 ? null : subagentRequest,
      );
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // A side chat's requests notify through its parent.
      const needsAttention =
        status === "failed" ||
        status === "limited" ||
        (!sideChat &&
          (status === "input" ||
            status === "action" ||
            status === "request" ||
            status === "approval"));
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
        questionIds,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      const unseen = questionIds.filter((id) => !seenQuestions.has(id));
      for (const id of unseen) seenQuestions.add(id);
      if (unseen.length > 0 && prior !== undefined && thread.archivedAt === null) {
        asked.push({ ...state, status: "input", workerQuestion: true, questionIds: unseen });
      }
      closeVisitedPending(environmentId, thread);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet:
          state.raw.latestRunStopRequested === true ||
          state.raw.latestRunQuiet === true ||
          !inProjectScope(environmentId, state.thread),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
    for (const state of asked) announce(environmentId, entry, state, "input");
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      seenQuestions: null,
      seenRunEnds: new Set(),
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (state) announce(environmentId, entry, state, kind);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        const nextThreads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (nextThreads !== null) {
          // Cursor and project events keep the thread snapshot. Requests and delegated
          // visibility are subscribed separately, so changes there still get observed.
          if (threads === nextThreads) return;
          threads = nextThreads;
          observeThreads(environmentId, entry, threads);
          return;
        }
        // Clear the comparison on disconnect so a reconnect observes even the same rows.
        threads = null;
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeMatchingNotifications((key) => !activeIds.has(parseThreadKey(key).environmentId));
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearOnFocus);
      window.addEventListener("focus", clearOnFocus);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearOnFocus);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots(
      {
        projects: registry.get(environmentProjects.projectsAtom),
        settings,
        groupScratchProjects: true,
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      mSource,
    );
    const scope = resolveSidebarProjectScope({
      groups,
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useUiStateStore.subscribe((state, previous) => {
    if (state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys) syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadNotifications);
  onSettings();

  return () => {
    unsubscribeSettings();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
