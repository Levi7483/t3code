import {
  changedSince,
  isAnsweredLater,
  pullRequestKey,
  type SeenDecision,
  seenDecision,
  type SentAnswer,
  withAnswer,
} from "@t3tools/client-runtime/initiative-interview";
import type {
  InitiativeInterview,
  InitiativeRunDecision,
  InitiativeRunId,
} from "@t3tools/contracts/initiativeRun";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

/** How long a save keeps the forms of its decision locked. */
export const SAVE_LIMIT_MS = 30_000;

/** Which form a save came from, which is where its error belongs. */
type SavedPart = "answer" | "pick";

interface DecisionSave {
  readonly isOut: boolean;
  /** The decision as the server last took it. Only a later success replaces it. */
  readonly saved?: InitiativeRunDecision | undefined;
  readonly failed?: {
    readonly part: SavedPart;
    readonly error: string;
    /** What it meant to replace. */
    readonly replaced: SeenDecision;
  };
  /** Set while only the interview can tell that the save arrived. */
  readonly onListed?: ((listed: InitiativeRunDecision) => void) | undefined;
}

type Saves = Readonly<Record<string, DecisionSave>>;

/** Kept here and not with a form, as the user can leave and come back before the reply. */
const useSaves = create<Saves>(() => ({}));
const running = new Map<string, Promise<unknown>>();

const keyOf = (runId: InitiativeRunId, { id }: Pick<InitiativeRunDecision, "id">) =>
  `${runId}:${id}`;

const setSave = (key: string, next: (last: DecisionSave | undefined) => DecisionSave) =>
  useSaves.setState((saves) => ({ [key]: next(saves[key]) }));

/** A refusal because the agent changed the decision still counts once the page shows that. */
const isStillFailed = (now: SeenDecision, replaced: SeenDecision) =>
  !changedSince(now, replaced).answer;

/** Whether this is what the decision shows as its answer. */
export const hasAnswer = (
  listed: InitiativeRunDecision,
  { answer, text = "", pick }: SentAnswer,
) => {
  const held = new Set(listed.pick?.hold.map(pullRequestKey));
  return (
    listed.answer === answer &&
    (listed.answerText ?? "") === text.trim() &&
    (pick === undefined ||
      (listed.pick?.undecided.length === 0 &&
        held.size === pick.hold.length &&
        pick.hold.every((pr) => held.has(pullRequestKey(pr)))))
  );
};

/** Sends one save of a decision after another. `send` resolves to the error, or to the version. */
export async function saveDecision(
  runId: InitiativeRunId,
  decision: InitiativeRunDecision,
  answer: SentAnswer,
  send: () => Promise<{ readonly error: string } | { readonly answeredAt?: string | null }>,
): Promise<string | null> {
  const key = keyOf(runId, decision);
  const before = running.get(key);
  const sent = (async () => {
    await before;
    let isLate = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        isLate = true;
        resolve(null);
      }, SAVE_LIMIT_MS);
    });
    const arrived = async () => {
      const reply = await send();
      if (isLate || "error" in reply || reply.answeredAt !== undefined) return reply;
      // An older server doesn't say which version it saved, but the interview will.
      return new Promise<typeof reply>((resolve) => {
        const onListed = (listed: InitiativeRunDecision) => {
          const isNewer = changedSince(listed, decision).answer || listed.round !== decision.round;
          if (isNewer || hasAnswer(listed, answer)) resolve(reply);
        };
        setSave(key, (last) => ({ ...last, isOut: true, onListed }));
      });
    };
    const reply = await Promise.race([arrived(), late]);
    clearTimeout(timer);
    return (
      reply ?? {
        error: (await getMessages())(
          msg(
            "The server didn't answer in time, so it isn't known whether this was saved. You can save it again.",
          ),
        ),
      }
    );
  })();
  running.set(key, sent);
  setSave(key, (last) => ({ isOut: true, saved: last?.saved }));
  const reply = await sent;
  const isLast = running.get(key) === sent;
  if (isLast) running.delete(key);
  setSave(key, (last) =>
    "error" in reply
      ? {
          isOut: !isLast,
          saved: last?.saved,
          failed: {
            part: answer.pick === undefined ? "answer" : "pick",
            error: reply.error,
            replaced: seenDecision(decision),
          },
        }
      : {
          isOut: !isLast,
          saved:
            reply.answeredAt == null ? last?.saved : withAnswer(decision, answer, reply.answeredAt),
        },
  );
  return "error" in reply ? reply.error : null;
}

/** The decision with the user's last saved answer, also before the interview shows that one. */
const newest = (listed: InitiativeRunDecision, saved: InitiativeRunDecision | undefined) => {
  if (saved === undefined || !isAnsweredLater(saved, listed)) return listed;
  // The user answered what it said before, and the agents can have changed it since.
  if (saved.version !== listed.version) return listed;
  const { answer, answerText, answeredAt, pick, pullRequests } = saved;
  return { ...listed, answer, answerText, answeredAt, pick, pullRequests };
};

/** Tells the saves what the interview shows now, and forgets those that say nothing more. */
function catchUp(saves: Saves, { run, decisions }: InitiativeInterview) {
  const left = { ...saves };
  for (const listed of decisions) {
    const key = keyOf(run.id, listed);
    const save = saves[key];
    save?.onListed?.(listed);
    if (save === undefined || save.isOut) continue;
    const now = newest(listed, save.saved);
    const isFailed = save.failed !== undefined && isStillFailed(now, save.failed.replaced);
    if (now === listed && !isFailed) delete left[key];
  }
  if (Object.keys(left).length < Object.keys(saves).length) useSaves.setState(left, true);
}

/**
 * The interview with the answers that were saved and aren't in it yet. All on the page goes by
 * this one, so that an answer and its version never come from two places. It is `listed` itself
 * once that has caught up.
 */
export function useNewestInterview(listed: InitiativeInterview): InitiativeInterview {
  const saves = useSaves();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's pushes are the external system: a save ends, or is forgotten, with the push that has it
  useEffect(() => catchUp(saves, listed), [saves, listed]);
  const decisions = listed.decisions.map((decision) =>
    newest(decision, saves[keyOf(listed.run.id, decision)]?.saved),
  );
  return decisions.every((decision, index) => decision === listed.decisions[index])
    ? listed
    : { ...listed, decisions };
}

export function useHasPendingSave({ run, decisions }: InitiativeInterview) {
  return useSaves((saves) => decisions.some((decision) => saves[keyOf(run.id, decision)]?.isOut));
}

/** Whether a save of the decision is out, and why the last one from this form failed. */
export function useDecisionSave(
  runId: InitiativeRunId,
  decision: InitiativeRunDecision,
  part: SavedPart,
) {
  const save = useSaves((saves) => saves[keyOf(runId, decision)]);
  const failed = save?.failed;
  return {
    isSaving: save?.isOut === true,
    error: failed?.part === part && isStillFailed(decision, failed.replaced) ? failed.error : null,
  };
}
