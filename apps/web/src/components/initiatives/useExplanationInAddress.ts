import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent, useRef } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { type FoundExplanation, questionExplanationAtom } from "~/state/questionExplanations";
import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "../chat/composerFocusRedirect";
import type { ExplanationPlace } from "../chat/explanationPlace";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** On an entry that was pushed to open an explanation, so the one before it is without it. */
    readonly openedExplanation?: true | undefined;
  }
}

export interface ExplanationSearch {
  /** The explanation that is open beside the page. Any text, until it is found. */
  readonly explain?: ThreadId | undefined;
}

/** Names what it drops: the router keeps the raw value of a field that is missing here. */
export const explanationSearchFromUrl = ({
  explain,
}: Record<string, unknown>): ExplanationSearch => ({
  explain: explain === undefined || explain === "" ? undefined : (String(explain) as ThreadId),
});

const noExplanationAtom = Atom.make((): FoundExplanation | "none" | null => null);

/**
 * Opens and closes explanations through the address. However many the user goes through, they are one
 * step in the history, so Back closes the last one and then leaves the page.
 */
export function useExplanationInAddress(
  { environmentId }: ScopedThreadRef,
  { explain }: ExplanationSearch,
  {
    isHere,
    onShow,
  }: {
    /** Whether the page has the explained question. Null while it doesn't know. */
    readonly isHere: (explanation: FoundExplanation) => boolean | null;
    /** Called before one opens. */
    readonly onShow?: () => void;
  },
): ExplanationPlace & { readonly open: FoundExplanation | null } {
  const navigate = useNavigate();
  const router = useRouter();
  const found = useAtomValue(
    explain === undefined
      ? noExplanationAtom
      : questionExplanationAtom(threadKey(scopeThreadRef(environmentId, explain))),
  );
  const isShown = found === null ? null : found === "none" ? false : isHere(found);
  /** Goes up with each request for an explanation and each step in the history. */
  const latest = useRef(0);
  const isLeaving = useRef(false);

  // Read live: a click can come before the last one has been drawn.
  const shownNow = () => explanationSearchFromUrl(router.latestLocation.search).explain;
  const putInAddress = (explanationId: ThreadId) => {
    const isFirst = shownNow() === undefined;
    const { openedExplanation } = router.latestLocation.state;
    void navigate({
      to: ".",
      search: { explain: explanationId },
      replace: !isFirst,
      state: { openedExplanation: isFirst ? true : openedExplanation },
    });
  };
  const show = (explanationId: ThreadId) => {
    if (shownNow() === explanationId) return;
    onShow?.();
    putInAddress(explanationId);
    // What one opens is read next, but an answer the user is typing meanwhile keeps the focus.
    if (document.activeElement?.matches(TYPE_TO_FOCUS_EDITABLE_SELECTOR) !== true) {
      requestWorkspaceFocus({ area: "panel" });
    }
  };
  const close = () => {
    // Going back takes the browser a moment, in which a second click would leave the page.
    if (isLeaving.current || shownNow() === undefined) return;
    if (router.latestLocation.state.openedExplanation === undefined) {
      return void navigate({ to: ".", search: {}, replace: true });
    }
    isLeaving.current = true;
    router.history.back();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts the steps in the browser's history, which other code takes too
  useEffect(
    () =>
      router.history.subscribe(() => {
        latest.current += 1;
        isLeaving.current = false;
      }),
    [router],
  );
  const foreign = isShown === false ? explain : undefined;
  const dropFromAddress = useEffectEvent(close);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes an explanation that isn't of this page, or was deleted, out of the browser's address
  useEffect(() => {
    if (foreign !== undefined) dropFromAddress();
  }, [foreign]);

  return {
    environmentId,
    open: isShown === true && found !== null && found !== "none" ? found : null,
    ask: () => {
      latest.current += 1;
      const asked = latest.current;
      return (explanationId) => {
        if (asked === latest.current) show(explanationId);
      };
    },
    close,
    follow: (explanationId) => {
      latest.current += 1;
      const shown = shownNow();
      if (isLeaving.current || shown === undefined || shown === explanationId) return;
      if (explanationId === null) close();
      else putInAddress(explanationId);
    },
  };
}
