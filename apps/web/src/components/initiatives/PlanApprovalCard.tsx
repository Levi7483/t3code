import { useAtomValue } from "@effect/atom-react";
import { awaitsApproval } from "@t3tools/client-runtime/initiative-plan";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import { part, plural, T, useGT } from "gt-react";
import { useRef } from "react";
import { create } from "zustand";

import { initiativeTasksAtom, useInitiativePlanSupported } from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { PlanApproval } from "./PlanApproval";
import { usePanelFocus } from "./usePanelFocus";
import { useCanDecidePlan } from "./usePlanActions";

/** The proposals that showed when the user hid the card, by thread. Any other one opens it again. */
const useHiddenProposals = create<Readonly<Record<string, ReadonlyArray<string> | undefined>>>(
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

function LiveCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const tasks = useAtomValue(initiativeTasksAtom(key)) ?? [];
  const hidden = useHiddenProposals((byThread) => byThread[key]);
  const canChange = useCanDecidePlan(threadRef);
  const cardRef = useRef<HTMLDivElement>(null);
  const focus = usePanelFocus(cardRef);
  const waiting = tasks.filter(awaitsApproval);
  const proposals = waiting.map(({ id, plan }) => JSON.stringify([id, plan?.fingerprint]));
  const open = proposals.some((proposal) => hidden?.includes(proposal) !== true);
  const count = waiting.length;
  return (
    // Stays when it is empty, so focus has somewhere to go once the last task is approved.
    <div ref={cardRef} tabIndex={-1} className="outline-none" {...focus}>
      {count === 0 ? null : (
        <div className="mb-2 rounded-lg border border-border bg-background">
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
              aria-label={open ? gt`Hide tasks to approve` : gt`Show tasks to approve`}
              onClick={() => useHiddenProposals.setState({ [key]: open ? proposals : undefined })}
            >
              {open ? (
                <T context="verb, collapses the tasks to approve">Hide</T>
              ) : (
                <T context="verb, opens the tasks to approve">Show</T>
              )}
            </Button>
          </div>
          {open ? (
            <div className="max-h-80 overflow-auto border-t border-border/60 p-2">
              <PlanApproval threadRef={threadRef} tasks={tasks} canChange={canChange} />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
