import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describeInitiativeFailure } from "@t3tools/client-runtime/initiative-failure";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Initiative, InitiativeChangeStatusInput } from "@t3tools/contracts/initiative";
import { getMessages, msg, useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { APP_VERSION } from "~/branding";
import { requestConfirmDialog } from "~/confirmDialog";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { initiativeDeletionMessage } from "./confirmThreadDeletion";
import {
  addNoticeArea,
  hasNoticeArea,
  setInitiativeBusy,
  setInitiativeNotice,
  useInitiativeBusy,
} from "./initiativeNotices";
import { showInitiativeFailure } from "./showInitiativeFailure";

type Action = InitiativeChangeStatusInput["action"] | "delete";

export const INITIATIVE_FAILURE_TITLES: Record<Action | "lost", string> = {
  pause: msg("Pausing ran into a problem"),
  resume: msg("Resuming ran into a problem"),
  archive: msg("Archiving ran into a problem"),
  unarchive: msg("Unarchiving ran into a problem"),
  delete: msg("Deleting ran into a problem"),
  lost: msg("Connection lost"),
};

/** Pauses, resumes, archives, unarchives and deletes one initiative, one action at a time. */
export function useInitiativeActions(environmentId: EnvironmentId, initiative: Initiative) {
  const m = useMessages();
  const noticeAreaRef = useRef<HTMLDivElement>(null);
  const changeStatus = useAtomCommand(serverEnvironment.changeInitiativeStatus, {
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteInitiative, { reportFailure: false });
  const canOperate = useAtomValue(
    serverEnvironment.changeInitiativeStatus.permissionAtom(environmentId),
  );
  const { id } = initiative;
  const threadRef = scopeThreadRef(environmentId, id);
  const key = threadKey(threadRef);
  const busy = useInitiativeBusy(threadRef);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells a change begun in a view that has closed whether this one shows its failure
  useEffect(() => (noticeAreaRef.current === null ? undefined : addNoticeArea(key)), [key]);

  const run = async (
    action: Action,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    setInitiativeBusy(threadRef, true);
    const result = await command();
    setInitiativeBusy(threadRef, false);
    if (result._tag !== "Failure") {
      setInitiativeNotice(threadRef, undefined);
      return true;
    }
    const messages = await getMessages();
    const failure = describeInitiativeFailure(
      {
        action,
        initiativeId: id,
        cause: result.cause,
        appVersion: APP_VERSION,
        time: new Date().toISOString(),
      },
      messages,
    );
    const halts = action === "pause" || action === "archive";
    if (halts) setInitiativeNotice(threadRef, { action, failure });
    // An archive can take 30 seconds, by when the user may be looking at something else.
    if (!halts || !hasNoticeArea(threadRef)) {
      const title = INITIATIVE_FAILURE_TITLES[failure.kind === "lost" ? "lost" : action];
      showInitiativeFailure(messages(title), failure);
    }
    return false;
  };

  return {
    busy,
    disabled: busy || !canOperate,
    /** Goes on the element that shows the initiative's notice. */
    noticeAreaRef,
    change: (action: InitiativeChangeStatusInput["action"]) =>
      run(action, () => changeStatus({ environmentId, input: { id, action } })),
    /** Asks first. Resolves to whether the initiative is gone. */
    confirmAndDelete: async () => {
      const message = await initiativeDeletionMessage(environmentId, initiative, m);
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      return confirmed && (await run("delete", () => remove({ environmentId, input: { id } })));
    },
  };
}
