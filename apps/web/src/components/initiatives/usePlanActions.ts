import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativePlanApproveInput } from "@t3tools/contracts/initiativePlan";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  initiativeTaskQueryAtom,
  initiativeTaskReadAtom,
  initiativeTasksAtom,
} from "~/state/initiativeTasks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { type UnsavedPlace, useUnsavedTasks } from "./initiativeTaskDrafts";
import { showInitiativeFailure } from "./showInitiativeFailure";
import {
  INITIATIVE_TASK_FAILURE_TITLES,
  queueApproval,
  showInitiativeTaskFailure,
} from "./useInitiativeTaskChanges";

interface SendBackForm {
  readonly ids: ReadonlyArray<InitiativeTaskId>;
  readonly note: string;
  readonly sending: boolean;
}

/** A task as it is drawn, which is what approving it approves. */
export type PlanVersion = InitiativePlanApproveInput["tasks"][number];

export interface PlanApprovable {
  /** What approving the task now sends, null while it can't be approved. */
  readonly version: PlanVersion | null;
  /** Where the user has text for it that is not saved. */
  readonly unsaved: UnsavedPlace | null;
}

interface PlanState {
  /** The tasks whose approval, withdrawal or return is not in yet. */
  readonly pending: ReadonlyArray<InitiativeTaskId>;
  /**
   * The approvals that are not refused, null until the server has accepted them, and then with the
   * read of the list that was on screen.
   */
  readonly approvals: ReadonlyMap<InitiativeTaskId, { readonly read: number | undefined } | null>;
  /** Which read of the list was on screen when the server took a task out of the queue. */
  readonly withdrawn: ReadonlyMap<InitiativeTaskId, number | undefined>;
  /** Why a task that still waits for approval was refused last. */
  readonly refused: ReadonlyMap<InitiativeTaskId, string>;
  /** Null while nothing is being chosen to send back. */
  readonly form: SendBackForm | null;
  readonly savingLimit: number | null;
  /** The limit the server accepted last, and which read of the list was on screen by then. */
  readonly acceptedLimit: { readonly value: number; readonly read: number | undefined } | null;
}

const NOTHING_ASKED: PlanState = {
  pending: [],
  approvals: new Map(),
  withdrawn: new Map(),
  refused: new Map(),
  form: null,
  savingLimit: null,
  acceptedLimit: null,
};

// Outside the components, as the panel and the chat both show it, and either can close.
const usePlanStates = create<{
  readonly byThread: Readonly<Record<string, PlanState | undefined>>;
}>(() => ({ byThread: {} }));

const planState = (key: string) => usePlanStates.getState().byThread[key] ?? NOTHING_ASKED;

const setPlanState = (key: string, next: Partial<PlanState>) =>
  usePlanStates.setState(({ byThread }) => ({
    byThread: { ...byThread, [key]: { ...(byThread[key] ?? NOTHING_ASKED), ...next } },
  }));

const without = <A>(
  entries: ReadonlyMap<InitiativeTaskId, A>,
  ids: ReadonlyArray<InitiativeTaskId>,
): ReadonlyMap<InitiativeTaskId, A> => new Map([...entries].filter(([id]) => !ids.includes(id)));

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

/** Why a task dropped on the queue is not sent for approval. */
export const NOT_SENT = {
  reordered: msg(
    "The queue changed while you were dragging, so nothing is approved. Drag the task again.",
  ),
  "earlier-failed": msg(
    "An earlier change failed, so this one wasn't sent. Nothing was approved. Try again.",
  ),
  "already-approved": msg("It was approved somewhere else in the meantime, so nothing was sent."),
};

