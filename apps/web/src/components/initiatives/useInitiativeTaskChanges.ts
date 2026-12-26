import {
  describeInitiativeFailure,
  type InitiativeAction,
} from "@t3tools/client-runtime/initiative-failure";
import {
  applyInitiativeTaskMoves,
  type InitiativeTaskMove,
  unlandedInitiativeTaskMoves,
} from "@t3tools/client-runtime/initiative-task-list";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import { getMessages, msg } from "gt-react";
import { useRef, useState } from "react";

import { APP_VERSION } from "~/branding";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { showInitiativeFailure } from "./showInitiativeFailure";
import { INITIATIVE_FAILURE_TITLES } from "./useInitiativeActions";

const FAILURE_TITLES = {
  save: msg("Could not save"),
  move: msg("Could not move the task"),
  update: msg("Could not update the task"),
};

export async function showInitiativeTaskFailure(
  what: keyof typeof FAILURE_TITLES,
  action: Extract<InitiativeAction, "create-task" | "save-task" | "change-task">,
  initiativeId: ThreadId,
  { cause }: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
) {
  const messages = await getMessages();
  const failure = describeInitiativeFailure(
    { action, initiativeId, cause, appVersion: APP_VERSION, time: new Date().toISOString() },
    messages,
  );
  showInitiativeFailure(
    messages(failure.kind === "lost" ? INITIATIVE_FAILURE_TITLES.lost : FAILURE_TITLES[what]),
    failure,
  );
}

/** What can be decided about a task without opening it. */
export type InitiativeTaskDecision = Pick<InitiativeTaskUpdateInput, "resolution" | "worker">;

/**
 * Moves and decides tasks, one request at a time in the order asked, also once the tab is closed.
 * A move shows at once; `changing` has the tasks whose decision is not in yet.
 */
export function useInitiativeTaskChanges(
  { environmentId, threadId }: ScopedThreadRef,
  saved: ReadonlyArray<InitiativeTask>,
) {
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });
  const [allMoves, setMoves] = useState<ReadonlyArray<InitiativeTaskMove>>([]);
  const [changing, setChanging] = useState<ReadonlyArray<InitiativeTaskId>>([]);
  const last = useRef(Promise.resolve());
  const failedMoves = useRef(0);

  const moves = unlandedInitiativeTaskMoves(saved, allMoves);
  if (moves.length !== allMoves.length) setMoves(moves);

  const send = (input: Omit<InitiativeTaskUpdateInput, "initiativeId">) =>
    update({ environmentId, input: { initiativeId: threadId, ...input } });
  const enqueue = (run: () => Promise<void>) => {
    last.current = last.current.then(run);
  };

  return {
    tasks: applyInitiativeTaskMoves(saved, moves),
    changing,
    move: (id: InitiativeTaskId, after: InitiativeTaskId | null) => {
      const move: InitiativeTaskMove = { id, after, savedAt: null };
      const failedBefore = failedMoves.current;
      setMoves((current) => [...current, move]);
      enqueue(async () => {
        // It was made on an order that never came true.
        if (failedMoves.current !== failedBefore) return;
        const result = await send({ id, after });
        if (result._tag === "Failure") {
          failedMoves.current += 1;
          setMoves((current) => current.filter(({ savedAt }) => savedAt !== null));
          void showInitiativeTaskFailure("move", "change-task", threadId, result);
          return;
        }
        const savedAt = result.value.updatedAt;
        setMoves((current) =>
          current.map((entry) => (entry === move ? { ...entry, savedAt } : entry)),
        );
      });
    },
    decide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => {
      setChanging((current) => [...current, id]);
      enqueue(async () => {
        const result = await send({ id, ...decision });
        setChanging((current) => current.toSpliced(current.indexOf(id), 1));
        if (result._tag === "Failure") {
          void showInitiativeTaskFailure("update", "change-task", threadId, result);
        }
      });
    },
  };
}
