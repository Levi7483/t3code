import {
  attentionOf,
  changedSince,
  changeEffect,
  decisionOptions,
  decisionToExplain,
  isOneWayDoor,
  isOpenQuestion,
  isReadyAlready,
  pullRequestKey,
  type SeenDecision,
  seenDecision,
} from "@t3tools/client-runtime/initiative-interview";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isExplanationOf,
  type QuestionExplanation,
} from "@t3tools/client-runtime/question-explanation";
import type { QuestionPosition as Place } from "@t3tools/client-runtime/question-position";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_RUN_TEXT_MAX_CHARS,
  type InitiativeRunConfidence,
  type InitiativeRunDecision,
  type InitiativeRunDecisionId,
  type InitiativeRunPullRequest,
  splitConsequence,
  splitEvidence,
} from "@t3tools/contracts/initiativeRun";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { ExplainQuestionButton } from "../../chat/ExplainQuestionButton";
import { useExplanationPlace } from "../../chat/explanationPlace";
import { QuestionPosition } from "../../chat/QuestionPosition";
import { LandedClickGuard, useLandedClicks } from "../../chat/LandedClickGuard";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Textarea } from "../../ui/textarea";
import { OptionList, OptionPicker, OWN_WORDS } from "./DecisionOptions";
import { DecisionOutcome, Fact, UserText } from "./DecisionOutcome";
import { useDecisionSave } from "./decisionSaves";
import { HoldPicker, useHasUnsavedPick } from "./HoldPicker";
import { createInterviewDrafts } from "./interviewDrafts";
import { PullRequestNames } from "./PullRequestNames";
import type { InterviewActions } from "./useInterviewActions";

type PullRequests = ReadonlyArray<InitiativeRunPullRequest>;

interface AnswerDraft {
  /** The decision as it was when this was begun: what was saved elsewhere since stays. */
  readonly seen: SeenDecision;
  /** The label of an option, `OWN_WORDS`, or null before anything was picked or typed. */
  readonly picked: string | null;
  /** Kept while an option is picked, so that a stray click loses none of it. */
  readonly text: string;
}

const useAnswerDrafts = createInterviewDrafts<AnswerDraft>("answers");

/** Whether the user typed or picked something for one of these and hasn't saved it. */
export function useHasUnsavedAnswer(decisions: ReadonlyArray<InitiativeRunDecision>) {
  const hasPick = useHasUnsavedPick(decisions);
  const hasAnswer = useAnswerDrafts((drafts) =>
    decisions.some(({ id }) => drafts[id] !== undefined),
  );
  return hasPick || hasAnswer;
}

const CONFIDENCE: Record<InitiativeRunConfidence, string> = {
  low: msg("Low confidence"),
  medium: msg("Medium confidence"),
  high: msg("High confidence"),
};

const cardId = (id: InitiativeRunDecisionId) => `interview-decision-${id}`;

/** Which of these has the card that `element` is in. */
export const decisionAround = (
  element: Element,
  decisions: ReadonlyArray<InitiativeRunDecision>,
) => {
  const card = element.closest("article")?.id;
  return decisions.find(({ id }) => cardId(id) === card)?.id ?? null;
};

const isExplainedBy = (
  explanation: QuestionExplanation,
  initiativeRef: ScopedThreadRef,
  decision: InitiativeRunDecision,
) => {
  const explained = decisionToExplain(decision);
  return explained !== null && isExplanationOf(explanation, initiativeRef, explained);
};

/** Which of an initiative's decisions a side chat explains. */
export const decisionExplainedBy = (
  explanation: QuestionExplanation,
  initiativeRef: ScopedThreadRef,
  decisions: ReadonlyArray<InitiativeRunDecision>,
) => decisions.find((decision) => isExplainedBy(explanation, initiativeRef, decision))?.id ?? null;

export const scrollToDecision = (id: InitiativeRunDecisionId) =>
  document.getElementById(cardId(id))?.scrollIntoView({ block: "start" });

/** Leads to the card of a decision, also for a keyboard and a screen reader. */
export function focusDecision(id: InitiativeRunDecisionId, { scrolls = true } = {}) {
  if (scrolls) scrollToDecision(id);
  document.getElementById(cardId(id))?.focus({ preventScroll: true });
}

