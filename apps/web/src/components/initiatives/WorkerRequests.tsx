import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import { T, useGT, Var } from "gt-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "~/composerDraftStore";
import { questionAttachmentDraftId } from "~/questionAttachments";
import { derivePendingApprovals, derivePendingUserInputs } from "~/session-logic";
import { useChildThreadInputs, useProject, useThreadError } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { ChildApproval } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import { LandedClickGuard } from "../chat/LandedClickGuard";
import {
  requestResponseKey,
  setRequestResponse,
  useRequestResponses,
} from "../chat/requestResponses";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../chat/usePendingThreadRequests";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useArrivalOrder } from "./useArrivalOrder";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

interface RequestContext {
  /** The coordinator's chat, which is the thread on screen. */
  readonly coordinatorRef: ScopedThreadRef;
  readonly onOpenThread: OpenThread;
}

const asksHere = (thread: EnvironmentThreadShell) =>
  thread.hasPendingApprovals || thread.hasPendingUserInput;

const askedAtMs = ({ source }: EnvironmentThreadShell) =>
  source.pendingRuntimeRequest === null
    ? 0
    : DateTime.toEpochMillis(source.pendingRuntimeRequest.createdAt);

const keyOf = ({ environmentId, id }: EnvironmentThreadShell) => `${environmentId}:${id}`;

/** Holding Enter down answers one request, not the ones that follow it. */
function ignoreHeldEnter(event: KeyboardEvent) {
  if (event.repeat && event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
  }
}

/** Focus left on nothing sends the next keys to the coordinator's message box. */
export function hasLostFocus({ ownerDocument }: HTMLElement) {
  const { activeElement, body } = ownerDocument;
  return activeElement === null || activeElement === body || activeElement.matches(":disabled");
}

/** Shows a question that followed an answer, without putting focus on something that answers it. */
function showNextQuestion(node: HTMLElement | null) {
  if (node === null) return;
  if (hasLostFocus(node)) {
    node.closest<HTMLElement>("[data-workspace-focus-default]")?.focus({ preventScroll: true });
  }
  node.closest("[data-worker-row]")?.scrollIntoView({ block: "nearest" });
}

/** What a worker, or a thread below it, waits on you for. Only those threads are loaded. */
export function WorkerRequests({
  worker,
  arrived,
  advanced,
  ...context
}: RequestContext & {
  readonly worker: EnvironmentThreadShell;
  /** The request opened by itself while the panel was on screen. */
  readonly arrived: boolean;
  /** It opened because the previous request was answered here. */
  readonly advanced: boolean;
}) {
  const gt = useGT();
  const below = useChildThreadInputs(scopeThreadRef(worker.environmentId, worker.id));
  const asking = useArrivalOrder(
    (asksHere(worker) ? [worker, ...below] : [...below]).sort(
      (left, right) => askedAtMs(left) - askedAtMs(right),
    ),
    keyOf,
  );
  return (
    <div
      role="group"
      aria-label={gt`Requests from ${{ title: worker.title }}`}
      tabIndex={-1}
      data-workspace-focus-default
      onKeyDownCapture={ignoreHeldEnter}
      className="flex flex-col gap-2 px-2 pt-1 pb-2 wrap-anywhere outline-none [--inline-button-text-align:start] [--inline-button-white-space:normal]"
    >
      {asking.map((thread) => (
        <ThreadRequests
          key={keyOf(thread)}
          thread={thread}
          isWorker={thread === worker}
          arrived={arrived}
          advanced={advanced}
          {...context}
        />
      ))}
    </div>
  );
}

const NO_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

