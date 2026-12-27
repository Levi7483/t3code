import {
  changeEffect,
  isOpenQuestion,
  pullRequestKey,
} from "@t3tools/client-runtime/initiative-interview";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_RUN_TEXT_MAX_CHARS,
  type InitiativeRunConfidence,
  type InitiativeRunDecision,
  type InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, useId, useState } from "react";
import { create } from "zustand";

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
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { PullRequestNames } from "./PullRequestNames";
import type { InterviewActions } from "./useInterviewActions";

type PullRequests = ReadonlyArray<InitiativeRunPullRequest>;

/** What the user typed and hasn't saved, by decision, so that leaving the page loses none of it. */
const useAnswerDrafts = create<Readonly<Record<string, string | undefined>>>(() => ({}));

/** Whether the user typed an answer to one of these and hasn't saved it. */
export const useHasUnsavedAnswer = (decisions: ReadonlyArray<InitiativeRunDecision>) =>
  useAnswerDrafts((drafts) => decisions.some(({ id }) => drafts[id] !== undefined));

const CONFIDENCE: Record<InitiativeRunConfidence, string> = {
  low: msg("Low confidence"),
  medium: msg("Medium confidence"),
  high: msg("High confidence"),
};

export function UserText({ children }: { readonly children: string }) {
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(children)}>
      {children}
    </p>
  );
}

