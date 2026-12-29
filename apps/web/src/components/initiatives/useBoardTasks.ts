import type { InitiativeBoardColumn } from "@t3tools/client-runtime/initiative-board";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { type HistoryState, useNavigate, useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useCreatedTask } from "./initiativeTaskDrafts";
import { type ExplanationSearch, explanationSearchFromUrl } from "./useExplanationInAddress";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /**
     * On an entry that the board pushed to open a task, so the one before it is the board. In the
     * history, because it has to outlive the page. `column` is what a narrow board showed.
     */
    readonly openedOnBoard?: { readonly column: InitiativeBoardColumn | null } | undefined;
  }
}

/** What is open beside the board, in its address. */
export interface BoardSearch extends ExplanationSearch {
  readonly task?: InitiativeTaskId | undefined;
  readonly new?: true | undefined;
}

const isTaskId = Schema.is(InitiativeTaskId);

/** Names what it drops: the router keeps the raw value of a field that is missing here. */
export const boardSearchFromUrl = (raw: Record<string, unknown>): BoardSearch => {
  const task = isTaskId(raw.task) ? raw.task : undefined;
  const isNew = task === undefined && raw.new === true ? true : undefined;
  // One thing at a time is open beside the board.
  const { explain } = explanationSearchFromUrl(raw);
  return { task, new: isNew, explain: task === undefined && !isNew ? explain : undefined };
};

type OpenOnBoard =
  | { readonly kind: "new" }
  | { readonly kind: "task"; readonly id: InitiativeTaskId };

export const openKey = (open: OpenOnBoard | null) =>
  open === null ? null : open.kind === "new" ? "new" : `task:${open.id}`;

const isShown = (element: HTMLElement) => element.getClientRects().length > 0;

export type BoardTasks = ReturnType<typeof useBoardTasks>;

/**
 * Opens and closes tasks through the address. One open task is one step in the history, so Back
 * closes it and then leaves the board. `boardRef` gets the focus when the card it belongs to is gone.
 */
export function useBoardTasks(
  { environmentId, threadId }: ScopedThreadRef,
  search: BoardSearch,
  canChange: boolean,
  boardRef: RefObject<HTMLElement | null>,
) {
  const navigate = useNavigate();
  const router = useRouter();
  const openIn = ({ task, new: isNew }: BoardSearch): OpenOnBoard | null =>
    task !== undefined ? { kind: "task", id: task } : isNew && canChange ? { kind: "new" } : null;
  const open = openIn(search);
  const [lastOpen, setLastOpen] = useState(open);
  const [picked, setPicked] = useState(
    () => router.latestLocation.state.openedOnBoard?.column ?? null,
  );
  const [returnedTo, setReturnedTo] = useState<InitiativeTaskId | null>(null);
  if (openKey(open) !== openKey(lastOpen)) {
    setLastOpen(open);
    if (open?.kind === "new") setReturnedTo(null);
    else if (open === null && lastOpen?.kind === "task") setReturnedTo(lastOpen.id);
  }
  /** What is closing, until the browser has gone back, which takes a moment. */
  const closing = useRef<string | null>(null);
  const focusNext = useRef<"card" | "needs-you" | null>(null);

  // Read live: a click can come before the last one has been drawn.
  const here = () => {
    const { pathname, search: raw, state } = router.latestLocation;
    const board = router.buildLocation({
      to: "/initiatives/$environmentId/$initiativeId",
      params: { environmentId, initiativeId: threadId },
    });
    return {
      isBoard: pathname === board.pathname,
      search: boardSearchFromUrl(raw),
      openedOnBoard: state.openedOnBoard,
    };
  };
  const go = (
    next: BoardSearch,
    { replace, openedOnBoard }: Pick<HistoryState, "openedOnBoard"> & { readonly replace: boolean },
  ) =>
    void navigate({
      to: "/initiatives/$environmentId/$initiativeId",
      params: { environmentId, initiativeId: threadId },
      search: next,
      replace,
      state: { openedOnBoard },
    });
  const show = (next: BoardSearch, column: InitiativeBoardColumn | null = picked) => {
    const now = here();
    if (now.search.task === next.task && now.search.new === next.new) return;
    if (openIn(now.search) === null) go(next, { replace: false, openedOnBoard: { column } });
    else go(next, { replace: true, openedOnBoard: now.openedOnBoard });
  };
  const close = () => {
    if (closing.current !== null) return;
    if (here().openedOnBoard === undefined) return go({}, { replace: true });
    closing.current = openKey(open);
    router.history.back();
  };

  // Closes the form, unless the user has gone somewhere else since saving.
  useCreatedTask({ environmentId, threadId }, (id) => {
    const now = here();
    if (!now.isBoard || openIn(now.search)?.kind !== "new") return;
    setReturnedTo(id);
    setPicked("todo");
    close();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus once the board is drawn without the task, or with the card of a new one
  useLayoutEffect(() => {
    if (closing.current !== openKey(open)) closing.current = null;
    const board = boardRef.current;
    const page = board?.closest("main");
    // Another task took its place.
    if (open !== null && focusNext.current === "card") focusNext.current = null;
    if (open !== null || focusNext.current === null || !board || !page) return;
    const find = (selector: string) =>
      [...page.querySelectorAll<HTMLElement>(selector)].find(isShown);
    if (focusNext.current === "needs-you") {
      const column = find('[data-board-column="needs-you"]');
      focusNext.current = null;
      column?.scrollIntoView({ block: "nearest", inline: "nearest" });
      column?.focus({ preventScroll: true });
      return;
    }
    const active = board.ownerDocument.activeElement;
    if (active !== board && active !== board.ownerDocument.body) {
      focusNext.current = null;
      return;
    }
    const target = find(
      returnedTo === null ? "[data-new-task]" : `[data-task-title="${CSS.escape(returnedTo)}"]`,
    );
    if (target === undefined) return board.focus({ preventScroll: true });
    focusNext.current = null;
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    target.focus({ preventScroll: true });
  });

  return {
    /** The open task or the form for a new one, null for neither. */
    open,
    /** The task that was open or created last. */
    returnedTo,
    /** The one column a narrow board shows, null until the user picks. */
    picked,
    pick: setPicked,
    /** Opens it beside the board. `column` is what a narrow board shows now. */
    show: useStableCallback(show),
    close: useStableCallback(close),
    focusBoard: useStableCallback(() => boardRef.current?.focus({ preventScroll: true })),
    noteLostFocus: useStableCallback(() => {
      if (focusNext.current === null) focusNext.current = "card";
    }),
    /** Focuses the Needs you column, and first closes a task that covers it. */
    showNeedsYou: () => {
      flushSync(() => setPicked("needs-you"));
      const column = boardRef.current?.querySelector<HTMLElement>(
        '[data-board-column="needs-you"]',
      );
      if (open !== null && column && !isShown(column)) {
        focusNext.current = "needs-you";
        close();
        return;
      }
      column?.scrollIntoView({ block: "nearest", inline: "nearest" });
      column?.focus({ preventScroll: true });
    },
  };
}
