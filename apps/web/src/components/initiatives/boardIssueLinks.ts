import { useAtomMount } from "@effect/atom-react";
import { mayContainStandaloneIssueLink } from "@t3tools/client-runtime/issue-links";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type { MouseEvent } from "react";

import { useOpenIssueLink } from "~/lib/openIssueLink";
import { ISSUES_PANEL_REF } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { environmentQueryDataAtom } from "~/state/query";

const NO_TRACKERS_ATOM = Atom.make(null);

const trackersAtom = (environmentId: EnvironmentId) =>
  environmentQueryDataAtom(issueTrackerEnvironment.connections({ environmentId, input: {} }));

/** Keeps the environment's trackers loaded, once for all cards, while a task needs them. */
export const useBoardIssueTrackers = (environmentId: EnvironmentId, isNeeded: boolean) =>
  useAtomMount<unknown>(isNeeded ? trackersAtom(environmentId) : NO_TRACKERS_ATOM);

/** Opens an issue on the Issues page: the board has no right panel to show it in. */
export function useOpenBoardIssueLink(threadRef: ScopedThreadRef) {
  const openIssueLink = useOpenIssueLink(threadRef, ISSUES_PANEL_REF);
  return (event: MouseEvent<HTMLElement>, url: string) => {
    // Read at click time, so that loading them redraws no card.
    const trackers = mayContainStandaloneIssueLink(url)
      ? appAtomRegistry.get(trackersAtom(threadRef.environmentId))
      : null;
    return openIssueLink(event, url, undefined, trackers ?? undefined);
  };
}