/** One item of the interview. Without `actions` it is only shown. */
export function DecisionCard({
  threadRef,
  decision,
  pullRequests,
  actions,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decision: InitiativeRunDecision;
  readonly pullRequests: PullRequests;
  readonly actions?: InterviewActions | null;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const headingId = useId();
  const { kind, question, choice, reason, evidence, options, confidence, undoable } = decision;
  const isDecision = kind === "decision";
  const keys = new Set(decision.pullRequests.map(pullRequestKey));
  const touched = pullRequests.filter(
    (pr) => pr.state !== "before" && keys.has(pullRequestKey(pr)),
  );
  const isTyping = useAnswerDrafts((drafts) => drafts[decision.id] !== undefined);
  // What a change does names them too.
  const showsEffect = actions != null && (isTyping || decision.answer === "change");
  return (
    <li>
      <article
        aria-labelledby={headingId}
        className="flex flex-col gap-3 rounded-lg border border-border bg-background p-3 text-sm sm:p-4"
      >
        <div className="flex flex-col gap-1.5">
          <h3 id={headingId} className="font-medium wrap-anywhere" dir={textDirection(question)}>
            {question}
          </h3>
          {isDecision ? (
            <div className="flex flex-wrap gap-1.5">
              {undoable === true ? null : (
                <Badge variant="warning">
                  {undoable === false ? <T>Hard to undo</T> : <T>May be hard to undo</T>}
                </Badge>
              )}
              {confidence === null ? null : (
                <Badge variant={confidence === "low" ? "warning" : "outline"}>
                  {m(CONFIDENCE[confidence])}
                </Badge>
              )}
            </div>
          ) : null}
        </div>
        {choice !== null ? (
          <Fact label={<T>The agent chose</T>}>
            <UserText>{choice}</UserText>
          </Fact>
        ) : isDecision ? (
          <p className="text-muted-foreground">
            <T>The agent didn't record what it chose.</T>
          </p>
        ) : null}
        {choice === null && options.length > 0 ? (
          <Fact label={<T>The options were</T>}>
            <ul className="list-disc ps-5">
              {options.map(({ label, description }) => (
                <li key={label} dir={textDirection(label)}>
                  {label}
                  {description === "" ? null : (
                    <span className="block text-muted-foreground">{description}</span>
                  )}
                </li>
              ))}
            </ul>
          </Fact>
        ) : null}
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
        {decision.changedTo === null ? null : (
          <Fact label={<T>You asked for</T>}>
            <UserText>{decision.changedTo}</UserText>
          </Fact>
        )}
        {decision.reworkState === "ready" ? (
          <p>
            <T>The rework is done. Look at it, then keep it or ask for something else.</T>
          </p>
        ) : null}
        {touched.length === 0 || showsEffect ? null : (
          <Fact label={<T>Pull requests it may affect</T>}>
            <PullRequestNames shown={touched} all={pullRequests} />
          </Fact>
        )}
        {children}
        {actions === undefined || actions === null ? null : (
          <Answer decision={decision} pullRequests={pullRequests} actions={actions} />
        )}
        <div className="flex flex-wrap items-center gap-2">
          {/* SEAM: Q2's Explain button goes here, for every decision. See handoff.md of M4. */}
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

export function Fact({
  label,
  children,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

function Answer({
  decision,
  pullRequests,
  actions,
}: {
  readonly decision: InitiativeRunDecision;
  readonly pullRequests: PullRequests;
  readonly actions: InterviewActions;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formId = useId();
  const { id, answer, answerText, question } = decision;
  const draft = useAnswerDrafts((drafts) => drafts[id]);
  const [isSaving, setIsSaving] = useState(false);
  const [isAsking, setIsAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effect = changeEffect(decision, pullRequests);
  // Nothing was chosen that could be kept.
  const canKeep = !isOpenQuestion(decision);
  const isEditing = draft !== undefined;
  const text = (draft ?? "").trim();
  const isTooLong = text.length > INITIATIVE_RUN_TEXT_MAX_CHARS;
  const setDraft = (next: string | undefined) => useAnswerDrafts.setState({ [id]: next });

  const save = async (request: ReturnType<InterviewActions["answer"]>) => {
    setIsSaving(true);
    setError(null);
    const failure = await request;
    setIsSaving(false);
    setError(failure);
    if (failure === null) setDraft(undefined);
  };
  const saveChange = () => {
    setIsAsking(false);
    void save(actions.answer(id, "change", text));
  };
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div
        role="group"
        aria-label={gt`Your answer to “${{ question }}”`}
        className="flex flex-wrap items-center gap-2"
      >
        {canKeep ? (
          <Button
            size="sm"
            variant={answer === "keep" && !isEditing ? "default" : "outline"}
            aria-pressed={answer === "keep"}
            disabled={isSaving}
            onClick={() => {
              if (answer === "keep") setDraft(undefined);
              else void save(actions.answer(id, "keep"));
            }}
          >
            <T context="verb, accepts what an agent decided">Keep</T>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={answer === "change" || isEditing ? "default" : "outline"}
          aria-pressed={answer === "change"}
          aria-expanded={isEditing}
          aria-controls={isEditing ? formId : undefined}
          disabled={isSaving}
          onClick={() => setDraft(isEditing ? undefined : (answerText ?? ""))}
        >
          {canKeep ? (
            <T context="verb, asks for something else than an agent decided">Change</T>
          ) : (
            <T context="verb, answers a question">Answer</T>
          )}
        </Button>
        <span className="text-xs text-muted-foreground" role="status">
          {isSaving ? <T>Saving…</T> : answer !== null && !isEditing ? <T>Saved</T> : null}
        </span>
        {answer === null || isEditing ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={isSaving}
            onClick={() => void save(actions.answer(id, null))}
          >
            <T>Clear answer</T>
          </Button>
        )}
      </div>
      {isEditing ? (
        <form
          id={formId}
          className="flex flex-col gap-3 rounded-md bg-muted/50 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (text === "" || isTooLong || isSaving) return;
            if (effect.needsConfirmation) setIsAsking(true);
            else saveChange();
          }}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor={`${formId}-text`}>
              <T>What do you want instead?</T>
            </label>
            <Textarea
              id={`${formId}-text`}
              rows={3}
              autoFocus
              aria-invalid={isTooLong}
              readOnly={isSaving}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </div>
          {isTooLong ? (
            <p className="text-destructive" role="alert">
              {gt`Your answer can be at most ${{ max: INITIATIVE_RUN_TEXT_MAX_CHARS.toLocaleString(locale) }} characters. It has ${{ length: text.length.toLocaleString(locale) }}.`}
            </p>
          ) : null}
          <ChangeEffect effect={effect} pullRequests={pullRequests} />
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={isSaving}
              onClick={() => setDraft(undefined)}
            >
              <T>Cancel</T>
            </Button>
            <Button size="sm" type="submit" disabled={text === "" || isTooLong || isSaving}>
              <T>Save answer</T>
            </Button>
          </div>
        </form>
      ) : answer === "change" && answerText !== null ? (
        <>
          <Fact label={<T>You want</T>}>
            <UserText>{answerText}</UserText>
          </Fact>
          <ChangeEffect effect={effect} pullRequests={pullRequests} />
        </>
      ) : null}
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      <AlertDialog open={isAsking} onOpenChange={setIsAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Ask for this change?</T>
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="space-y-3 text-start">
              {decision.undoable === true || !canKeep ? null : (
                <p>
                  <T>What the agent chose is hard to undo, or it didn't say that it isn't.</T>
                </p>
              )}
              <ChangeEffect effect={effect} pullRequests={pullRequests} />
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button onClick={saveChange}>
              <T>Save answer</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

/** What asking for something else does to the pull requests. It never starts work by itself. */
export function ChangeEffect({
  effect: { reworked, out, holdsNothing },
  pullRequests,
}: {
  readonly effect: ReturnType<typeof changeEffect>;
  readonly pullRequests: PullRequests;
}) {
  if (reworked.length === 0 && out.length === 0 && !holdsNothing) return null;
  return (
    <div className="flex flex-col gap-2">
      {reworked.length === 0 ? null : (
        <Fact label={<T>These may be reworked. They stay drafts until then:</T>}>
          <PullRequestNames shown={reworked} all={pullRequests} />
        </Fact>
      )}
      {out.length === 0 ? null : (
        <Fact label={<T>Already merged or released, so the rework follows as a new change:</T>}>
          <PullRequestNames shown={out} all={pullRequests} />
        </Fact>
      )}
      {holdsNothing ? (
        <p className="text-warning-foreground">
          <T>
            No open pull request is linked to this decision, so this change holds none back. Work
            built on it would still be marked ready when you finish. Check for that first.
          </T>
        </p>
      ) : null}
    </div>
  );
}
