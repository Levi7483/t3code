import { useAtomValue } from "@effect/atom-react";
import { describeInitiativeFailure } from "@t3tools/client-runtime/initiative-failure";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeRunId, InitiativeRunStartInput } from "@t3tools/contracts/initiativeRun";
import { getMessages, msg } from "gt-react";

import { APP_VERSION } from "~/branding";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { showInitiativeFailure } from "./showInitiativeFailure";

/** Switches an initiative's autonomous mode. Each resolves to null, or to what went wrong. */
export function useRunActions({ environmentId, threadId: initiativeId }: ScopedThreadRef) {
  const options = { reportFailure: false };
  const start = useAtomCommand(serverEnvironment.startInitiativeRun, options);
  const stop = useAtomCommand(serverEnvironment.stopInitiativeRun, options);
  const skip = useAtomCommand(serverEnvironment.skipInitiativeQuestions, options);
  const canStart = useAtomValue(serverEnvironment.startInitiativeRun.permissionAtom(environmentId));

  const outcomeOf = async (
    request: Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<string | null> => {
    const result = await request;
    if (result._tag !== "Failure") return null;
    const messages = await getMessages();
    const failure = describeInitiativeFailure(
      {
        action: "run",
        initiativeId,
        cause: result.cause,
        appVersion: APP_VERSION,
        time: new Date().toISOString(),
      },
      messages,
    );
    // Beside the switch there is no room for the details to copy.
    if (failure.report !== null) {
      showInitiativeFailure(messages(msg("Autonomous mode ran into a problem")), failure);
    }
    return failure.message;
  };
  return {
    canStart,
    start: (input: Omit<InitiativeRunStartInput, "initiativeId">) =>
      outcomeOf(start({ environmentId, input: { initiativeId, ...input } })),
    stop: (runId: InitiativeRunId) =>
      outcomeOf(stop({ environmentId, input: { initiativeId, runId } })),
    skipQuestions: (runId: InitiativeRunId) =>
      outcomeOf(skip({ environmentId, input: { initiativeId, runId } })),
  };
}
