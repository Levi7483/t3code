import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

/** What is open beside the board, in its address. */
export interface BoardSearch {
  readonly task?: InitiativeTaskId | undefined;
  readonly new?: true | undefined;
}

const isTaskId = Schema.is(InitiativeTaskId);

/** Names what it drops: the router keeps the raw value of a field that is missing here. */
export const boardSearchFromUrl = (raw: Record<string, unknown>): BoardSearch => {
  const task = isTaskId(raw.task) ? raw.task : undefined;
  return { task, new: task === undefined && raw.new === true ? true : undefined };
};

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
  const openIn = ({ task, new: isNew }: BoardSearch) =>
    task ?? (isNew && canChange ? ("new" as const) : null);
  const open = openIn(search);
  const [lastOpen, setLastOpen] = useState(open);
  const [returnedTo, setReturnedTo] = useState<InitiativeTaskId | null>(null);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open === "new") setReturnedTo(null);
    else if (open === null && lastOpen !== "new") setReturnedTo(lastOpen);
  }
  /** The history entry that the open task was pushed on. */
  const openedFrom = useRef<number | null>(null);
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
      index: state.__TSR_index,
    };
  };
  const go = (next: BoardSearch, replace: boolean) =>
    void navigate({
      to: "/initiatives/$environmentId/$initiativeId",
      params: { environmentId, initiativeId: threadId },
      search: next,
      replace,
    });
  const show = (next: BoardSearch) => {
    const now = here();
    if (now.search.task === next.task && now.search.new === next.new) return;
    const isOpen = openIn(now.search) !== null;
    if (!isOpen) openedFrom.current = now.index;
    go(next, isOpen);
  };
  const close = () => {
    const from = openedFrom.current;
    openedFrom.current = null;
    if (from !== null && here().index === from + 1) router.history.back();
    else go({}, true);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus once the board is drawn without the task, or with the card of a new one
  useLayoutEffect(() => {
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
    /** The open task, "new" for the form, null for neither. */
    open,
    /** The task that was open or created last. */
    returnedTo,
    show: useStableCallback(show),
    close: useStableCallback(close),
    /** Closes the form, unless the user has gone somewhere else since saving. */
    created: useStableCallback((id: InitiativeTaskId) => {
      const now = here();
      if (!now.isBoard || now.search.new !== true) return;
      setReturnedTo(id);
      close();
    }),
    noteLostFocus: useStableCallback(() => {
      if (focusNext.current === null) focusNext.current = "card";
    }),
    /** Focuses the Needs you column, and first closes a task that covers it. */
    showNeedsYou: () => {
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
