/**
 * What the user typed into suggested Linear updates, kept while the panel is unmounted. It saves
 * itself, and only text the user has seen is posted. Someone else's change is told by revision: each
 * change on the server adds one, a save makes one change and a post two (it starts, it ends).
 */
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS,
  type InitiativeLinearSuggestionDetails,
  type InitiativeLinearSuggestionError,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

export type LinearSuggestionDraft = NonNullable<InitiativeLinearSuggestionDetails>;
type SuggestionText = Pick<LinearSuggestionDraft, "body" | "health">;
/** The text on screen, and the revision it was edited from. */
export type EditedSuggestion = SuggestionText & Pick<LinearSuggestionDraft, "revision">;

export interface OpenedSuggestion {
  /** The draft when the user opened it, or asked for the current version. */
  readonly opened: LinearSuggestionDraft;
  /** What the server has now: null once it is gone there, undefined until it says. */
  readonly saved: LinearSuggestionDraft | null | undefined;
}

export interface SuggestionFailure {
  /** Null when it isn't a refusal, such as a lost connection. */
  readonly reason: InitiativeLinearSuggestionError["reason"] | null;
  readonly message: string;
}

/** A save or post that failed or wasn't answered, so the server may have it all the same. */
interface SentSuggestion extends SuggestionText {
  readonly action: "save" | "post";
  /** The last revision it can have made. */
  readonly lastRevision: number;
}

export interface SuggestionEdit extends SuggestionText {
  /** The version this window last confirmed: opened, or answered to its own save. */
  readonly base: LinearSuggestionDraft;
  /** The user typed or picked something in this window. */
  readonly typed: boolean;
  /** Sent since `base`. */
  readonly sent: ReadonlyArray<SentSuggestion>;
  /** Saves itself in a moment. */
  readonly saveDue: boolean;
  readonly saving: boolean;
  readonly action: "post" | "dismiss" | null;
  readonly saveFailure: SuggestionFailure | null;
  readonly actionFailure: SuggestionFailure | null;
}

const SAVE_AFTER_MS = 1_000;

const useEdits = create<{ readonly byKey: Readonly<Record<string, SuggestionEdit | undefined>> }>(
  () => ({ byKey: {} }),
);
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const queues = new Map<string, Promise<unknown>>();

const prefixOf = (ref: ScopedThreadRef) => `${threadKey(ref)}\n`;
export const suggestionKey = (ref: ScopedThreadRef, id: string) => `${prefixOf(ref)}${id}`;

const same = (a: SuggestionText, b: SuggestionText) => a.body === b.body && a.health === b.health;
const isBusy = ({ saving, action }: SuggestionEdit) => saving || action !== null;

/** What this window keeps for a draft now, outside React. */
export const readSuggestionEdit = (key: string) => useEdits.getState().byKey[key];
const write = (key: string, edit: SuggestionEdit | undefined) =>
  useEdits.setState(({ byKey }) => ({ byKey: { ...byKey, [key]: edit } }));
const patch = (key: string, change: Partial<SuggestionEdit>) => {
  const edit = readSuggestionEdit(key);
  if (edit !== undefined) write(key, { ...edit, ...change });
};

/** Runs after everything that was started on this draft before. */
const inTurn = <A>(key: string, run: () => Promise<A>): Promise<A> => {
  const turn = (queues.get(key) ?? Promise.resolve()).then(run);
  queues.set(
    key,
    turn.catch(() => undefined),
  );
  return turn;
};

const cancelTimer = (key: string) => {
  clearTimeout(timers.get(key));
  timers.delete(key);
};

const startEdit = (base: LinearSuggestionDraft): SuggestionEdit => ({
  base,
  body: base.body,
  health: base.health,
  typed: false,
  sent: [],
  saveDue: false,
  saving: false,
  action: null,
  saveFailure: null,
  actionFailure: null,
});

type Live = OpenedSuggestion["saved"];

/** An older version is one the server hasn't updated here yet. */
const isOnServer = (edit: SuggestionEdit, live: Live) =>
  live !== null &&
  same(edit, live !== undefined && live.revision >= edit.base.revision ? live : edit.base);

/** Whether a version newer than `base` can only be there because of this window. */
const isOwnVersion = ({ base, sent }: SuggestionEdit, live: LinearSuggestionDraft) =>
  sent.some(
    (request) =>
      same(request, live) &&
      live.revision <= request.lastRevision &&
      (live.status === "open" || request.action === "post"),
  ) ||
  // The post it was opened during ended.
  (base.status === "posting" && same(base, live) && live.revision === base.revision + 1);

const isChangedElsewhere = (edit: SuggestionEdit, live: Live) => {
  if (isBusy(edit) || live === undefined) return false;
  if (live === null || live.status === "posted" || live.status === "dismissed") return true;
  // A post locks the text it was sent with, so what was typed since has nowhere to go.
  const isLocked = live.status !== "open" && live.revision >= edit.base.revision;
  if (isLocked && edit.typed && !same(edit, live)) return true;
  return live.revision > edit.base.revision && !isOwnVersion(edit, live);
};

/** What is on screen: this window's edit, or a newer version opened over an edit with no other text. */
const shownEdit = (
  edit: SuggestionEdit | undefined,
  opened: LinearSuggestionDraft,
): SuggestionEdit => {
  if (edit === undefined) return startEdit(opened);
  const isNewer = opened.revision > edit.base.revision;
  // Own text keeps its old base, so it still counts as changed and can't overwrite a version unseen.
  if (!isNewer || isBusy(edit) || (edit.typed && !same(edit, opened))) return edit;
  return { ...startEdit(opened), typed: edit.typed };
};

