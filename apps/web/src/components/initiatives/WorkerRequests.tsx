import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, Var } from "gt-react";
import { type KeyboardEvent, useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useChildThreadInputs, useProject, useThreadError } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { ChildApproval } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../chat/usePendingThreadRequests";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

interface RequestContext {
  /** The coordinator's chat, which is the thread on screen. */
  readonly coordinatorRef: ScopedThreadRef;
  readonly onOpenThread: OpenThread;
  /** True once the user sends an answer here, false again when that fails. */
  readonly onAnswering: (answering: boolean) => void;
}

const asksHere = (thread: EnvironmentThreadShell) =>
  thread.hasPendingApprovals || thread.hasPendingUserInput;

/** What a worker, or a thread below it, waits on you for. Only those threads are loaded. */
export function WorkerRequests({
  worker,
  takeFocus,
  ...context
}: RequestContext & {
  readonly worker: EnvironmentThreadShell;
  /** The previous request was answered here, so keyboard focus moves on to this one. */
  readonly takeFocus: boolean;
}) {
  const gt = useGT();
  const below = useChildThreadInputs(scopeThreadRef(worker.environmentId, worker.id));
  const asking = asksHere(worker) ? [worker, ...below] : below;
  return (
    <div
      role="group"
      aria-label={gt`Requests from ${{ title: worker.title }}`}
      tabIndex={-1}
      data-workspace-focus-default
      ref={(node) => {
        if (!takeFocus || node === null) return;
        const { activeElement, body } = node.ownerDocument;
        if (activeElement === null || activeElement === body) node.focus({ preventScroll: true });
      }}
      className="flex flex-col gap-2 px-2 pt-1 pb-2 outline-none"
    >
      {asking.map((thread) => (
        <ThreadRequests
          key={`${thread.environmentId}:${thread.id}`}
          thread={thread}
          isWorker={thread === worker}
          {...context}
        />
      ))}
    </div>
  );
}

function ThreadRequests({
  thread,
  isWorker,
  ...context
}: RequestContext & { readonly thread: EnvironmentThreadShell; readonly isWorker: boolean }) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const error = useThreadError(threadRef);
  const openThread = (
    <InlineButton onClick={() => context.onOpenThread(thread.id, thread.environmentId)}>
      {thread.title}
    </InlineButton>
  );
  if (requests === null) {
    return error === null ? (
      <Spinner size="sm" />
    ) : (
      <p role="alert" className="text-xs text-destructive">
        <T>
          Could not load the question. Open <Var>{openThread}</Var> to answer it.
        </T>
      </p>
    );
  }
  if (requests.approvals.length === 0 && requests.userInputs.length === 0) {
    const summary = thread.source.pendingRuntimeRequest;
    // An answer reaches the loaded thread before its summary, so the row is about to move.
    return summary !== null && summary.userOnly !== true ? (
      <Spinner size="sm" />
    ) : (
      <p className="text-xs text-muted-foreground">
        <T>
          Open <Var>{openThread}</Var> to see what it needs from you.
        </T>
      </p>
    );
  }
  return (
    <>
      {isWorker || requests.userInputs.length === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          <T>
            Question from <Var>{openThread}</Var>
          </T>
        </p>
      )}
      {requests.approvals.map((approval) => (
        <ChildApproval
          key={approval.requestId}
          entry={{ thread: threadRef, title: thread.title, approval }}
          onResponding={context.onAnswering}
          onOpenThread={context.onOpenThread}
        />
      ))}
      {requests.userInputs.length === 0 ? null : (
        <WorkerQuestion thread={thread} requests={requests} {...context} />
      )}
    </>
  );
}

