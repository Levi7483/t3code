import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Copies what caused an unexpected failure, for the user to paste where they ask for help. */
export function CopyDetailsButton({ report }: { readonly report: string }) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy the details`,
          description: thrownErrorMessage(error, m),
        }),
      ),
  });
  return (
    <Button size="xs" variant="outline" onClick={() => copyToClipboard(report)}>
      {/* Always as wide as the longer label, so nothing around the button moves. */}
      <span className="grid justify-items-center *:col-start-1 *:row-start-1">
        <span className={isCopied ? "invisible" : undefined}>
          <T>Copy details</T>
        </span>
        <span className={isCopied ? undefined : "invisible"}>
          <T>Copied</T>
        </span>
      </span>
    </Button>
  );
}