/** One item of the interview. Without `actions` it is only shown. */
export function DecisionCard({
  threadRef,
  decision,
  place,
  pullRequests,
  actions,
  hidden,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decision: InitiativeRunDecision;
  /** Left out for one that needs no answer. */
  readonly place?: Place | undefined;
  readonly pullRequests: PullRequests;
  readonly actions?: InterviewActions | null;
  /** Keeps what goes on in it, such as an answer on its way, without showing it. */
  readonly hidden?: boolean;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const headingId = useId();
  const placeId = useId();
  const { kind, question, confidence } = decision;
  const { context, gaps, evidence } = splitEvidence(decision.evidence);
  // `DecisionOutcome` has the rest of it.
  const reason = isOneWayDoor(decision)
    ? splitConsequence(decision.reason).reason
    : decision.reason;
  const isDecision = kind === "decision";
  const isFromReviewer = decision.source === "reviewer";
  const isPermission = decision.awaitsPermission === true;
  const options = decisionOptions(decision);
  const keys = new Set(decision.pullRequests.map(pullRequestKey));
  const touched = pullRequests.filter(
    (pr) => pr.state !== "before" && keys.has(pullRequestKey(pr)),
  );
  const undecided = new Set(decision.pick?.undecided.map(pullRequestKey));
  const unsure = pullRequests.filter((pr) => undecided.has(pullRequestKey(pr)));
  const explained = decisionToExplain(decision);
  const openExplanation = useExplanationPlace()?.open ?? null;
  const isExplained =
    openExplanation !== null && isExplainedBy(openExplanation, threadRef, decision);
  const isTyping = useAnswerDrafts((drafts) => drafts[decision.id] !== undefined);
  // What a change does names them too. Above options they stay, or a pick would move those.
  const showsEffect =
    actions != null && options.length === 0 && (isTyping || decision.answer === "change");
  // What an earlier interview settled needs nobody any more.
  const needsLook =
    actions != null ||
    (isPermission
      ? children !== undefined
      : decision.answer === null && decision.reworkState === null);
  return (
    <li hidden={hidden}>
      <article
        id={cardId(decision.id)}
        tabIndex={-1}
        aria-labelledby={place === undefined ? headingId : `${placeId} ${headingId}`}
        // The one whose explanation is beside the page.
        aria-current={isExplained || undefined}
        className={cn(
          "flex scroll-mt-4 outline-none focus-visible:border-ring flex-col gap-3 rounded-lg border bg-background p-3 text-sm sm:p-4",
          isExplained ? "border-primary/60 ring-1 ring-primary/60" : "border-border",
        )}
      >
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <h3
              id={headingId}
              className="min-w-0 flex-1 font-medium whitespace-pre-wrap wrap-anywhere"
              dir={textDirection(question)}
            >
              {question}
            </h3>
            {place === undefined ? null : (
              <span id={placeId} className="shrink-0 text-xs text-muted-foreground tabular-nums">
                <QuestionPosition place={place} />
              </span>
            )}
          </div>
          {isDecision || isFromReviewer || isPermission ? (
            <div className="flex flex-wrap gap-1.5">
              {isFromReviewer ? (
                <Badge variant="outline">
                  <T>Found by the independent check</T>
                </Badge>
              ) : null}
              {isPermission ? (
                <Badge variant="outline">
                  <T>Permission request</T>
                </Badge>
              ) : null}
              {isDecision ? <Door decision={decision} /> : null}
              {!isDecision || confidence === null ? null : (
                <Badge variant={confidence === "low" ? "warning" : "outline"}>
                  {m(CONFIDENCE[confidence])}
                </Badge>
              )}
            </div>
          ) : null}
        </div>
        {needsLook ? <Attention decision={decision} /> : null}
        {context === null ? null : (
          <Fact label={<T>What this is about</T>}>
            <UserText>{context}</UserText>
          </Fact>
        )}
        <DecisionOutcome decision={decision}>
          {reason === null ? null : (
            <Fact label={<T>Why</T>}>
              <UserText>{reason}</UserText>
            </Fact>
          )}
          {evidence === null || evidence === "" ? null : (
            <Fact label={<T>Based on</T>}>
              <UserText>{evidence}</UserText>
            </Fact>
          )}
          {gaps === null ? null : (
            <Fact label={<T>Not known or not checked</T>}>
              <UserText>{gaps}</UserText>
            </Fact>
          )}
        </DecisionOutcome>
        {actions != null || options.length === 0 ? null : (
          <Fact label={<T>The options</T>}>
            <OptionList options={options} />
          </Fact>
        )}
        {actions != null ? null : decision.reworkState === "kept" ? (
          <p>
            {isOneWayDoor(decision) ? (
              <T>You approved what the agent chose after all.</T>
            ) : (
              <T>You kept what the agent chose after all.</T>
            )}
          </p>
        ) : decision.answer === "keep" ? (
          <p>
            {decision.awaitsPermission === true ? (
              <T>You allowed this.</T>
            ) : isOneWayDoor(decision) ? (
              <T>You approved this.</T>
            ) : (
              <T>You kept this.</T>
            )}
          </p>
        ) : decision.answer === "change" &&
          decision.answerText !== null &&
          decision.answerText !== decision.changedTo ? (
          <Fact label={<T>You want</T>}>
            <UserText>{decision.answerText}</UserText>
          </Fact>
        ) : null}
        {touched.length === 0 || showsEffect || isPermission ? null : (
          <Fact label={<T>Pull requests it may affect</T>}>
            <PullRequestNames shown={touched} all={pullRequests} />
          </Fact>
        )}
        {decision.reworkState !== "waiting" || unsure.length === 0 ? null : (
          <Fact label={<T>T3 can't tell whether these rest on it, so they wait too:</T>}>
            <PullRequestNames shown={unsure} all={pullRequests} />
          </Fact>
        )}
        {children}
        {actions === undefined || actions === null ? null : (
          <Answer
            threadRef={threadRef}
            decision={decision}
            pullRequests={pullRequests}
            actions={actions}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          {explained === null ? null : (
            <ExplainQuestionButton threadRef={threadRef} panelRef={null} {...explained} />
          )}
          {decision.threadId === null ? null : (
            <Button
              size="xs"
              variant="ghost-muted"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(threadRef.environmentId, decision.threadId),
                  )}
                />
              }
            >
              <T>Open its chat</T>
            </Button>
          )}
        </div>
      </article>
    </li>
  );
}

/** Says in one line why the user should look at it, and whether it needs an answer. */
function Attention({ decision }: { readonly decision: InitiativeRunDecision }) {
  const attention = attentionOf(decision);
  if (attention === null) return null;
  return (
    <p>
      {attention === "irreversible" ? (
        <T>This can't be undone later, or only at high cost, so it needs your answer.</T>
      ) : attention === "unknown" ? (
        <T>The agent didn't say whether this can be undone later, so it needs your answer.</T>
      ) : attention === "question" ? (
        <T>The run stopped here because the rest depends on it, so it needs your answer.</T>
      ) : attention === "rework" ? (
        <T>This was reworked as you asked, so it needs your answer again.</T>
      ) : attention === "unsure" ? (
        <T>The agent wasn't sure. It needs no answer, and you can still change it later.</T>
      ) : attention === "permission" ? (
        <T>An agent prepared this and wasn't allowed to do it. It is done only if you allow it.</T>
      ) : (
        <T>It needs no answer, and you can still change it later.</T>
      )}
    </p>
  );
}

/** Says whether a decision can still be changed later. */
function Door({ decision }: { readonly decision: InitiativeRunDecision }) {
  const meaningId = useId();
  const isOneWay = isOneWayDoor(decision);
  const meaning = !isOneWay ? (
    <T>You can still change this later at little cost.</T>
  ) : decision.undoable === false ? (
    <T>Hard or impossible to undo later.</T>
  ) : (
    <T>The agent didn't say whether this can be undone, so it counts as a one-way door.</T>
  );
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        aria-describedby={meaningId}
        render={
          <Badge variant={isOneWay ? "warning" : "outline"} render={<button type="button" />} />
        }
      >
        {isOneWay ? <T>One-way door</T> : <T>Two-way door</T>}
      </PopoverTrigger>
      <span id={meaningId} hidden>
        {meaning}
      </span>
      <PopoverPopup tooltipStyle side="top" align="start" className="max-w-72">
        {meaning}
      </PopoverPopup>
    </Popover>
  );
}

