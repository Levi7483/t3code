import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ExplainableQuestion,
  isExplanationOfAny,
  type QuestionExplanation,
} from "@t3tools/client-runtime/question-explanation";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  type PendingThreadRequests,
  requestsForUser,
  type ThreadPendingApproval,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "~/composerDraftStore";
import {
  questionAttachmentDraftId,
  usePendingUserInputQuestionPosition,
} from "~/questionAttachments";
import { showPanelOnPage } from "~/rightPanelStore";
import { derivePendingUserInputs } from "~/session-logic";
import { useProject, useThreadError } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { coordinatorAskingAtom, threadAsks } from "~/state/initiativeBoard";
import { initiativeWorkerGroupsAtom } from "~/state/initiativeTasks";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { ChildApproval } from "../chat/ChildThreadApprovals";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import { useExplanationPlace } from "../chat/explanationPlace";
import { LandedClickGuard } from "../chat/LandedClickGuard";
import {
  finishResponse,
  requestResponseKey,
  useRequestResponses,
  visibleRequests,
} from "../chat/requestResponses";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../chat/usePendingThreadRequests";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { rememberOpenRequest } from "./openRequestToReturnTo";
import { useArrivalOrder } from "./useArrivalOrder";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

interface RequestContext {
  /** The coordinator's chat when it is the thread on screen, null when no thread is. */
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly onOpenThread: OpenThread;
}

const askedAtMs = ({ source }: EnvironmentThreadShell) =>
  source.pendingRuntimeRequest === null
    ? 0
    : DateTime.toEpochMillis(source.pendingRuntimeRequest.createdAt);

/** One request on screen. `key` is its `requestResponseKey`. */
export type RequestCard = {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly createdAt: string;
} & (
  | { readonly approval: ThreadPendingApproval }
  | { readonly approval: null; readonly requests: PendingThreadRequests }
);

/** Whether the explanation is about a question in this request. */
export const isExplainedRequest = (explanation: QuestionExplanation, card: RequestCard) => {
  if (card.approval !== null) return false;
  const { environmentId, id } = card.thread;
  // The one that the card shows.
  const questions = derivePendingUserInputs(card.requests.userInputs)[0]?.questions ?? [];
  return isExplanationOfAny(explanation, scopeThreadRef(environmentId, id), questions);
};

interface AskingRequests {
  readonly cards: ReadonlyArray<RequestCard>;
  /** Threads that ask something this cannot show, or not yet. */
  readonly others: ReadonlyArray<EnvironmentThreadShell>;
}

const sentAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    get.addFinalizer(
      useRequestResponses.subscribe((state, previous) => {
        if (state[key] !== previous[key]) get.setSelf(state[key]?.status === "sent");
      }),
    );
    return useRequestResponses.getState()[key]?.status === "sent";
  }),
);

const NOTHING_ASKED: AskingRequests = { cards: [], others: [] };
const nothingAskedAtom = Atom.make(NOTHING_ASKED);

const askingRequestsAtom = (
  threadsOf: (get: Atom.AtomContext, key: string) => ReadonlyArray<EnvironmentThreadShell>,
) =>
  Atom.family((key: string) =>
    Atom.make((get): AskingRequests => {
      const threads = threadsOf(get, key).toSorted(
        (left, right) => askedAtMs(left) - askedAtMs(right),
      );
      const cards: Array<RequestCard> = [];
      const others: Array<EnvironmentThreadShell> = [];
      for (const thread of threads) {
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        const loaded = get(environmentThreadDetails.pendingRequestsAtom(threadRef));
        const pending = loaded === null ? null : requestsForUser(loaded);
        const keyOf = (requestId: RuntimeRequestId) =>
          requestResponseKey(thread.environmentId, thread.id, requestId);
        const requests = visibleRequests(pending, thread.environmentId, thread.id, (key) =>
          get(sentAtom(key)),
        );
        const approvals = requests?.approvals ?? [];
        const question = derivePendingUserInputs(requests?.userInputs ?? [])[0];
        if (requests === null || (approvals.length === 0 && question === undefined)) {
          if (!pending?.userInputs.length) others.push(thread);
          continue;
        }
        for (const approval of approvals) {
          const { requestId, createdAt } = approval;
          cards.push({ key: keyOf(requestId), thread, createdAt, approval });
        }
        if (question !== undefined) {
          const { requestId, createdAt } = question;
          cards.push({ key: keyOf(requestId), thread, createdAt, approval: null, requests });
        }
      }
      cards.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      return { cards, others };
    }),
  );

const requestsAtoms = {
  /** Of the thread and all threads below it. */
  family: askingRequestsAtom((get, key) => {
    const ref = parseThreadKey(key);
    const thread = get(environmentThreadShells.threadShellAtom(ref));
    return [
      ...(thread !== null && threadAsks(thread) ? [thread] : []),
      ...get(environmentThreadShells.childThreadInputsAtom(ref)),
    ];
  }),
  /** Of a coordinator, without those of its workers. */
  own: askingRequestsAtom((get, key) => get(coordinatorAskingAtom(key))),
};

