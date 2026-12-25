import type { InitiativeFailure } from "@t3tools/client-runtime/initiative-failure";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { CopyDetailsButton } from "./CopyDetailsButton";

/** Shows a failure where no notice can. */
export function showInitiativeFailure(title: string, { message, report }: InitiativeFailure) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      ...(report === null
        ? { description: message }
        : {
            description: (
              <span className="flex flex-col items-start gap-2">
                {message}
                <CopyDetailsButton report={report} />
              </span>
            ),
            // One copy button is enough.
            data: { hideCopyButton: true },
          }),
    }),
  );
}
