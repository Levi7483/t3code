import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupInitiativeWorkers,
  initiativeWorkers,
} from "@t3tools/client-runtime/initiative-overview";
import { overlappingTasks } from "@t3tools/client-runtime/initiative-plan";
import {
  initiativeTaskRows,
  type InitiativeTaskRow,
} from "@t3tools/client-runtime/initiative-task-list";
import {
  initiativeWorkerActivity,
  type InitiativeWorkerActivity,
} from "@t3tools/client-runtime/initiative-worker-stage";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativeQueue,
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskListResult,
} from "@t3tools/contracts/initiativeTask";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

const initiativePlanSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return config?.environment.capabilities.initiativePlanApproval === true;
  }),
);

/** Whether the user approves an initiative's tasks here before their workers start. */
export const useInitiativePlanSupported = (environmentId: EnvironmentId): boolean =>
  useAtomValue(initiativePlanSupportedAtom(environmentId));

/** The server's list as it was last read, with what went wrong. Refreshing it reads it again. */
export const initiativeTaskQueryAtom = (key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return serverEnvironment.initiativeTasksLive({
    environmentId,
    input: { initiativeId: threadId },
  });
};

/**
 * An initiative's tasks and queue, null until they load. A server can send the plan without
 * announcing it, and then nothing of it may show or change where a task stands.
 */
const initiativeTaskListAtom = Atom.family((key: string) => {
  const { environmentId } = parseThreadKey(key);
  const listAtom = environmentQueryDataAtom(initiativeTaskQueryAtom(key));
  return Atom.make((get): InitiativeTaskListResult | null => {
    const list = get(listAtom);
    if (list === null || get(initiativePlanSupportedAtom(environmentId))) return list;
    return { tasks: list.tasks.map(({ plan: _, ...task }) => task) };
  });
});

/** Which read of the list is on screen. It stays while a new one is under way or has failed. */
export const initiativeTaskReadAtom = Atom.family((key: string) =>
  Atom.make((get) => AsyncResult.getOrElse(get(initiativeTaskQueryAtom(key)), () => null)?.read),
);

export const initiativeTasksAtom = Atom.family((key: string) =>
  Atom.make(
    (get): ReadonlyArray<InitiativeTask> | null => get(initiativeTaskListAtom(key))?.tasks ?? null,
  ),
);

export const initiativeQueueAtom = Atom.family((key: string) =>
  Atom.make((get): InitiativeQueue | null => get(initiativeTaskListAtom(key))?.queue ?? null),
);

/** The workers that tasks name, null while unknown or where the user approves no plan. */
export const plannedWorkerIdsAtom = Atom.family((key: string) => {
  const { environmentId } = parseThreadKey(key);
  return Atom.make((get): ReadonlyArray<ThreadId> | null => {
    if (!get(initiativePlanSupportedAtom(environmentId))) return null;
    const tasks = get(initiativeTasksAtom(key));
    return tasks?.flatMap(({ worker }) => worker?.threadId ?? []) ?? null;
  });
});

interface ShownTaskDetails {
  /** `stopped` still has the description that was read last. */
  readonly state: "loading" | "failed" | "loaded" | "stopped";
  /** Of the task with the description on screen. */
  readonly fingerprint: string | null;
  readonly description: string | null;
  /** Null also where an older server does not send it. */
  readonly updatedAt: string | null;
}

const shownTaskDetailsAtom = Atom.family((key: string) => {
  const [thread = "", ...ids] = JSON.parse(key) as ReadonlyArray<string>;
  return Atom.make((get): ReadonlyMap<string, ShownTaskDetails> => {
    if (ids.length === 0) return new Map();
    const { environmentId, threadId: initiativeId } = parseThreadKey(thread);
    return new Map(
      ids.map((id) => {
        const result = get(
          serverEnvironment.initiativeTaskDetailsLive({
            environmentId,
            input: { initiativeId, id: id as InitiativeTaskId },
          }),
        );
        const details = AsyncResult.getOrElse(result, () => null);
        const failed = result._tag === "Failure";
        const state =
          details === null ? (failed ? "failed" : "loading") : failed ? "stopped" : "loaded";
        return [
          id,
          {
            state,
            fingerprint: details?.fingerprint ?? null,
            description: details?.description ?? null,
            updatedAt: details?.updatedAt ?? null,
          },
        ];
      }),
    );
  }).pipe(Atom.withEquality<ReadonlyMap<string, ShownTaskDetails>>(Equal.equals));
});

/** Which version of each of these tasks its description on screen belongs to. */
export const useShownTaskDetails = (key: string, ids: ReadonlyArray<InitiativeTaskId>) =>
  useAtomValue(shownTaskDetailsAtom(JSON.stringify([key, ...ids])));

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

const initiativeWorkerStagesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeWorkerStages === true,
  ),
);

/** What each worker that is at work does now, by its thread. */
export const initiativeWorkerActivitiesAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  const { environmentId, threadId: initiativeId } = threadRef;
  return Atom.make((get): ReadonlyMap<ThreadId, InitiativeWorkerActivity> => {
    const stages = get(initiativeWorkerStagesSupportedAtom(environmentId))
      ? get(
          serverEnvironment.initiativeWorkerStagesLive({ environmentId, input: { initiativeId } }),
        )
      : null;
    // A failed read still has the stages from before it, which may be over.
    const reported = stages?._tag === "Success" ? stages.value : [];
    const family = get(environmentThreadShells.descendantSubagentsAtom(threadRef));
    const working = get(initiativeWorkerGroupsAtom(key)).find(({ group }) => group === "working");
    return new Map(
      working?.workers.map(({ shell }) => [
        shell.id,
        initiativeWorkerActivity(shell, family, reported),
      ]),
    );
    // By value, so one worker's change leaves the other rows alone.
  }).pipe(Atom.withEquality<ReadonlyMap<ThreadId, InitiativeWorkerActivity>>(Equal.equals));
});

const taskRows = (
  get: Atom.AtomContext,
  key: string,
  tasks: ReadonlyArray<InitiativeTask>,
): ReadonlyArray<InitiativeTaskRow> => {
  const { environmentId, threadId } = parseThreadKey(key);
  const workers = get(initiativeWorkerGroupsAtom(key)).flatMap((group) => group.workers);
  return initiativeTaskRows({
    tasks,
    workers: new Map(workers.map((worker) => [worker.shell.id, worker])),
    workersPending:
      threadFamilyRead(get(threadFamilies.familyAtom(environmentId, threadId))) === "pending",
    readPullRequestState: (pullRequest) =>
      get(branchPullRequestStateAtom(environmentId, pullRequest)),
  });
};

/**
 * An initiative's tasks with what their workers show, null until the list loads. Idle workers are
 * known only while the initiative's thread family is mounted.
 */
export const initiativeTaskRowsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<InitiativeTaskRow> | null => {
    const tasks = get(initiativeTasksAtom(key));
    return tasks && taskRows(get, key, tasks);
    // By value, so a worker's update that changes no row renders nothing.
  }).pipe(Atom.withEquality<ReadonlyArray<InitiativeTaskRow> | null>(Equal.equals)),
);

const initiativeOverlapsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    overlappingTasks(
      get(initiativeTasksAtom(key)) ?? [],
      (tasks) => new Map(taskRows(get, key, tasks).map(({ task, stage }) => [task.id, stage])),
    ),
  ).pipe(Atom.withEquality<ReturnType<typeof overlappingTasks>>(Equal.equals)),
);

/** Which unfinished tasks may change the same files, by task. The same wherever tasks show. */
export const useInitiativeOverlaps = (key: string) => useAtomValue(initiativeOverlapsAtom(key));
