import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { initiativeTaskQueryAtom } from "~/state/initiativeTasks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { showInitiativeTaskFailure } from "./useInitiativeTaskChanges";

/** Lets the queue start tasks again after the stop that the user was shown. */
export function ContinueQueueButton({
  threadRef,
  stoppedAt,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Tells the stop on screen from a newer one, whose reason the user hasn't read. */
  readonly stoppedAt: string;
}) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const send = useAtomCommand(serverEnvironment.continueInitiativeQueue, { reportFailure: false });
  /** The stop that was continued, which stays on screen until a newer list arrives. */
  const [continued, setContinued] = useState<string | null>(null);
  const clicks = useLandedClicks([stoppedAt]);
  const onContinue = async () => {
    setContinued(stoppedAt);
    const result = await send({ environmentId, input: { initiativeId, stoppedAt } });
    // Also after a refusal, which means that the list is out of date.
    appAtomRegistry.refresh(initiativeTaskQueryAtom(threadKey(threadRef)));
    if (result._tag !== "Failure") return;
    setContinued((current) => (current === stoppedAt ? null : current));
    void showInitiativeTaskFailure("continue", "change-plan", initiativeId, result);
  };
  return (
    <LandedClickGuard guarded={clicks.moved || clicks.isNew(stoppedAt)}>
      <Button
        size="xs"
        variant="outline"
        disabled={continued === stoppedAt}
        onClick={() => void onContinue()}
      >
        <T context="verb, lets a stopped queue start tasks again">Continue</T>
      </Button>
    </LandedClickGuard>
  );
}
