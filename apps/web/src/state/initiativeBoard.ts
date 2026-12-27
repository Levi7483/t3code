import {
  type initiativeBoard,
  initiativeNeedsYou,
  keepBoardRows,
  keepNeedsYouEntries,
  unreadNeedsYou,
} from "@t3tools/client-runtime/initiative-board";
import { isInterviewReady } from "@t3tools/client-runtime/initiative-interview";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { initiativeRunStatusAtom } from "./initiativeRuns";
import { initiativeTaskRowsAtom, initiativeWorkerGroupsAtom } from "./initiativeTasks";
import { environmentPresentations } from "./presentation";
import { environmentThreadShells, threadFamilies } from "./threads";

type BoardRows = Parameters<typeof initiativeBoard>[0];

/** Whether this environment has all that a board needs, null until it is known. */
export const initiativeBoardSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean | null => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    if (config === undefined) return null;
    const { initiatives, initiativeTasks } = config.environment.capabilities;
    return initiatives === true && initiativeTasks === true;
  }),
);

/** Whether this environment keeps what the user last saw of each initiative. */
export const initiativeLastSeenSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeLastSeen === true,
  ),
);

/** The task rows for the board: one that did not change stays the same object. */
export const initiativeBoardRowsAtom = Atom.family((key: string) =>
  Atom.make((get): BoardRows | null => {
    const previous = Option.getOrNull(get.self<BoardRows | null>());
    const rows = get(initiativeTaskRowsAtom(key));
    return rows === null ? null : keepBoardRows(previous ?? [], rows);
  }),
);

export const threadAsks = (thread: EnvironmentThreadShell) =>
  thread.hasPendingApprovals || thread.hasPendingUserInput;

/**
 * The coordinator while it asks, and the asking threads below it that no worker on the board stands
 * for, such as its side chats and tasks on linked environments.
 */
export const coordinatorAskingAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const coordinator = get(environmentThreadShells.threadShellAtom(threadRef));
    const own = coordinator !== null && threadAsks(coordinator) ? [coordinator] : [];
    const below = get(environmentThreadShells.childThreadInputsAtom(threadRef));
    if (below.length === 0) return own;
    const keyOf = ({ environmentId, id }: EnvironmentThreadShell) =>
      threadKey(scopeThreadRef(environmentId, id));
    const ofWorkers = new Set(
      get(initiativeWorkerGroupsAtom(key))
        .flatMap(({ workers }) => workers)
        .flatMap(({ shell }) => {
          const worker = scopeThreadRef(threadRef.environmentId, shell.id);
          return [
            threadKey(worker),
            ...get(environmentThreadShells.childThreadInputsAtom(worker)).map(keyOf),
          ];
        }),
    );
    return [...own, ...below.filter((thread) => !ofWorkers.has(keyOf(thread)))];
  });
});

type NeedsYou = ReturnType<typeof initiativeNeedsYou> & {
  /** The entries that are gone until their worker is read again. */
  readonly unread: ReturnType<typeof unreadNeedsYou>;
};

/** Since when the interview of its last run is ready. Null without one. */
const interviewSinceAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const status = get(initiativeRunStatusAtom(key));
    return status?.run != null && isInterviewReady(status)
      ? (status.run.ended?.at ?? status.run.startedAt)
      : null;
  }),
);

/** All that waits for the user, null until the tasks load. The coordinator's entry has no title. */
export const initiativeNeedsYouAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get): NeedsYou | null => {
    const previous = Option.getOrNull(get.self<NeedsYou | null>());
    const rows = get(initiativeBoardRowsAtom(key));
    if (rows === null) return null;
    const workers = get(initiativeWorkerGroupsAtom(key));
    const { entries, workersWithoutTask } = initiativeNeedsYou({
      rows,
      workers,
      coordinator: { id: threadId, title: "" },
      coordinatorAsking: get(coordinatorAskingAtom(key)),
      interviewSince: get(interviewSinceAtom(key)),
    });
    const family = threadFamilyRead(get(threadFamilies.familyAtom(environmentId, threadId)));
    return {
      entries: keepNeedsYouEntries(previous?.entries ?? [], entries),
      workersWithoutTask,
      unread:
        family === "settled" || previous === null
          ? []
          : unreadNeedsYou({
              previous: [...previous.entries, ...previous.unread],
              entries,
              workers,
            }),
    };
    // By value, so a worker's update that changes no entry renders nothing.
  }).pipe(Atom.withEquality<NeedsYou | null>(Equal.equals));
});
