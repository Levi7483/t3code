import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeQueue } from "@t3tools/contracts/initiativeTask";
import { T } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { ContinueQueueButton } from "./ContinueQueueButton";

/** Says why nothing starts any more, and lets the user go on. */
export function QueueStopped({
  threadRef,
  queue,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly queue: InitiativeQueue;
  readonly canChange: boolean;
}) {
  return queue.stopped === null ? null : (
    <Alert role="status" variant="warning" size="compact" controlAlignment="first-line">
      <CircleAlertIcon />
      <AlertTitle>
        <T>The queue stopped</T>
      </AlertTitle>
      <AlertDescription>
        <p className="wrap-anywhere">{queue.stopped.reason}</p>
        {canChange ? (
          <ContinueQueueButton threadRef={threadRef} stoppedAt={queue.stopped.at} />
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
