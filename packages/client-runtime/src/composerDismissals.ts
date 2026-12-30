import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentThreadShell } from "./state/shell.ts";
import type { RuntimeSubagent } from "./state/subagentRuntime.ts";
import type { ChildThreadApproval } from "./state/threadRequests.ts";

export interface ComposerCard {
  readonly key: string;
  readonly version: string;
}

export function workerCard(
  parent: ScopedThreadRef | null,
  { thread, approval }: ChildThreadApproval,
): ComposerCard {
  return {
    key: JSON.stringify([
      "worker",
      parent?.environmentId,
      parent?.threadId,
      thread.environmentId,
      thread.threadId,
      approval.requestId,
    ]),
    version: JSON.stringify([approval.createdAt, approval.responseCapability]),
  };
}

export function createComposerDismissals(
  read: () => string | null | undefined,
  write: (value: string) => void,
) {
  const listeners = new Set<() => void>();
  const load = () => {
    try {
      const saved: unknown = JSON.parse(read() ?? "{}");
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        return new Map(
          Object.entries(saved).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
    } catch {}
    return new Map<string, string>();
  };
  let saved: ReadonlyMap<string, string> | undefined;
  const getSnapshot = () => (saved ??= load());
  const notify = () => listeners.forEach((listener) => listener());
  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reload() {
      saved = undefined;
      notify();
    },
    set(cards: readonly ComposerCard[], hidden: boolean) {
      const next = new Map(getSnapshot());
      for (const { key, version } of cards) {
        if (hidden || next.get(key) === version) next.delete(key);
        if (hidden) next.set(key, version);
      }
      // Bound old request IDs without treating a reconnect or an unloaded thread as resolution.
      saved = new Map([...next].slice(-512));
      try {
        write(JSON.stringify(Object.fromEntries(saved)));
      } catch {
        // A device with storage disabled keeps this session's choices.
      }
      notify();
    },
  };
}

export function visibleApprovals(
  approvals: readonly ChildThreadApproval[],
  thread: ScopedThreadRef | null,
  saved: ReadonlyMap<string, string>,
) {
  return approvals.filter((entry) => {
    const { key, version } = workerCard(thread, entry);
    return saved.get(key) !== version;
  });
}

export function workflowCard(thread: ScopedThreadRef, workflow: RuntimeSubagent): ComposerCard {
  return {
    key: JSON.stringify(["workflow", thread.environmentId, thread.threadId, workflow.id]),
    // firstSeenAt falls back to updatedAt, which advances with every progress report.
    version: JSON.stringify([workflow.startedAt, workflow.status]),
  };
}

export function handoffCard(thread: EnvironmentThreadShell): ComposerCard {
  return {
    key: JSON.stringify(["handoff", thread.environmentId, thread.id]),
    version: JSON.stringify([thread.handoff?.handoffId, thread.handoff?.state]),
  };
}

export function limitCard(
  thread: EnvironmentThreadShell,
  resetAt: string | null,
  resetPassed: boolean,
  displayPassed: boolean,
): ComposerCard {
  return {
    key: JSON.stringify(["limit", thread.environmentId, thread.id]),
    version: JSON.stringify([
      thread.latestRun?.runId,
      thread.runtime?.lastErrorCode,
      resetAt,
      resetPassed,
      displayPassed,
      thread.limitRecovery?.autoResume,
      thread.snoozedUntil,
      thread.settledOverride,
    ]),
  };
}

export function cloneVersion(clone: ProjectCloneSnapshot) {
  return JSON.stringify([clone.startedAt, clone.phase, clone.stalled]);
}

export function cloneCard(
  scope: string | null,
  environmentId: string,
  clone: ProjectCloneSnapshot,
): ComposerCard {
  return {
    key: JSON.stringify(["clone", environmentId, scope, clone.projectId]),
    version: cloneVersion(clone),
  };
}
