import {
  finishPreview,
  isOneWayDoor,
  isPickOpen,
  questionPositions,
} from "@t3tools/client-runtime/initiative-interview";
import type { InitiativeInterview, InitiativeRunDecision } from "@t3tools/contracts/initiativeRun";
import { T, useGT } from "gt-react";

import { textDirection } from "~/textDirection";
import { QuestionPosition } from "../../chat/QuestionPosition";
import { Button } from "../../ui/button";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { useHasUnsavedAnswer } from "./DecisionCard";
import { UserText } from "./DecisionOutcome";
import type { InterviewStepping } from "./useInterviewStep";

/** Leads to each part of an interview that shows one question at a time. */
export function InterviewStepNav({
  interview,
  stepping: { step, steps, go },
}: {
  readonly interview: InitiativeInterview;
  readonly stepping: InterviewStepping;
}) {
  const gt = useGT();
  const part = step === "overview" || step === "summary" ? step : "questions";
  return (
    <nav
      aria-label={gt`Parts of the interview`}
      className="shrink-0 border-b border-border px-4 py-2"
    >
      <ToggleGroup
        value={[part]}
        onValueChange={([next]) => {
          if (next === "overview" || next === "summary") go(next);
          else if (next === "questions") {
            const open = finishPreview(interview).unanswered[0]?.id ?? steps[1];
            if (open !== undefined) go(open);
          }
        }}
      >
        <Toggle value="overview">
          {gt({ context: "noun, the first part of an interview" })`Overview`}
        </Toggle>
        <Toggle value="questions">
          {gt({ context: "noun, the questions of an interview" })`Questions`}
        </Toggle>
        <Toggle value="summary">
          {gt({ context: "noun, the last part of an interview" })`Summary`}
        </Toggle>
      </ToggleGroup>
    </nav>
  );
}

/** Every question with its answer, before the user finishes. */
export function AnswerSummary({
  interview,
  places,
  stepping,
}: {
  readonly interview: InitiativeInterview;
  readonly places: ReturnType<typeof questionPositions>;
  readonly stepping: InterviewStepping;
}) {
  return (
    <ul className="divide-y divide-border/60 rounded-lg border border-border text-sm">
      {finishPreview(interview).toAnswer.map((decision) => {
        const place = places.get(decision.id);
        return place === undefined ? null : (
          <li key={decision.id} className="flex items-start gap-3 px-3 py-2">
            <span className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
              <QuestionPosition place={place} />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="font-medium wrap-anywhere" dir={textDirection(decision.question)}>
                {decision.question}
              </p>
              <AnswerNow decision={decision} />
            </div>
            <GoToQuestion decision={decision} stepping={stepping} />
          </li>
        );
      })}
    </ul>
  );
}

function AnswerNow({ decision }: { readonly decision: InitiativeRunDecision }) {
  const hasUnsaved = useHasUnsavedAnswer([decision]);
  const { answer, answerText } = decision;
  return (
    <div className="flex flex-col gap-0.5 text-muted-foreground">
      {answer === "change" && answerText !== null ? (
        <UserText>{answerText}</UserText>
      ) : answer === null ? (
        <p>
          <T context="nobody has answered it">No answer</T>
        </p>
      ) : (
        <p>{isOneWayDoor(decision) ? <T>You approved this.</T> : <T>You kept this.</T>}</p>
      )}
      {answer === "change" && isPickOpen(decision) ? (
        <p className="text-warning-foreground">
          <T>Pick what to hold</T>
        </p>
      ) : null}
      {hasUnsaved ? (
        <p className="text-warning-foreground">
          <T>You began an answer here and haven't saved it.</T>
        </p>
      ) : null}
    </div>
  );
}

function GoToQuestion({
  decision: { id, question },
  stepping,
}: {
  readonly decision: InitiativeRunDecision;
  readonly stepping: InterviewStepping;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Go to question: ${{ question }}`}
      onClick={() => stepping.goToDecision(id)}
    >
      <T>Go to question</T>
    </Button>
  );
}