/** The chat's question card and answer logic. Its drafts are shared with the worker's own chat. */
function WorkerQuestion({
  thread,
  requests,
  coordinatorRef,
  onOpenThread,
  onAnswering,
}: RequestContext & {
  readonly thread: EnvironmentThreadShell;
  readonly requests: PendingThreadRequests;
}) {
  const gt = useGT();
  const { environmentId, id: threadId } = thread;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, thread.projectId));
  const [error, setError] = useState<string | null>(null);
  const promptRef = useRef("");
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const setComposerDraftPrompt = useComposerDraftStore((state) => state.setPrompt);
  const {
    pendingUserInputs,
    activePendingUserInput,
    activePendingIsResponding,
    onDismissUserInput,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: { thread },
    pendingRequests: requests,
    supportsQuestionAttachments: true,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError: (_, message) => {
      setError(message);
      onAnswering(false);
    },
    answeredFrom: coordinatorRef,
  });
  const { activePendingDraftAnswers, activePendingQuestionIndex, activePendingProgress } =
    usePendingUserInputDraft({
      environmentId,
      activeThreadId: threadId,
      activePendingUserInput,
      supportsQuestionAttachments: true,
    });
  const question = activePendingProgress?.activeQuestion;
  if (!activePendingUserInput || !activePendingProgress || !question) return null;
  const gone = activePendingUserInput.responseCapability === "not_resumable";
  const openThread = (
    <InlineButton onClick={() => onOpenThread(threadId, environmentId)}>
      {thread.title}
    </InlineButton>
  );
  const advance = () => {
    setError(null);
    if (activePendingProgress.isLastQuestion && activePendingProgress.isComplete) onAnswering(true);
    onAdvanceActivePendingUserInput();
  };
  const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        advance();
      }}
    >
      <ComposerBanner.Root variant="info" detached>
        <ComposerPendingUserInputPanel
          pendingUserInputs={pendingUserInputs}
          cwd={thread.worktreePath ?? project?.workspaceRoot}
          threadRef={threadRef}
          disabled={!canOperate}
          shortcuts={false}
          respondingRequestIds={activePendingIsResponding ? [activePendingUserInput.requestId] : []}
          answers={activePendingDraftAnswers}
          questionIndex={activePendingQuestionIndex}
          onToggleOption={onSelectActivePendingUserInputOption}
          onAdvance={advance}
          onDismiss={(requestId) => {
            setError(null);
            onAnswering(true);
            void onDismissUserInput(requestId);
          }}
        />
        <div className="flex flex-col gap-2 px-2 pt-1 pb-2">
          {question.allowCustomAnswer === false ? null : (
            <Textarea
              key={`${activePendingUserInput.requestId}:${question.id}`}
              size="sm"
              rows={2}
              aria-label={gt`Your answer`}
              placeholder={
                question.options.length === 0
                  ? gt`Type your answer`
                  : gt`Type your own answer, or leave this blank to use the selected option`
              }
              disabled={!canOperate || activePendingIsResponding}
              value={activePendingProgress.customAnswer}
              onChange={(event) =>
                onChangeActivePendingUserInputCustomAnswer(question.id, event.target.value)
              }
              onKeyDown={submitOnEnter}
            />
          )}
          {gone ? (
            <p className="text-xs text-warning-foreground">
              <T>
                The agent stopped before you answered. Open <Var>{openThread}</Var> to continue.
              </T>
            </p>
          ) : null}
          {error === null ? null : (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <ComposerPrimaryActions
            compact
            canOperateThread={canOperate}
            pendingAction={{
              questionIndex: activePendingQuestionIndex,
              isLastQuestion: activePendingProgress.isLastQuestion,
              canAdvance: activePendingProgress.canAdvance,
              isResponding: activePendingIsResponding,
              isComplete: activePendingProgress.isComplete,
            }}
            isRunning={false}
            canInterrupt={false}
            isSendBusy={false}
            sendDisabledReason={null}
            isEnvironmentUnavailable={false}
            isPreparingWorktree={false}
            hasSendableContent={false}
            onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
            onInterrupt={() => {}}
          />
        </div>
      </ComposerBanner.Root>
    </form>
  );
}
