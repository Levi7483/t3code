import {
  describeInitiativeFailure,
  type InitiativeAction,
} from "@t3tools/client-runtime/initiative-failure";
import {
  applyInitiativeTaskMoves,
  type InitiativeTaskMove,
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
import { initiativeTaskQueryAtom, initiativeTaskReadAtom } from "~/state/initiativeTasks";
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
  limit: msg("Could not save the limit"),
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
  readonly changing: ReadonlyArray<InitiativeTaskId>;
}

const NO_CHANGES: RunningChanges = { moves: [], changing: [] };

// Outside the panel, which unmounts whenever another tab or thread shows.
const useRunningChanges = create<{
  readonly byThread: Readonly<Record<string, RunningChanges | undefined>>;
}>(() => ({ byThread: {} }));

const runningChanges = (key: string) => useRunningChanges.getState().byThread[key] ?? NO_CHANGES;

function setRunningChanges(key: string, next: Partial<RunningChanges>) {
  const changes = { ...runningChanges(key), ...next };
  const { [key]: _, ...others } = useRunningChanges.getState().byThread;
  const isEmpty = changes.moves.length === 0 && changes.changing.length === 0;
  useRunningChanges.setState({ byThread: isEmpty ? others : { ...others, [key]: changes } });
}

/** The end of each initiative's queue while something is in it. */
const queues = new Map<string, Promise<void>>();

function enqueue(key: string, run: () => Promise<void>) {
  const end = (queues.get(key) ?? Promise.resolve()).then(run).finally(() => {
    if (queues.get(key) === end) queues.delete(key);
  });
  queues.set(key, end);
}

/**
 * Approves a task and places it as one request, behind the moves made before it. `send` says
 * whether it was approved. `onDropped` runs instead when one of those moves failed.
 */
export function queueApproval(
  key: string,
  { id, after }: Pick<InitiativeTaskMove, "id" | "after">,
  send: () => Promise<boolean>,
  onDropped: () => void,
) {
  const move: InitiativeTaskMove = { id, after, savedAt: null, approval: { accepted: null } };
  setRunningChanges(key, { moves: [...runningChanges(key).moves, move] });
  enqueue(key, async () => {
    if (!runningChanges(key).moves.includes(move)) {
      onDropped();
      return;
    }
    const isApproved = await send();
    const current = runningChanges(key).moves;
    if (!isApproved) {
      setRunningChanges(key, { moves: current.filter(isAnswered) });
      return;
    }
    const accepted = { read: appAtomRegistry.get(initiativeTaskReadAtom(key)) };
    setRunningChanges(key, {
      moves: current.map((entry) =>
        entry === move ? { ...entry, approval: { accepted } } : entry,
      ),
    });
    // Ends a read that began before the reply, so the next list is the newer one.
    appAtomRegistry.refresh(initiativeTaskQueryAtom(key));
  });
}

/**
 * Moves and decides tasks, one request at a time in the order asked, also once the tab is closed.
 * A move shows at once; `changing` has the tasks whose decision is not in yet, and `approving`
 * those that `queueApproval` placed where the list does not show them yet.
 */
export function useInitiativeTaskChanges(
  threadRef: ScopedThreadRef,
  saved: ReadonlyArray<InitiativeTask>,
) {
  const { environmentId, threadId } = threadRef;
  const key = threadKey(threadRef);
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });
  const running = useRunningChanges(({ byThread }) => byThread[key] ?? NO_CHANGES);
  const read = useAtomValue(initiativeTaskReadAtom(key));
  const moves = unlandedInitiativeTaskMoves(saved, running.moves, read);
  const anyLanded = moves.length !== running.moves.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets the moves that the server's list now shows
  useEffect(() => {
    if (!anyLanded) return;
    setRunningChanges(key, {
      moves: unlandedInitiativeTaskMoves(saved, runningChanges(key).moves, read),
    });
  });

  const send = (input: Omit<InitiativeTaskUpdateInput, "initiativeId">) =>
    update({ environmentId, input: { initiativeId: threadId, ...input } });

  return {
    tasks: applyInitiativeTaskMoves(saved, moves),
    changing: running.changing,
    approving: moves.flatMap(({ id, approval }) => (approval === undefined ? [] : [id])),
    move: (id: InitiativeTaskId, after: InitiativeTaskId | null) => {
      const move: InitiativeTaskMove = { id, after, savedAt: null };
      setRunningChanges(key, { moves: [...runningChanges(key).moves, move] });
      enqueue(key, async () => {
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
    decide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => {
      setRunningChanges(key, { changing: [...runningChanges(key).changing, id] });
      enqueue(key, async () => {
        const result = await send({ id, ...decision });
        const current = runningChanges(key).changing;
        setRunningChanges(key, { changing: current.toSpliced(current.indexOf(id), 1) });
        if (result._tag === "Failure") {
          void showInitiativeTaskFailure("update", "change-task", threadId, result);
        }
      });
    },
  };
}
