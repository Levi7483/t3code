import {
  decisionToExplain,
  type InterviewStep,
  interviewStepAfter,
  interviewStepOf,
  interviewSteps,
} from "@t3tools/client-runtime/initiative-interview";
import {
  findQuestionExplanation,
  questionExplanationDigest,
} from "@t3tools/client-runtime/question-explanation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeInterview,
  InitiativeRunDecisionId,
} from "@t3tools/contracts/initiativeRun";
import { useRouter } from "@tanstack/react-router";
import { type RefObject, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { useClientSettings, useClientSettingsHydrationStatus } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { useExplanationPlace } from "../../chat/explanationPlace";
import { explanationSearchFromUrl } from "../useExplanationInAddress";
import {
  decisionAround,
  decisionExplainedBy,
  focusDecision,
  scrollToDecision,
} from "./DecisionCard";
import { createInterviewDrafts } from "./interviewDrafts";

interface KeptPlace {
  readonly step: InterviewStep;
  /** Noted on the whole page, which the user scrolls through. */
  readonly isWholePage: boolean;
}

/** Where the user was in each round of an interview, for a reload and for the other way to show it. */
const useKeptPlaces = createInterviewDrafts<KeptPlace>("place");

/**
 * Shows an interview one question at a time if the user prefers that and has something to answer.
 * Otherwise `step` is null, and the whole page shows.
 */
export function useInterviewStep({
  threadRef,
  interview,
  contentRef,
  canAnswer,
  linkedExplanation,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly interview: InitiativeInterview;
  readonly contentRef: RefObject<HTMLElement | null>;
  readonly canAnswer: boolean;
  /** The one in the address. Read only when this mounts. */
  readonly linkedExplanation: ThreadId | null;
}) {
  const { run, decisions } = interview;
  const router = useRouter();
  const place = useExplanationPlace();
  const isPreferred = useClientSettings((settings) => settings.interviewOneAtATime);
  const isPreferenceKnown = useClientSettingsHydrationStatus() !== "pending";
  // What is left to answer in another round is new.
  const placeKey = `${run.id}:${run.round}`;
  const steps = canAnswer ? interviewSteps(interview) : [];
  const isStepped = isPreferred && steps.length > 0;
  const known = (step: InterviewStep | undefined) =>
    step !== undefined && steps.includes(step) ? step : "overview";
  const shown = useKeptPlaces((places) => (isStepped ? known(places[placeKey]?.step) : null));
  /** The card with the focus, or the last one that had it. */
  const lastFocused = useRef<InitiativeRunDecisionId | null>(null);
  const toFocus = useRef<InterviewStep | null>(null);

  const focusOn = (target: InterviewStep) => {
    if (target === "overview" || target === "summary") {
      contentRef.current?.focus({ preventScroll: true });
    } else {
      // A question that shows alone keeps its heading above it.
      focusDecision(target, { scrolls: target !== shown });
    }
  };
  /** Shows a step, with the focus on it or on one of its cards. */
  const show = (step: InterviewStep, target: InterviewStep = step) => {
    if (step === shown) return focusOn(target);
    toFocus.current = target;
    useKeptPlaces.setState({ [placeKey]: { step, isWholePage: false } });
  };
  const startStep = useEffectEvent((step: InterviewStep | null) => {
    const target = toFocus.current;
    toFocus.current = null;
    if (step === null) return;
    if (contentRef.current) contentRef.current.scrollTop = 0;
    if (target !== null) focusOn(target);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls and focuses what a step shows, once it is in the DOM
  useLayoutEffect(() => startStep(shown), [shown]);

  const explanationOf = (step: InterviewStep) => {
    const decision = decisions.find(({ id }) => id === step);
    const explained = decision === undefined ? null : decisionToExplain(decision);
    if (explained === null) return null;
    const sideChats = appAtomRegistry.get(environmentThreadShells.sideChatsAtom(threadRef));
    return findQuestionExplanation(sideChats, questionExplanationDigest(explained)).started;
  };
  const go = (step: InterviewStep, target?: InterviewStep) => {
    if (step !== shown) place?.follow?.(explanationOf(step));
    show(step, target);
  };

  const openExplanation = place?.open ?? null;
  const openId = openExplanation?.id ?? null;
  const toReveal = useRef(linkedExplanation);
  const revealExplained = useEffectEvent((shownId: ThreadId | null) => {
    if (shownId === null || openExplanation === null) return;
    const isLinked = shownId === toReveal.current;
    if (isLinked) toReveal.current = null;
    else if (
      shown === null ||
      // The user has gone on since, and the address with them.
      explanationSearchFromUrl(router.latestLocation.search).explain !== shownId
    ) {
      return;
    }
    const id = decisionExplainedBy(openExplanation, threadRef, decisions);
    if (id === null) return;
    if (shown === null) return focusDecision(id);
    const step = interviewStepOf(interview, id);
    if (isLinked || step !== shown) show(step, id);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reload, a link or a step in the browser's history that opens an explanation leads to its decision
  useEffect(() => revealExplained(isPreferenceKnown ? openId : null), [isPreferenceKnown, openId]);

  const isWholePage = isPreferenceKnown && shown === null;
  const noteOnWholePage = (step: InterviewStep) => {
    if (!isWholePage || steps.length === 0) return;
    const kept = useKeptPlaces.getState()[placeKey];
    if (kept?.step === step && kept.isWholePage) return;
    useKeptPlaces.setState({ [placeKey]: { step, isWholePage: true } });
  };
  const resumeOnWholePage = useEffectEvent(() => {
    const kept = useKeptPlaces.getState()[placeKey];
    if (kept === undefined || kept.isWholePage) return;
    // The summary comes after the last question.
    const step = kept.step === "summary" ? steps.at(-2) : kept.step;
    const decision = steps.includes(kept.step) && decisions.find(({ id }) => id === step);
    if (!decision) return;
    // The focus stays in Settings, where this was turned off.
    scrollToDecision(decision.id);
    lastFocused.current = decision.id;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM to where the user was when the setting was turned off
  useLayoutEffect(() => {
    if (isWholePage) resumeOnWholePage();
  }, [isWholePage]);

  return {
    step: shown,
    steps,
    go,
    /** The one the user was at last. */
    lastSeen: () =>
      shown === null ? lastFocused.current : (decisions.find(({ id }) => id === shown)?.id ?? null),
    goToDecision: (id: InitiativeRunDecisionId) => {
      if (shown === null) focusDecision(id);
      else go(interviewStepOf(interview, id), id);
    },
    afterAnswer: (id: InitiativeRunDecisionId) => {
      // Read live: the user can go on before the answer is saved.
      if (shown !== null && known(useKeptPlaces.getState()[placeKey]?.step) === id) {
        go(interviewStepAfter(interview, id));
      }
    },
    onFocus: (target: Element) => {
      const id = decisionAround(target, decisions);
      lastFocused.current = id;
      if (id !== null) noteOnWholePage(interviewStepOf(interview, id));
    },
    onCardsShown: (cards: ReadonlyArray<Element>) => {
      const ids = cards.map((card) => decisionAround(card, decisions));
      const focused = lastFocused.current;
      const top = ids.includes(focused) ? focused : ids.find((id) => id !== null);
      if (top != null && (top === focused || contentRef.current?.scrollTop !== 0)) {
        noteOnWholePage(interviewStepOf(interview, top));
      } else if (contentRef.current?.scrollTop === 0) noteOnWholePage("overview");
    },
  };
}
export type InterviewStepping = ReturnType<typeof useInterviewStep>;
