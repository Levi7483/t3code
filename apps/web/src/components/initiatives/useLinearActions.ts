import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isLostReply } from "@t3tools/client-runtime/initiative-failure";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  InitiativeLinearError,
  type InitiativeLinearFailureKind,
  type InitiativeLinearProject,
} from "@t3tools/contracts/initiativeLinear";
import type { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { getMessages, msg, part, plural } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatShortTimestamp } from "~/timestampFormat";
import { stackedThreadToast, toastManager } from "../ui/toast";

type FailureKind = InitiativeLinearFailureKind | null;

/** Whether the saved Linear key is what has to change. */
export const isLinearKeyProblem = (kind: FailureKind) =>
  kind === "not-connected" || kind === "key-rejected" || kind === "key-unreadable";

/** Why Linear could not be read, and what to do. A null kind is one this app doesn't know. */
export function linearFailureText(
  { kind, retryAt }: { readonly kind: FailureKind; readonly retryAt: string | null },
  {
    linked,
    timestampFormat,
  }: {
    /** For the project that is linked already, which T3 Code reads again by itself. */
    readonly linked: boolean;
    readonly timestampFormat: TimestampFormat;
  },
  m: MessageResolver,
): string {
  switch (kind) {
    case "not-connected":
      return m(msg("Linear isn't connected. Connect it in Settings."));
    case "account-missing":
      return m(
        msg("The Linear account used for this link is no longer saved. Choose another account."),
      );
    case "key-rejected":
      return m(msg("Linear rejected the saved API key. Replace it in Settings."));
    case "key-unreadable":
      return m(
        msg(
          "T3 Code couldn't read the saved Linear key on this server. Try again. If this keeps happening, replace the key in Settings.",
        ),
      );
    case "not-found":
      return linked
        ? m(
            msg(
              "The project was deleted in Linear, or this key can't see it. Your tasks didn't change. Check your access in Linear, or unlink the project.",
            ),
          )
        : m(msg("The project was deleted in Linear, or this key can't see it."));
    case "no-access":
      return m(
        msg(
          "This Linear key isn't allowed to read the project. Ask for access, or use another key.",
        ),
      );
    case "rate-limited": {
      // Rounded up, because the seconds aren't shown.
      const until = Math.ceil(Date.parse(retryAt ?? "") / 60_000) * 60_000;
      const time = Number.isNaN(until)
        ? ""
        : formatShortTimestamp(new Date(until).toISOString(), timestampFormat);
      return time === ""
        ? m(msg("Linear's rate limit was reached. Try again later."))
        : m(msg`Linear's rate limit was reached. T3 Code won't ask again before ${{ time }}.`);
    }
    case "unavailable":
      return linked
        ? m(
            msg(
              "T3 Code couldn't reach Linear, or Linear had a problem. T3 Code tries again by itself, or select Refresh.",
            ),
          )
        : m(msg("T3 Code couldn't reach Linear, or Linear had a problem. Try again."));
    // Also for a kind that only a newer server knows.
    default:
      return linked
        ? m(
            msg(
              "Linear's answer couldn't be read. T3 Code tries again by itself, or select Refresh.",
            ),
          )
        : m(msg("Linear's answer couldn't be read. Try again."));
  }
}

const isInitiativeLinearError = Schema.is(InitiativeLinearError);

/** The failure of a read of Linear that somebody waited for, or null for any other. */
export const linearReadFailure = (error: unknown) =>
  isInitiativeLinearError(error) && error.reason === "linear"
    ? { kind: error.kind ?? null, retryAt: error.retryAt ?? null }
    : null;

