import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type KeyboardEvent, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useLandedClicks } from "../chat/LandedClickGuard";
import { useRequestResponses } from "../chat/requestResponses";
import { answeredThreadsAtom, useAskingRequests } from "./WorkerRequests";

/** A thread whose request can be answered here. */
export interface AskingThread {
  readonly id: ThreadId;
  readonly title: string;
}

interface OpenThread extends AskingThread {
  /** The requests it last showed, to say what became of them once the thread is gone. */
  readonly shown: ReadonlyArray<{ readonly key: string; readonly isQuestion: boolean }>;
  /** The ones among them that were answered here. */
  readonly answered: ReadonlyArray<string>;
  /** It opened because the previous thread was answered here. */
  readonly advanced: boolean;
}

const openThreadOf = ({ id, title }: AskingThread, advanced: boolean): OpenThread => ({
  id,
  title,
  shown: [],
  answered: [],
  advanced,
});

/** Holding Enter down answers one request, not the ones that follow it. */
export function ignoreHeldEnter(event: KeyboardEvent) {
  if (event.repeat && event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
  }
}

/** One request is open at a time, so only the threads behind it are loaded. */
export function useOpenRequest({
  threadRef: { environmentId, threadId },
  asking,
  asked: initiallyAsked,
  only = null,
  onScreen,
}: {
  /** The coordinator, which can be one of `asking` too, with only its own requests. */
  readonly threadRef: ScopedThreadRef;
  /** In the order they open. */
  readonly asking: ReadonlyArray<AskingThread>;
  /** Opens first. Read only when this mounts. */
  readonly asked: AskingThread | null;
  /**
   * While an explanation is beside them, no request but the explained one opens by itself. Null as
   * `askerId` when that one is not among them.
   */
  readonly only?: {
    readonly explanationId: ThreadId;
    readonly askerId: ThreadId | null;
  } | null;
  /** What is on screen around the open request. When one of these goes, the rest may have moved. */
  readonly onScreen: (openId: ThreadId | null) => ReadonlyArray<string>;
}) {
  /** The explanation that the user leaves by opening another request, until it is gone. */
  const [leftId, setLeftId] = useState<ThreadId | null>(null);
  if (leftId !== null && only?.explanationId !== leftId) setLeftId(null);
  const pinned = only === null || only.explanationId === leftId ? null : only;
  const answeredThreads = useAtomValue(
    answeredThreadsAtom(threadKey(scopeThreadRef(environmentId, threadId))),
  );
  const mayOpen = asking.filter(
    ({ id }) => !answeredThreads.has(id) && (pinned === null || id === pinned.askerId),
  );
  const next = (advanced: boolean) =>
    mayOpen[0] === undefined ? null : openThreadOf(mayOpen[0], advanced);
  // Until the user opens or closes a request here.
  const [asked, setAsked] = useState(initiallyAsked);
  const [open, setOpen] = useState(() => {
    const thread = mayOpen.find(({ id }) => id === asked?.id);
    return thread === undefined ? next(false) : openThreadOf(thread, false);
  });
  const [closedByUser, setClosedByUser] = useState(false);
  const [pinnedId, setPinnedId] = useState(pinned?.explanationId ?? null);
  if (pinnedId !== (pinned?.explanationId ?? null)) {
    setPinnedId(pinned?.explanationId ?? null);
    if (pinned !== null) setClosedByUser(false);
  }
  const [resolvedElsewhere, setResolvedElsewhere] = useState(() =>
    asked === null || asking.some(({ id }) => id === asked.id) ? null : asked.title,
  );
  const requests = useAskingRequests(
    open && scopeThreadRef(environmentId, open.id),
    open?.id === threadId ? "own" : "family",
  );
  const clicks = useLandedClicks([
    ...onScreen(open?.id ?? null),
    ...(asked === null ? [] : [`asked:${asked.id}`]),
    ...requests.cards.map(({ key }) => key),
  ]);
  // A response is dropped with its request, so what was answered here is noted while it is there.
  const responses = useRequestResponses(
    useShallow((state) => requests.cards.map(({ key }) => state[key]?.status)),
  );

  if (open === null) {
    if (!closedByUser && mayOpen.length > 0) setOpen(next(false));
  } else if (answeredThreads.has(open.id)) {
    setResolvedElsewhere(null);
    setOpen(next(true));
  } else if (!asking.some(({ id }) => id === open.id)) {
    const elsewhere =
      open.shown.some(({ key, isQuestion }) => isQuestion && !open.answered.includes(key)) ||
      // The user came for this one, and it was gone before it could be shown.
      (open.shown.length === 0 && open.id === asked?.id);
    setResolvedElsewhere(elsewhere ? open.title : null);
    setOpen(next(open.answered.length > 0));
  } else if (pinned !== null && open.id !== pinned.askerId) {
    setOpen(next(false));
  } else if (requests.cards.length > 0) {
    const shown = requests.cards.map(({ key, approval }) => ({
      key,
      isQuestion: approval === null,
    }));
    const failed = shown.filter((_, index) => responses[index] === "failed");
    const answered = [
      ...open.answered.filter((key) => !failed.some((card) => card.key === key)),
      ...shown.flatMap(({ key }, index) =>
        (responses[index] === "sending" || responses[index] === "sent") &&
        !open.answered.includes(key)
          ? [key]
          : [],
      ),
    ];
    if (
      answered.join() !== open.answered.join() ||
      shown.map(({ key }) => key).join() !== open.shown.map(({ key }) => key).join()
    ) {
      setOpen({ ...open, shown, answered });
    }
  }

  const openByHand = (thread: OpenThread | null) => {
    if (thread !== null && only !== null && thread.id !== only.askerId) {
      setLeftId(only.explanationId);
    }
    setAsked(null);
    setClosedByUser(thread === null);
    setResolvedElsewhere(null);
    setOpen(thread);
    clicks.reset();
  };

  return {
    answeredThreads,
    openId: open?.id ?? null,
    asked,
    requests,
    isNew: clicks.isNew,
    // The second click of a double-click on Answer lands here.
    guarded: clicks.moved || (asked !== null && clicks.isNew(`asked:${asked.id}`)),
    advanced: open !== null && (open.advanced || open.answered.length > 0),
    /** The title of the thread whose question was open when it was answered somewhere else. */
    answeredElsewhere: resolvedElsewhere,
    dismiss: () => setResolvedElsewhere(null),
    toggle: (thread: AskingThread, opened: boolean) =>
      openByHand(opened ? openThreadOf(thread, false) : null),
    /** For when something else opens. Also with nothing open, no request opens by itself then. */
    close: () => openByHand(null),
  };
}
