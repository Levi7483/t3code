import { useAtomValue } from "@effect/atom-react";
import {
  type ExplainableQuestion,
  findQuestionExplanation,
  isExplanationOf,
  newQuestionExplanationThreadId,
  questionExplanationDigest,
  questionExplanationMessage,
  type QuestionToExplain,
} from "@t3tools/client-runtime/question-explanation";
import { shellErrorText } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { LightbulbIcon } from "lucide-react";

import { randomUUID } from "~/lib/utils";
import { openPanelInPlace, useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import { useThreadPopout } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useExplanationPlace } from "./explanationPlace";
import {
  questionExplanationKey,
  refusedExplanations,
  setQuestionExplanationStart,
  useQuestionExplanationStarts,
} from "./questionExplanationStore";
import { useSideChat } from "./useSideChat";

interface ExplainQuestionProps {
  /** The thread that asks, whose side chat the explanation becomes. */
  readonly threadRef: ScopedThreadRef;
  readonly question: ExplainableQuestion;
  readonly context?: string | undefined;
  readonly answeredIn?: QuestionToExplain["answeredIn"];
  /**
   * The thread whose panel shows the explanation. Without one, the user goes to `threadRef`. Not
   * used where the page has an `ExplanationPlace`.
   */
  readonly panelRef: ScopedThreadRef | null;
  readonly disabled?: boolean | undefined;
  /** Called on the click, before the user is taken to the explanation. */
  readonly onExplain?: (() => void) | undefined;
}

/** Opens a side chat that explains `question`, or the one that already does. */
export function ExplainQuestionButton(props: ExplainQuestionProps) {
  const thread = useQuietThreadShell(props.threadRef);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.threadRef.environmentId),
    (config) => config?.environment.capabilities.workerSideChats === true,
  );
  if (
    !supported ||
    thread === null ||
    thread.lineage.sideChat === true ||
    isProviderNativeSubagentThread(thread.source)
  ) {
    return null;
  }
  return <ExplainQuestion {...props} />;
}

function ExplainQuestion({
  threadRef,
  question,
  context,
  answeredIn,
  panelRef,
  disabled = false,
  onExplain,
}: ExplainQuestionProps) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const { environmentId } = threadRef;
  const placeOnPage = useExplanationPlace();
  const place = placeOnPage?.environmentId === environmentId ? placeOnPage : null;
  // A panel shows threads of its own machine only.
  const panel = panelRef?.environmentId === environmentId ? panelRef : null;
  const poppedOut = useThreadPopout(panel ?? threadRef) !== undefined && place === null;
  const isLive = useAtomValue(environmentShell.statusAtom(environmentId)) === "live";
  const syncError = useAtomValue(
    environmentShell.stateValueAtom(environmentId),
    ({ error }) => error,
  );
  const sideChats = useAtomValue(environmentThreadShells.sideChatsAtom(threadRef));
  const digest = questionExplanationDigest({ question, context });
  const key = questionExplanationKey(threadRef, digest);
  const start = useQuestionExplanationStarts((starts) => starts[key]);
  const { openExplanation } = useSideChat({
    threadRef,
    readSettings: () => ({ runtimeMode: "approval-required", modelSelection: undefined }),
    onError: (error) => setQuestionExplanationStart(key, { error }),
  });
  const explanation = findQuestionExplanation(sideChats, digest);
  const starting = start === "starting";
  const isShown =
    place !== null &&
    place.open !== null &&
    isExplanationOf(place.open, threadRef, { question, context });
  const { started } = explanation;
  const startable = started === null && !starting && isLive;
  const unavailable = poppedOut
    ? gt`Side chats can't open while this chat is in its own window. Return it to the main window first.`
    : started !== null || starting || startable || isShown
      ? null
      : Option.isSome(syncError)
        ? shellErrorText(syncError.value, m)
        : gt`Loading side chats…`;

  const open = (
    threadId: ThreadId,
    clickedOn: string,
    button: HTMLElement,
    showInPlace: ((threadId: ThreadId) => void) | undefined,
  ) => {
    const panels = useRightPanelStore.getState();
    const show = () => panels.openThread(panel ?? threadRef, threadId);
    // Starting takes a while. Someone who went elsewhere meanwhile stays there.
    const stayed = router.state.location.pathname === clickedOn;
    // Its question was answered, or another one opened in its place.
    if (stayed && !button.isConnected) return;
    if (showInPlace !== undefined) {
      if (stayed) showInPlace(threadId);
      return;
    }
    if (stayed && panel !== null) return show();
    openPanelInPlace(show);
    if (!stayed) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const explain = async (clicks: number, button: HTMLElement) => {
    const clickedOn = router.state.location.pathname;
    if (place !== null) {
      // The button turns into its opposite, which a double-click would hit.
      if (clicks > 1) return;
      if (isShown) return place.close();
    }
    const showInPlace = place?.ask();
    if (started !== null) {
      setQuestionExplanationStart(key, null);
      onExplain?.();
      return open(started, clickedOn, button, showInPlace);
    }
    // The second click of a double-click can come before the button is disabled, or after a quick
    // start, when the list does not have the explanation yet.
    if (clicks > 1 || useQuestionExplanationStarts.getState()[key] === "starting") return;
    setQuestionExplanationStart(key, "starting");
    onExplain?.();
    const unsent = explanation.unsent.find((id) => !refusedExplanations.has(id));
    const targetThreadId = unsent ?? newQuestionExplanationThreadId(digest, randomUUID());
    await openExplanation({
      targetThreadId,
      forked: unsent !== undefined,
      header: question.header,
      text: questionExplanationMessage({ question, context, answeredIn }),
      openTab: () => open(targetThreadId, clickedOn, button, showInPlace),
    }).finally(() => {
      // An error has replaced it by now.
      if (useQuestionExplanationStarts.getState()[key] === "starting") {
        setQuestionExplanationStart(key, null);
      }
    });
  };
  return (
    <div className="mt-1 mb-1.5 flex flex-col items-start gap-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled || starting || unavailable !== null}
          aria-expanded={place === null ? undefined : isShown}
          data-explanation={started ?? undefined}
          onClick={(event) => void explain(event.detail, event.currentTarget)}
        >
          {starting ? <Spinner size="sm" /> : <LightbulbIcon />}
          {isShown
            ? gt`Close explanation`
            : started !== null && !starting
              ? gt`Open explanation`
              : gt({ context: "verb, asks for an explanation of a question" })`Explain`}
        </Button>
        {unavailable === null ? null : <span className="text-muted-foreground">{unavailable}</span>}
      </div>
      {startable && typeof start === "object" ? (
        <p role="alert" className="text-destructive">
          {start.error}
        </p>
      ) : null}
    </div>
  );
}
