import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button } from "../ui/button";
import { InitiativeTaskPage, NewTaskPage } from "./InitiativeTaskPage";
import { layoutOf } from "./InitiativeTasksTab";
import { PanelMessage } from "./PanelMessage";
import type { InitiativeTaskDecision } from "./useInitiativeTaskChanges";
import { type BoardTasks, openKey } from "./useBoardTasks";
import { usePanelFocus } from "./usePanelFocus";

/** The open task, or the form for a new one, with the pages of the Tasks tab. */
export function BoardTask({
  threadRef,
  tasks: { open, close, created, noteLostFocus },
  row,
  canChange,
  changing,
  layoutAbove,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly tasks: BoardTasks;
  /** The open task's, undefined when it is not on the list. */
  readonly row: InitiativeTaskRow | undefined;
  readonly canChange: boolean;
  readonly changing: ReadonlyArray<InitiativeTaskId>;
  /** Changes with what is above the task, which moves it. */
  readonly layoutAbove: string;
  readonly onDecide: (id: InitiativeTaskId, decision: InitiativeTaskDecision) => void;
}) {
  // Watched also while closed: in a narrow window, a double-click on a card ends up in its task.
  const clicks = useLandedClicks([
    `above:${layoutAbove}`,
    `open:${openKey(open)}`,
    `row:${row === undefined ? "" : layoutOf(row)}`,
  ]);
  if (open === null) return null;
  return (
    <TaskRegion key={openKey(open)} onLostFocus={noteLostFocus}>
      <LandedClickGuard guarded={clicks.moved} className="flex flex-1 flex-col">
        {open.kind === "new" ? (
          <NewTaskPage
            threadRef={threadRef}
            canChange={canChange}
            onBack={close}
            onCreated={created}
          />
        ) : row === undefined ? (
          <PanelMessage>
            <p>
              <T>This task is no longer on the list.</T>
            </p>
            <Button size="sm" variant="outline" onClick={close}>
              <T>Close</T>
            </Button>
          </PanelMessage>
        ) : (
          <InitiativeTaskPage
            threadRef={threadRef}
            row={row}
            canChange={canChange}
            isChanging={changing.includes(row.task.id)}
            onDecide={(decision) => onDecide(row.task.id, decision)}
            onBack={close}
            hasPanel={false}
          />
        )}
      </LandedClickGuard>
    </TaskRegion>
  );
}

function TaskRegion({
  onLostFocus,
  children,
}: {
  /** It closed with the focus in it. */
  readonly onLostFocus: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const ref = useRef<HTMLElement>(null);
  const focus = usePanelFocus(ref);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to what just opened, unless the user is outside the page, as in the palette
  useLayoutEffect(() => {
    const region = ref.current;
    const active = region?.ownerDocument.activeElement;
    if (!region || !active) return;
    if (!active.contains(region) && !region.closest("main")?.contains(active)) return;
    const first = region.querySelector<HTMLElement>("[data-workspace-focus-default]");
    (first ?? region).focus({ preventScroll: true });
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- where DOM focus was can only be read before the region is removed
  useLayoutEffect(() => {
    const region = ref.current;
    return () => {
      if (region?.contains(region.ownerDocument.activeElement)) onLostFocus();
    };
  }, [onLostFocus]);
  return (
    <section
      ref={ref}
      aria-label={gt({ context: "a piece of an initiative's work" })`Task`}
      tabIndex={-1}
      className="flex min-h-0 w-full shrink-0 flex-col overflow-y-auto rounded-lg border p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[56rem]:w-96"
      {...focus}
    >
      {children}
    </section>
  );
}
