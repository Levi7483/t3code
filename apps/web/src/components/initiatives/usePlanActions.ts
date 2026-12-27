import { useAtomValue } from "@effect/atom-react";
import { initiativeBoardApproval } from "@t3tools/client-runtime/initiative-board";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import {
  applyInitiativeTaskMoves,
  type InitiativeTaskMove,
  unlandedInitiativeTaskMoves,
} from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativePlanApproveInput,
  InitiativePlanApproveResult,
  InitiativePlanSendBackInput,
} from "@t3tools/contracts/initiativePlan";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  initiativeTaskQueryAtom,
  initiativeTaskReadAtom,
  initiativeTaskRowsAtom,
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

type PlanRequest = "approve" | "withdraw" | "sendBack";

/** What was asked last about a task's place in the plan. */
type AskedTask =
  /** From the click or the drop until the reply, also while it waits for an earlier move. */
  | { readonly kind: "sending"; readonly what: PlanRequest }
  /** `read` is the list that was on screen at the reply, which may not show the change yet. */
  | { readonly kind: "accepted"; readonly what: PlanRequest; readonly read: number | undefined }
  | {
      readonly kind: "refused";
      readonly message: string;
      readonly read: number | undefined;
      /** Whether a newer list still had the task waiting. Until then it may be about to go. */
      readonly seenWaiting: boolean;
    };

interface PlanState {
  /** Without the tasks that nothing was asked about, or that a newer list has shown since. */
  readonly asked: ReadonlyMap<InitiativeTaskId, AskedTask>;
  /** Null while nothing is being chosen to send back. */
  readonly form: SendBackForm | null;
  readonly savingLimit: number | null;
  /** The limit the server accepted last, and which read of the list was on screen by then. */
  readonly acceptedLimit: { readonly value: number; readonly read: number | undefined } | null;
}

