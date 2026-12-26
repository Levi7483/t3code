/**
 * What the user typed into suggested Linear updates. It is kept outside the panel, which unmounts
 * whenever another tab shows, and it saves itself. What is done to one draft runs in turn.
 *
 * An open suggestion keeps the text it was opened with, so only text the user has seen is posted.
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

export interface SuggestionEdit extends EditedSuggestion {
  /** The draft as it was, for its name when it is gone from the server. */
  readonly draft: LinearSuggestionDraft;
  /** The server has this text, as `revision`. */
  readonly saved: boolean;
  /** What the server may have because of this window: the text at `revision`, and any sent since. */
  readonly sent: ReadonlyArray<SuggestionText>;
  /** The states the draft may be in without anyone else having acted on it. */
  readonly statuses: ReadonlyArray<LinearSuggestionDraft["status"]>;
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

const read = (key: string) => useEdits.getState().byKey[key];
const write = (key: string, edit: SuggestionEdit | undefined) =>
  useEdits.setState(({ byKey }) => ({ byKey: { ...byKey, [key]: edit } }));
const patch = (key: string, change: Partial<SuggestionEdit>) => {
  const edit = read(key);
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

const startEdit = (draft: LinearSuggestionDraft): SuggestionEdit => {
  const { body, health, revision, status } = draft;
  return {
    draft,
    body,
    health,
    revision,
    saved: true,
    sent: [{ body, health }],
    statuses: [status],
    saveDue: false,
    saving: false,
    action: null,
    saveFailure: null,
    actionFailure: null,
  };
};

/** Whether this window has text for the draft that the server doesn't. */
export const isUnsaved = (
  edit: SuggestionEdit | undefined,
  saved: LinearSuggestionDraft | null | undefined,
) => edit !== undefined && !edit.saved && (!saved || !same(edit, saved));

/** Whether nothing is on its way that would save the text. */
export const isLeftUnsaved = (edit: SuggestionEdit, saved: OpenedSuggestion["saved"]) =>
  isUnsaved(edit, saved) && !isBusy(edit) && !edit.saveDue;

/** What is on screen: the draft as it was opened, with what this window did to it since. */
export const shownSuggestion = (
  edit: SuggestionEdit | undefined,
  opened: LinearSuggestionDraft,
): SuggestionEdit =>
  edit !== undefined &&
  (isBusy(edit) || isUnsaved(edit, opened) || edit.revision >= opened.revision)
    ? edit
    : startEdit(opened);

/** Whether the user typed something on screen that isn't what the server has. */
export const hasOwnText = (shown: SuggestionEdit, { opened, saved }: OpenedSuggestion) =>
  !same(shown, opened) && (!saved || !same(shown, saved));

const hasSent = (edit: SuggestionEdit, saved: LinearSuggestionDraft) =>
  edit.sent.some((text) => same(text, saved));

/** Whether someone else changed, posted, dismissed or removed what is on screen. */
export const isChangedElsewhere = (shown: SuggestionEdit, saved: OpenedSuggestion["saved"]) => {
  if (isBusy(shown) || saved === undefined) return false;
  if (saved === null || saved.status === "posted" || saved.status === "dismissed") return true;
  // An older revision is one the server hasn't updated here yet.
  return (
    saved.revision >= shown.revision &&
    !(hasSent(shown, saved) && shown.statuses.includes(saved.status))
  );
};

/** What the next change starts from: the text on screen, on the latest revision of it. */
const latest = (key: string, { opened, saved }: OpenedSuggestion): SuggestionEdit => {
  const shown = shownSuggestion(read(key), opened);
  return saved &&
    !isBusy(shown) &&
    saved.revision > shown.revision &&
    !isChangedElsewhere(shown, saved)
    ? { ...shown, revision: saved.revision, sent: [saved], statuses: [saved.status] }
    : shown;
};

type Send<A> = (
  edit: EditedSuggestion,
) => Promise<{ readonly value: A } | { readonly failure: SuggestionFailure }>;
export type SaveSuggestion = Send<{ readonly revision: number }>;

/** Saves the text on screen now, unless the server has it. */
export const saveSuggestion = (key: string, send: SaveSuggestion) => {
  cancelTimer(key);
  return inTurn(key, async () => {
    const edit = read(key);
    // A post or dismissal takes the text along.
    if (edit === undefined || edit.saved || edit.action !== null) return;
    patch(key, { saveDue: false });
    const { body, health, revision, sent } = edit;
    if (body.length > INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS) return;
    const text = { body, health };
    if (sent.length === 1 && same(sent[0]!, text)) return patch(key, { saved: true });
    patch(key, { saving: true, sent: [...sent, text] });
    const result = await send({ ...text, revision });
    const now = read(key);
    if (now === undefined) return;
    write(
      key,
      "value" in result
        ? {
            ...now,
            saving: false,
            revision: result.value.revision,
            sent: [text],
            saved: same(now, text),
            saveFailure: null,
          }
        : { ...now, saving: false, saveFailure: result.failure },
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
  const edit = latest(key, suggestion);
  if (edit.action !== null) return;
  write(key, { ...edit, ...change, saved: false, saveDue: true, actionFailure: null });
  cancelTimer(key);
  timers.set(
    key,
    setTimeout(() => void saveSuggestion(key, send), SAVE_AFTER_MS),
  );
};

/** Saves again what couldn't be saved. */
export const retrySave = (key: string, suggestion: OpenedSuggestion, send: SaveSuggestion) => {
  write(key, latest(key, suggestion));
  return saveSuggestion(key, send);
};

/**
 * Posts or dismisses the text on screen, once however often it is asked. Returns why it failed,
 * which stays with the draft, and the text with it. Undefined: it was already on its way.
 */
export const actOnSuggestion = async <A>(
  key: string,
  suggestion: OpenedSuggestion,
  action: "post" | "dismiss",
  send: Send<A>,
): Promise<SuggestionFailure | null | undefined> => {
  const edit = latest(key, suggestion);
  if (edit.action !== null) return undefined;
  cancelTimer(key);
  write(key, { ...edit, action, saveDue: false, actionFailure: null });
  return inTurn(key, async () => {
    const { body, health, revision, sent, statuses } = read(key) ?? edit;
    const result = await send({ body, health, revision });
    if ("value" in result) {
      write(key, undefined);
      return null;
    }
    const { failure } = result;
    const mayBeSent = failure.reason === null || failure.reason === "unsure";
    patch(key, {
      action: null,
      actionFailure: failure,
      saveFailure: null,
      sent: [...sent, { body, health }],
      ...(action === "post"
        ? { statuses: [...statuses, "posting", ...(mayBeSent ? (["unsure"] as const) : [])] }
        : {}),
    });
    return failure;
  });
};

/** Drops this window's text, so the server's shows. */
export const dropSuggestionEdit = (key: string) => {
  cancelTimer(key);
  write(key, undefined);
};

export const useSuggestionEdit = (key: string) => useEdits((state) => state.byKey[key]);

/** The drafts with text of this window's own that may be nowhere else. */
export const useUnsavedSuggestions = (ref: ScopedThreadRef) => {
  const prefix = prefixOf(ref);
  return useEdits(
    useShallow((state) =>
      Object.entries(state.byKey).flatMap(([key, edit]) =>
        edit !== undefined && key.startsWith(prefix) && !edit.saved && !isBusy(edit)
          ? [edit.draft]
          : [],
      ),
    ),
  );
};
