import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Initiative, InitiativeChangeStatusInput } from "@t3tools/contracts/initiative";
import { getMessages, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { initiativeDeletionMessage } from "./confirmThreadDeletion";

/** Pauses, resumes, archives, unarchives and deletes one initiative, one action at a time. */
export function useInitiativeActions(environmentId: EnvironmentId, initiative: Initiative) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const changeStatus = useAtomCommand(serverEnvironment.changeInitiativeStatus, {
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteInitiative, { reportFailure: false });
  const canOperate = useAtomValue(
    serverEnvironment.changeInitiativeStatus.permissionAtom(environmentId),
  );
  const { id } = initiative;

  const run = async (title: string, action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setBusy(true);
    const result = await action();
    setBusy(false);
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      const description = atomCommandFailureMessage(result, await getMessages());
      toastManager.add(stackedThreadToast({ type: "error", title, description }));
    }
    return false;
  };

  return {
    busy,
    disabled: busy || !canOperate,
    change: (action: InitiativeChangeStatusInput["action"]) =>
      run(gt`Could not update the initiative`, () =>
        changeStatus({ environmentId, input: { id, action } }),
      ),
    /** Asks first. Resolves to whether the initiative is gone. */
    confirmAndDelete: async () => {
      const message = initiativeDeletionMessage(environmentId, initiative, m);
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      return (
        confirmed &&
        (await run(gt`Could not delete the initiative`, () =>
          remove({ environmentId, input: { id } }),
        ))
      );
    },
  };
}
