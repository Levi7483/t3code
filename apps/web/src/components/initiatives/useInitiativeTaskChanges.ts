import {
  applyInitiativeBoardMoves,
  approvingMoves,
} from "@t3tools/client-runtime/initiative-board";
import {
  describeInitiativeFailure,
  type InitiativeAction,
} from "@t3tools/client-runtime/initiative-failure";
import {
  type InitiativeQueueDrop,
  type InitiativeTaskMove,
  type InitiativeTaskRow,
  isAnswered,
  unlandedInitiativeTaskMoves,
} from "@t3tools/client-runtime/initiative-task-list";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import { useAtomValue } from "@effect/atom-react";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

import { APP_VERSION } from "~/branding";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  initiativeTaskReadAtom,
  initiativeTaskRowsAtom,
  initiativeTasksAtom,
} from "~/state/initiativeTasks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { showInitiativeFailure } from "./showInitiativeFailure";
import { INITIATIVE_FAILURE_TITLES } from "./useInitiativeActions";

export const INITIATIVE_TASK_FAILURE_TITLES = {
  save: msg("Could not save"),
  move: msg("Could not move the task"),
  update: msg("Could not update the task"),
  approve: msg("Could not approve"),
  withdraw: msg("Could not take it out of the queue"),
  sendBack: msg("Could not send back"),
  hold: msg("Could not put on hold"),
  takeOffHold: msg("Could not take off hold"),
  limit: msg("Could not save the limit"),
  continue: msg("Could not continue the queue"),
  lift: msg("Could not lift the coordinator's hold or limit"),
  seen: msg("Could not mark the board as seen"),
};

export async function showInitiativeTaskFailure(
  what: keyof typeof INITIATIVE_TASK_FAILURE_TITLES,
  action: Extract<
    InitiativeAction,
    "create-task" | "save-task" | "change-task" | "change-plan" | "set-worker-limit" | "mark-seen"
  >,
  initiativeId: ThreadId,
  { cause }: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
) {
  const messages = await getMessages();
  const failure = describeInitiativeFailure(
    { action, initiativeId, cause, appVersion: APP_VERSION, time: new Date().toISOString() },
    messages,
  );
  showInitiativeFailure(
    messages(
      failure.kind === "lost"
        ? INITIATIVE_FAILURE_TITLES.lost
        : INITIATIVE_TASK_FAILURE_TITLES[what],
    ),
    failure,
  );
}

/** What can be decided about a task without opening it. */
export type InitiativeTaskDecision = Pick<InitiativeTaskUpdateInput, "resolution" | "worker">;

interface RunningChanges {
  readonly moves: ReadonlyArray<InitiativeTaskMove>;
  /** What was decided about tasks, kept as moves without a place, since they land the same way. */
  readonly decisions: ReadonlyArray<InitiativeTaskMove>;
}

const NO_CHANGES: RunningChanges = { moves: [], decisions: [] };

// Outside the panel, which unmounts whenever another tab or thread shows.
const useRunningChanges = create<{
  readonly byThread: Readonly<Record<string, RunningChanges | undefined>>;
}>(() => ({ byThread: {} }));

const runningChanges = (key: string) => useRunningChanges.getState().byThread[key] ?? NO_CHANGES;

function setRunningChanges(key: string, next: Partial<RunningChanges>) {
  const changes = { ...runningChanges(key), ...next };
  const { [key]: _, ...others } = useRunningChanges.getState().byThread;
  const isEmpty = changes.moves.length === 0 && changes.decisions.length === 0;
  useRunningChanges.setState({ byThread: isEmpty ? others : { ...others, [key]: changes } });
}

const decidedIn = (
  tasks: ReadonlyArray<InitiativeTask> | null,
  { decisions }: RunningChanges,
): ReadonlyArray<InitiativeTaskId> =>
  decisions.length === 0
    ? []
    : unlandedInitiativeTaskMoves(tasks ?? [], decisions).map(({ id }) => id);

/** The tasks with a decision, such as Mark done, from the click until the list has it. */
export const decidedTasks = (key: string) =>
  decidedIn(appAtomRegistry.get(initiativeTasksAtom(key)), runningChanges(key));

export const useDecidedTasks = (key: string) =>
  decidedIn(
    useAtomValue(initiativeTasksAtom(key)),
    useRunningChanges(({ byThread }) => byThread[key] ?? NO_CHANGES),
  );

/** The end of each initiative's queue while something is in it. */
const queues = new Map<string, Promise<void>>();

/** Rejects when `run` throws, but what waits behind it still runs. */
async function enqueue<A>(key: string, run: () => Promise<A>): Promise<A> {
  const result = (queues.get(key) ?? Promise.resolve()).then(run);
  const leave = () => {
    if (queues.get(key) === end) queues.delete(key);
  };
  const end = result.then(leave, leave);
  queues.set(key, end);
  return result;
}

/**
 * Approves a task and places it as one request, behind the moves made before it. `send` gets those,
 * or null when one of them failed and nothing may be sent. It calls `placeAt` with the place it is
 * about to send, which the board shows from then on. Gives the reply that `send` gave.
 */
