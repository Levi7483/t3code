import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativePlanApproveInput } from "@t3tools/contracts/initiativePlan";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { getMessages } from "gt-react";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { initiativeQueueAtom, initiativeTasksAtom } from "~/state/initiativeTasks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { showInitiativeFailure } from "./showInitiativeFailure";
import {
  INITIATIVE_TASK_FAILURE_TITLES,
  showInitiativeTaskFailure,
} from "./useInitiativeTaskChanges";

interface SendBackForm {
  readonly ids: ReadonlyArray<InitiativeTaskId>;
  readonly note: string;
  readonly sending: boolean;
}

interface WantedLimit {
  readonly value: number;
  readonly sending: boolean;
  /** The server's limit when it accepted this one. Until that changes, the list is the older. */
  readonly over: number | null;
}

interface PlanState {
  /** The tasks whose approval, withdrawal or return is not in yet. */
  readonly pending: ReadonlyArray<InitiativeTaskId>;
  /** Why a task that still waits for approval was refused last. */
  readonly refused: Readonly<Record<InitiativeTaskId, string | undefined>>;
  /** Null while nothing is being chosen to send back. */
  readonly form: SendBackForm | null;
  readonly limit: WantedLimit | null;
}

const NOTHING_ASKED: PlanState = { pending: [], refused: {}, form: null, limit: null };

// Outside the components, as the panel and the chat both show it, and either can close.
const usePlanStates = create<{
  readonly byThread: Readonly<Record<string, PlanState | undefined>>;
}>(() => ({ byThread: {} }));

const planState = (key: string) => usePlanStates.getState().byThread[key] ?? NOTHING_ASKED;

const setPlanState = (key: string, next: Partial<PlanState>) =>
  usePlanStates.setState(({ byThread }) => ({
    byThread: { ...byThread, [key]: { ...(byThread[key] ?? NOTHING_ASKED), ...next } },
  }));

const without = (refused: PlanState["refused"], ids: ReadonlyArray<InitiativeTaskId>) =>
  Object.fromEntries(
    Object.entries(refused).filter(([id]) => !ids.includes(id as InitiativeTaskId)),
  );

/** Runs one request about these tasks. Null when it failed, which it has then shown. */
async function decide<A>(
  key: string,
  initiativeId: ThreadId,
  what: "approve" | "withdraw" | "sendBack",
  ids: ReadonlyArray<InitiativeTaskId>,
  request: () => Promise<AtomCommandResult<A, unknown>>,
): Promise<{ readonly value: A } | null> {
  const { pending, refused } = planState(key);
  setPlanState(key, { pending: [...pending, ...ids], refused: without(refused, ids) });
  const result = await request();
  setPlanState(key, { pending: planState(key).pending.filter((id) => !ids.includes(id)) });
  if (result._tag !== "Failure") return result;
  void showInitiativeTaskFailure(what, "change-plan", initiativeId, result);
  return null;
}

/** Shows a refusal on the task's row where there is one, and otherwise as a message of its own. */
async function showRefusals(
  key: string,
  refusals: ReadonlyArray<{ readonly id: InitiativeTaskId; readonly message: string }>,
) {
  const tasks = appAtomRegistry.get(initiativeTasksAtom(key)) ?? [];
  const waiting = new Set(tasks.filter(awaitsApproval).map(({ id }) => id));
  const onRow = refusals.filter(({ id }) => waiting.has(id));
  setPlanState(key, {
    refused: {
      ...planState(key).refused,
      ...Object.fromEntries(onRow.map(({ id, message }) => [id, message])),
    },
  });
  const others = refusals.filter(({ id }) => !waiting.has(id));
  if (others.length === 0) return;
  const messages = await getMessages();
  for (const message of new Set(others.map((refusal) => refusal.message))) {
    showInitiativeFailure(messages(INITIATIVE_TASK_FAILURE_TITLES.approve), {
      kind: "known",
      message,
      workers: [],
      report: null,
    });
  }
}

/** Saves the limit wanted last, one request at a time. What came of an earlier one is not shown. */
async function saveLimit(
  key: string,
  initiativeId: ThreadId,
  save: (limit: number) => Promise<AtomCommandResult<unknown, unknown>>,
) {
  let sent: number;
  let result: AtomCommandResult<unknown, unknown>;
  do {
    sent = planState(key).limit!.value;
    result = await save(sent);
  } while (planState(key).limit!.value !== sent);
  if (result._tag === "Failure") {
    setPlanState(key, { limit: null });
    void showInitiativeTaskFailure("limit", "set-worker-limit", initiativeId, result);
    return;
  }
  const over = appAtomRegistry.get(initiativeQueueAtom(key))?.limit ?? null;
  setPlanState(key, { limit: { value: sent, sending: false, over } });
}

