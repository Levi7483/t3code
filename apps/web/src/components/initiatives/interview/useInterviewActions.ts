import { useAtomValue } from "@effect/atom-react";
import { describeInitiativeFailure } from "@t3tools/client-runtime/initiative-failure";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeRunAnswer,
  InitiativeRunDecision,
  InitiativeRunId,
  InitiativeRunPick,
  InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { getMessages, msg } from "gt-react";

import { APP_VERSION } from "~/branding";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { showInitiativeFailure } from "../showInitiativeFailure";
import { saveDecision } from "./decisionSaves";

/** Null when it was done, else what to tell the user. */
export type InterviewOutcome = Promise<string | null>;

/** What the user can do in a run's interview, and whether this session may. */
export function useInterviewActions(threadRef: ScopedThreadRef, runId: InitiativeRunId) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const options = { reportFailure: false };
  const answer = useAtomCommand(serverEnvironment.answerInitiativeRun, options);
  const keepAll = useAtomCommand(serverEnvironment.keepAllInitiativeInterview, options);
  const finish = useAtomCommand(serverEnvironment.finishInitiativeInterview, options);
  const keepAfterAll = useAtomCommand(serverEnvironment.keepInitiativeAnswer, options);
  const retryReady = useAtomCommand(serverEnvironment.retryInitiativePullRequest, options);
  const close = useAtomCommand(serverEnvironment.closeInitiativeInterview, options);
  const reopen = useAtomCommand(serverEnvironment.reopenInitiativeInterview, options);
  const canAnswer = useAtomValue(
    serverEnvironment.answerInitiativeRun.permissionAtom(environmentId),
  );
  const canKeepAll = useAtomValue(
    serverEnvironment.keepAllInitiativeInterview.permissionAtom(environmentId),
  );
  const canFinish = useAtomValue(
    serverEnvironment.finishInitiativeInterview.permissionAtom(environmentId),
  );

  const outcomeOf = async (
    request: Promise<AtomCommandResult<unknown, unknown>>,
  ): InterviewOutcome => {
    const result = await request;
    if (result._tag !== "Failure") return null;
    const messages = await getMessages();
    const failure = describeInitiativeFailure(
      {
        action: "interview",
        initiativeId,
        cause: result.cause,
        appVersion: APP_VERSION,
        time: new Date().toISOString(),
      },
      messages,
    );
    // Beside the button there is no room for the details to copy.
    if (failure.report !== null) {
      showInitiativeFailure(messages(msg("The interview ran into a problem")), failure);
    }
    return failure.message;
  };
  const run = { initiativeId, runId };
  return {
    canAnswer,
    canKeepAll,
    canFinish,
    runId,
    /** Replaces the decision as given, and is refused when it has another version by then. */
    answer: (
      decision: InitiativeRunDecision,
      value: InitiativeRunAnswer | null,
      text?: string,
      pick?: InitiativeRunPick,
    ): InterviewOutcome =>
      saveDecision(runId, decision, { answer: value, text, pick }, async () => {
        const { id: decisionId, round, answeredAt, choice, version } = decision;
        const request = answer({
          environmentId,
          input: {
            ...run,
            decisionId,
            round,
            answeredAt,
            choice,
            answer: value,
            ...(version === undefined ? {} : { version }),
            ...(text === undefined ? {} : { text }),
            ...(pick === undefined ? {} : { pick }),
          },
        });
        const error = await outcomeOf(request);
        const result = await request;
        return result._tag === "Failure" ? { error: error ?? "" } : result.value;
      }),
    keepAll: (fingerprint: string) =>
      outcomeOf(keepAll({ environmentId, input: { ...run, fingerprint } })),
    finish: (fingerprint: string) =>
      outcomeOf(finish({ environmentId, input: { ...run, fingerprint } })),
    keepAfterAll: ({ id: decisionId, round }: InitiativeRunDecision) =>
      outcomeOf(keepAfterAll({ environmentId, input: { ...run, decisionId, round } })),
    retryReady: ({ host, repository, number, headSha }: InitiativeRunPullRequest) =>
      outcomeOf(
        retryReady({ environmentId, input: { ...run, host, repository, number, headSha } }),
      ),
    close: () => outcomeOf(close({ environmentId, input: run })),
    reopen: () => outcomeOf(reopen({ environmentId, input: run })),
  };
}
export type InterviewActions = ReturnType<typeof useInterviewActions>;
