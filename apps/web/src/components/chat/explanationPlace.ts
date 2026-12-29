import type { QuestionExplanation } from "@t3tools/client-runtime/question-explanation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createContext, use } from "react";

/** Where a page shows explanations next to the questions they explain. */
export interface ExplanationPlace {
  /** It shows threads of this environment only. */
  readonly environmentId: EnvironmentId;
  /** The one on screen. */
  readonly open: QuestionExplanation | null;
  /**
   * Call on the click. What it returns shows the explanation, unless the user asked for another or
   * went anywhere meanwhile.
   */
  readonly ask: () => (explanationId: ThreadId) => void;
  readonly close: () => void;
  /**
   * Only on a page. Call when it goes to another question, with the explanation that one has. An open one gives
   * way to it, or closes. The focus stays, and an explanation asked for before no longer opens.
   */
  readonly follow?: (explanationId: ThreadId | null) => void;
}

export const ExplanationPlaceContext = createContext<ExplanationPlace | null>(null);

/** Null where an explanation opens in a thread's panel instead. */
export const useExplanationPlace = () => use(ExplanationPlaceContext);
