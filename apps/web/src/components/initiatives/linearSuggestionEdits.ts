/**
 * What the user typed into suggested Linear updates. It is kept outside the panel, which unmounts
 * whenever another tab shows, and it saves itself. What is done to one draft runs in turn.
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

/** Whether the screen shows this window's text, not the server's. */
export const isOwnText = (edit: SuggestionEdit, draft: LinearSuggestionDraft | null) => {
  if (isBusy(edit)) return true;
  if (draft === null) return !edit.saved;
  return draft.revision < edit.revision || (!edit.saved && !same(edit, draft));
};

/** Whether the draft was changed, posted, dismissed or removed by someone else under own text. */
export const isChangedElsewhere = (edit: SuggestionEdit, draft: LinearSuggestionDraft | null) =>
  !isBusy(edit) &&
  !edit.saved &&
  isOwnText(edit, draft) &&
  (draft === null ||
    draft.status !== "open" ||
    (draft.revision > edit.revision && !edit.sent.some((text) => same(text, draft))));

/** What the next change starts from: the server's text, or this window's on the latest revision. */
const latest = (key: string, draft: LinearSuggestionDraft): SuggestionEdit => {
  const edit = read(key);
  if (edit === undefined || !isOwnText(edit, draft)) {
    const { body, health, revision } = draft;
    return {
      draft,
      body,
      health,
      revision,
      saved: true,
      sent: [{ body, health }],
      saving: false,
      action: null,
      saveFailure: null,
      actionFailure: null,
    };
  }
  // An answer was lost, but the server shows that it took what this window sent.
  return !isBusy(edit) &&
    draft.revision > edit.revision &&
    edit.sent.some((text) => same(text, draft))
    ? { ...edit, revision: draft.revision, sent: [draft] }
    : edit;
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
  draft: LinearSuggestionDraft,
  change: Partial<SuggestionText>,
  send: SaveSuggestion,
) => {
  const edit = latest(key, draft);
  if (edit.action !== null) return;
  write(key, { ...edit, ...change, saved: false, actionFailure: null });
  cancelTimer(key);
  timers.set(
    key,
    setTimeout(() => void saveSuggestion(key, send), SAVE_AFTER_MS),
  );
};

/** Saves again what couldn't be saved. */
export const retrySave = (key: string, draft: LinearSuggestionDraft, send: SaveSuggestion) => {
  write(key, latest(key, draft));
  return saveSuggestion(key, send);
};

/**
 * Posts or dismisses the text on screen, once however often it is asked. Returns why it failed,
 * which stays with the draft, and the text with it.
 */
export const actOnSuggestion = async <A>(
  key: string,
  draft: LinearSuggestionDraft,
  action: "post" | "dismiss",
  send: Send<A>,
): Promise<SuggestionFailure | null> => {
  const edit = latest(key, draft);
  if (edit.action !== null) return null;
  cancelTimer(key);
  write(key, { ...edit, action, actionFailure: null });
  return inTurn(key, async () => {
    const { body, health, revision, sent } = read(key) ?? edit;
    const result = await send({ body, health, revision });
    if ("value" in result) {
      write(key, undefined);
      return null;
    }
    const { failure } = result;
    patch(key, {
      action: null,
      actionFailure: failure,
      saved: false,
      saveFailure: null,
      sent: [...sent, { body, health }],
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
