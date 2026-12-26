import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativePlanApproveInput } from "@t3tools/contracts/initiativePlan";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { getMessages } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  initiativeQueueAtom,
  initiativeTaskQueryAtom,
  initiativeTasksAtom,
} from "~/state/initiativeTasks";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { type UnsavedPlace, useUnsavedTasks } from "./initiativeTaskDrafts";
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
  /** Null until the server has accepted it. */
  readonly accepted: {
    /** The list as it was read last by then. */
    readonly list: ReturnType<typeof readTaskQuery>;
    /** What the list said before. */
    readonly replaced: number | null;
  } | null;
}

const readTaskQuery = (key: string) => appAtomRegistry.get(initiativeTaskQueryAtom(key));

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
  /** Why a task that still waits for approval was refused last. */
  readonly refused: ReadonlyMap<InitiativeTaskId, string>;
  /** Null while nothing is being chosen to send back. */
  readonly form: SendBackForm | null;
  readonly limit: WantedLimit | null;
}

const NOTHING_ASKED: PlanState = { pending: [], refused: new Map(), form: null, limit: null };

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
  new Map([...refused].filter(([id]) => !ids.includes(id)));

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
  const queueAtom = initiativeQueueAtom(key);
  let sent: number;
  let replaced: number | null = null;
  let result: AtomCommandResult<unknown, unknown>;
  // A list that showed another number meanwhile is the newer one.
  let isListNewer = false;
  const stopWatching = appAtomRegistry.subscribe(queueAtom, (queue) => {
    if (queue !== null && queue.limit !== replaced) isListNewer = true;
  });
  do {
    sent = planState(key).limit!.value;
    replaced = appAtomRegistry.get(queueAtom)?.limit ?? null;
    isListNewer = replaced === sent;
    result = await save(sent);
  } while (planState(key).limit!.value !== sent);
  const accepted = { list: readTaskQuery(key), replaced };
  stopWatching();
  const isWanted = result._tag !== "Failure" && !isListNewer;
  setPlanState(key, { limit: isWanted ? { value: sent, accepted } : null });
  if (result._tag === "Failure") {
    void showInitiativeTaskFailure("limit", "set-worker-limit", initiativeId, result);
  }
}

/**
 * Drops an accepted limit once the list is the newer one: it shows another number, or it was read
 * again after an interruption or while nothing watched it. The reply can come before that list.
 */
function watchLimit(key: string, limit: WantedLimit): (() => void) | undefined {
  const { accepted } = limit;
  if (accepted === null) return;
  let isReadAgain = readTaskQuery(key) !== accepted.list;
  const phaseAtom = environmentPresentations.connectionPhaseAtom(parseThreadKey(key).environmentId);
  const stopPhase = appAtomRegistry.subscribe(
    phaseAtom,
    (phase) => {
      if (phase !== "connected") isReadAgain = true;
    },
    { immediate: true },
  );
  const stopList = appAtomRegistry.subscribe(
    initiativeTaskQueryAtom(key),
    (list) => {
      if (list._tag !== "Success") {
        isReadAgain = true;
      } else if (
        list !== accepted.list &&
        (isReadAgain || list.value.queue?.limit !== accepted.replaced) &&
        planState(key).limit === limit
      ) {
        setPlanState(key, { limit: null });
      }
    },
    { immediate: true },
  );
  return () => {
    stopPhase();
    stopList();
  };
}

/**
 * What the user decides about an initiative's plan, shared by every place that shows it. Approve
 * only the version that `approvable` gave when the task was drawn, never one read at the click.
 */
export function usePlanActions(threadRef: ScopedThreadRef) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const { pending, refused, form } = usePlanStates(
    ({ byThread }) => byThread[key] ?? NOTHING_ASKED,
  );
  const unsaved = useUnsavedTasks(threadRef);
  const options = { reportFailure: false };
  const approveTasks = useAtomCommand(serverEnvironment.approveInitiativePlan, options);
  const withdrawTask = useAtomCommand(serverEnvironment.withdrawInitiativePlan, options);
  const sendTasksBack = useAtomCommand(serverEnvironment.sendBackInitiativePlan, options);

  return {
    pending,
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

/** The worker limit as the user last set it, until the server's is newer. */
export function useWorkerLimit(threadRef: ScopedThreadRef, saved: number) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const key = threadKey(threadRef);
  const wanted = usePlanStates(({ byThread }) => byThread[key]?.limit ?? null);
  const save = useAtomCommand(serverEnvironment.setInitiativeWorkerLimit, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows every list the server sends, as one between two renders can be what settles the number
  useEffect(() => (wanted === null ? undefined : watchLimit(key, wanted)), [key, wanted]);
  return {
    limit: wanted?.value ?? saved,
    setLimit: (value: number) => {
      const isSaving = planState(key).limit?.accepted === null;
      setPlanState(key, { limit: { value, accepted: null } });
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