/** What to show for it. */
export const viewSuggestion = (edit: SuggestionEdit | undefined, suggestion: OpenedSuggestion) => {
  const shown = shownEdit(edit, suggestion.opened);
  const isChanged = isChangedElsewhere(shown, suggestion.saved);
  const isUnsaved = shown.typed && !isOnServer(shown, suggestion.saved);
  return {
    body: shown.body,
    health: shown.health,
    /** The server has something the user hasn't seen, or can't take their text any more. */
    isChanged,
    /** The user typed something that the server doesn't have. */
    isUnsaved,
    /** Nothing is on its way that would save it. */
    isLeftUnsaved: isUnsaved && !isChanged && !isBusy(shown) && !shown.saveDue,
    /** The text outlives a closed row, and a draft that is gone. */
    isKept: isUnsaved,
  };
};

/** What the next request starts from: `change` put on screen, on the newest version that is its own. */
const latest = (
  key: string,
  { opened, saved }: OpenedSuggestion,
  change?: Partial<SuggestionEdit>,
): SuggestionEdit => {
  const shown = { ...shownEdit(readSuggestionEdit(key), opened), ...change };
  return saved &&
    !isBusy(shown) &&
    saved.revision > shown.base.revision &&
    !isChangedElsewhere(shown, saved)
    ? { ...shown, base: saved, sent: [] }
    : shown;
};

/** Notes what is about to be sent, to know it again if the answer is lost. */
const noteSent = (key: string, edit: SuggestionEdit, action: SentSuggestion["action"]) => {
  const { base, body, health, sent } = edit;
  // The server also takes a post from an older revision if it has the same text by then.
  const from = sent.filter((request) => same(request, edit)).map((request) => request.lastRevision);
  const lastRevision = action === "save" ? base.revision + 1 : Math.max(base.revision, ...from) + 2;
  patch(key, { sent: [...sent, { action, body, health, lastRevision }] });
};

type Send<A> = (
  edit: EditedSuggestion,
) => Promise<{ readonly value: A } | { readonly failure: SuggestionFailure }>;
export type SaveSuggestion = Send<{ readonly revision: number }>;

/** Saves the text on screen now, unless the server has it. */
export const saveSuggestion = (key: string, send: SaveSuggestion) => {
  cancelTimer(key);
  return inTurn(key, async () => {
    const edit = readSuggestionEdit(key);
    // A post or dismissal takes the text along.
    if (edit === undefined || !edit.typed || edit.action !== null) return;
    patch(key, { saveDue: false });
    const { base, body, health, sent } = edit;
    if (body.length > INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS) return;
    if (sent.length === 0 && same(edit, base)) return;
    noteSent(key, edit, "save");
    patch(key, { saving: true });
    const result = await send({ body, health, revision: base.revision });
    patch(
      key,
      "value" in result
        ? {
            base: { ...base, body, health, status: "open", revision: result.value.revision },
            sent: [],
            saving: false,
            saveFailure: null,
          }
        : { saving: false, saveFailure: result.failure },
    );
  });
};

/** Puts what the user typed on screen, and saves it once they pause. */
export const changeSuggestion = (
  key: string,
  suggestion: OpenedSuggestion,
  change: Partial<SuggestionText>,
  send: SaveSuggestion,
) => {
  const edit = latest(key, suggestion, { ...change, typed: true, actionFailure: null });
  if (edit.action !== null) return;
  // Nothing can be saved over someone else's change.
  const saveDue = !isChangedElsewhere(edit, suggestion.saved);
  write(key, { ...edit, saveDue });
  cancelTimer(key);
  if (!saveDue) return;
  timers.set(
    key,
    setTimeout(() => void saveSuggestion(key, send), SAVE_AFTER_MS),
  );
};

/** Saves again what couldn't be saved. */
export const retrySave = async (
  key: string,
  suggestion: OpenedSuggestion,
  send: SaveSuggestion,
) => {
  const edit = latest(key, suggestion);
  if (isChangedElsewhere(edit, suggestion.saved)) return;
  write(key, edit);
  return saveSuggestion(key, send);
};

/**
 * Posts or dismisses the text on screen, once however often it is asked. Returns why it failed,
 * which stays with the draft, and the text with it. Undefined: nothing was sent, as it was
 * already on its way or someone else changed it.
 */
export const actOnSuggestion = async <A>(
  key: string,
  suggestion: OpenedSuggestion,
  action: "post" | "dismiss",
  send: Send<A>,
): Promise<SuggestionFailure | null | undefined> => {
  const edit = latest(key, suggestion);
  if (edit.action !== null || isChangedElsewhere(edit, suggestion.saved)) return undefined;
  cancelTimer(key);
  write(key, { ...edit, action, saveDue: false, actionFailure: null });
  return inTurn(key, async () => {
    const current = readSuggestionEdit(key) ?? edit;
    const { base, body, health } = current;
    // A dismissal ends the draft if it arrives, so there is no newer version to know again.
    if (action === "post") noteSent(key, current, "post");
    const result = await send({ body, health, revision: base.revision });
    if ("value" in result) {
      write(key, undefined);
      return null;
    }
    const { failure } = result;
    patch(key, { action: null, actionFailure: failure, saveFailure: null });
    return failure;
  });
};

/** Drops this window's text, so the server's shows. */
export const dropSuggestionEdit = (key: string) => {
  cancelTimer(key);
  write(key, undefined);
};

export const useSuggestionEdit = (key: string) => useEdits((state) => state.byKey[key]);

/** The drafts the user typed something for in this window. */
export const useTypedSuggestions = (ref: ScopedThreadRef) => {
  const prefix = prefixOf(ref);
  return useEdits(
    useShallow((state) =>
      Object.entries(state.byKey).flatMap(([key, edit]) =>
        edit?.typed && key.startsWith(prefix) ? [edit.base] : [],
      ),
    ),
  );
};