// A shell may still advertise a question after the answer arrives. Only load details for
// those rows, since another question or approval can still be waiting behind that one.
export const answeredThreadsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const { environmentId, threadId } = parseThreadKey(key);
    const answered = new Set<ThreadId>();
    const sent = (
      env: EnvironmentId,
      id: ThreadId,
      request: EnvironmentThreadShell["source"]["pendingRuntimeRequest"],
    ) => request?.kind === "user_input" && get(sentAtom(requestResponseKey(env, id, request.id)));
    const sentBelow = (thread: EnvironmentThreadShell) =>
      sent(thread.environmentId, thread.id, thread.source.pendingRuntimeRequest);
    const empty = ({ cards, others }: AskingRequests) => cards.length === 0 && others.length === 0;
    for (const { workers } of get(initiativeWorkerGroupsAtom(key))) {
      for (const { shell, askingBelow } of workers) {
        if (
          !sent(environmentId, shell.id, shell.pendingRuntimeRequest) &&
          !askingBelow.some(sentBelow)
        )
          continue;
        if (empty(get(requestsAtoms.family(threadKey(scopeThreadRef(environmentId, shell.id))))))
          answered.add(shell.id);
      }
    }
    if (get(coordinatorAskingAtom(key)).some(sentBelow) && empty(get(requestsAtoms.own(key))))
      answered.add(threadId);
    return answered;
  }),
);

/** All a thread and the threads below it wait on you for, in one list. Only those are loaded. */
export function useAskingRequests(
  thread: ScopedThreadRef | null,
  of: keyof typeof requestsAtoms = "family",
): AskingRequests {
  const { cards, others } = useAtomValue(
    thread === null ? nothingAskedAtom : requestsAtoms[of](threadKey(thread)),
  );
  return { cards: useArrivalOrder(cards, ({ key }) => key), others };
}

