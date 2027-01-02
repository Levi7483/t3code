import {
  changeEffect,
  finishPreview,
  isOneWayDoor,
  isOpenQuestion,
  isReadyAlready,
} from "@t3tools/client-runtime/initiative-interview";
import type {
  InitiativeInterview,
  InitiativeRunDecision,
  InitiativeRunDecisionId,
} from "@t3tools/contracts/initiativeRun";
import { T, useGT } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { textDirection } from "~/textDirection";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { ChangeEffect, ReadyAlready, useHasUnsavedAnswer } from "./DecisionCard";
import { Fact, UserText } from "./DecisionOutcome";
import { PullRequestNames } from "./PullRequestNames";
import type { InterviewActions } from "./useInterviewActions";

/** Shows every changed answer once more, and what finishing does, before it is done. */
export function FinishDialog({
  interview,
  blocker,
  actions,
  open,
  onClose,
  onFinished,
}: {
  readonly interview: InitiativeInterview;
  readonly blocker: string | null;
  readonly actions: InterviewActions;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onFinished: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup>
        {/* Starts anew each time, with what the user sees then. */}
        {open ? (
          <FinishForm
            interview={interview}
            blocker={blocker}
            actions={actions}
            onFinished={onFinished}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

interface PutBack {
  readonly id: InitiativeRunDecisionId;
  readonly answer: InitiativeRunDecision["answer"];
}

/** All that the interview shows, with one decision as it is once its answer was put back. */
const shownWith = ({ decisions, pullRequests }: InitiativeInterview, { id, answer }: PutBack) =>
  JSON.stringify([
    decisions.map((decision) =>
      decision.id === id
        ? { ...decision, answer, answerText: null, answeredAt: null, updatedAt: null }
        : decision,
    ),
    pullRequests,
  ]);

const isPutBack = ({ decisions }: InitiativeInterview, { id, answer }: PutBack) =>
  decisions.some(
    (decision) =>
      decision.id === id && decision.answer === answer && (decision.answerText ?? "") === "",
  );

function FinishForm({
  interview,
  blocker,
  actions,
  onFinished,
}: {
  readonly interview: InitiativeInterview;
  readonly blocker: string | null;
  readonly actions: InterviewActions;
  readonly onFinished: () => void;
}) {
  const { fingerprint, pullRequests } = interview;
  const [seenInterview, setSeenInterview] = useState(interview);
  const seen = seenInterview.fingerprint;
  const [putsBack, setPutsBack] = useState<PutBack | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A refusal can arrive before the feed names the same blocker. Let the feed clear it.
  if (error !== null && error === blocker) setError(null);
  // The user's own change is on screen, so finishing with it hides nothing.
  if (putsBack !== null && seen !== fingerprint) {
    if (
      isPutBack(interview, putsBack) &&
      shownWith(interview, putsBack) === shownWith(seenInterview, putsBack)
    ) {
      setSeenInterview(interview);
    }
    setPutsBack(null);
  }
  const { changed, released, kept, unanswered, unpicked, toAnswer, allowed, notAllowed } =
    finishPreview(interview);
  const toReady = released.filter((pr) => !isReadyAlready(pr));
  const drafts = kept.filter((pr) => !isReadyAlready(pr));
  const hasUnsaved = useHasUnsavedAnswer(toAnswer);
  const isStale = seen !== fingerprint && putsBack === null;

  const run = async (request: Promise<string | null>) => {
    setIsBusy(true);
    setError(null);
    const failure = await request;
    setIsBusy(false);
    setError(failure === blocker ? null : failure);
    return failure === null;
  };
  const putBack = async (decision: InitiativeRunDecision) => {
    const answer = isOpenQuestion(decision) ? null : "keep";
    setPutsBack({ id: decision.id, answer });
    const isDone = await run(actions.answer(decision, answer));
    if (!isDone) setPutsBack(null);
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Finish the interview?</T>
        </DialogTitle>
        <DialogDescription>
          <T>This settles every answer. It can't be undone.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-4 text-sm">
          {changed.length === 0 ? (
            <p>
              <T>You changed no decision.</T>
            </p>
          ) : (
            <section className="flex flex-col gap-2">
              <h3 className="font-medium">
                <T>You changed or answered</T>
              </h3>
              <ul className="flex flex-col gap-2">
                {changed.map((decision) => (
                  <ChangedAnswer
                    key={decision.id}
                    decision={decision}
                    interview={interview}
                    isBusy={isBusy}
                    onPutBack={() => void putBack(decision)}
                  />
                ))}
              </ul>
            </section>
          )}
          {toReady.length === 0 ? (
            <p>
              <T>No pull request is marked ready.</T>
            </p>
          ) : (
            <Fact label={<T>These are marked ready:</T>}>
              <PullRequestNames shown={toReady} all={pullRequests} />
            </Fact>
          )}
          {drafts.length === 0 ? null : (
            <Fact label={<T>These stay drafts:</T>}>
              <PullRequestNames shown={drafts} all={pullRequests} />
            </Fact>
          )}
          <ReadyAlready
            shown={[...released, ...kept]}
            all={pullRequests}
            label={<T>These are already marked ready:</T>}
          />
          <Actions
            label={<T>You allowed these, so the coordinator is told to do them:</T>}
            shown={allowed}
          />
          <Actions label={<T>Not allowed, so these stay undone:</T>} shown={notAllowed} />
        </div>
      </DialogPanel>
      {/* Outside of what scrolls, so that a refusal is seen. */}
      <div className="flex flex-col gap-2 px-6 text-sm not-empty:py-3">
        {hasUnsaved ? (
          <p className="text-warning-foreground" role="alert">
            <T>You changed an answer and haven't saved it. Go back and save or cancel it first.</T>
          </p>
        ) : null}
        {unanswered.length > 0 && !isStale ? (
          <p className="text-warning-foreground" role="alert">
            <T>A question has no answer now. Go back and answer it, then finish.</T>
          </p>
        ) : null}
        {unpicked.length > 0 && !isStale ? (
          <p className="text-warning-foreground" role="alert">
            <T>
              A changed answer doesn't say yet which pull requests to hold. Go back and pick them,
              then finish.
            </T>
          </p>
        ) : null}
        {isStale ? (
          <p className="text-warning-foreground" role="alert">
            <T>Something was added. Go back and look at it, then finish.</T>
          </p>
        ) : null}
        {!isStale && blocker !== null ? (
          <p
            className="max-h-24 overflow-y-auto text-warning-foreground wrap-anywhere"
            role="status"
          >
            {blocker}
          </p>
        ) : null}
        {error === null || isStale ? null : (
          <p className="text-destructive" role="alert">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          <T>Back to the interview</T>
        </DialogClose>
        <Button
          disabled={
            isBusy ||
            isStale ||
            putsBack !== null ||
            hasUnsaved ||
            unanswered.length + unpicked.length > 0
          }
          onClick={() =>
            void run(actions.finish(seen)).then((isDone) => {
              if (isDone) onFinished();
            })
          }
        >
          {isBusy && !putsBack ? <T>Finishing…</T> : <T>Finish interview</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function Actions({
  label,
  shown,
}: {
  readonly label: ReactNode;
  readonly shown: ReadonlyArray<InitiativeRunDecision>;
}) {
  const labelId = useId();
  return shown.length === 0 ? null : (
    <div role="group" aria-labelledby={labelId}>
      <Fact label={<span id={labelId}>{label}</span>}>
        <ul className="list-disc ps-5">
          {shown.map(({ id, question }) => (
            <li key={id} className="wrap-anywhere" dir={textDirection(question)}>
              {question}
            </li>
          ))}
        </ul>
      </Fact>
    </div>
  );
}

function ChangedAnswer({
  decision,
  interview: { pullRequests },
  isBusy,
  onPutBack,
}: {
  readonly decision: InitiativeRunDecision;
  readonly interview: InitiativeInterview;
  readonly isBusy: boolean;
  readonly onPutBack: () => void;
}) {
  const gt = useGT();
  const { question, choice, answerText } = decision;
  const isOneWay = isOneWayDoor(decision) && !isOpenQuestion(decision);
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 font-medium wrap-anywhere" dir={textDirection(question)}>
          {question}
        </p>
        <Button
          size="xs"
          variant="outline"
          aria-label={
            isOneWay ? gt`Approve one-way door: ${{ question }}` : gt`Put back “${{ question }}”`
          }
          disabled={isBusy}
          onClick={onPutBack}
        >
          {isOneWay ? (
            <T>Approve one-way door</T>
          ) : (
            <T context="verb, undoes a changed answer">Put back</T>
          )}
        </Button>
      </div>
      {choice === null ? null : (
        <Fact label={<T>The agent chose</T>}>
          <UserText>{choice}</UserText>
        </Fact>
      )}
      {answerText === null ? null : (
        <Fact label={<T>You want</T>}>
          <UserText>{answerText}</UserText>
        </Fact>
      )}
      <ChangeEffect effect={changeEffect(decision, pullRequests)} pullRequests={pullRequests} />
    </li>
  );
}
