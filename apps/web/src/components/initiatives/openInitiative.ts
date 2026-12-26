import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { useNavigate } from "@tanstack/react-router";

import { useRightPanelStore } from "~/rightPanelStore";
import { buildThreadRouteParams } from "~/threadRoutes";

type Navigate = ReturnType<typeof useNavigate>;

/** Opens the coordinator's chat with the initiative's Overview beside it. */
export function openInitiativeChat(navigate: Navigate, threadRef: ScopedThreadRef) {
  useRightPanelStore.getState().open(threadRef, "initiative");
  void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
}

export function openInitiativeBoard(
  navigate: Navigate,
  { environmentId, threadId }: ScopedThreadRef,
) {
  void navigate({
    to: "/initiatives/$environmentId/$initiativeId",
    params: { environmentId, initiativeId: threadId },
  });
}