const NOTHING_ASKED: PlanState = {
  asked: new Map(),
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

/** The tasks that nothing else can be sent for: until the reply, and then until a newer list. */
const busyTasks = (
  { asked }: PlanState,
  read: number | undefined,
  what?: PlanRequest,
): ReadonlyArray<InitiativeTaskId> =>
  [...asked].flatMap(([id, state]) =>
    state.kind !== "refused" &&
    (state.kind === "sending" || state.read === read) &&
    (what === undefined || state.what === what)
      ? [id]
      : [],
  );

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

/** How many views show the rows of each initiative's plan. */
const openViews = new Map<string, number>();

function openView(key: string) {
  openViews.set(key, (openViews.get(key) ?? 0) + 1);
  return () => {
    openViews.set(key, (openViews.get(key) ?? 0) - 1);
    // Switching views closes one just before it opens the other.
    queueMicrotask(() => settle(key));
  };
}

/**
 * Forgets what the list now shows. A refusal belongs to its task's row, and goes with it. But one
 * whose task leaves before a newer list had it there becomes a message of its own, as the user may
 * not have read it.
 */
function settle(key: string) {
  const { asked, form } = planState(key);
  const read = appAtomRegistry.get(initiativeTaskReadAtom(key));
  const tasks = appAtomRegistry.get(initiativeTasksAtom(key));
  const waiting = tasks && new Set(tasks.filter(awaitsApproval).map(({ id }) => id));
  const isOpen = (openViews.get(key) ?? 0) > 0;
  const next = new Map<InitiativeTaskId, AskedTask>();
  const unread = new Set<string>();
  for (const [id, state] of asked) {
    if (state.kind === "sending" || (state.kind === "accepted" && state.read === read)) {
      next.set(id, state);
    } else if (state.kind === "refused") {
      const { seenWaiting } = state;
      const isWaiting = waiting?.has(id);
      if (seenWaiting ? isWaiting !== false : isOpen && isWaiting === true) {
        const isSeen = seenWaiting || state.read !== read;
        next.set(id, isSeen === seenWaiting ? state : { ...state, seenWaiting: isSeen });
      } else if (!seenWaiting) unread.add(state.message);
    }
  }
  const dropsForm = waiting?.size === 0 && form?.sending === false;
  const isSame =
    next.size === asked.size && [...next].every(([id, state]) => asked.get(id) === state);
  if (!isSame || dropsForm)
    setPlanState(key, { asked: next, ...(dropsForm ? { form: null } : {}) });
  if (unread.size > 0) void showRefusals([...unread]);
}

async function showRefusals(reasons: ReadonlyArray<string>) {
  const messages = await getMessages();
  for (const message of reasons) {
    showInitiativeFailure(messages(INITIATIVE_TASK_FAILURE_TITLES.approve), {
      kind: "known",
      message,
      workers: [],
      report: null,
    });
  }
}

/**
 * Runs one request about these tasks, which nothing else can be sent for until it ends, and shows
 * what went wrong. `request` can also say why it sent nothing. Whether all of it was accepted.
 */
async function decide<A>(
  key: string,
  initiativeId: ThreadId,
  what: PlanRequest,
  ids: ReadonlyArray<InitiativeTaskId>,
  request: () => Promise<AtomCommandResult<A, unknown> | keyof typeof NOT_SENT>,
  refusalsOf: (value: A) => ReadonlyMap<InitiativeTaskId, string> = () => new Map(),
): Promise<boolean> {
  const note = (stateOf: (id: InitiativeTaskId) => AskedTask) =>
    setPlanState(key, {
      asked: new Map([...planState(key).asked, ...ids.map((id) => [id, stateOf(id)] as const)]),
    });
  note(() => ({ kind: "sending", what }));
  try {
    const reply = await request();
    if (typeof reply === "string") {
      void showNotSent(reply);
      return false;
    }
    if (reply._tag === "Failure") {
      void showInitiativeTaskFailure(what, "change-plan", initiativeId, reply);
      return false;
    }
    const refusals = refusalsOf(reply.value);
    const read = appAtomRegistry.get(initiativeTaskReadAtom(key));
    note((id) => {
      const message = refusals.get(id);
      return message === undefined
        ? { kind: "accepted", what, read }
        : { kind: "refused", message, read, seenWaiting: false };
    });
    settle(key);
    // Ends a read that began before the reply, so the next list is the newer one.
    appAtomRegistry.refresh(initiativeTaskQueryAtom(key));
    return refusals.size === 0;
  } finally {
    const { asked } = planState(key);
    const left = [...asked].filter(([id, { kind }]) => kind !== "sending" || !ids.includes(id));
    if (left.length !== asked.size) setPlanState(key, { asked: new Map(left) });
  }
}

const refusedTasks = ({ results }: InitiativePlanApproveResult) =>
  new Map(results.flatMap(({ id, refused }) => (refused === null ? [] : [[id, refused.message]])));

/** Where a task was dropped in Queued. */
export type QueueGap = Pick<Parameters<typeof initiativeBoardApproval>[0], "heldIds" | "gap">;

/** What a drop on Queued does by the list as it is now, with only the moves made before it. */
function approvalNow(
  key: string,
  { id, fingerprint }: PlanVersion,
  held: QueueGap,
  earlier: ReadonlyArray<InitiativeTaskMove>,
): ReturnType<typeof initiativeBoardApproval> {
  const saved = appAtomRegistry.get(initiativeTaskRowsAtom(key));
  if (saved === null) return { kind: "reordered" };
  const tasks = saved.map(({ task }) => task);
  const read = appAtomRegistry.get(initiativeTaskReadAtom(key));
  const moves = unlandedInitiativeTaskMoves(tasks, earlier, read);
  const byId = new Map(saved.map((row) => [row.task.id, row]));
  return initiativeBoardApproval({
    rows: applyInitiativeTaskMoves(tasks, moves).flatMap((task) => byId.get(task.id) ?? []),
    approving: moves.flatMap((move) => (move.approval === undefined ? [] : [move.id])),
    id,
    fingerprint,
    ...held,
  });
}

/**
 * Closes the form once all are sent back, and otherwise leaves it as the user had it. Outside the
 * hook, as React Compiler skips one with `try`/`finally`.
 */
async function sendFormBack(
  key: string,
  { initiativeId, ids }: InitiativePlanSendBackInput,
  form: Pick<SendBackForm, "ids" | "note">,
  request: () => Promise<AtomCommandResult<unknown, unknown>>,
) {
  setPlanState(key, { form: { ids, note: form.note, sending: true } });
  let isSent = false;
  try {
    isSent = await decide(key, initiativeId, "sendBack", ids, request);
  } finally {
    setPlanState(key, { form: isSent ? null : { ...form, sending: false } });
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
  const state = usePlanStates(({ byThread }) => byThread[key] ?? NOTHING_ASKED);
  const read = useAtomValue(initiativeTaskReadAtom(key));
  const unsaved = useUnsavedTasks(threadRef);
  const options = { reportFailure: false };
  const approveTasks = useAtomCommand(serverEnvironment.approveInitiativePlan, options);
  const withdrawTask = useAtomCommand(serverEnvironment.withdrawInitiativePlan, options);
  const sendTasksBack = useAtomCommand(serverEnvironment.sendBackInitiativePlan, options);

  const free = (ids: ReadonlyArray<InitiativeTaskId>) => {
    const busyNow = busyTasks(planState(key), appAtomRegistry.get(initiativeTaskReadAtom(key)));
    return ids.filter((id) => !busyNow.includes(id));
  };
  const sendApproval = (tasks: InitiativePlanApproveInput["tasks"]) =>
    approveTasks({ environmentId, input: { initiativeId, tasks } });

  const busy = busyTasks(state, read);
  return {
    /** The tasks that nothing can be sent for until their request is answered and shows. */
    busy,
    /** Those of them that are being approved. */
    approving: busyTasks(state, read, "approve"),
    /** Why a task that still waits for approval was refused last. */
    refused: new Map(
      [...state.asked].flatMap(([id, asked]) =>
        asked.kind === "refused" ? [[id, asked.message] as const] : [],
      ),
    ),
    form: state.form,
    /** `shown` is for a place that also shows the description: the version all of it belongs to. */
    approvable: (
      { id, plan }: InitiativeTask,
      shown?: { readonly fingerprint: string | null },
    ): PlanApprovable => {
      const fingerprint = plan?.fingerprint ?? null;
      const place = unsaved.get(id) ?? null;
      const isReady =
        place === null &&
        !busy.includes(id) &&
        (shown === undefined || shown.fingerprint === fingerprint);
      return {
        version: isReady && fingerprint !== null ? { id, fingerprint } : null,
        unsaved: place,
      };
    },
    approve: async (tasks: InitiativePlanApproveInput["tasks"]) => {
      const ids = free(tasks.map(({ id }) => id));
      if (ids.length === 0) return;
      const sent = tasks.filter(({ id }) => ids.includes(id));
      await decide(key, initiativeId, "approve", ids, () => sendApproval(sent), refusedTasks);
    },
    /**
     * Approves a task dropped in Queued. It shows behind `after` in the initiative's order, null for
     * the top and undefined for where it is. What comes of it is decided again once the moves made
     * before it are answered.
     */
    approveAt: async (
      version: PlanVersion,
      after: InitiativeTaskId | null | undefined,
      held: QueueGap,
    ) => {
      const { id } = version;
      if (free([id]).length === 0) return;
      const request = () =>
        queueApproval<Awaited<ReturnType<typeof sendApproval>> | keyof typeof NOT_SENT>(
          key,
          { id, after },
          async (earlier) => {
            if (earlier === null) return { reply: "earlier-failed", isApproved: false };
            const now = approvalNow(key, version, held, earlier);
            if (now.kind !== "send") return { reply: now.kind, isApproved: false };
            const place = now.after === undefined ? {} : { after: now.after };
            const reply = await sendApproval([{ ...version, ...place }]);
            const isApproved = reply._tag !== "Failure" && refusedTasks(reply.value).size === 0;
            return { reply, isApproved };
          },
        );
      await decide(key, initiativeId, "approve", [id], request, refusedTasks);
    },
    withdraw: async (id: InitiativeTaskId) => {
      if (free([id]).length === 0) return;
      await decide(key, initiativeId, "withdraw", [id], () =>
        withdrawTask({ environmentId, input: { initiativeId, id } }),
      );
    },
    sendBack: async (chosen: ReadonlyArray<InitiativeTaskId>, text: string) => {
      const ids = free(chosen);
      if (planState(key).form?.sending === true || ids.length === 0) return;
      const note = text.trim();
      const input = { initiativeId, ids, ...(note === "" ? {} : { note }) };
      await sendFormBack(key, input, { ids: chosen, note: text }, () =>
        sendTasksBack({ environmentId, input }),
      );
    },
    /** Shows what is chosen to send back, or null to stop choosing. */
    setForm: (next: Pick<SendBackForm, "ids" | "note"> | null) => {
      if (planState(key).form?.sending === true) return;
      setPlanState(key, { form: next && { ...next, sending: false } });
    },
  };
}

/**
 * For every view that shows the plan's rows: drops what belonged to tasks that no longer wait for
 * approval, and tells the user the reasons that would go unread.
 */
export function useForgetDecided(threadRef: ScopedThreadRef, showsRows = true) {
  const key = threadKey(threadRef);
  usePlanStates(({ byThread }) => byThread[key]);
  useAtomValue(initiativeTaskReadAtom(key));
  useAtomValue(initiativeTasksAtom(key));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts the views on screen, as only they can show a reason that arrives later
  useEffect(() => (showsRows ? openView(key) : undefined), [key, showsRows]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's list decides which tasks still wait, and neither a refusal nor a note may come back with another one
  useEffect(() => settle(key));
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
