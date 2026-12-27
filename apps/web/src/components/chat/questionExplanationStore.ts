import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";

/**
 * Explanations that are starting or failed to start, by `questionExplanationKey`. Kept here because
 * the question's card can go and come back while one starts.
 */
export const useQuestionExplanationStarts = create<
  Readonly<Record<string, "starting" | { readonly error: string }>>
>(() => ({}));

export const questionExplanationKey = (threadRef: ScopedThreadRef, digest: string) =>
  `${scopedThreadKey(threadRef)}:${digest}`;

/** Null once it started. */
export function setQuestionExplanationStart(
  key: string,
  start: "starting" | { readonly error: string } | null,
): void {
  useQuestionExplanationStarts.setState((starts) => {
    const { [key]: _, ...rest } = starts;
    return start === null ? rest : { ...rest, [key]: start };
  }, true);
}

/** Side chats the server refused to start. They may outlive that, but a fixed send id stays refused. */
export const refusedExplanations = new Set<ThreadId>();