export async function showNotSent(why: keyof typeof NOT_SENT) {
  const messages = await getMessages();
  showInitiativeFailure(
    messages(
      why === "already-approved" ? msg("Already approved") : INITIATIVE_TASK_FAILURE_TITLES.approve,
    ),
    { kind: "known", message: messages(NOT_SENT[why]), workers: [], report: null },
  );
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
    refused: new Map([
      ...planState(key).refused,
      ...onRow.map(({ id, message }) => [id, message] as const),
    ]),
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
    sent = planState(key).savingLimit!;
    result = await save(sent);
    if (result._tag !== "Failure") {
      const read = appAtomRegistry.get(initiativeTaskReadAtom(key));
      setPlanState(key, { acceptedLimit: { value: sent, read } });
    }
    // Ends a read that began before the reply, so the next list is the newer one.
    appAtomRegistry.refresh(initiativeTaskQueryAtom(key));
  } while (planState(key).savingLimit !== sent);
  setPlanState(key, { savingLimit: null });
  if (result._tag === "Failure") {
    void showInitiativeTaskFailure("limit", "set-worker-limit", initiativeId, result);
  }
}

/**
 * What the user decides about an initiative's plan, shared by every place that shows it. Approve
 * only the version that `approvable` gave when the task was drawn, never one read at the click.
 */
export function usePlanActions(threadRef: ScopedThreadRef) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const { pending, approvals, withdrawn, refused, form } = usePlanStates(
    ({ byThread }) => byThread[key] ?? NOTHING_ASKED,
  );
  const read = useAtomValue(initiativeTaskReadAtom(key));
  const unsaved = useUnsavedTasks(threadRef);
  const options = { reportFailure: false };
  const approveTasks = useAtomCommand(serverEnvironment.approveInitiativePlan, options);
  const withdrawTask = useAtomCommand(serverEnvironment.withdrawInitiativePlan, options);
  const sendTasksBack = useAtomCommand(serverEnvironment.sendBackInitiativePlan, options);

  const noteApprovals = (
    ids: ReadonlyArray<InitiativeTaskId>,
    accepted: { readonly read: number | undefined } | null,
  ) =>
    setPlanState(key, {
      approvals: new Map([
        ...planState(key).approvals,
        ...ids.map((id) => [id, accepted] as const),
      ]),
    });
  const forgetApprovals = (ids: ReadonlyArray<InitiativeTaskId>) =>
    setPlanState(key, { approvals: without(planState(key).approvals, ids) });

  /** Whether all of them were approved. Shows why where one was not. */
  const sendApproval = async (tasks: InitiativePlanApproveInput["tasks"]): Promise<boolean> => {
    const ids = tasks.map(({ id }) => id);
    const reply = await decide(key, initiativeId, "approve", ids, async () => {
      noteApprovals(ids, null);
      const result = await approveTasks({ environmentId, input: { initiativeId, tasks } });
      forgetApprovals(ids);
      if (result._tag !== "Failure") {
        const accepted = result.value.results.filter(({ refused: reason }) => reason === null);
        noteApprovals(
          accepted.map(({ id }) => id),
          { read: appAtomRegistry.get(initiativeTaskReadAtom(key)) },
        );
        // Ends a read that began before the reply, so the next list is the newer one.
        appAtomRegistry.refresh(initiativeTaskQueryAtom(key));
      }
      return result;
    });
    if (reply === null) return false;
    const refusals = reply.value.results.flatMap((result) =>
      result.refused === null ? [] : [{ id: result.id, message: result.refused.message }],
    );
    if (refusals.length > 0) await showRefusals(key, refusals);
    return refusals.length === 0;
  };

  const unanswered = [...approvals].flatMap(([id, accepted]) =>
    accepted === null || accepted.read === read ? [id] : [],
  );

  return {
    pending,
    /** The tasks whose approval is not answered, or can still be missing in the list on screen. */
    unanswered,
    /** The withdrawn tasks that the list on screen can still show in the queue. */
    withdrawn: [...withdrawn].flatMap(([id, seen]) => (seen === read ? [id] : [])),
    refused,
    form,
    /** `shown` is for a place that also shows the description: the version all of it belongs to. */
    approvable: (
      { id, plan }: InitiativeTask,
      shown?: { readonly fingerprint: string | null },
    ): PlanApprovable => {
      const fingerprint = plan?.fingerprint ?? null;
      const place = unsaved.get(id) ?? null;
      const isReady =
        place === null &&
        !pending.includes(id) &&
        !unanswered.includes(id) &&
        (shown === undefined || shown.fingerprint === fingerprint);
      return {
        version: isReady && fingerprint !== null ? { id, fingerprint } : null,
        unsaved: place,
      };
    },
    approve: async (tasks: InitiativePlanApproveInput["tasks"]) => {
      const busy = planState(key).pending;
      const free = tasks.filter(({ id }) => !busy.includes(id));
      if (free.length === 0) return;
      await sendApproval(free);
    },
    /**
     * Approves a task and places it behind `after` in the initiative's order, null for the top and
     * undefined for where it is. Nothing else can send the task until this has an answer.
     */
    approveAt: (version: PlanVersion, after: InitiativeTaskId | null | undefined) => {
      const { id } = version;
      const { pending: busy, refused: earlier } = planState(key);
      if (busy.includes(id)) return;
      setPlanState(key, { pending: [...busy, id], refused: without(earlier, [id]) });
      noteApprovals([id], null);
      const release = () => {
        setPlanState(key, { pending: planState(key).pending.filter((other) => other !== id) });
        forgetApprovals([id]);
      };
      queueApproval(
        key,
        { id, after },
        async () => {
          const tasks = appAtomRegistry.get(initiativeTasksAtom(key));
          // Approving it again would try to start it again.
          if (tasks?.find((task) => task.id === id)?.plan?.queued === true) {
            release();
            void showNotSent("already-approved");
            return false;
          }
          return sendApproval([{ ...version, ...(after === undefined ? {} : { after }) }]);
        },
        () => {
          release();
          void showNotSent("earlier-failed");
        },
      );
    },
    withdraw: async (id: InitiativeTaskId) => {
      if (planState(key).pending.includes(id)) return;
      await decide(key, initiativeId, "withdraw", [id], async () => {
        const result = await withdrawTask({ environmentId, input: { initiativeId, id } });
        if (result._tag !== "Failure") {
          const seen = appAtomRegistry.get(initiativeTaskReadAtom(key));
          setPlanState(key, { withdrawn: new Map(planState(key).withdrawn).set(id, seen) });
          // Ends a read that began before the reply, so the next list is the newer one.
          appAtomRegistry.refresh(initiativeTaskQueryAtom(key));
        }
        return result;
      });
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
  };
}

