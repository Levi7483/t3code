import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  describeInitiativeFailure,
  type InitiativeAction,
} from "@t3tools/client-runtime/initiative-failure";
import {
  groupInitiativeWorkers,
  initiativeWorkers,
  type InitiativeGroup,
  type InitiativeWorkerReason,
} from "@t3tools/client-runtime/initiative-overview";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_INSTRUCTIONS_MAX_CHARS,
  type Initiative,
  type InitiativeDetails,
} from "@t3tools/contracts/initiative";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, type Msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { APP_VERSION } from "~/branding";
import { useThreadActions } from "~/hooks/useThreadActions";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useInitiative } from "~/state/initiatives";
import { branchPullRequestStateAtom } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { ScheduledTaskEditorDialog, ScheduledTaskRow } from "../settings/ScheduledTasksSettings";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { InitiativeStatusBadge } from "./InitiativeStatusBadge";
import { useInitiativeDraft } from "./initiativeDrafts";
import { InitiativeNotice } from "./InitiativeNotice";
import { showInitiativeFailure } from "./showInitiativeFailure";
import { INITIATIVE_FAILURE_TITLES, useInitiativeActions } from "./useInitiativeActions";

const TABS = ["threads", "memory", "instructions", "tasks"] as const;
type Tab = (typeof TABS)[number];

const TAB_LABELS: Record<Tab, string | Msg> = {
  threads: msg("Threads"),
  memory: msg({ context: "an initiative's shared notes" })`Memory`,
  instructions: msg("Instructions"),
  tasks: msg("Scheduled tasks"),
};

const GROUP_LABELS: Record<InitiativeGroup, string | Msg> = {
  waiting: msg("Waiting on you"),
  ready: msg("Ready for review"),
  working: msg({ context: "threads that are running" })`Working`,
  idle: msg({ context: "threads that are not running" })`Idle`,
  resolved: msg({ context: "threads that are done" })`Resolved`,
};

const REASON_LABELS = {
  approval: msg("Needs your approval"),
  answer: msg("Needs your answer"),
  failed: msg({ context: "a thread whose last run failed" })`Failed`,
  limited: msg("Usage limit reached"),
} as const;

function PanelMessage({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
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
  const [tab, setTab] = useState<Tab>("threads");
  const { busy, disabled, noticeAreaRef, change, confirmAndDelete } = useInitiativeActions(
    threadRef.environmentId,
    initiative,
  );
  const { name, status } = initiative;
  return (
    <div ref={noticeAreaRef} className="flex min-h-0 flex-1 flex-col">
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
            if (picked) setTab(picked);
          }}
        >
          {TABS.map((entry) => (
            <Toggle key={entry} value={entry}>
              {m(TAB_LABELS[entry])}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {tab === "threads" ? (
        <WorkersTab threadRef={threadRef} />
      ) : tab === "tasks" ? (
        <ScheduledTasksTab threadRef={threadRef} initiative={initiative} />
      ) : (
        <SharedTextTab threadRef={threadRef} tab={tab} />
      )}
    </div>
  );
}

const workerGroupsAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  const { environmentId, threadId } = threadRef;
  return Atom.make((get) =>
    groupInitiativeWorkers(
      initiativeWorkers(threadId, get(environmentThreadShells.descendantSubagentsAtom(threadRef))),
      get(environmentThreadShells.pendingSubagentRequestsAtom(environmentId)),
      (pullRequest) => get(branchPullRequestStateAtom(environmentId, pullRequest)),
    ),
  );
});

function WorkersTab({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  useOpenThreadFamily(threadRef, true);
  const familyRead = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const groups = useAtomValue(workerGroupsAtom(threadKey(threadRef)));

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
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
      {groups.map(({ group, workers: rows }) => (
        <section key={group} className="space-y-1">
          <h3 className="px-2 text-xs font-medium text-muted-foreground">
            {m(GROUP_LABELS[group])} ({rows.length})
          </h3>
          {rows.map(({ shell, reason, activityAt }) => (
            <WorkerRow
              key={shell.id}
              environmentId={environmentId}
              shell={shell}
              group={group}
              reason={reason}
              activityAt={activityAt}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

function WorkerRow({
  environmentId,
  shell,
  group,
  reason,
  activityAt,
}: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly shell: OrchestrationV2ThreadShell;
  readonly group: InitiativeGroup;
  readonly reason: InitiativeWorkerReason;
  readonly activityAt: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { settleThread, unsettleThread } = useThreadActions();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // The row moves group at once. Until the server has the change, there is nothing to undo yet.
  const saving = useAtomValue(threadEnvironment.pendingThreadIdsAtom(environmentId), (pending) =>
    pending.has(shell.id),
  );
  const threadRef = scopeThreadRef(environmentId, shell.id);
  const title = formatSubagentDisplayTitle(shell.title);
  const reasonText =
    reason === null
      ? null
      : typeof reason === "string"
        ? m(REASON_LABELS[reason])
        : gt`PR #${{ number: String(reason.pullRequest) }}`;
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
    <div className="flex min-w-0 items-center gap-2 rounded-md pr-2 text-sm hover:bg-accent/50">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          })
        }
      >
        <span className="min-w-0 flex-1 truncate" dir={textDirection(title)}>
          {title}
        </span>
        {reasonText === null ? null : (
          <span className="shrink-0 text-xs text-muted-foreground">{reasonText}</span>
        )}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          <RelativeTime timestamp={activityAt} />
        </span>
      </button>
      {saving ? (
        <Spinner size="sm" />
      ) : group === "ready" || group === "idle" ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!canOperate}
          aria-label={gt`Mark resolved: ${{ title }}`}
          onClick={() => void resolve(true)}
        >
          <T>Mark resolved</T>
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