export function queueApproval<Reply>(
  key: string,
  {
    id,
    after,
    drop,
  }: Pick<InitiativeTaskMove, "id" | "after"> & { readonly drop: InitiativeQueueDrop },
  send: (
    earlier: ReadonlyArray<InitiativeTaskMove> | null,
    placeAt: (after: InitiativeTaskMove["after"]) => void,
  ) => Promise<{ readonly reply: Reply; readonly isApproved: boolean }>,
): Promise<Reply> {
  let move: InitiativeTaskMove = { id, after, savedAt: null, approval: { accepted: null, drop } };
  const change = (next: Partial<InitiativeTaskMove>) => {
    const last = move;
    move = { ...last, ...next };
    setRunningChanges(key, {
      moves: runningChanges(key).moves.map((entry) => (entry === last ? move : entry)),
    });
  };
  setRunningChanges(key, { moves: [...runningChanges(key).moves, move] });
  // Keeps the list read until then, also once nothing shows it.
  const release = appAtomRegistry.mount(initiativeTaskRowsAtom(key));
  return enqueue(key, async () => {
    try {
      const { moves } = runningChanges(key);
      const place = moves.indexOf(move);
      const { reply, isApproved } = await send(
        place === -1 ? null : moves.slice(0, place),
        (sent) => change({ after: sent, approval: { accepted: null } }),
      );
      if (isApproved) {
        const accepted = { read: appAtomRegistry.get(initiativeTaskReadAtom(key)) };
        change({ approval: { accepted } });
      }
      return reply;
    } finally {
      const current = runningChanges(key).moves;
      // Not accepted, so those behind it go too: they were made on an order that never came true.
      if (current.includes(move) && !isAnswered(move)) {
        setRunningChanges(key, { moves: current.filter(isAnswered) });
      }
      release();
    }
  });
}

/** Sends one decision, whose task is free at once unless the server accepts it. */
async function sendDecision(
  key: string,
  initiativeId: ThreadId,
  id: InitiativeTaskId,
  send: () => Promise<AtomCommandResult<InitiativeTask, unknown>>,
) {
  const decision: InitiativeTaskMove = { id, after: undefined, savedAt: null };
  setRunningChanges(key, { decisions: [...runningChanges(key).decisions, decision] });
  let accepted: ReadonlyArray<InitiativeTaskMove> = [];
  try {
    const result = await enqueue(key, send);
    if (result._tag === "Failure") {
      void showInitiativeTaskFailure("update", "change-task", initiativeId, result);
    } else accepted = [{ ...decision, savedAt: result.value.updatedAt }];
  } finally {
    setRunningChanges(key, {
      decisions: runningChanges(key).decisions.flatMap((entry) =>
        entry === decision ? accepted : [entry],
      ),
    });
  }
}

/**
 * Moves and decides tasks, one request at a time in the order asked, also once the tab is closed.
 * A move shows at once in `rows`. `approving` has the tasks that `queueApproval` placed where the
 * list does not show them yet. `busy` in `usePlanActions` has those that were decided.
 */
export function useInitiativeTaskChanges(
  threadRef: ScopedThreadRef,
  savedRows: ReadonlyArray<InitiativeTaskRow>,
) {
  const { environmentId, threadId } = threadRef;
  const key = threadKey(threadRef);
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });
  const running = useRunningChanges(({ byThread }) => byThread[key] ?? NO_CHANGES);
  const read = useAtomValue(initiativeTaskReadAtom(key));
  const saved = savedRows.map(({ task }) => task);
  const moves = unlandedInitiativeTaskMoves(saved, running.moves, read);
  const anyLanded =
    moves.length !== running.moves.length ||
    decidedIn(saved, running).length !== running.decisions.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets what the server's list now shows
  useEffect(() => {
    if (!anyLanded) return;
    setRunningChanges(key, {
      moves: unlandedInitiativeTaskMoves(saved, runningChanges(key).moves, read),
      decisions: unlandedInitiativeTaskMoves(saved, runningChanges(key).decisions),
    });
  });

  const send = (input: Omit<InitiativeTaskUpdateInput, "initiativeId">) =>
    update({ environmentId, input: { initiativeId: threadId, ...input } });

  return {
    rows: applyInitiativeBoardMoves(savedRows, moves),
    approving: approvingMoves(moves),
    move: (id: InitiativeTaskId, after: InitiativeTaskId | null) => {
      const move: InitiativeTaskMove = { id, after, savedAt: null };
      setRunningChanges(key, { moves: [...runningChanges(key).moves, move] });
      void enqueue(key, async () => {
        // Dropped with a failed one before it: it was made on an order that never came true.
        if (!runningChanges(key).moves.includes(move)) return;
        const result = await send({ id, after });
        const current = runningChanges(key).moves;
        if (result._tag === "Failure") {
          setRunningChanges(key, { moves: current.filter(isAnswered) });
          void showInitiativeTaskFailure("move", "change-task", threadId, result);
          return;
        }
        const savedAt = result.value.updatedAt;
        setRunningChanges(key, {
          moves: current.map((entry) => (entry === move ? { ...entry, savedAt } : entry)),
        });
      });
    },
    decide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) =>
      void sendDecision(key, threadId, id, () => send({ id, ...decision })),
  };
}
