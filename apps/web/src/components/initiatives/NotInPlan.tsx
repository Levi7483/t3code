import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";

import { plannedWorkerIdsAtom } from "~/state/initiativeTasks";

/** Marks a worker that no task of the initiative names. */
export function NotInPlan({
  coordinatorRef,
  workerId,
}: {
  readonly coordinatorRef: ScopedThreadRef;
  readonly workerId: ThreadId;
}) {
  const isLoose = useAtomValue(
    plannedWorkerIdsAtom(threadKey(coordinatorRef)),
    (planned) => planned !== null && !planned.includes(workerId),
  );
  return isLoose ? (
    <span className="shrink-0">
      <T context="a worker that belongs to no task">Not in the plan</T>
    </span>
  ) : null;
}
