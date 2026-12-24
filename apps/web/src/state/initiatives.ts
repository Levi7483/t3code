import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import * as Atom from "effect/reactivity/Atom";

import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentQueryDataAtom } from "./query";
import { serverEnvironment } from "./server";

const initiativesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .initiatives === true,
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
