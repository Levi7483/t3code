import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isLostReply } from "@t3tools/client-runtime/initiative-failure";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type InitiativeLinearSuggestion,
  type InitiativeLinearSuggestionCheck,
  InitiativeLinearSuggestionError,
  type InitiativeLinearSuggestionProblem,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatShortTimestamp } from "~/timestampFormat";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  actOnSuggestion,
  changeSuggestion,
  type EditedSuggestion,
  type LinearSuggestionDraft,
  type OpenedSuggestion,
  retrySave,
  saveSuggestion,
  type SaveSuggestion,
  suggestionKey,
  type SuggestionFailure,
} from "./linearSuggestionEdits";
import { linearFailureText } from "./useLinearActions";

/** Linear gives seconds and the text shows minutes, so it names the first one that is past. */
const wholeMinute = (iso: string) =>
  new Date(Math.ceil(Date.parse(iso) / 60_000) * 60_000).toISOString();

/** Why Linear couldn't be asked or said no, and what to do. A null kind is an unknown one. */
export function suggestionProblemText(
  {
    kind,
    retryAt,
  }: {
    readonly kind: InitiativeLinearSuggestionProblem | null;
    readonly retryAt: string | null;
  },
  timestampFormat: TimestampFormat,
  m: MessageResolver,
): string {
  switch (kind) {
    case "account-missing":
      return m(
        msg(
          "The Linear account used for this link is no longer saved. Select Refresh, then choose another account.",
        ),
      );
    case "no-access":
      return m(
        msg("This Linear key isn't allowed to post here. Ask for access, or use another key."),
      );
    case "not-found":
      return m(msg("It was deleted in Linear, or this key can't see it."));
    case "rate-limited": {
      const time =
        retryAt === null ? "" : formatShortTimestamp(wholeMinute(retryAt), timestampFormat);
      return time === ""
        ? m(msg("Linear's rate limit was reached. Try again later."))
        : m(msg`Linear's rate limit was reached. Try again after ${{ time }}.`);
    }
    case "refused":
      return m(msg("Linear refused this post. Change the text, or try again."));
    case "id-in-use":
      return m(
        msg(
          "This may already be in Linear, but T3 Code can't confirm it. Check in Linear, then copy the text or dismiss it.",
        ),
      );
    default:
      return linearFailureText({ kind, retryAt }, { linked: false, timestampFormat }, m);
  }
}

const isSuggestionError = Schema.is(InitiativeLinearSuggestionError);

/** What a refused question to Linear says, or null for any other failure. */
export const suggestionProblemOf = (error: unknown) =>
  isSuggestionError(error) && error.reason === "linear"
    ? { kind: error.kind ?? null, retryAt: error.retryAt ?? null }
    : null;

const failureOf = async (
  cause: Cause.Cause<unknown>,
  timestampFormat: TimestampFormat,
  isUnsure: boolean,
): Promise<SuggestionFailure> => {
  const m = await getMessages();
  if (isLostReply(cause)) {
    return {
      reason: null,
      message: m(
        msg(
          "The connection was lost before T3 Code knew the result. After reconnecting, this list shows what happened.",
        ),
      ),
    };
  }
  const error = Cause.squash(cause);
  if (!isSuggestionError(error)) {
    return {
      reason: null,
      message:
        (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
        m(msg("Something went wrong. Try again.")),
    };
  }
  const { reason, message } = error;
  const problem = suggestionProblemOf(error);
  if (problem !== null) {
    return { reason, message: suggestionProblemText(problem, timestampFormat, m) };
  }
  switch (reason) {
    case "changed":
      return { reason, message: m(msg("This suggestion changed.")) };
    case "other-poster":
      return {
        reason,
        message: m(
          msg(
            "Nothing was sent. The Linear key in use now belongs to another person. Check the name, then post again.",
          ),
        ),
      };
    case "warning":
      return {
        reason,
        message: m(
          isUnsure
            ? msg("The issue changed in Linear. Check it, then try again.")
            : msg("Nothing was sent. The issue changed in Linear. Check it, then post again."),
        ),
      };
    case "newer-waiting":
      return {
        reason,
        message: m(
          msg("A newer suggestion is waiting for the same place. Post or dismiss it first."),
        ),
      };
    default:
      return { reason, message };
  }
};

/** What can be done with an initiative's suggested Linear updates. */
export function useSuggestionActions(threadRef: ScopedThreadRef, timestampFormat: TimestampFormat) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const options = { reportFailure: false };
  const editDraft = useAtomCommand(serverEnvironment.editInitiativeLinearSuggestion, options);
  const dismissDraft = useAtomCommand(serverEnvironment.dismissInitiativeLinearSuggestion, options);
  const restoreDraft = useAtomCommand(serverEnvironment.restoreInitiativeLinearSuggestion, options);
  const postDraft = useAtomCommand(serverEnvironment.postInitiativeLinearSuggestion, options);

  const answerOf = async <A>(command: Promise<AtomCommandResult<A, unknown>>, isUnsure = false) => {
    const result = await command;
    return result._tag === "Success"
      ? { value: result.value }
      : { failure: await failureOf(result.cause, timestampFormat, isUnsure) };
  };
  const sendEdit =
    (id: string): SaveSuggestion =>
    (edit) =>
      answerOf(editDraft({ environmentId, input: { initiativeId, id, ...edit } }));

  return {
    change: (
      suggestion: OpenedSuggestion,
      change: Partial<Pick<LinearSuggestionDraft, "body" | "health">>,
    ) => {
      const { id } = suggestion.opened;
      changeSuggestion(suggestionKey(threadRef, id), suggestion, change, sendEdit(id));
    },
    save: ({ opened: { id } }: OpenedSuggestion) =>
      saveSuggestion(suggestionKey(threadRef, id), sendEdit(id)),
    saveAgain: (suggestion: OpenedSuggestion) => {
      const { id } = suggestion.opened;
      return retrySave(suggestionKey(threadRef, id), suggestion, sendEdit(id));
    },
    post: (
      suggestion: OpenedSuggestion,
      { poster }: InitiativeLinearSuggestionCheck,
      acceptedWarnings: NonNullable<InitiativeLinearSuggestionCheck["target"]>["warnings"],
    ) => {
      const { id } = suggestion.opened;
      const send = (edit: EditedSuggestion) =>
        answerOf(
          postDraft({
            environmentId,
            input: { initiativeId, id, ...edit, posterId: poster.id, acceptedWarnings },
          }),
          suggestion.saved?.status === "unsure",
        );
      return actOnSuggestion(suggestionKey(threadRef, id), suggestion, "post", send);
    },
    dismiss: (suggestion: OpenedSuggestion) => {
      const { id } = suggestion.opened;
      return actOnSuggestion(suggestionKey(threadRef, id), suggestion, "dismiss", (edit) =>
        answerOf(dismissDraft({ environmentId, input: { initiativeId, id, ...edit } })),
      );
    },
    restore: async ({ id, revision }: InitiativeLinearSuggestion) => {
      const answer = await answerOf(
        restoreDraft({ environmentId, input: { initiativeId, id, revision } }),
      );
      if ("value" in answer) return;
      const m = await getMessages();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not restore the suggestion")),
          description: answer.failure.message,
        }),
      );
    },
  };
}