/** Drops what belonged to tasks that no longer wait for approval. Nothing while the list loads. */
export function useForgetDecided(
  threadRef: ScopedThreadRef,
  tasks: ReadonlyArray<InitiativeTask> | null,
) {
  const key = threadKey(threadRef);
  const { refused, form } = usePlanStates(({ byThread }) => byThread[key] ?? NOTHING_ASKED);
  const waiting = tasks?.filter(awaitsApproval).map(({ id }) => id);
  const gone = [...refused.keys()].filter((id) => waiting?.includes(id) === false);
  const dropsForm = waiting?.length === 0 && form?.sending === false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's list decides which tasks still wait, and neither a refusal nor a note may come back with another one
  useEffect(() => {
    if (gone.length === 0 && !dropsForm) return;
    setPlanState(key, { refused: without(refused, gone), ...(dropsForm ? { form: null } : {}) });
  });
}

/** The worker limit as the user last set it, until a list that was read after that has arrived. */
export function useWorkerLimit(threadRef: ScopedThreadRef, saved: number) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const { savingLimit, acceptedLimit } = usePlanStates(
    ({ byThread }) => byThread[key] ?? NOTHING_ASKED,
  );
  const read = useAtomValue(initiativeTaskReadAtom(key));
  const save = useAtomCommand(serverEnvironment.setInitiativeWorkerLimit, { reportFailure: false });
  const accepted = acceptedLimit?.read === read ? (acceptedLimit?.value ?? null) : null;
  return {
    limit: savingLimit ?? accepted ?? saved,
    /** Until the server has it and a list that was read after that has arrived. */
    isSaving: savingLimit !== null || accepted !== null,
    setLimit: (value: number) => {
      const isSaving = planState(key).savingLimit !== null;
      setPlanState(key, { savingLimit: value });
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