export function WorkerRequests({
  worker,
  asking: { cards, others },
  isNew,
  advanced,
  isFocusDefault = true,
  ...context
}: RequestContext & {
  readonly worker: Pick<EnvironmentThreadShell, "id" | "title">;
  readonly asking: AskingRequests;
  /** Whether the request appeared a moment ago, too recently to have been read. */
  readonly isNew: (key: string) => boolean;
  /** A request was just answered here, so the next question scrolls into view. */
  readonly advanced: boolean;
  /** Whether they get the focus when what they are in opens. */
  readonly isFocusDefault?: boolean;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Requests from ${{ title: worker.title }}`}
      tabIndex={-1}
      data-workspace-focus-default={isFocusDefault ? "" : undefined}
      className="flex flex-col gap-2 px-2 pt-1 pb-2 wrap-anywhere outline-none [--inline-button-text-align:start] [--inline-button-white-space:normal]"
    >
      {cards.map((card) => {
        const { thread } = card;
        const from = <OpenThreadLink thread={thread} onOpenThread={context.onOpenThread} />;
        return (
          <LandedClickGuard key={card.key} guarded={isNew(card.key)}>
            {card.approval !== null ? (
              <ChildApproval
                entry={{
                  thread: scopeThreadRef(thread.environmentId, thread.id),
                  title: thread.title,
                  approval: card.approval,
                }}
                onOpenThread={context.onOpenThread}
              />
            ) : (
              <>
                {thread.id === worker.id ? null : (
                  <p className="mb-2 text-xs text-muted-foreground">
                    <T>
                      Question from <Var>{from}</Var>
                    </T>
                  </p>
                )}
                <WorkerQuestion
                  worker={worker}
                  thread={thread}
                  requests={card.requests}
                  advanced={advanced}
                  {...context}
                />
              </>
            )}
          </LandedClickGuard>
        );
      })}
      {others.map((thread) => (
        <UnshownRequest
          key={`${thread.environmentId}:${thread.id}`}
          thread={thread}
          onOpenThread={context.onOpenThread}
        />
      ))}
    </div>
  );
}

function OpenThreadLink({
  thread,
  onOpenThread,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly onOpenThread: OpenThread;
}) {
  return (
    <InlineButton onClick={() => onOpenThread(thread.id, thread.environmentId)}>
      {thread.title}
    </InlineButton>
  );
}

function UnshownRequest({
  thread,
  onOpenThread,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly onOpenThread: OpenThread;
}) {
  const m = useMessages();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const loaded = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef)) !== null;
  const error = useThreadError(threadRef);
  const openThread = <OpenThreadLink thread={thread} onOpenThread={onOpenThread} />;
  if (!loaded && error !== null) {
    return (
      <p role="alert" className="text-xs text-destructive">
        <T>
          Could not load the question. Open <Var>{openThread}</Var> to answer it.
        </T>{" "}
        {threadErrorText(error, m)}
      </p>
    );
  }
  const summary = thread.source.pendingRuntimeRequest;
  // An answer reaches the loaded thread before its summary, so the row is about to move.
  if (!loaded || (summary !== null && summary.userOnly !== true)) return <Spinner size="sm" />;
  return (
    <p className="text-xs text-muted-foreground">
      <T>
        Open <Var>{openThread}</Var> to see what it needs from you.
      </T>
    </p>
  );
}

function scrollToWorker(node: HTMLElement | null) {
  node?.closest("[data-worker-row]")?.scrollIntoView({ block: "nearest" });
}

/** The chat's question card and answer logic. Its drafts are shared with the worker's own chat. */
function WorkerQuestion({
  worker,
  thread,
  requests,
  advanced,
  coordinatorRef,
  onOpenThread,
}: RequestContext & {
  readonly worker: Pick<EnvironmentThreadShell, "id" | "title">;
  readonly thread: EnvironmentThreadShell;
  readonly requests: PendingThreadRequests;
  readonly advanced: boolean;
}) {
  const gt = useGT();
  const { environmentId, id: threadId } = thread;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const showThread = useEffectEvent(() => onOpenThread(threadId, environmentId));
  const isAlone = coordinatorRef === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the thread's page with the panel store, where links in the question open
  useEffect(() => {
    if (!isAlone) return;
    return showPanelOnPage({ environmentId, threadId }, () => showThread());
  }, [environmentId, isAlone, threadId]);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, thread.projectId));
  const [scrollsIntoView] = useState(advanced);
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
    // Shown from the shared response, which outlives this card.
    setThreadError: () => {},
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
  const formRef = useRef<HTMLFormElement>(null);
  const openExplanation = useExplanationPlace()?.open ?? null;
  const isExplained = (asked: ExplainableQuestion) =>
    openExplanation !== null && isExplanationOfAny(openExplanation, threadRef, [asked]);
  const isExplainedBeside = isAlone && question != null && isExplained(question);
  // From then on the user goes through the questions as usual.
  const opensAtExplained =
    activePendingUserInput?.questions.some(isExplained) === true
      ? `${openExplanation?.id}:${activePendingUserInput.requestId}`
      : null;
  const goToExplained = useEffectEvent(() => {
    if (activePendingUserInput === null || (question != null && isExplained(question))) return;
    const { requestId, questions } = activePendingUserInput;
    const questionIndex = questions.findIndex(isExplained);
    usePendingUserInputQuestionPosition.setState({
      [userInputDraftKey(environmentId, threadId, requestId)]: {
        questionIndex,
        questionId: questions[questionIndex]?.id,
      },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the store that all forms of this request share which question an opened explanation is about
  useLayoutEffect(() => {
    if (opensAtExplained !== null) goToExplained();
  }, [opensAtExplained]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an explanation leaves the board less width, which can scroll its question out of the DOM's view
  useLayoutEffect(() => {
    if (isExplainedBeside) scrollToWorker(formRef.current);
  }, [isExplainedBeside]);
  if (!activePendingUserInput || !activePendingProgress || !question) return null;
  const gone = activePendingUserInput.responseCapability === "not_resumable";
  const openThread = <OpenThreadLink thread={thread} onOpenThread={onOpenThread} />;
  // Files can only be checked and removed in the worker's own chat, so they are sent from there.
  const hasAttachments = Object.values(activePendingDraftAnswers).some(
    ({ attachmentCount = 0, attachmentsBlocked }) => attachmentCount > 0 || attachmentsBlocked,
  );
  const advance = () => {
    if (activePendingIsResponding) return;
    if (activePendingProgress.isLastQuestion && hasAttachments) return;
    if (response?.status === "failed") finishResponse(responseKey, null);
    onAdvanceActivePendingUserInput();
  };
  const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
  };
  return (
    <form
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
          explanationPanelRef={coordinatorRef}
          onExplain={() => {
            if (coordinatorRef === null) return;
            const { id, title } = worker;
            rememberOpenRequest(
              coordinatorRef,
              { id, title },
              threadRef,
              activePendingUserInput.requestId,
            );
          }}
          respondingRequestIds={activePendingIsResponding ? [activePendingUserInput.requestId] : []}
          answers={activePendingDraftAnswers}
          questionIndex={activePendingQuestionIndex}
          onToggleOption={onSelectActivePendingUserInputOption}
          onAdvance={advance}
          onDismiss={(requestId) => {
            void onDismissUserInput(requestId);
          }}
        />
        <div
          ref={scrollsIntoView ? scrollToWorker : undefined}
          className="flex flex-col gap-2 px-2 pt-1 pb-2"
        >
          {question.allowCustomAnswer === false ? null : (
            <Textarea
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
            onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
            onInterrupt={() => {}}
          />
        </div>
      </ComposerBanner.Root>
    </form>
  );
}
