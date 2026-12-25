import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { create } from "zustand";

type RequestResponse =
  | { readonly status: "sending" | "sent" }
  | { readonly status: "failed"; readonly error: string };

/**
 * What became of the answer to each pending request, by `requestResponseKey`. One request can be
 * shown in several places that come and go, and all of them must agree on whether it is answered.
 */
export const useRequestResponses = create<Readonly<Record<string, RequestResponse>>>(() => ({}));

export const requestResponseKey = userInputDraftKey;

/** On its way, or accepted while the request is still on screen. Sending it again only fails. */
export const isAnswered = (response: RequestResponse | undefined) =>
  response?.status === "sending" || response?.status === "sent";

/** False when an answer is already on its way or accepted, so nothing may be sent. */
export function startResponse(key: string): boolean {
  if (isAnswered(useRequestResponses.getState()[key])) return false;
  useRequestResponses.setState({ [key]: { status: "sending" } });
  return true;
}

/** Null when it was never sent. Ignored once the request is gone, which can come first. */
export function finishResponse(key: string, response: RequestResponse | null): void {
  useRequestResponses.setState((responses) => {
    if (!(key in responses)) return responses;
    if (response !== null) return { ...responses, [key]: response };
    const { [key]: _, ...rest } = responses;
    return rest;
  }, true);
}

onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) =>
  useRequestResponses.setState(
    (responses) =>
      pruneResolvedUserInputDrafts(responses, environmentId, threadId, pendingRequestIds),
    true,
  ),
);