function Answer({
  threadRef,
  decision,
  pullRequests,
  actions,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decision: InitiativeRunDecision;
  readonly pullRequests: PullRequests;
  readonly actions: InterviewActions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formId = useId();
  const { isSaving, error } = useDecisionSave(actions.runId, decision, "answer");
  const { id, answer, answerText, question } = decision;
  const draft = useAnswerDrafts((drafts) => drafts[id]);
  /** What a change that waits for the user's confirmation replaces. */
  const [confirming, setConfirming] = useState<SeenDecision | null>(null);
  const effect = changeEffect(decision, pullRequests);
  // Nothing was chosen that could be kept.
  const canKeep = !isOpenQuestion(decision);
  const isEditing = draft !== undefined;
  const setDraft = (next: AnswerDraft | undefined) => useAnswerDrafts.setState({ [id]: next });
  const options = decisionOptions(decision);
  const hasOptions = options.length > 0;
  const keepable = canKeep ? options.find(({ isCurrent }) => isCurrent) : undefined;
  const savedOption =
    answer === "keep"
      ? keepable
      : options.find((option) => option !== keepable && option.answer === answerText);
  const savedPick = savedOption?.answer ?? (answer === "change" ? OWN_WORDS : null);
  const savedText = savedPick === OWN_WORDS ? (answerText ?? "") : "";
  const ownText = draft?.text ?? savedText;
  const selected =
    draft === undefined
      ? savedPick
      : draft.picked === null || options.some((option) => option.answer === draft.picked)
        ? draft.picked
        : OWN_WORDS;
  /** The main button accepts what is built now: nothing else is picked. */
  const isKeeping = hasOptions && canKeep && (selected === null || selected === keepable?.answer);
  const text = (selected === null || selected === OWN_WORDS ? ownText : selected).trim();
  const isTooLong = text.length > INITIATIVE_RUN_TEXT_MAX_CHARS;
  const seen = draft?.seen ?? seenDecision(decision);
  const changed = changedSince(decision, seen);
  // The very same answer replaces nothing. A lost reply can leave the user with that.
  const isSame = isKeeping ? answer === "keep" : answer === "change" && answerText === text;
  // The user's own answer can arrive before the server's reply that it was saved.
  const isOutdated = (changed.choice || (changed.answer && !isSame)) && !isSaving;
  const clicks = useLandedClicks([`outdated:${isOutdated}`]);
  // Also once the agent adds options: this is no approval of one of them.
  const startEditing = () => setDraft({ seen, picked: OWN_WORDS, text: savedText });
  const pick = (picked: string) => {
    const isBack = picked === savedPick && (ownText === savedText || ownText.trim() === "");
    setDraft(isBack ? undefined : { seen, picked, text: ownText });
  };

  const rootRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const confirmationRef = useRef<HTMLDivElement>(null);
  /** Where the answer stands now: the picked option, or the button that leads to it. */
  const answerElement = () =>
    rootRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
    changeRef.current ??
    keepRef.current ??
    document.getElementById(cardId(id));
  /** Puts the focus on `target` when `update` takes away or disabled what had it. */
  const refocus = (target: () => HTMLElement | null, update: () => void) => {
    const focused = document.activeElement;
    const isHere =
      focused === null ||
      focused === document.body ||
      rootRef.current?.contains(focused) === true ||
      confirmationRef.current?.contains(focused) === true;
    flushSync(update);
    const now = document.activeElement;
    const isKept = rootRef.current?.contains(now) === true && now?.matches(":disabled") === false;
    if (isHere && !isKept) target()?.focus({ preventScroll: true });
  };
  const save = async (
    request: ReturnType<InterviewActions["answer"]>,
    target: () => HTMLElement | null,
    /** Has the focus after a refusal. */
    retryTarget = target,
  ) => {
    const sentDraft = useAnswerDrafts.getState()[id];
    const failure = await request;
    refocus(failure === null ? target : retryTarget, () => {
      if (failure === null && useAnswerDrafts.getState()[id] === sentDraft) setDraft(undefined);
    });
  };
  const saveChange = (replaced: SeenDecision) => {
    setConfirming(null);
    void save(
      actions.answer({ ...decision, ...replaced }, "change", text),
      answerElement,
      () => submitRef.current,
    );
  };
  const keep = () => {
    if (answer === "keep") setDraft(undefined);
    else void save(actions.answer(decision, "keep"), () => keepRef.current);
  };
  /** Replaces the decision as it is shown now. */
  const submit = () => {
    if (text === "" || isTooLong || isSaving) return;
    const replaced = seenDecision(decision);
    if (effect.needsConfirmation) setConfirming(replaced);
    else saveChange(replaced);
  };
  const ownWords = (
    <Textarea
      id={`${formId}-text`}
      rows={3}
      aria-labelledby={hasOptions ? `${formId}-own` : undefined}
      autoFocus={!hasOptions}
      aria-invalid={isTooLong}
      readOnly={isSaving}
      value={ownText}
      onChange={(event) => setDraft({ seen, picked: OWN_WORDS, text: event.target.value })}
    />
  );
  const keepButton = canKeep ? (
    <Button
      ref={keepRef}
      size="sm"
      variant={answer === "keep" && !isEditing ? "default" : "outline"}
      aria-pressed={answer === "keep"}
      disabled={isSaving || (isKeeping && isOutdated)}
      onClick={keep}
    >
      {isOneWayDoor(decision) ? (
        <T context="verb, accepts what an agent decided">Approve</T>
      ) : (
        <T context="verb, accepts what an agent decided">Keep</T>
      )}
    </Button>
  ) : null;
  const standing = (
    <>
      <span className="text-xs text-muted-foreground" role="status">
        {isSaving ? <T>Saving…</T> : answer !== null && !isEditing ? <T>Saved</T> : null}
      </span>
      {answer === null || isEditing ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={isSaving}
          onClick={() => void save(actions.answer(decision, null), answerElement)}
        >
          <T>Clear answer</T>
        </Button>
      )}
    </>
  );
  const cancelButton = (
    <Button
      size="sm"
      variant="ghost"
      disabled={isSaving}
      onClick={() => refocus(answerElement, () => setDraft(undefined))}
    >
      <T>Cancel</T>
    </Button>
  );
  const submitButton = (
    <Button
      ref={submitRef}
      size="sm"
      type="submit"
      disabled={text === "" || isTooLong || isSaving || isOutdated}
    >
      <T>Save answer</T>
    </Button>
  );
  const notices = (
    <>
      {isTooLong && isEditing ? (
        <p className="text-destructive" role="alert">
          {gt`Your answer can be at most ${{ max: INITIATIVE_RUN_TEXT_MAX_CHARS.toLocaleString(locale) }} characters. It has ${{ length: text.length.toLocaleString(locale) }}.`}
        </p>
      ) : null}
      {isKeeping ? null : <ChangeEffect effect={effect} pullRequests={pullRequests} />}
      {isOutdated ? (
        <LandedClickGuard guarded={clicks.moved}>
          <Outdated
            decision={decision}
            changed={changed}
            canUse={isKeeping || (text !== "" && !isTooLong)}
            onUse={isKeeping ? keep : submit}
            onDiscard={() => refocus(answerElement, () => setDraft(undefined))}
          />
        </LandedClickGuard>
      ) : null}
    </>
  );
  const holdPicker = (
    <HoldPicker
      threadRef={threadRef}
      decision={decision}
      pullRequests={pullRequests}
      actions={actions}
      onSaved={() => focusDecision(id)}
    />
  );
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!isOutdated && !isKeeping) submit();
  };
  const groupLabel = gt`Your answer to “${{ question }}”`;
  return (
    <div ref={rootRef} className="flex flex-col gap-2 border-t border-border/60 pt-3">
      {hasOptions ? (
        <>
          <form className="flex flex-col gap-3" onSubmit={onSubmit}>
            <OptionPicker
              options={options}
              selected={selected}
              disabled={isSaving}
              ownWordsId={`${formId}-own`}
              onSelect={pick}
            />
            {selected === OWN_WORDS ? ownWords : null}
            {isEditing || answer === "change" ? notices : null}
            <div role="group" aria-label={groupLabel} className="flex flex-wrap items-center gap-2">
              {isKeeping ? keepButton : isEditing ? submitButton : null}
              {isEditing ? cancelButton : null}
              {standing}
            </div>
          </form>
          {answer === "change" && !isEditing ? holdPicker : null}
        </>
      ) : (
        <>
          <div role="group" aria-label={groupLabel} className="flex flex-wrap items-center gap-2">
            {keepButton}
            <Button
              ref={changeRef}
              size="sm"
              variant={answer === "change" || isEditing ? "default" : "outline"}
              aria-pressed={answer === "change"}
              aria-expanded={isEditing}
              aria-controls={isEditing ? formId : undefined}
              disabled={isSaving}
              onClick={() => (isEditing ? setDraft(undefined) : startEditing())}
            >
              {canKeep ? (
                <T context="verb, asks for something else than an agent decided">Change</T>
              ) : (
                <T context="verb, answers a question">Answer</T>
              )}
            </Button>
            {standing}
          </div>
          {isEditing ? (
            <form
              id={formId}
              className="flex flex-col gap-3 rounded-md bg-muted/50 p-3"
              onSubmit={onSubmit}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor={`${formId}-text`}>
                  <T>What do you want instead?</T>
                </label>
                {ownWords}
              </div>
              {notices}
              <div className="flex flex-wrap justify-end gap-2">
                {cancelButton}
                {submitButton}
              </div>
            </form>
          ) : answer === "change" && answerText !== null ? (
            <>
              <Fact label={<T>You want</T>}>
                <UserText>{answerText}</UserText>
              </Fact>
              <ChangeEffect effect={effect} pullRequests={pullRequests} />
              {holdPicker}
            </>
          ) : null}
        </>
      )}
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogPopup
          // Once the answer is saved, the form that led here is gone.
          finalFocus={() => submitRef.current ?? answerElement()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Ask for this change?</T>
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="space-y-3 text-start">
              {decision.undoable === true || !canKeep ? null : (
                <p>
                  {decision.undoable === false ? (
                    <T>What the agent chose is a one-way door: hard to undo later.</T>
                  ) : (
                    <T>The agent didn't say whether its choice can be undone.</T>
                  )}
                </p>
              )}
              <ChangeEffect effect={effect} pullRequests={pullRequests} />
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter ref={confirmationRef}>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button onClick={() => saveChange(confirming ?? seen)}>
              <T>Save answer</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

/** Asks what to do with an answer when the decision changed after the user began it. */
function Outdated({
  decision,
  changed,
  canUse,
  onUse,
  onDiscard,
}: {
  readonly decision: InitiativeRunDecision;
  readonly changed: ReturnType<typeof changedSince>;
  readonly canUse: boolean;
  readonly onUse: () => void;
  readonly onDiscard: () => void;
}) {
  const { answer, answerText } = decision;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-md border border-warning/40 p-3">
      <p className="text-warning-foreground">
        {changed.choice ? (
          <T>The agent changed this decision since you began your answer. See above.</T>
        ) : (
          <T>This was answered somewhere else after you began your answer.</T>
        )}
      </p>
      {changed.answer ? (
        <Fact label={<T>The saved answer is now</T>}>
          {answer === "change" && answerText !== null ? (
            <UserText>{answerText}</UserText>
          ) : (
            <p>
              {answer === "keep" && isOneWayDoor(decision) ? (
                <T>You approved this.</T>
              ) : answer === "keep" ? (
                <T>Keep what the agent chose</T>
              ) : (
                <T context="nobody has answered it">No answer</T>
              )}
            </p>
          )}
        </Fact>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={onDiscard}>
          <T context="verb, drops the user's own unsaved answer">Discard mine</T>
        </Button>
        <Button size="sm" variant="outline" disabled={!canUse} onClick={onUse}>
          <T context="verb, saves the user's own answer over another one">Use mine instead</T>
        </Button>
      </div>
    </div>
  );
}

/** Names those of `shown` that T3 can't keep or make a draft any more. */
export function ReadyAlready({
  shown,
  all,
  label,
}: {
  readonly shown: PullRequests;
  readonly all: PullRequests;
  readonly label: ReactNode;
}) {
  const ready = shown.filter(isReadyAlready);
  return ready.length === 0 ? null : (
    <Fact label={label}>
      <PullRequestNames shown={ready} all={all} />
    </Fact>
  );
}

/** What asking for something else does to the pull requests. It never starts work by itself. */
export function ChangeEffect({
  effect: { reworked, out, needsPick, pickedNone },
  pullRequests,
}: {
  readonly effect: ReturnType<typeof changeEffect>;
  readonly pullRequests: PullRequests;
}) {
  if (reworked.length === 0 && out.length === 0 && !needsPick && !pickedNone) return null;
  const drafts = reworked.filter((pr) => !isReadyAlready(pr));
  return (
    <div className="flex flex-col gap-2">
      {drafts.length === 0 ? null : (
        <Fact label={<T>These may be reworked. They stay drafts until then:</T>}>
          <PullRequestNames shown={drafts} all={pullRequests} />
        </Fact>
      )}
      <ReadyAlready
        shown={reworked}
        all={pullRequests}
        label={<T>These may be reworked, but are already marked ready:</T>}
      />
      {out.length === 0 ? null : (
        <Fact label={<T>Already merged or released, so the rework follows as a new change:</T>}>
          <PullRequestNames shown={out} all={pullRequests} />
        </Fact>
      )}
      {needsPick ? (
        <p className="text-warning-foreground">
          <T>T3 found no pull request that waited for this, so you pick which ones to hold.</T>
        </p>
      ) : pickedNone ? (
        <p>
          <T>You hold no pull request for this change.</T>
        </p>
      ) : null}
    </div>
  );
}
