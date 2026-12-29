import {
  decisionToExplain,
  type InterviewStep,
  interviewStepAfter,
  interviewStepOf,
  interviewSteps,
  type SentAnswer,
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
import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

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
import { hasAnswer } from "./decisionSaves";
import { createInterviewDrafts } from "./interviewDrafts";
import type { InterviewActions } from "./useInterviewActions";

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
  actions,
  linkedExplanation,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly interview: InitiativeInterview;
  readonly contentRef: RefObject<HTMLElement | null>;
  /** Null when nothing can be answered. */
  readonly actions: InterviewActions | null;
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
  const steps = actions !== null ? interviewSteps(interview) : [];
  const isStepped = isPreferred && steps.length > 0;
  const known = (step: InterviewStep | undefined) =>
    step !== undefined && steps.includes(step) ? step : "overview";
  const shown = useKeptPlaces((places) => (isStepped ? known(places[placeKey]?.step) : null));
  /** The card with the focus, or the last one that had it. */
  const lastFocused = useRef<InitiativeRunDecisionId | null>(null);
  const toFocus = useRef<InterviewStep | null>(null);
  /** Goes up with each click and key, wherever it goes, and when another step shows. */
  const touches = useRef(0);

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
    touches.current += 1;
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
  const openExplanation = place?.open ?? null;
  const openId = openExplanation?.id ?? null;
  const explainedId =
    openExplanation === null ? null : decisionExplainedBy(openExplanation, threadRef, decisions);
  const explainedStep = explainedId === null ? null : interviewStepOf(interview, explainedId);
  const toReveal = useRef(linkedExplanation);
  const settledStep = useRef<InterviewStep | null>(null);
  /**
   * Keeps the step and the open explanation on the same decision, whatever changed one of them. The
   * explanation follows a new step. An explanation that a link or the browser's history opened leads
   * to its own step.
   */
  const settle = useEffectEvent(
    (step: InterviewStep | null, openedId: ThreadId | null, openedStep: InterviewStep | null) => {
      const isNewStep = settledStep.current !== step;
      settledStep.current = step;
      // Read live: what is open can be a moment behind the address.
      const { explain } = explanationSearchFromUrl(router.latestLocation.search);
      const isCurrent = explain !== undefined && explain === openedId;
      if (explain !== undefined && explain === toReveal.current) {
        if (!isCurrent) return;
        toReveal.current = null;
        if (explainedId === null || openedStep === null) return;
        if (step === null) focusDecision(explainedId);
        else show(openedStep, explainedId);
      } else if (step === null) {
        return;
      } else if (isNewStep) {
        place?.follow?.(isCurrent && openedStep === step ? openedId : explanationOf(step));
      } else if (isCurrent && explainedId !== null && openedStep !== null) {
        if (openedStep !== step) show(openedStep, explainedId);
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the explanation is in the browser's address, which its history, a link and the step on screen all change
  useEffect(() => {
    if (isPreferenceKnown) settle(shown, openId, explainedStep);
  }, [isPreferenceKnown, shown, openId, explainedStep]);

  const go = (step: InterviewStep, target?: InterviewStep) => {
    // The user goes on before a linked explanation was found.
    toReveal.current = null;
    show(step, target);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the window, as the user can go on outside of this page too
  useEffect(() => {
    const listening = new AbortController();
    const options = { capture: true, signal: listening.signal };
    const touch = (isNew: boolean) => {
      if (isNew) touches.current += 1;
    };
    // Neither the second click of a double-click nor a key that is held down is a new one.
    window.addEventListener("click", ({ detail }) => touch(detail < 2), options);
    window.addEventListener("keydown", ({ repeat }) => touch(!repeat), options);
    return () => listening.abort();
  }, []);
  const [saved, setSaved] = useState<{
    readonly id: InitiativeRunDecisionId;
    readonly sent: SentAnswer;
    readonly touch: number;
  } | null>(null);
  /** Leads on only from the user's own answer, as the page shows it, with nothing done since. */
  const goOn = useEffectEvent(({ id, sent, touch }: NonNullable<typeof saved>) => {
    const decision = decisions.find((entry) => entry.id === id);
    if (shown !== id || touch !== touches.current || !decision || !hasAnswer(decision, sent))
      return;
    const next = interviewStepAfter(interview, id);
    if (next !== id) go(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save ends outside of React, and the next step is chosen from what the page shows then
  useEffect(() => {
    if (saved !== null) goOn(saved);
  }, [saved]);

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
    /** The same ones, but a saved answer leads on. */
    actions: actions && {
      ...actions,
      answer: async (...args: Parameters<InterviewActions["answer"]>) => {
        const [{ id }, answer, text, pick] = args;
        const touch = touches.current;
        const failure = await actions.answer(...args);
        if (failure === null) setSaved({ id, sent: { answer, text, pick }, touch });
        return failure;
      },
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
