import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { FailedSetup } from "@t3tools/client-runtime/initiative-task-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { showInitiativeFailure } from "./showInitiativeFailure";

/** How long the worker's new state may take to arrive and replace this button. */
const RETRIED_MS = 2_000;

/** Why a worker's workspace could not be set up, and how many messages wait for that. */
export function SetupProblem({ failedSetup }: { readonly failedSetup: FailedSetup | null }) {
  const gt = useGT();
  const reason = failedSetup?.reason ?? null;
  const count = failedSetup?.heldMessages ?? 0;
  return (
    <>
      {reason === null ? null : <p className="text-warning-foreground wrap-anywhere">{reason}</p>}
      {count === 0 ? null : (
        <p>
          {gt`${plural(
            { count },
            {
              one: part`${{ count }} message waits. It is sent once setup works.`,
              other: part`${{ count }} messages wait. They are sent once setup works.`,
            },
          )}`}
        </p>
      )}
    </>
  );
}

/** Sets up a worker's workspace again, and then starts it. */
export function RetrySetupButton({
  workerRef,
  runId,
  title,
}: {
  readonly workerRef: ScopedThreadRef;
  /** Its run that failed before it had a workspace. */
  readonly runId: RunId;
  /** What the worker is for. */
  readonly title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const retry = useAtomCommand(threadEnvironment.retryWorkspacePreparation, {
    reportFailure: false,
  });
  const [isSending, setIsSending] = useState(false);
  const onRetry = async () => {
    setIsSending(true);
    const { environmentId, threadId } = workerRef;
    const result = await retry({ environmentId, input: { threadId, runId } });
    if (result._tag !== "Failure") {
      setTimeout(() => setIsSending(false), RETRIED_MS);
      return;
    }
    setIsSending(false);
    showInitiativeFailure(gt`Could not try again`, {
      kind: "known",
      message:
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`Something went wrong. Try again.`,
      workers: [],
      report: null,
    });
  };
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={isSending}
      aria-label={gt`Try again: ${{ title }}`}
      onClick={() => void onRetry()}
    >
      <T>Try again</T>
    </Button>
  );
}
