import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef } from "react";

import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useClientSettings } from "~/hooks/useSettings";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { openPanelInPlace, showPanelOnPage, useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { useThreadPopout } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { type ExplanationPlace, ExplanationPlaceContext } from "../chat/explanationPlace";
import SideThreadPane from "../chat/SideThreadPane";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
import { RightPanelSheet } from "../RightPanelSheet";

const WIDTH_STORAGE_KEY = "t3code:preview-panel-width:explanation";

const buttonOf = (explanationId: ThreadId) => `[data-explanation="${CSS.escape(explanationId)}"]`;

/**
 * A page of an initiative with the explanation of one of its questions on the right, or over it in a
 * narrow window. The page stays mounted when one opens, changes or closes.
 */
export function ExplanationBeside({
  threadRef,
  place,
  children,
}: {
  /** The initiative. */
  readonly threadRef: ScopedThreadRef;
  readonly place: ExplanationPlace;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const isSheet = useRightPanelSheetLayout();
  const sharedWidth = useClientSettings((settings) => settings.sharedPanelWidth);
  const { openId, close } = place;
  const shownOver = useRef<ThreadId | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns DOM focus to the question once the sheet, which hides the page from the keyboard, is gone
  useEffect(() => {
    const closed = openId === null ? shownOver.current : null;
    shownOver.current = isSheet ? openId : null;
    if (closed !== null) requestWorkspaceFocus({ area: "content", selector: buttonOf(closed) });
  }, [isSheet, openId]);
  const pane =
    openId === null ? null : (
      <PreviewPanelShell
        mode={isSheet ? "sheet" : "inline"}
        workspaceArea
        workspaceLabel={gt`Explanation`}
        {...(sharedWidth ? {} : { widthStorageKey: WIDTH_STORAGE_KEY })}
        restoreFocusOnUnmount={() => document.querySelector<HTMLElement>(buttonOf(openId))}
      >
        <Explanation
          key={openId}
          initiativeRef={threadRef}
          explanationId={openId}
          onClose={close}
        />
      </PreviewPanelShell>
    );
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <ExplanationPlaceContext value={place}>{children}</ExplanationPlaceContext>
      </div>
      {pane === null || !isSheet ? (
        pane
      ) : (
        <RightPanelSheet animationDurationMs={0} open onClose={close}>
          {pane}
        </RightPanelSheet>
      )}
    </div>
  );
}

function Explanation({
  initiativeRef: { environmentId, threadId: initiativeId },
  explanationId,
  onClose,
}: {
  readonly initiativeRef: ScopedThreadRef;
  readonly explanationId: ThreadId;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const explanation = useQuietThreadShell(scopeThreadRef(environmentId, explanationId));
  // The thread that asks: the initiative's coordinator, or one of its workers.
  const mainId = explanation?.lineage.parentThreadId ?? initiativeId;
  const mainRef = scopeThreadRef(environmentId, mainId);
  const poppedOut = useThreadPopout(mainRef) !== undefined;
  const openMain = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(mainRef),
    });
  // The main thread's diffs, terminal and panel are in its own chat, so what needs them leads there.
  const openBoth = () => {
    openPanelInPlace(() => useRightPanelStore.getState().openThread(mainRef, explanationId));
    openMain();
  };
  const parentPanel: SideChatParentPanel = {
    hostRef: mainRef,
    openToolDiff: openBoth,
    runShellCommand: openBoth,
  };
  const showPanel = useEffectEvent(openMain);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the main thread's page with the panel store, where what the explanation links to opens
  useEffect(() => {
    // A popped-out thread shows its own panel.
    if (poppedOut) return;
    return showPanelOnPage({ environmentId, threadId: mainId }, () => showPanel());
  }, [environmentId, mainId, poppedOut]);
  return (
    <SideThreadPane
      parentRef={mainRef}
      surface={{ id: `thread:${explanationId}`, kind: "thread", threadId: explanationId }}
      parentPanel={parentPanel}
      onClose={onClose}
      standalone
    />
  );
}
