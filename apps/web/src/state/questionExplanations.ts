import {
  isQuestionExplanation,
  type QuestionExplanation,
} from "@t3tools/client-runtime/question-explanation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells, threadFamilies } from "./threads";

export interface FoundExplanation extends QuestionExplanation {
  /** The thread it explains a question of, then each thread above that one. */
  readonly askedIn: ReadonlyArray<ThreadId>;
}

/**
 * The explanation with this thread id. "none" when there is no such explanation, and null while that
 * is not known, as a thread that the list leaves out has to be asked for.
 */
export const questionExplanationAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get): FoundExplanation | "none" | null => {
    if (!isQuestionExplanation(threadId)) return "none";
    const readFamily = () => get(threadFamilies.familyAtom(environmentId, threadId));
    const find = (
      id: ThreadId,
    ): Pick<OrchestrationV2ThreadShell, "lineage" | "archivedAt"> | "none" | null => {
      const listed = get(
        environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, id)),
      );
      if (listed !== null) return listed.source;
      const family = readFamily();
      if (threadFamilyRead(family) !== "settled" || !AsyncResult.isSuccess(family)) return null;
      return family.value.threads.find((thread) => thread.id === id) ?? "none";
    };
    const explanation = find(threadId);
    if (explanation === null || explanation === "none") return explanation;
    const askingId = explanation.lineage.parentThreadId;
    if (
      explanation.archivedAt !== null ||
      explanation.lineage.sideChat !== true ||
      askingId === null
    ) {
      return "none";
    }
    const askedIn: Array<ThreadId> = [];
    for (let id: ThreadId | null = askingId; id !== null && !askedIn.includes(id);) {
      askedIn.push(id);
      const thread = find(id);
      if (thread === null) return null;
      id = thread === "none" ? null : thread.lineage.parentThreadId;
    }
    return { id: threadId, askingRef: scopeThreadRef(environmentId, askingId), askedIn };
  }).pipe(Atom.withEquality<FoundExplanation | "none" | null>(Equal.equals));
});
