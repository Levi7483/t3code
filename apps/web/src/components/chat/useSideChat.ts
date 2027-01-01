import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { explanationRuntimeMode } from "@t3tools/client-runtime/question-explanation";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Schema from "effect/Schema";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { startPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readProject, readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { refusedExplanations } from "./questionExplanationStore";

const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);
const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
};

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

interface ExplanationStart {
  readonly targetThreadId: ThreadId;
  /** It was forked before, but its message was not sent. */
  readonly forked: boolean;
  /** The question's, for the title. */
  readonly header: string;
  readonly text: string;
  /** Called once the message is accepted. */
  readonly openTab: () => void;
}

/**
 * Starts side chats from `threadRef`, or offers none when it is null. `open` forks the thread,
 * sends `message` with `readSettings()` and shows the tab; it resolves false when the side chat did
 * not start. `openDraft` leaves `draft` unsent in the side chat's composer instead, and returns false
 * at once when another side chat is still starting, so the caller can keep what it would have sent.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings?: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const readStart = useAtomCommand(threadEnvironment.readExplanationStart, {
    reportFailure: false,
  });
  const confirmSideChatTurn = useAtomCommand(threadEnvironment.confirmSideChatTurn, {
    reportFailure: false,
  });
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const start = async (
    threadRef: ScopedThreadRef,
    content: SideChatStart,
    openPanel: ReturnType<typeof startPanelOpen>,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    if (!input.readSettings) return false;
    const { runtimeMode, modelSelection } = input.readSettings();
    const readShell = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    const turnKey = message === undefined ? undefined : sideChatTurnKey(message);
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(threadRef, readShell, turnKey)
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (reused?.messageId !== undefined) {
      const confirmed = await confirmSideChatTurn({
        environmentId: targetRef.environmentId,
        input: { threadId: targetThreadId, messageId: reused.messageId },
      });
      if (isAtomCommandInterrupted(confirmed)) return false;
      if (confirmed._tag === "Failure" || !confirmed.value) {
        const warning = [
          m(SIDE_CHAT_UNCONFIRMED),
          m(FORGET_SIDE_CHAT_WARNING),
          confirmed._tag === "Failure"
            ? thrownErrorMessage(squashAtomCommandFailure(confirmed), m)
            : null,
        ]
          .filter(Boolean)
          .join("\n\n");
        const question = `${m(FORGET_SIDE_CHAT_ATTEMPT)}\n${warning}`;
        const confirmation = requestConfirmDialog(question, { variant: "destructive" });
        if (!confirmation) input.onError(warning);
        void confirmation?.then((forget) => {
          if (forget) unconfirmedForks.clear(threadRef, commandId, turnKey);
        });
        return false;
      }
      unconfirmedForks.clear(threadRef, commandId, turnKey);
      openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
      return true;
    }
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, { targetThreadId, commandId });
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
        title: "Side chat",
      },
    });
    if (fork._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(threadRef, commandId);
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    if (!(await waitForThreadShell(targetRef))) {
      if (reused !== null) unconfirmedForks.clear(threadRef, commandId);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    unconfirmedForks.clear(threadRef, commandId);
    const sideChat = readShell(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      input.onError(m(msg("The side chat is no longer available.")));
      return false;
    }
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat)) {
      return start(threadRef, content, openPanel, false);
    }
    // A recovered fork may belong to another client even if it still has no messages.
    const discard = () => {
      if (reused !== null || readShell(targetThreadId)?.archivedAt !== null) return;
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    };
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      const { titleSeed, draftAttachments: _draftAttachments, ...turnMessage } = message;
      const turnId = CommandId.make(randomUUID());
      const messageId = newMessageId();

      unconfirmedForks.write(threadRef, { targetThreadId, commandId: turnId, messageId }, turnKey);
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          commandId: turnId,
          threadId: targetThreadId,
          message: { messageId, role: "user", ...turnMessage },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          resendAfterSocketLoss: false,
        },
      });
      if (turn._tag === "Failure") {
        if (!isAtomCommandOutcomeUnknown(turn)) {
          unconfirmedForks.clear(threadRef, turnId, turnKey);
          discard();
        }
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        return false;
      }
      unconfirmedForks.clear(threadRef, turnId, turnKey);
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
    return true;
  };
  const begin = async (content: SideChatStart) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content, startPanelOpen()).finally(() => {
      pendingRef.current = false;
    });
  };
  /** Starts the side chat that explains a question. Its thread id says which question. */
  const openExplanation = async ({
    targetThreadId,
    forked,
    header,
    text,
    openTab,
  }: ExplanationStart): Promise<boolean> => {
    if (!input.threadRef) return false;
    const { environmentId, threadId: sourceThreadId } = input.threadRef;
    const targetRef = scopeThreadRef(environmentId, targetThreadId);
    const report: typeof reportFailure = (failure, fallback) => {
      // Losing the connection interrupts the request.
      if (isAtomCommandInterrupted(failure)) {
        input.onError(m(msg("The connection dropped before this finished.")));
      } else {
        reportFailure(failure, fallback);
      }
    };
    const title = `Explain: ${graphemePrefix(header, 60).trim()}`;
    if (!forked) {
      const fork = await forkSideChat({
        environmentId,
        input: { commandId: CommandId.make(randomUUID()), sourceThreadId, targetThreadId, title },
      });
      if (fork._tag === "Failure") {
        report(fork, m(msg("Could not start a side chat.")));
        return false;
      }
      if (!(await waitForThreadShell(targetRef))) {
        input.onError(m(msg("The side chat was created, but it did not reach this client.")));
        return false;
      }
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat?.archivedAt !== null) {
      input.onError(m(msg("The side chat is no longer available.")));
      return false;
    }
    const refuse = async (
      failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
      fallback: string,
    ) => {
      // The server repeats its refusal of a command id, so the next try needs another thread. Any
      // answer from the server will do: `onlyIfUnused` keeps the thread if it has the message.
      const answered = isDispatchCommandError(squashAtomCommandFailure(failure));
      if (
        answered ||
        !(isAtomCommandOutcomeUnknown(failure) || isAtomCommandInterrupted(failure))
      ) {
        refusedExplanations.add(targetThreadId);
        await deleteThread({
          environmentId,
          input: { threadId: targetThreadId, onlyIfUnused: true },
        });
      }
      report(failure, fallback);
      return false;
    };
    const permissionError = m(msg("Could not set the side chat's permission mode."));
    const project = readProject(scopeProjectRef(environmentId, sideChat.projectId));
    const cwd = sideChat.worktreePath ?? project?.workspaceRoot;
    if (!cwd) {
      input.onError(permissionError);
      return false;
    }
    const start = await readStart({
      environmentId,
      input: {
        threadId: targetThreadId,
        sourceThreadId,
        retry: forked,
        projectId: sideChat.projectId,
        instanceId: sideChat.providerInstanceId,
        cwd,
      },
    });
    if (start._tag === "Failure") {
      report(start, permissionError);
      return false;
    }
    if (start.value?.started) {
      openTab();
      return true;
    }
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const provider = config?.providers.find(
      ({ instanceId }) => instanceId === sideChat.providerInstanceId,
    );
    const guarded =
      config?.environment.capabilities.guardedSideChatMode === true &&
      start.value?.defaultRuntimeModeClamped !== undefined;
    if (!start.value || !config || !provider?.enabled || (forked && !guarded)) {
      input.onError(permissionError);
      return false;
    }
    const { settings } = resolveProjectSettings(config.settings, sideChat.projectId, project);
    const runtimeMode = explanationRuntimeMode({
      driver: provider.driver,
      defaultMode: guarded ? settings.defaultRuntimeMode : "approval-required",
      defaultRuntimeModeClamped: start.value.defaultRuntimeModeClamped,
      supported: provider.supportedRuntimeModes,
      ceiling: config.managedPolicy?.limits?.maxRuntimeMode,
      limits: start.value.limits,
      retryMode: start.value.retryMode,
    });
    if (!runtimeMode) {
      input.onError(permissionError);
      return false;
    }
    if (runtimeMode !== start.value.retryMode) {
      const mode = await setThreadRuntimeMode({
        environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode,
          createdAt: new Date().toISOString(),
          ...(guarded
            ? { expectedUnusedSideChatMode: start.value.retryMode ?? sideChat.runtimeMode }
            : {}),
        },
      });
      if (mode._tag === "Failure") {
        if (!guarded) return refuse(mode, permissionError);
        // A second device can have changed an unsent chat while we checked the folder.
        report(mode, permissionError);
        return false;
      }
    }
    // The fork copies plan mode, which would turn the explanation into a plan. The send below does
    // not change the mode of a thread that exists.
    const interaction = await setThreadInteractionMode({
      environmentId,
      input: { threadId: targetThreadId, interactionMode: "default" },
    });
    if (interaction._tag === "Failure") {
      return refuse(interaction, m(msg("Could not start a side chat.")));
    }
    const turn = await startThreadTurn({
      environmentId,
      input: {
        // The server accepts an id once, so a retry after a lost reply cannot send twice.
        commandId: CommandId.make(`${targetThreadId}:send`),
        threadId: targetThreadId,
        message: {
          messageId: MessageId.make(`${targetThreadId}:question`),
          role: "user",
          text,
          attachments: [],
        },
        titleSeed: title,
        runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
        resendAfterSocketLoss: false,
      },
    });
    if (turn._tag === "Failure") {
      return refuse(turn, m(msg("Could not send the side chat message.")));
    }
    openTab();
    return true;
  };
  return {
    available: input.threadRef !== null && input.readSettings !== undefined,
    openExplanation,
    open: useStableCallback((message?: SideChatMessage) => begin(message ? { message } : {})),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}
