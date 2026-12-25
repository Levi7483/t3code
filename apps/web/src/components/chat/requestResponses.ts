import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { create } from "zustand";

type RequestResponse =
  | { readonly status: "sending" | "sent" }
  | { readonly status: "failed"; readonly error: string };

/**
 * What became of the answer to each request, by `requestResponseKey`. One request can be shown in
 * several places that come and go, and all of them must agree that its answer is on its way.
 */
export const useRequestResponses = create<Readonly<Record<string, RequestResponse>>>(() => ({}));

export const requestResponseKey = userInputDraftKey;

export function isRequestSending(key: string): boolean {
  return useRequestResponses.getState()[key]?.status === "sending";
}

export function setRequestResponse(key: string, response: RequestResponse | null): void {
  useRequestResponses.setState((responses) => {
    if (response !== null) return { ...responses, [key]: response };
    const { [key]: _, ...rest } = responses;
    return rest;
  }, true);
}
