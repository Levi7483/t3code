import { useAtomValue } from "@effect/atom-react";
import {
  applyInitiativeBoardMoves,
  approvingMoves,
  initiativeBoardApproval,
} from "@t3tools/client-runtime/initiative-board";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import {
  type InitiativeQueueDrop,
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
import {
  type InitiativeTask,
  InitiativeTaskError,
  type InitiativeTaskId,
} from "@t3tools/contracts/initiativeTask";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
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
  decidedTasks,
  INITIATIVE_TASK_FAILURE_TITLES,
  queueApproval,
  showInitiativeTaskFailure,
  useDecidedTasks,
} from "./useInitiativeTaskChanges";

const isInitiativeTaskError = Schema.is(InitiativeTaskError);

interface SendBackForm {
  readonly ids: ReadonlyArray<InitiativeTaskId>;
  readonly note: string;
  readonly sending: boolean;
  /** The server refused a hold over one of `ids`, so those that left the list are dropped once. */
  readonly dropsGone?: boolean;
}

/** A task as it is drawn, which is what approving it approves. */
export type PlanVersion = InitiativePlanApproveInput["tasks"][number];

export interface PlanApprovable {
  /** What approving the task now sends, null while it can't be approved. */
  readonly version: PlanVersion | null;
  /** Where the user has text for it that is not saved. */
  readonly unsaved: UnsavedPlace | null;
}

type PlanRequest = "approve" | "withdraw" | "sendBack" | "hold" | "takeOffHold";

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
      /** Whether it was on screen once a newer list still had the task waiting. */
      readonly seen: boolean;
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

/** The tasks with a request about the plan: until the reply, and then until a newer list. */
const askedTasks = (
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

/** Where each refusal is drawn, by initiative and task. A narrow board can hide some of it. */
const refusalLines = new Map<string, ReadonlySet<Element>>();

const refusalKey = (key: string, id: InitiativeTaskId) => JSON.stringify([key, id]);

/** For each element that shows why a task was refused, while it is drawn. */
export function addRefusalLine(key: string, id: InitiativeTaskId, element: Element) {
  const line = refusalKey(key, id);
  refusalLines.set(line, new Set([...(refusalLines.get(line) ?? []), element]));
  // React adds this before the view around it, which has to be counted first.
  queueMicrotask(() => settle(key));
  return () => {
    const others = [...(refusalLines.get(line) ?? [])].filter((other) => other !== element);
    if (others.length === 0) refusalLines.delete(line);
    else refusalLines.set(line, new Set(others));
  };
}

const isDisplayed = (key: string, id: InitiativeTaskId) =>
  [...(refusalLines.get(refusalKey(key, id)) ?? [])].some((element) =>
    element.checkVisibility({ visibilityProperty: true }),
  );

/** How many views can show each initiative's refusals, if not right now. */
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
 * that was never on screen with a newer list becomes a message of its own once its task leaves or
 * the last view closes, as the user may not have read it.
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
      const { seen } = state;
      const isWaiting = waiting?.has(id);
      if (seen ? isWaiting !== false : isOpen && isWaiting === true) {
        const isSeen = seen || (state.read !== read && isDisplayed(key, id));
        next.set(id, isSeen === seen ? state : { ...state, seen: isSeen });
      } else if (!seen) unread.add(state.message);
    }
  }
  const dropsForm = waiting?.size === 0 && form?.sending === false;
  const ids = form?.ids.filter((id) => waiting?.has(id) !== false) ?? [];
  if (form?.dropsGone === true && !dropsForm && ids.length < form.ids.length) {
    setPlanState(key, { form: { ids, note: form.note, sending: false } });
  }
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
        : { kind: "refused", message, read, seen: false };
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

/** What a drop on Queued does by the list as it is now, with only the moves made before it. */
function approvalNow(
  key: string,
  id: InitiativeTaskId,
  drop: InitiativeQueueDrop,
  earlier: ReadonlyArray<InitiativeTaskMove>,
): ReturnType<typeof initiativeBoardApproval> {
  const saved = appAtomRegistry.get(initiativeTaskRowsAtom(key));
  if (saved === null) return { kind: "reordered" };
  const read = appAtomRegistry.get(initiativeTaskReadAtom(key));
  const moves = unlandedInitiativeTaskMoves(
    saved.map(({ task }) => task),
    earlier,
    read,
  );
  return initiativeBoardApproval({
    rows: applyInitiativeBoardMoves(saved, moves),
    approving: approvingMoves(moves),
    id,
    ...drop,
  });
}

/**
 * Closes the form once all are sent back or on hold, and otherwise leaves it as the user had it.
 * `free` are those of `ids` with no other request. Outside the hook, as React Compiler skips one
 * with `try`/`finally`.
 */