function failureText(
  cause: Cause.Cause<unknown>,
  timestampFormat: TimestampFormat,
  m: MessageResolver,
): string {
  if (isLostReply(cause)) {
    return m(
      msg(
        "The connection was lost before T3 Code knew the result. After reconnecting, check this tab and try again.",
      ),
    );
  }
  const error = Cause.squash(cause);
  const failure = linearReadFailure(error);
  if (failure !== null) return linearFailureText(failure, { linked: false, timestampFormat }, m);
  if (isInitiativeLinearError(error)) return error.message;
  return (
    (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
    m(msg("Something went wrong. Try again."))
  );
}

type Action = "link" | "unlink" | "refresh" | "use-text" | "set-agent-writes";

/** What can be done in an initiative's Linear tab, one action at a time. */
export function useLinearActions({ environmentId, threadId }: ScopedThreadRef) {
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const [busy, setBusy] = useState<Action | null>(null);
  const options = { reportFailure: false };
  const linkProject = useAtomCommand(serverEnvironment.linkInitiativeLinearProject, options);
  const unlinkProject = useAtomCommand(serverEnvironment.unlinkInitiativeLinearProject, options);
  const refreshProject = useAtomCommand(serverEnvironment.refreshInitiativeLinearProject, options);
  const useLinearText = useAtomCommand(serverEnvironment.restoreInitiativeLinearText, options);
  const setWrites = useAtomCommand(serverEnvironment.setInitiativeLinearAgentWrites, options);

  /** Returns what it answered, or why it failed. */
  const run = async <A>(action: Action, command: () => Promise<AtomCommandResult<A, unknown>>) => {
    setBusy(action);
    const result = await command();
    setBusy(null);
    return result._tag === "Success"
      ? { value: result.value, error: null }
      : { value: null, error: failureText(result.cause, timestampFormat, await getMessages()) };
  };
  const report = async (title: (m: MessageResolver) => string, error: string | null) => {
    if (error === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: title(await getMessages()),
        description: error,
      }),
    );
  };

  return {
    busy,
    /** Resolves to why it failed, or null. */
    link: async (
      projectId: string,
      accountId: IssueTrackerAccountId | null,
      /** The link that gets this account instead. */
      replacesLinkId?: string,
    ) =>
      (
        await run("link", () =>
          linkProject({
            environmentId,
            input: {
              initiativeId: threadId,
              projectId,
              accountId,
              ...(replacesLinkId === undefined ? {} : { replacesLinkId }),
            },
          }),
        )
      ).error,
    refresh: async () => {
      const { error } = await run("refresh", () =>
        refreshProject({ environmentId, input: { initiativeId: threadId, trigger: "button" } }),
      );
      await report((m) => m(msg("Could not refresh")), error);
    },
    useText: async ({ taskId, linkId, updatedAt }: InitiativeLinearProject["flagged"][number]) => {
      const { error } = await run("use-text", () =>
        useLinearText({
          environmentId,
          input: { initiativeId: threadId, taskId, linkId, updatedAt },
        }),
      );
      await report((m) => m(msg("Could not save")), error);
    },
    setAgentWrites: async (allowed: boolean) => {
      const { error } = await run("set-agent-writes", () =>
        setWrites({ environmentId, input: { initiativeId: threadId, allowed } }),
      );
      await report((m) => m(msg("Could not save")), error);
    },
    /** Says first what goes and what stays. */
    confirmAndUnlink: async (project: InitiativeLinearProject) => {
      const m = await getMessages();
      const { name, removes, keeps, reopens } = project;
      const message = [
        m(msg`Unlink ${{ name }}?`),
        [
          m(
            msg`${plural(
              { removes },
              {
                one: part`${{ removes }} task nobody changed will be removed.`,
                other: part`${{ removes }} tasks nobody changed will be removed.`,
              },
            )}`,
          ),
          m(
            msg`${plural(
              { keeps },
              {
                one: part`${{ keeps }} task stays.`,
                other: part`${{ keeps }} tasks stay.`,
              },
            )}`,
          ),
          m(msg("Nothing changes in Linear.")),
        ].join(" "),
        ...(reopens === 0
          ? []
          : [
              m(
                msg`${plural(
                  { reopens },
                  {
                    one: part`${{ reopens }} task that Linear had closed goes back to To do.`,
                    other: part`${{ reopens }} tasks that Linear had closed go back to To do.`,
                  },
                )}`,
              ),
            ]),
      ].join("\n");
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
      const { value, error } = await run("unlink", () =>
        unlinkProject({
          environmentId,
          input: { initiativeId: threadId, linkId: project.linkId },
        }),
      );
      await report((messages) => messages(msg("Could not unlink")), error);
      if (value === null) return;
      let title = m(msg("Unlinked."));
      if ("removed" in value) {
        const { removed, kept } = value;
        title = m(
          msg`${plural(
            { removed },
            {
              one: part`Unlinked. ${{ removed }} task removed, ${{ kept }} kept.`,
              other: part`Unlinked. ${{ removed }} tasks removed, ${{ kept }} kept.`,
            },
          )}`,
        );
      }
      toastManager.add(stackedThreadToast({ type: "success", title }));
    },
  };
}
