import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupInitiativeWorkers,
  initiativeWorkers,
} from "@t3tools/client-runtime/initiative-overview";
import {
  initiativeTaskRows,
  type InitiativeTaskRow,
} from "@t3tools/client-runtime/initiative-task-list";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./presentation";
import { branchPullRequestStateAtom } from "./pullRequests";
import { environmentQueryDataAtom } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadShells, threadFamilies } from "./threads";

const initiativeTasksSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeTasks === true,
  ),
);

/** Whether this environment keeps a list of tasks for each initiative. */
export const useInitiativeTasksSupported = (environmentId: EnvironmentId): boolean =>
  useAtomValue(initiativeTasksSupportedAtom(environmentId));

export const initiativeWorkerGroupsAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  const { environmentId, threadId } = threadRef;
  return Atom.make((get) =>
    groupInitiativeWorkers(
      initiativeWorkers(threadId, get(environmentThreadShells.descendantSubagentsAtom(threadRef))),
      get(environmentThreadShells.pendingSubagentRequestsAtom(environmentId)),
      (pullRequest) => get(branchPullRequestStateAtom(environmentId, pullRequest)),
      (workerId) =>
        get(environmentThreadShells.childThreadInputsAtom(scopeThreadRef(environmentId, workerId))),
    ),
  );
});

/**
 * An initiative's tasks with what their workers show, null until the list loads. Idle workers are
 * known only while the initiative's thread family is mounted.
 */
export const initiativeTaskRowsAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  const listAtom = environmentQueryDataAtom(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  return Atom.make((get): ReadonlyArray<InitiativeTaskRow> | null => {
    const list = get(listAtom);
    if (list === null) return null;
    const workers = get(initiativeWorkerGroupsAtom(key)).flatMap((group) => group.workers);
    return initiativeTaskRows({
      tasks: list.tasks,
      workers: new Map(workers.map((worker) => [worker.shell.id, worker])),
      workersPending:
        threadFamilyRead(get(threadFamilies.familyAtom(environmentId, threadId))) === "pending",
      readPullRequestState: (pullRequest) =>
        get(branchPullRequestStateAtom(environmentId, pullRequest)),
    });
    // By value, so a worker's update that changes no row renders nothing.
  }).pipe(Atom.withEquality<ReadonlyArray<InitiativeTaskRow> | null>(Equal.equals));
});