async function sendFormBack(
  key: string,
  { initiativeId, ids, hold }: InitiativePlanSendBackInput,
  form: Pick<SendBackForm, "ids" | "note">,
  free: ReadonlyArray<InitiativeTaskId>,
  request: () => Promise<AtomCommandResult<unknown, unknown>>,
) {
  setPlanState(key, { form: { ids, note: form.note, sending: true } });
  let isSent = false;
  let dropsGone = false;
  try {
    isSent = await decide(key, initiativeId, hold ? "hold" : "sendBack", free, async () => {
      const reply = await request();
      const error = reply._tag === "Failure" ? Cause.squash(reply.cause) : null;
      dropsGone =
        hold === true &&
        isInitiativeTaskError(error) &&
        (error.reason === "wrong-status" || error.reason === "not-found");
      return reply;
    });
  } finally {
    setPlanState(key, { form: isSent ? null : { ...form, sending: false, dropsGone } });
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
  const takeTaskOffHold = useAtomCommand(serverEnvironment.takeOffInitiativeHold, options);

  const free = (ids: ReadonlyArray<InitiativeTaskId>) => {
    const readNow = appAtomRegistry.get(initiativeTaskReadAtom(key));
    const busyNow = [...askedTasks(planState(key), readNow), ...decidedTasks(key)];
    return ids.filter((id) => !busyNow.includes(id));
  };
  const sendApproval = (tasks: InitiativePlanApproveInput["tasks"]) =>
    approveTasks({ environmentId, input: { initiativeId, tasks } });

  const busy = [...askedTasks(state, read), ...useDecidedTasks(key)];
  return {
    /**
     * The tasks that nothing can be sent for: something was decided about them, here or with
     * `useInitiativeTaskChanges`, and the list does not show it yet.
     */
    busy,
    /** Those of them that are being approved. */
    approving: askedTasks(state, read, "approve"),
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
     * the top and undefined for where it is. Both that and what comes of it are worked out again
     * until the moves made before it are answered.
     */
    approveAt: async (
      id: InitiativeTaskId,
      after: InitiativeTaskId | null | undefined,
      drop: InitiativeQueueDrop,
    ) => {
      const { fingerprint } = drop;
      if (free([id]).length === 0) return;
      const request = () =>
        queueApproval<Awaited<ReturnType<typeof sendApproval>> | keyof typeof NOT_SENT>(
          key,
          { id, after, drop },
          async (earlier, placeAt) => {
            if (earlier === null) return { reply: "earlier-failed", isApproved: false };
            const now = approvalNow(key, id, drop, earlier);
            if (now.kind !== "send") return { reply: now.kind, isApproved: false };
            placeAt(now.after);
            const place = now.after === undefined ? {} : { after: now.after };
            const reply = await sendApproval([{ id, fingerprint, ...place }]);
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
    /**
     * With `hold`, the coordinator isn't told, and the server takes all of `chosen` or refuses.
     * Only for `useInitiativeHoldsSupported`.
     */
    sendBack: async (chosen: ReadonlyArray<InitiativeTaskId>, text: string, hold: boolean) => {
      const freeIds = free(chosen);
      if (planState(key).form?.sending === true || freeIds.length === 0) return;
      const ids = hold ? chosen : freeIds;
      const note = text.trim();
      const input = {
        initiativeId,
        ids,
        ...(note === "" ? {} : { note }),
        ...(hold ? { hold } : {}),
      };
      await sendFormBack(key, input, { ids: chosen, note: text }, freeIds, () =>
        sendTasksBack({ environmentId, input }),
      );
    },
    takeOffHold: async (id: InitiativeTaskId) => {
      if (free([id]).length === 0) return;
      await decide(key, initiativeId, "takeOffHold", [id], () =>
        takeTaskOffHold({ environmentId, input: { initiativeId, id } }),
      );
    },
    /** Shows what is chosen to send back, or null to stop choosing. */
    setForm: (next: Pick<SendBackForm, "ids" | "note"> | null) => {
      const { form } = planState(key);
      if (form?.sending === true) return;
      const dropsGone = form?.dropsGone === true;
      setPlanState(key, { form: next && { ...next, sending: false, dropsGone } });
    },
  };
}

/**
 * For every view that can show the plan's rows: drops what belonged to tasks that no longer wait for
 * approval, and tells the user the reasons that would go unread.
 */
export function useForgetDecided(threadRef: ScopedThreadRef, canShowRows = true) {
  const key = threadKey(threadRef);
  usePlanStates(({ byThread }) => byThread[key]);
  useAtomValue(initiativeTaskReadAtom(key));
  useAtomValue(initiativeTasksAtom(key));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts the views, as a reason only waits to be read while one is open
  useEffect(() => (canShowRows ? openView(key) : undefined), [key, canShowRows]);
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