function ThreadRequests({
  thread,
  isWorker,
  arrived,
  advanced,
  ...context
}: RequestContext & {
  readonly thread: EnvironmentThreadShell;
  readonly isWorker: boolean;
  readonly arrived: boolean;
  readonly advanced: boolean;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const error = useThreadError(threadRef);
  const { approvals, userInputs } = requests ?? NO_REQUESTS;
  const question = derivePendingUserInputs(userInputs)[0];
  const cards = useArrivalOrder(
    derivePendingApprovals(approvals)
      .map(({ requestId, createdAt }) => ({ requestId, createdAt }))
      .concat(question ?? [])
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
    ({ requestId }) => requestId,
  );
  // The requests this opened with; any other one came later or followed an answer.
  const [firstIds, setFirstIds] = useState<ReadonlyArray<RuntimeRequestId> | null>(null);
  if (firstIds === null && requests !== null) setFirstIds(cards.map(({ requestId }) => requestId));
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
  if (cards.length === 0) {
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
  return cards.map(({ requestId }, index) => {
    const approval = approvals.find((entry) => entry.requestId === requestId);
    const later = firstIds !== null && !firstIds.includes(requestId);
    return (
      <LandedClickGuard
        key={requestId}
        after={cards[index - 1]?.requestId ?? null}
        arrived={arrived || later}
      >
        {approval ? (
          <ChildApproval
            entry={{ thread: threadRef, title: thread.title, approval }}
            onOpenThread={context.onOpenThread}
          />
        ) : (
          <>
            {isWorker ? null : (
              <p className="mb-2 text-xs text-muted-foreground">
                <T>
                  Question from <Var>{openThread}</Var>
                </T>
              </p>
            )}
            <WorkerQuestion
              thread={thread}
              requests={requests}
              advanced={advanced || later}
              {...context}
            />
          </>
        )}
      </LandedClickGuard>
    );
  });
}

/** The chat's question card and answer logic. Its drafts are shared with the worker's own chat. */
function WorkerQuestion({
  thread,
  requests,
  advanced,
  coordinatorRef,
  onOpenThread,
}: RequestContext & {
  readonly thread: EnvironmentThreadShell;
  readonly requests: PendingThreadRequests;
  readonly advanced: boolean;
}) {
  const gt = useGT();
  const { environmentId, id: threadId } = thread;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, thread.projectId));
  const formRef = useRef<HTMLFormElement>(null);
  const answerRef = useRef<HTMLTextAreaElement>(null);
  /** Sending or moving to another question takes away the control in use. */
  const keepFocus = () => {
    const form = formRef.current;
    if (form === null) return;
    const group = form.closest("[data-workspace-focus-default]");
    if (hasLostFocus(form) || form.ownerDocument.activeElement === group) {
      (answerRef.current ?? form).focus({ preventScroll: true });
    }
  };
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
    setThreadError: keepFocus,
    answeredFrom: coordinatorRef,
  });
  const { activePendingDraftAnswers, activePendingQuestionIndex, activePendingProgress } =
    usePendingUserInputDraft({
      environmentId,
      activeThreadId: threadId,
      activePendingUserInput,
      supportsQuestionAttachments: true,
    });
  const attachmentNames = useComposerDraftStore(
    useShallow((state) =>
      (activePendingUserInput?.questions ?? []).flatMap(({ id }) => {
        const draft = state.getComposerDraft(
          questionAttachmentDraftId(
            environmentId,
            threadId,
            activePendingUserInput?.requestId ?? "",
            id,
          ),
        );
        return draft ? [...draft.images, ...draft.files].map(({ name }) => name) : [];
      }),
    ),
  );
  const responseKey = requestResponseKey(
    environmentId,
    threadId,
    activePendingUserInput?.requestId,
  );
  const response = useRequestResponses((responses) => responses[responseKey]);
  const question = activePendingProgress?.activeQuestion;
  if (!activePendingUserInput || !activePendingProgress || !question) return null;
  const gone = activePendingUserInput.responseCapability === "not_resumable";
  const openThread = (
    <InlineButton onClick={() => onOpenThread(threadId, environmentId)}>
      {thread.title}
    </InlineButton>
  );
  // Files can only be checked and removed in the worker's own chat, so they are sent from there.
  const hasAttachments = Object.values(activePendingDraftAnswers).some(
    ({ attachmentCount = 0, attachmentsBlocked }) => attachmentCount > 0 || attachmentsBlocked,
  );
  const advance = () => {
    if (activePendingIsResponding) return;
    if (activePendingProgress.isLastQuestion && hasAttachments) return;
    if (response?.status === "failed") setRequestResponse(responseKey, null);
    flushSync(onAdvanceActivePendingUserInput);
    keepFocus();
  };
  const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
  };
  return (
    <form
      tabIndex={-1}
      className="outline-none"
      ref={formRef}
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
          inSidePanel
          respondingRequestIds={activePendingIsResponding ? [activePendingUserInput.requestId] : []}
          answers={activePendingDraftAnswers}
          questionIndex={activePendingQuestionIndex}
          onToggleOption={onSelectActivePendingUserInputOption}
          onAdvance={advance}
          onDismiss={(requestId) => {
            void onDismissUserInput(requestId);
            keepFocus();
          }}
        />
        <div
          ref={advanced ? showNextQuestion : undefined}
          className="flex flex-col gap-2 px-2 pt-1 pb-2"
        >
          {question.allowCustomAnswer === false ? null : (
            <Textarea
              ref={answerRef}
              size="sm"
              rows={2}
              aria-label={gt`Your answer`}
              placeholder={
                question.options.length === 0
                  ? gt`Type your answer`
                  : gt`Type your own answer, or leave this blank to use the selected option`
              }
              disabled={!canOperate}
              // Not disabled: that would drop focus, and with it the next keys, while it is sent.
              readOnly={activePendingIsResponding}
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
          {hasAttachments ? (
            <div role="status" className="text-xs text-muted-foreground">
              <p>
                <T>
                  Files are attached to this answer. Open <Var>{openThread}</Var> to send or remove
                  them.
                </T>
              </p>
              <p className="text-foreground wrap-anywhere">{attachmentNames.join(", ")}</p>
            </div>
          ) : null}
          {response?.status === "failed" ? (
            <p role="alert" className="text-xs text-destructive">
              {response.error}
            </p>
          ) : null}
          <ComposerPrimaryActions
            compact
            canOperateThread={canOperate}
            pendingAction={{
              questionIndex: activePendingQuestionIndex,
              isLastQuestion: activePendingProgress.isLastQuestion,
              canAdvance: activePendingProgress.canAdvance,
              isResponding: activePendingIsResponding,
              isComplete: activePendingProgress.isComplete && !hasAttachments,
            }}
            isRunning={false}
            canInterrupt={false}
            isSendBusy={false}
            sendDisabledReason={null}
            isEnvironmentUnavailable={false}
            isPreparingWorktree={false}
            hasSendableContent={false}
            onPreviousPendingQuestion={() => {
              flushSync(onPreviousActivePendingUserInputQuestion);
              keepFocus();
            }}
            onInterrupt={() => {}}
          />
        </div>
      </ComposerBanner.Root>
    </form>
  );
}
