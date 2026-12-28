import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ExplainableQuestion,
  isExplanationOf,
  isQuestionExplanation,
} from "@t3tools/client-runtime/question-explanation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useNavigate } from "@tanstack/react-router";

import { useRightPanelStore } from "~/rightPanelStore";
import { derivePendingUserInputs } from "~/session-logic";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ExplanationPlaceContext } from "../chat/explanationPlace";
import { type RequestCard, useAskingRequests, WorkerRequests } from "./WorkerRequests";

interface ExplainedQuestionProps {
  /** The thread whose panel has the explanation as a tab. */
  readonly panelRef: ScopedThreadRef;
  readonly explanationId: ThreadId;
  readonly onClose: () => void;
}

/** An explanation's own question, unless it is that of the thread beside the panel. */
export default function ExplainedQuestion(props: ExplainedQuestionProps) {
  const { panelRef, explanationId } = props;
  const explanation = useQuietThreadShell(scopeThreadRef(panelRef.environmentId, explanationId));
  const askingId = explanation?.lineage.parentThreadId ?? null;
  const asking = useQuietThreadShell(
    askingId === null ? null : scopeThreadRef(panelRef.environmentId, askingId),
  );
  if (asking === null || asking.id === panelRef.threadId || !isQuestionExplanation(explanationId)) {
    return null;
  }
  return <OpenQuestion {...props} asking={asking} />;
}

function OpenQuestion({
  panelRef,
  explanationId,
  onClose,
  asking,
}: ExplainedQuestionProps & { readonly asking: EnvironmentThreadShell }) {
  const navigate = useNavigate();
  const { cards } = useAskingRequests(scopeThreadRef(asking.environmentId, asking.id));
  const isExplained = (question: ExplainableQuestion & { readonly context?: string }) =>
    isExplanationOf(explanationId, { question, context: question.context });
  const isHere = (card: RequestCard) =>
    card.approval === null &&
    card.thread.id === asking.id &&
    derivePendingUserInputs(card.requests.userInputs)[0]?.questions.some(isExplained) === true;
  const shown = cards.filter(isHere);
  if (shown.length === 0) return null;
  return (
    <div data-keeps-typing className="max-h-1/2 shrink-0 overflow-y-auto border-b border-border/60">
      <ExplanationPlaceContext
        value={{
          openId: explanationId,
          ask: () => (threadId) => useRightPanelStore.getState().openThread(panelRef, threadId),
          close: onClose,
        }}
      >
        <WorkerRequests
          worker={asking}
          asking={{ cards: shown, others: [] }}
          isNew={() => false}
          advanced={false}
          coordinatorRef={panelRef}
          onOpenThread={(threadId, environmentId = asking.environmentId) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
            })
          }
        />
      </ExplanationPlaceContext>
    </div>
  );
}
