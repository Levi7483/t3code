import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import { part, plural, T, useGT } from "gt-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { initiativeTasksAtom, useInitiativePlanSupported } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { ComposerBanner } from "../chat/ComposerBanner";
import { composerDismissals, useComposerDismissals } from "../chat/composerDismissals";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { UpdatesStopped } from "./PanelMessage";
import { PlanApproval } from "./PlanApproval";
import { usePanelFocus } from "./usePanelFocus";
import { useCanDecidePlan, useForgetDecided } from "./usePlanActions";

/** The proposals that showed when the user collapsed it, by thread. Any other one opens it again. */
const useCollapsedProposals = create<Readonly<Record<string, ReadonlyArray<string> | undefined>>>(
  () => ({}),
);

/** Above the coordinator's message box: the tasks that wait for the user's approval. */
export function PlanApprovalCard({
  threadRef,
  initiative,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
}) {
  const supported = useInitiativePlanSupported(threadRef.environmentId);
  return supported && initiative.status !== "archived" ? <LiveCard threadRef={threadRef} /> : null;
}

/** Where the element ends on the page, which everything around it can change. Known before paint. */
function useBottomEdge(elementRef: RefObject<HTMLElement | null>): number | null {
  const [bottom, setBottom] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the DOM; what moves the card, such as the message box or an approval, resizes one of the elements it is in
  useEffect(() => {
    const element = elementRef.current;
    if (element === null) return;
    const around: Array<Element> = [];
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      around.push(parent);
    }
    return observeResize(around, () =>
      setBottom(Math.round(element.getBoundingClientRect().bottom)),
    );
  }, [elementRef]);
  return bottom;
}

function LiveCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  const list = useAtomValue(initiativeTasksAtom(key));
  const tasks = list ?? [];
  const enabled = useClientSettings((settings) => settings.showInitiativeApprovalBanner);
  const collapsed = useCollapsedProposals((byThread) => byThread[key]);
  const canChange = useCanDecidePlan(threadRef);
  const cardRef = useRef<HTMLDivElement>(null);
  const focus = usePanelFocus(cardRef);
  const bottom = useBottomEdge(cardRef);
  const clicks = useLandedClicks(
    bottom === null ? [] : [`bottom:${bottom}`, `error:${query.error}`],
  );
  const waiting = tasks.filter(awaitsApproval);
  const proposals = waiting.map(({ id, plan }) => JSON.stringify([id, plan?.fingerprint]));
  const card = {
    key: JSON.stringify(["plan", key]),
    version: JSON.stringify([proposals.toSorted(), query.error !== null]),
  };
  const saved = useComposerDismissals();
  const shown = enabled && saved.get(card.key) !== card.version;
  const dismiss = (
    <ComposerBanner.Dismiss
      type="button"
      aria-label={gt`Dismiss`}
      onClick={() => composerDismissals.set([card], true)}
    />
  );
  const open = proposals.some((proposal) => collapsed?.includes(proposal) !== true);
  const count = waiting.length;
  useForgetDecided(threadRef, shown && open);
  return (
    // Stays when it is empty, so focus has somewhere to go once the last task is approved, or the
    // card is hidden.
    <div ref={cardRef} tabIndex={-1} className="outline-none" {...focus}>
      {!shown ? null : count === 0 ? (
        list === null && query.error !== null ? (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2">
            <UpdatesStopped query={query} />
            {dismiss}
          </div>
        ) : null
      ) : (
        <LandedClickGuard
          guarded={clicks.moved}
          className="mb-2 rounded-lg border border-border bg-background"
        >
          <div className="flex items-center gap-2 px-3 py-2 text-xs">
            <p className="min-w-0 flex-1 font-medium">
              {gt`${plural(
                { count },
                {
                  one: part`${{ count }} task waits for your approval`,
                  other: part`${{ count }} tasks wait for your approval`,
                },
              )}`}
            </p>
            <Button
              size="xs"
              variant="ghost-muted"
              aria-expanded={open}
              aria-label={open ? gt`Collapse tasks to approve` : gt`Expand tasks to approve`}
              onClick={() =>
                useCollapsedProposals.setState({ [key]: open ? proposals : undefined })
              }
            >
              {open ? (
                <T context="verb, collapses the tasks to approve">Collapse</T>
              ) : (
                <T context="verb, opens the tasks to approve">Expand</T>
              )}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={gt`Hide approval banner`}
              onClick={() => void updateClientSettings({ showInitiativeApprovalBanner: false })}
            >
              <T context="verb, hides the approval banner">Hide</T>
            </Button>
            {dismiss}
          </div>
          {query.error === null ? null : (
            <div className="border-t border-border/60 px-3 py-2">
              <UpdatesStopped query={query} />
            </div>
          )}
          {open ? (
            <div className="max-h-80 overflow-auto border-t border-border/60 p-2">
              <PlanApproval
                threadRef={threadRef}
                tasks={tasks}
                canChange={canChange}
                isHeadingHidden
              />
            </div>
          ) : null}
        </LandedClickGuard>
      )}
    </div>
  );
}
