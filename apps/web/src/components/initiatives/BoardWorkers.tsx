import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { queueLimitInEffect } from "@t3tools/contracts/initiativeQueue";
import type { InitiativeQueue } from "@t3tools/contracts/initiativeTask";
import { part, plural, useGT } from "gt-react";
import { UsersIcon } from "lucide-react";

import { initiativeQueueAtom } from "~/state/initiativeTasks";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useWorkerLimit } from "./usePlanActions";
import { WorkerLimit } from "./WorkerLimit";

/** How many workers run and may run at once. Nothing where the server has no queue. */
export function BoardWorkers({
  threadRef,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canChange: boolean;
}) {
  const queue = useAtomValue(initiativeQueueAtom(threadKey(threadRef)));
  return queue === null ? null : (
    <LoadedWorkers threadRef={threadRef} queue={queue} canChange={canChange} />
  );
}

function useWorkersText({ running }: InitiativeQueue, limit: number) {
  const gt = useGT();
  if (limit === 0) {
    return running === undefined || running === 0
      ? gt`Nothing new starts`
      : gt({
          context: "how many workers run now",
        })`${{ count: running }} running · Nothing new starts`;
  }
  if (running === undefined) return gt`Workers at once: ${{ limit }}`;
  if (running > limit) {
    return gt`${plural(
      { count: running },
      {
        one: part`${{ count: running }} worker running, limit ${{ limit }}`,
        other: part`${{ count: running }} workers running, limit ${{ limit }}`,
      },
    )}`;
  }
  return gt`${plural(
    { count: limit },
    {
      one: part`${{ running }} of ${{ count: limit }} worker running`,
      other: part`${{ running }} of ${{ count: limit }} workers running`,
    },
  )}`;
}

function LoadedWorkers({
  threadRef,
  queue,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly queue: InitiativeQueue;
  readonly canChange: boolean;
}) {
  const { limit: ownLimit } = useWorkerLimit(threadRef, queue.limit);
  const limit = queueLimitInEffect({ ...queue, limit: ownLimit });
  const text = useWorkersText(queue, limit);
  const content = (
    <>
      <UsersIcon aria-hidden className="size-3.5 sm:hidden" />
      <span aria-hidden className="tabular-nums sm:hidden">
        {queue.running === undefined ? limit : `${queue.running}/${limit}`}
      </span>
      <span className="tabular-nums max-sm:sr-only">{text}</span>
    </>
  );
  return canChange ? (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="outline" />}>{content}</PopoverTrigger>
      <PopoverPopup align="end" padding="compact">
        <WorkerLimit threadRef={threadRef} queue={queue} canChange />
      </PopoverPopup>
    </Popover>
  ) : (
    <span className="flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
      {content}
    </span>
  );
}
