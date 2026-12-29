import {
  changedSince,
  type SeenDecision,
  seenDecision,
} from "@t3tools/client-runtime/initiative-interview";
import type { InitiativeRunDecision, InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import { create } from "zustand";

/** Which form a save came from, which is where its error belongs. */
type SavedPart = "answer" | "pick";

interface DecisionSave {
  readonly isOut: boolean;
  /** What the last one meant to replace. */
  readonly replaced: SeenDecision;
  readonly failed?: { readonly part: SavedPart; readonly error: string };
  /** The version that the server gave the last one, if it went through and the server says it. */
  readonly answeredAt?: string | null | undefined;
}

/**
 * Kept here and not with a form, as the user can leave and come back before the reply. Until then
 * both forms of the decision only show what was sent, so a reply never meets a newer edit.
 */
const useSaves = create<Readonly<Record<string, DecisionSave | undefined>>>(() => ({}));
const running = new Map<string, Promise<unknown>>();

const keyOf = (runId: InitiativeRunId, { id }: Pick<InitiativeRunDecision, "id">) =>
  `${runId}:${id}`;

const isAt = (decision: SeenDecision, version: SeenDecision) => {
  const changed = changedSince(decision, version);
  return !changed.choice && !changed.answer;
};

/** Sends one save of a decision after another. `send` resolves to the error, or to the version. */
export async function saveDecision(
  runId: InitiativeRunId,
  decision: SeenDecision & Pick<InitiativeRunDecision, "id">,
  part: SavedPart,
  send: () => Promise<{ readonly error: string } | { readonly answeredAt?: string | null }>,
): Promise<string | null> {
  const key = keyOf(runId, decision);
  const replaced = seenDecision(decision);
  const before = running.get(key);
  const sent = (async () => {
    await before;
    return send();
  })();
  running.set(key, sent);
  useSaves.setState({ [key]: { isOut: true, replaced } });
  const reply = await sent;
  if (running.get(key) === sent) {
    running.delete(key);
    useSaves.setState({
      [key]:
        "error" in reply
          ? { isOut: false, replaced, failed: { part, error: reply.error } }
          : { isOut: false, replaced, answeredAt: reply.answeredAt },
    });
  }
  return "error" in reply ? reply.error : null;
}

/** The last save of a decision, and the decision at the version that this save gave it. */
export function useDecisionSave(
  runId: InitiativeRunId,
  listed: InitiativeRunDecision,
  part: SavedPart,
) {
  const save = useSaves((saves) => saves[keyOf(runId, listed)]);
  // Once the page shows another version, the save has arrived, or is not the last word.
  const last = save !== undefined && isAt(listed, save.replaced) ? save : undefined;
  // A refusal because the agent changed the decision still counts once the page shows that.
  const failed =
    save !== undefined && !changedSince(listed, save.replaced).answer ? save.failed : undefined;
  return {
    isSaving: save?.isOut === true,
    error: failed?.part === part ? failed.error : null,
    decision: last?.answeredAt == null ? listed : { ...listed, answeredAt: last.answeredAt },
  };
}
