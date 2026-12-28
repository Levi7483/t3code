import { isQuestionExplanation } from "@t3tools/client-runtime/question-explanation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useRef } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "../chat/composerFocusRedirect";
import type { ExplanationPlace } from "../chat/explanationPlace";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** On an entry that was pushed to open an explanation, so the one before it is without it. */
    readonly openedExplanation?: true | undefined;
  }
}

export interface ExplanationSearch {
  /** The explanation that is open beside the page. */
  readonly explain?: ThreadId | undefined;
}

/** Names what it drops: the router keeps the raw value of a field that is missing here. */
export const explanationSearchFromUrl = ({
  explain,
}: Record<string, unknown>): ExplanationSearch => ({
  explain: typeof explain === "string" && isQuestionExplanation(explain) ? explain : undefined,
});

/** What else is open beside the page. */
const othersIn = ({ explain: _, ...others }: Record<string, unknown>) => JSON.stringify(others);

/**
 * Opens and closes explanations through the address. However many the user goes through, they are one
 * step in the history, so Back closes the last one and then leaves the page.
 */
export function useExplanationInAddress(
  { explain }: ExplanationSearch,
  /** Called before one opens. */
  onShow?: () => void,
): ExplanationPlace {
  const navigate = useNavigate();
  const router = useRouter();
  const lastAsk = useRef(0);
  /** The history entry that is being left, which takes the browser a moment. */
  const leaving = useRef<string | undefined>(undefined);

  const show = (explanationId: ThreadId) => {
    // Read live: a click can come before the last one has been drawn.
    const { search, state } = router.latestLocation;
    const { explain: shown } = explanationSearchFromUrl(search);
    if (shown === explanationId) return;
    onShow?.();
    void navigate({
      to: ".",
      search: { explain: explanationId },
      replace: shown !== undefined,
      state: { openedExplanation: shown === undefined ? true : state.openedExplanation },
    });
    // What one opens is read next, but an answer the user is typing meanwhile keeps the focus.
    if (document.activeElement?.matches(TYPE_TO_FOCUS_EDITABLE_SELECTOR) !== true) {
      requestWorkspaceFocus({ area: "panel" });
    }
  };
  return {
    openId: explain ?? null,
    ask: () => {
      lastAsk.current += 1;
      const asked = lastAsk.current;
      const others = othersIn(router.latestLocation.search);
      return (explanationId) => {
        if (asked !== lastAsk.current || others !== othersIn(router.latestLocation.search)) return;
        show(explanationId);
      };
    },
    close: () => {
      const { state } = router.latestLocation;
      if (state.openedExplanation === undefined) {
        return void navigate({ to: ".", search: {}, replace: true });
      }
      if (leaving.current !== undefined && leaving.current === state.__TSR_key) return;
      leaving.current = state.__TSR_key;
      router.history.back();
    },
  };
}
