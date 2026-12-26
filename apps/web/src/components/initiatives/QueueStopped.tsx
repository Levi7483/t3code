import type { InitiativeQueue } from "@t3tools/contracts/initiativeTask";
import { T } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

/** Says why nothing starts any more. */
export function QueueStopped({ queue }: { readonly queue: InitiativeQueue }) {
  return queue.stopped === null ? null : (
    <Alert role="status" variant="warning" size="compact" controlAlignment="first-line">
      <CircleAlertIcon />
      <AlertTitle>
        <T>The queue stopped</T>
      </AlertTitle>
      <AlertDescription>
        <p className="wrap-anywhere">{queue.stopped.reason}</p>
      </AlertDescription>
    </Alert>
  );
}