/**
 * What the user decides about an initiative's plan, shared by every place that shows it. Approve
 * with the fingerprint a task was drawn with, never with one read at the click.
 */
export function usePlanActions(threadRef: ScopedThreadRef) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const { pending, refused, form } = usePlanStates(
    ({ byThread }) => byThread[key] ?? NOTHING_ASKED,
  );
  const options = { reportFailure: false };
  const approveTasks = useAtomCommand(serverEnvironment.approveInitiativePlan, options);
  const withdrawTask = useAtomCommand(serverEnvironment.withdrawInitiativePlan, options);
  const sendTasksBack = useAtomCommand(serverEnvironment.sendBackInitiativePlan, options);

  return {
    pending,
    refused,
    form,
    approve: async (tasks: InitiativePlanApproveInput["tasks"]) => {
      const busy = planState(key).pending;
      const free = tasks.filter(({ id }) => !busy.includes(id));
      if (free.length === 0) return;
      const ids = free.map(({ id }) => id);
      const reply = await decide(key, initiativeId, "approve", ids, () =>
        approveTasks({ environmentId, input: { initiativeId, tasks: free } }),
      );
      const refusals = reply?.value.results.flatMap((result) =>
        result.refused === null ? [] : [{ id: result.id, message: result.refused.message }],
      );
      if (refusals !== undefined && refusals.length > 0) await showRefusals(key, refusals);
    },
    withdraw: async (id: InitiativeTaskId) => {
      if (planState(key).pending.includes(id)) return;
      await decide(key, initiativeId, "withdraw", [id], () =>
        withdrawTask({ environmentId, input: { initiativeId, id } }),
      );
    },
    sendBack: async (ids: ReadonlyArray<InitiativeTaskId>, text: string) => {
      const current = planState(key).form;
      if (current?.sending === true || ids.length === 0) return;
      setPlanState(key, { form: { ids, note: text, sending: true } });
      const note = text.trim();
      const reply = await decide(key, initiativeId, "sendBack", ids, () =>
        sendTasksBack({
          environmentId,
          input: { initiativeId, ids, ...(note === "" ? {} : { note }) },
        }),
      );
      setPlanState(key, { form: reply === null ? { ids, note: text, sending: false } : null });
    },
    /** Shows what is chosen to send back, or null to stop choosing. */
    setForm: (next: Pick<SendBackForm, "ids" | "note"> | null) => {
      if (planState(key).form?.sending === true) return;
      setPlanState(key, { form: next && { ...next, sending: false } });
    },
    /** Drops what belonged to tasks that no longer wait for approval. */
    forget: (waiting: ReadonlyArray<InitiativeTaskId>) => {
      const current = planState(key);
      const gone = (Object.keys(current.refused) as Array<InitiativeTaskId>).filter(
        (id) => !waiting.includes(id),
      );
      const keepsForm = waiting.length > 0 || current.form?.sending === true;
      setPlanState(key, {
        refused: without(current.refused, gone),
        ...(keepsForm ? {} : { form: null }),
      });
    },
  };
}

/** The worker limit as the user last set it, until the server's is newer. */
export function useWorkerLimit(threadRef: ScopedThreadRef, saved: number) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const wanted = usePlanStates(({ byThread }) => byThread[key]?.limit ?? null);
  const save = useAtomCommand(serverEnvironment.setInitiativeWorkerLimit, { reportFailure: false });
  return {
    limit: wanted !== null && (wanted.sending || wanted.over === saved) ? wanted.value : saved,
    setLimit: (value: number) => {
      const isSaving = planState(key).limit?.sending === true;
      setPlanState(key, { limit: { value, sending: true, over: null } });
      if (isSaving) return;
      void saveLimit(key, initiativeId, (limit) =>
        save({ environmentId, input: { initiativeId, limit } }),
      );
    },
  };
}

/** Whether the user may decide about plans in this environment. */
export const useCanDecidePlan = (threadRef: ScopedThreadRef) =>
  useAtomValue(serverEnvironment.approveInitiativePlan.permissionAtom(threadRef.environmentId));
