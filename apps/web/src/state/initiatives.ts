import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentQueryDataAtom, useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";
import { waitForAtomValue } from "./waitForAtomValue";

const initiativesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiatives === true,
  ),
);

const initiativeLinearSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeLinear === true,
  ),
);

const linearSuggestionsSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiativeLinearSuggestions === true,
  ),
);

// A string, so a config push that changes nothing here re-renders no reader.
const initiativeEnvironmentsKeyAtom = Atom.make((get) =>
  environmentIdsKey(
    get(environmentSummaries.connectedEnvironmentIdsAtom).filter((id) =>
      get(initiativesSupportedAtom(id)),
    ),
  ),
).pipe(Atom.withLabel("web-initiative-environments"));

const environmentInitiativesAtom = Atom.family((environmentId: EnvironmentId) =>
  environmentQueryDataAtom(serverEnvironment.initiativesLive({ environmentId, input: {} })),
);

/** The threads that coordinate an initiative, the same set until one starts or goes away. */
export const initiativeIdsAtom = Atom.family((environmentId: EnvironmentId) => {
  let previous: ReadonlySet<ThreadId> = new Set();
  return Atom.make((get) => {
    const list = get(initiativesSupportedAtom(environmentId))
      ? get(environmentInitiativesAtom(environmentId))
      : null;
    const next = new Set(list?.initiatives.map((initiative) => initiative.id));
    if (next.size !== previous.size || [...next].some((id) => !previous.has(id))) previous = next;
    return previous;
  }).pipe(Atom.withLabel(`web-initiative-ids:${environmentId}`));
});

/**
 * The environments whose initiatives have loaded, or that have none. When one's list first
 * arrives it can flag a thread for a question that was already open.
 */
export const initiativesKnownKeyAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return environmentIdsKey(
    get(environmentSummaries.environmentIdsAtom).filter(
      (id) =>
        configs.has(id) &&
        (!get(initiativesSupportedAtom(id)) || get(environmentInitiativesAtom(id)) !== null),
    ),
  );
}).pipe(Atom.withLabel("web-initiatives-known"));

export const initiativesKnownIn = (key: string, environmentId: EnvironmentId) =>
  key.split("\n").includes(environmentId);

const initiativeListsAtom = environmentAtomList("web-initiative-lists", environmentInitiativesAtom);

const createPermissionsAtom = environmentAtomList(
  "web-initiative-create-permissions",
  serverEnvironment.createInitiative.permissionAtom,
);

const NO_INITIATIVE_ATOM = Atom.make<Initiative | null | undefined>(null);

const initiativeAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get): Initiative | null | undefined => {
    if (!get(initiativesSupportedAtom(environmentId))) return null;
    const list = get(environmentInitiativesAtom(environmentId));
    if (list === null) return undefined;
    return list.initiatives.find((initiative) => initiative.id === threadId) ?? null;
  }).pipe(Atom.withLabel(`web-initiative:${key}`));
});

/** Whether a connected environment runs initiatives. */
export function useInitiativesSupported(): boolean {
  return useAtomValue(initiativeEnvironmentsKeyAtom, (key) => key !== "");
}

/** Whether an environment can link its initiatives to Linear projects. */
export function useInitiativeLinearSupported(environmentId: EnvironmentId): boolean {
  return useAtomValue(initiativeLinearSupportedAtom(environmentId));
}

/** An initiative's suggested Linear updates, or null where the server has none. */
export function useLinearSuggestionsAtom({ environmentId, threadId }: ScopedThreadRef) {
  const isSupported = useAtomValue(linearSuggestionsSupportedAtom(environmentId));
  return isSupported
    ? serverEnvironment.initiativeLinearSuggestionsLive({
        environmentId,
        input: { initiativeId: threadId },
      })
    : null;
}

/** How many suggested Linear updates of an initiative wait for the user. */
export function useWaitingLinearSuggestions(ref: ScopedThreadRef): number {
  return useEnvironmentQueryData(useLinearSuggestionsAtom(ref))?.waiting.length ?? 0;
}

/**
 * The connected environments that run initiatives, whether you may start one there, and the
 * initiatives on each, null until they load.
 */
export function useInitiativeEnvironments() {
  const key = useAtomValue(initiativeEnvironmentsKeyAtom);
  const lists = useAtomValue(initiativeListsAtom(key));
  const permissions = useAtomValue(createPermissionsAtom(key));
  return lists.map((list, index) => ({
    environmentId: key.split("\n")[index] as EnvironmentId,
    initiatives: list?.initiatives ?? null,
    canCreate: permissions[index] === true,
  }));
}

/** The initiative this thread coordinates, null when it coordinates none, undefined until known. */
export function useInitiative(ref: ScopedThreadRef | null): Initiative | null | undefined {
  return useAtomValue(ref === null ? NO_INITIATIVE_ATOM : initiativeAtom(threadKey(ref)));
}

/** Whether this thread is known to coordinate an initiative. Its rows share one list per environment. */
export function useCoordinatesInitiative(ref: ScopedThreadRef): boolean {
  return useAtomValue(initiativeAtom(threadKey(ref)), (initiative) => initiative != null);
}

const READ_TIMEOUT_MS = 3_000;

/** One environment's initiatives, loaded if need be; undefined when it cannot tell in time. */
export async function readInitiatives(
  environmentId: EnvironmentId,
): Promise<ReadonlyArray<Initiative> | undefined> {
  if (!appAtomRegistry.get(environmentPresentations.serverConfigsAtom).has(environmentId)) {
    return undefined;
  }
  if (!appAtomRegistry.get(initiativesSupportedAtom(environmentId))) return [];
  const atom = environmentInitiativesAtom(environmentId);
  const release = appAtomRegistry.mount(atom);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (list) => list !== null,
      timeoutMs: READ_TIMEOUT_MS,
    });
    return appAtomRegistry.get(atom)?.initiatives;
  } finally {
    release();
  }
}
