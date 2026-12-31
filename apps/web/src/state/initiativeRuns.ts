import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeInterview } from "@t3tools/contracts/initiativeRun";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentQueryDataAtom, useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { waitForAtomValue } from "./waitForAtomValue";

const initiativeRunsSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean | null => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return config === undefined ? null : config.environment.capabilities.initiativeRuns === true;
  }),
);

/** Whether this environment runs initiatives on its own. Null until that is known. */
export const useInitiativeRunsSupported = (environmentId: EnvironmentId): boolean | null =>
  useAtomValue(initiativeRunsSupportedAtom(environmentId));

const supervisedRunsSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeSupervisedRuns === true,
  ),
);

/** Whether a run here can leave its questions to the user. An older server would answer them. */
export const useSupervisedRunsSupported = (environmentId: EnvironmentId) =>
  useAtomValue(supervisedRunsSupportedAtom(environmentId));

const interviewAtom = ({ environmentId, threadId }: ScopedThreadRef) =>
  serverEnvironment.initiativeInterviewLive({ environmentId, input: { initiativeId: threadId } });

/** Everything the interview of an initiative's last run shows. */
export function useInitiativeInterview(threadRef: ScopedThreadRef) {
  const supported = useInitiativeRunsSupported(threadRef.environmentId);
  return useEnvironmentQuery(supported === true ? interviewAtom(threadRef) : null);
}

/** What an initiative shows of its last run at all times. Null without one, or until it loads. */
export const initiativeRunStatusAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get) =>
    get(initiativeRunsSupportedAtom(environmentId)) === true
      ? get(
          environmentQueryDataAtom(
            serverEnvironment.initiativeRunLive({
              environmentId,
              input: { initiativeId: threadId },
            }),
          ),
        )
      : null,
  );
});

export const useInitiativeRunStatus = (threadRef: ScopedThreadRef) =>
  useAtomValue(initiativeRunStatusAtom(threadKey(threadRef)));

const READ_TIMEOUT_MS = 3_000;

/** The last run, loaded if need be. Null without one, or when it can't be told in time. */
async function readRun(registry: AtomRegistry.AtomRegistry, threadRef: ScopedThreadRef) {
  if (!registry.get(initiativeRunsSupportedAtom(threadRef.environmentId))) return null;
  const status = initiativeRunStatusAtom(threadKey(threadRef));
  const release = registry.mount(status);
  try {
    await waitForAtomValue({
      registry,
      atom: status,
      predicate: (value) => value !== null,
      timeoutMs: READ_TIMEOUT_MS,
    });
    return registry.get(status)?.run ?? null;
  } finally {
    release();
  }
}

/** Whether the initiative answers its questions itself now. False when it can't be told in time. */
export const decidesOnItsOwn = async (
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
) => {
  const run = await readRun(registry, threadRef);
  return run?.state === "running" && run.supervised !== true;
};

/** How the initiative's run ended by itself after `sinceMs`, or null. */
export async function readRunEnd(
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
  sinceMs: number,
) {
  const run = await readRun(registry, threadRef);
  if (run?.state !== "ended" && run?.state !== "rework") return null;
  const { at, reason } = run.ended ?? {};
  return at === undefined || reason == null || reason === "user" || Date.parse(at) <= sinceMs
    ? null
    : { at, reason };
}

/** The interview, loaded if need be. Null without one, undefined when it can't be told in time. */
export async function readInitiativeInterview(
  threadRef: ScopedThreadRef,
): Promise<InitiativeInterview | null | undefined> {
  if (!appAtomRegistry.get(initiativeRunsSupportedAtom(threadRef.environmentId))) return null;
  const query = interviewAtom(threadRef);
  const release = appAtomRegistry.mount(query);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: query,
      predicate: ({ _tag }) => _tag !== "Initial",
      timeoutMs: READ_TIMEOUT_MS,
    });
    return appAtomRegistry.get(query)._tag === "Success"
      ? appAtomRegistry.get(environmentQueryDataAtom(query))
      : undefined;
  } finally {
    release();
  }
}
