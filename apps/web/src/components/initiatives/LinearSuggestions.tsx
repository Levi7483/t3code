import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS,
  type InitiativeLinearHealth,
  type InitiativeLinearSuggestion,
  type InitiativeLinearSuggestionCheck,
  type InitiativeLinearSuggestionProblem,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { ChevronRightIcon, CircleAlertIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useLinearSuggestionsAtom } from "~/state/initiatives";
import { type EnvironmentQueryView, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { RelativeTime } from "../RelativeTime";
import { Alert, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { LinearSettingsButton } from "./LinearProjectPicker";
import {
  dropSuggestionEdit,
  type LinearSuggestionDraft,
  type SuggestionEdit,
  suggestionKey,
  useSuggestionEdit,
  useTypedSuggestions,
  viewSuggestion,
} from "./linearSuggestionEdits";
import { isLinearKeyProblem } from "./useLinearActions";
import {
  suggestionProblemOf,
  suggestionProblemText,
  useSuggestionActions,
} from "./useSuggestionActions";

const HEALTHS = ["not-set", "onTrack", "atRisk", "offTrack"] as const;
const HEALTH_LABELS: Record<InitiativeLinearHealth | "not-set", string> = {
  "not-set": msg("Not set"),
  onTrack: msg("On track"),
  atRisk: msg("At risk"),
  offTrack: msg("Off track"),
};

const isKeyProblem = (kind: InitiativeLinearSuggestionProblem | null) =>
  kind !== "refused" && kind !== "id-in-use" && isLinearKeyProblem(kind);

type Actions = ReturnType<typeof useSuggestionActions>;
type Place = Pick<InitiativeLinearSuggestion, "key" | "title" | "url" | "stateName">;

const isSamePlace = (a: Place, b: Place) =>
  a.key === b.key && a.title === b.title && a.url === b.url && a.stateName === b.stateName;

/** What the coordinator suggests to post to Linear. Only the user's click here posts it. */
export function LinearSuggestions({
  threadRef,
  archived,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly archived: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const { timestampFormat } = useEnvironmentSettings(threadRef.environmentId);
  const actions = useSuggestionActions(threadRef, timestampFormat);
  const list = useEnvironmentQuery(useLinearSuggestionsAtom(threadRef), m);
  const typed = useTypedSuggestions(threadRef);
  const [openId, setOpenId] = useState<string | null>(null);
  if (list.data === null && list.error === null) return null;

  const { waiting, closed } = list.data ?? { waiting: [], closed: [] };
  const gone =
    list.data === null ? [] : typed.filter((draft) => !waiting.some(({ id }) => id === draft.id));
  if (list.data !== null && waiting.length + closed.length + gone.length === 0) return null;
  const count = waiting.length;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1">
      <h4 id={headingId} className="text-xs font-medium text-secondary-label tabular-nums">
        {count === 0 ? <T>Suggested updates</T> : gt`Suggested updates (${{ count }})`}
      </h4>
      {list.data === null ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-muted-foreground">{list.error}</p>
          <Button size="xs" variant="outline" onClick={list.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      <ul className="divide-y divide-border/60">
        {gone.map((draft) => (
          <SuggestionRow
            key={draft.id}
            threadRef={threadRef}
            item={draft}
            archived={archived}
            actions={actions}
            isOpen
            isGone
          />
        ))}
        {waiting.map((item) => (
          <SuggestionRow
            key={item.id}
            threadRef={threadRef}
            item={item}
            archived={archived}
            actions={actions}
            isOpen={openId === item.id}
            onToggle={() => setOpenId(openId === item.id ? null : item.id)}
            onClose={() => setOpenId((current) => (current === item.id ? null : current))}
          />
        ))}
      </ul>
      {closed.length === 0 ? null : (
        <ClosedSuggestions
          threadRef={threadRef}
          closed={closed}
          archived={archived}
          onRestore={actions.restore}
        />
      )}
    </section>
  );
}

function PlaceName({ place: { key, title } }: { readonly place: Pick<Place, "key" | "title"> }) {
  const gt = useGT();
  return key === null ? gt`Update on ${{ title }}` : gt`Comment on ${{ key }} ${{ title }}`;
}

function OpenInLinear({
  href,
  describedBy,
}: {
  readonly href: string;
  readonly describedBy: string;
}) {
  return (
    <InlineButton
      aria-describedby={describedBy}
      render={<a href={href} target="_blank" rel="noreferrer noopener" />}
    >
      <T>Open in Linear</T>
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

function SuggestionRow({
  threadRef,
  item,
  archived,
  actions,
  isOpen,
  isGone = false,
  onToggle,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly item: InitiativeLinearSuggestion;
  readonly archived: boolean;
  readonly actions: Actions;
  readonly isOpen: boolean;
  /** Not waiting any more, but this window has text of its own for it. */
  readonly isGone?: boolean;
  readonly onToggle?: () => void;
  readonly onClose?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const { environmentId, threadId: initiativeId } = threadRef;
  const target = { environmentId, input: { initiativeId, id: item.id } };
  const edit = useSuggestionEdit(suggestionKey(threadRef, item.id));
  const details = useEnvironmentQuery(
    // Also tells whether the server has the text of a closed row.
    isOpen || edit?.typed ? serverEnvironment.initiativeLinearSuggestionDetailsLive(target) : null,
    m,
  );
  const check = useEnvironmentQuery(
    isOpen && !isGone && !archived && item.linked
      ? serverEnvironment.initiativeLinearSuggestionCheck(target)
      : null,
    m,
  );
  // Undefined until the server says, null once the draft is gone there.
  const saved = details.data ?? (details.isSuccess ? null : undefined);
  const known = saved ?? edit?.base;
  const view = known === undefined ? undefined : viewSuggestion(edit, { opened: known, saved });
  const own = view?.isKept ? view : undefined;
  const answer = check.data?.target ?? null;
  // Linear knows best until the list brings something newer than its answer. An answer that says the
  // same again is the same object, so only its time shows that it is new.
  const answeredAt = check.dataUpdatedAt;
  const [answered, setAnswered] = useState({ at: answeredAt, item, isOutdated: false });
  if (answered.at !== answeredAt) setAnswered({ at: answeredAt, item, isOutdated: false });
  else if (!answered.isOutdated && !isSamePlace(answered.item, item)) {
    setAnswered({ ...answered, isOutdated: true });
  }
  if (isGone && (saved === undefined || own === undefined)) return null;

  const place = answered.isOutdated ? item : (answer ?? item);
  const { stateName } = place;
  const { health } = own ?? item;
  const draft = saved ?? (own && edit?.base);
  const isPosting = item.status === "posting" || edit?.action === "post";
  const notSaved = !isOpen && view?.isUnsaved ? gt`Not saved yet` : null;
  const facts = [
    stateName,
    // An open one has a field for it.
    item.kind === "project" && health !== null && !isOpen ? m(HEALTH_LABELS[health]) : null,
    item.status === "unsure" || (isPosting && edit?.action !== "post") ? notSaved : null,
  ].filter((fact) => fact !== null);
  return (
    <li className="flex min-w-0 flex-col gap-2 py-2">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-facts`}
        disabled={onToggle === undefined}
        className="flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-auto"
        onClick={onToggle}
      >
        <span className="flex w-full min-w-0 items-start gap-1.5">
          <span
            id={`${id}-name`}
            className={cn(
              "min-w-0 flex-1 text-sm font-medium",
              isOpen ? "wrap-anywhere" : "truncate",
            )}
          >
            <PlaceName place={place} />
          </span>
          {onToggle === undefined ? null : (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                isOpen && "rotate-90",
              )}
            />
          )}
        </span>
        <span id={`${id}-facts`} className="text-xs text-muted-foreground">
          {facts.map((fact) => `${fact} · `)}
          {isPosting ? (
            <T>Posting…</T>
          ) : item.status === "unsure" ? (
            <T>May already be in Linear</T>
          ) : notSaved !== null ? (
            notSaved
          ) : (
            <T>
              Suggested{" "}
              <Var>
                <RelativeTime timestamp={item.suggestedAt} />
              </Var>
            </T>
          )}
        </span>
        {isOpen || item.preview === "" ? null : (
          <span className="line-clamp-2 text-sm wrap-anywhere text-muted-foreground" dir="auto">
            {item.preview}
          </span>
        )}
      </button>
      {!isOpen ? null : draft === undefined ? (
        details.error === null ? (
          <Spinner size="sm" />
        ) : (
          <p className="text-sm text-muted-foreground">{details.error}</p>
        )
      ) : (
        <SuggestionEditor
          threadRef={threadRef}
          draft={draft}
          saved={saved}
          edit={edit}
          check={check}
          archived={archived}
          actions={actions}
          nameId={`${id}-name`}
          url={place.url}
          onClose={onClose}
        />
      )}
    </li>
  );
}

function SuggestionEditor({
  threadRef,
  draft,
  saved,
  edit,
  check,
  archived,
  actions,
  nameId,
  url,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draft: LinearSuggestionDraft;
  /** What the server has: null once it is gone there, undefined until it says. */
  readonly saved: LinearSuggestionDraft | null | undefined;
  readonly edit: SuggestionEdit | undefined;
  readonly check: EnvironmentQueryView<InitiativeLinearSuggestionCheck>;
  readonly archived: boolean;
  readonly actions: Actions;
  readonly nameId: string;
  readonly url: string;
  readonly onClose: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const healthNoteId = useId();
  const { environmentId } = threadRef;
  const canEdit = useAtomValue(
    serverEnvironment.editInitiativeLinearSuggestion.permissionAtom(environmentId),
  );
  const canPost = useAtomValue(
    serverEnvironment.postInitiativeLinearSuggestion.permissionAtom(environmentId),
  );
  /** The user has seen the warnings and can post in spite of them. */
  const [accepts, setAccepts] = useState(false);
  const [opened, setOpened] = useState(draft);

  const suggestion = { opened, saved };
  const { body, health, isChanged, isKept, isLeftUnsaved } = viewSuggestion(edit, suggestion);
  const action = edit?.action ?? null;
  const isUnsure = draft.status === "unsure" && !isChanged;
  const isBusy = saved === undefined || action !== null || draft.status === "posting";
  const canType =
    canEdit && !archived && !isBusy && (isChanged || draft.status === "open") && saved !== null;
  const healthLabel = gt`Health`;
  const isTooLong = body.length > INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS;
  const answer = check.isSuccess && !check.isPending ? check.data : null;
  const warnings = answer?.target?.warnings ?? [];
  const isBlocked =
    isChanged ||
    !draft.linked ||
    draft.problem === "id-in-use" ||
    answer === null ||
    answer.otherPoster ||
    // The post itself can still be found where its place can't.
    (answer.target === null && !isUnsure);

  const post = async (isDoubleClick: boolean) => {
    if (answer === null) return;
    // An unsure one is looked for first, which needs no such agreement.
    if (warnings.length > 0 && !isUnsure) {
      if (!accepts) return setAccepts(true);
      if (isDoubleClick) return;
    }
    const failure = await actions.post(suggestion, answer, accepts ? warnings : []);
    if (failure === null) return onClose?.();
    if (failure?.reason !== "other-poster" && failure?.reason !== "warning") return;
    setAccepts(failure.reason === "warning");
    check.refresh();
  };
  const dismiss = async () => {
    if ((await actions.dismiss(suggestion)) === null) onClose?.();
  };
  const showCurrent = () => {
    dropSuggestionEdit(suggestionKey(threadRef, draft.id));
    setOpened(draft);
    setAccepts(false);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Textarea
        aria-label={gt`Text to post`}
        aria-describedby={nameId}
        aria-invalid={isTooLong}
        rows={5}
        readOnly={!canType}
        value={body}
        onChange={(event) => actions.change(suggestion, { body: event.target.value })}
        onBlur={() => {
          if (canType && !isChanged) void actions.save(suggestion);
        }}
      />
      {isTooLong ? (
        <p className="text-sm text-destructive" role="alert">
          {gt`The text can be at most ${{
            max: INITIATIVE_LINEAR_SUGGESTION_MAX_CHARS.toLocaleString(locale),
          }} characters.`}
        </p>
      ) : null}
      {draft.kind === "project" ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span aria-hidden className="text-xs text-muted-foreground">
            {healthLabel}
          </span>
          <Select
            value={health ?? "not-set"}
            disabled={!canType}
            onValueChange={(value) => {
              const picked = HEALTHS.find((entry) => entry === value);
              if (picked === undefined) return;
              actions.change(suggestion, { health: picked === "not-set" ? null : picked });
              if (!isChanged) void actions.save(suggestion);
            }}
          >
            <SelectTrigger
              aria-label={healthLabel}
              aria-describedby={health === null ? healthNoteId : undefined}
              size="sm"
              className="w-40"
            >
              <SelectValue>{m(HEALTH_LABELS[health ?? "not-set"])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {HEALTHS.map((entry) => (
                <SelectItem key={entry} value={entry}>
                  {m(HEALTH_LABELS[entry])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {health === null ? (
            <p id={healthNoteId} className="w-full text-xs text-muted-foreground">
              <T>Linear will choose one.</T>
            </p>
          ) : null}
        </div>
      ) : null}
      {isChanged ? (
        <Alert variant="warning" size="compact" controlAlignment="first-line">
          <CircleAlertIcon />
          <AlertDescription>
            <p role="status">
              {isKept ? (
                <T>This suggestion changed. Your text is still here.</T>
              ) : (
                <T>This suggestion changed.</T>
              )}
            </p>
          </AlertDescription>
        </Alert>
      ) : (
        <SuggestionStatus
          threadRef={threadRef}
          draft={draft}
          edit={edit}
          isLeftUnsaved={isLeftUnsaved}
          check={check}
          answer={answer}
          isUnsure={isUnsure}
          archived={archived}
          // Saving can't help until it is shorter.
          onSaveAgain={isTooLong ? undefined : () => void actions.saveAgain(suggestion)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {archived || isChanged ? null : (
          <Button
            size="sm"
            disabled={!canPost || isBusy || isBlocked || isTooLong || body.trim() === ""}
            onClick={(event) => void post(event.detail > 1)}
          >
            {action === "post" ? <Spinner size="sm" /> : null}
            {isUnsure ? (
              <T>Check and try again</T>
            ) : accepts && warnings.length > 0 ? (
              <T>Post anyway</T>
            ) : (
              <T>Post to Linear</T>
            )}
          </Button>
        )}
        {isChanged ? (
          <Button size="sm" variant="outline" onClick={showCurrent}>
            <T>Show current version</T>
          </Button>
        ) : null}
        <CopyTextButton text={body} />
        {archived || isChanged ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={!canEdit || isBusy}
            onClick={() => void dismiss()}
          >
            <T context="verb, reject a suggested text">Dismiss</T>
          </Button>
        )}
        <span className="ml-auto text-xs">
          <OpenInLinear href={url} describedBy={nameId} />
        </span>
      </div>
    </div>
  );
}

/** Who a post would come from, what stands in its way, and how the last try ended. */
function SuggestionStatus({
  threadRef,
  draft,
  edit,
  isLeftUnsaved,
  check,
  answer,
  isUnsure,
  archived,
  onSaveAgain,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draft: LinearSuggestionDraft;
  readonly edit: SuggestionEdit | undefined;
  readonly isLeftUnsaved: boolean;
  readonly check: EnvironmentQueryView<InitiativeLinearSuggestionCheck>;
  /** What the check says, once it does. */
  readonly answer: InitiativeLinearSuggestionCheck | null;
  readonly isUnsure: boolean;
  readonly archived: boolean;
  readonly onSaveAgain: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const { linked, problem, projectName, retryAt } = draft;
  const isAsked = !archived && linked;
  const hasNoAnswer = isAsked && !check.isPending && !check.isSuccess && check.error !== null;
  const obstacle = hasNoAnswer
    ? suggestionProblemOf(check.failure)
    : answer?.target === null
      ? { kind: "not-found" as const, retryAt: null }
      : null;
  const isLooking = isAsked && answer === null && !hasNoAnswer;
  const lastTry =
    // What stands in the way now is said once.
    archived || problem === null || problem === "id-in-use" || problem === obstacle?.kind
      ? null
      : suggestionProblemText({ kind: problem, retryAt }, timestampFormat, m);
  const actionFailure = edit?.action === null ? edit.actionFailure : null;
  const saveFailure = edit?.saveFailure ?? null;
  const saveAgain = isLeftUnsaved ? onSaveAgain : undefined;
  const canTryAgain = hasNoAnswer || saveAgain !== undefined;
  const tryAgain = () => {
    saveAgain?.();
    if (hasNoAnswer) check.refresh();
  };

  const notices: Array<string> = [];
  if (archived) {
    // Nothing can be posted, so nothing stands in its way.
  } else if (isUnsure && problem === "id-in-use") {
    notices.push(suggestionProblemText({ kind: problem, retryAt }, timestampFormat, m));
  } else if (isUnsure && answer?.otherPoster === true) {
    const { name } = answer.poster;
    notices.push(
      gt`The Linear key in use now belongs to ${{ name }}, so T3 Code can't look for the post. Check in Linear, then copy the text or dismiss it.`,
    );
  } else if (isUnsure) {
    notices.push(
      gt`This may already be in Linear. Check and try again looks for it first and sends the same text only if it isn't there.`,
    );
  }
  if (lastTry !== null) {
    notices.push(
      !isUnsure
        ? gt`Nothing was sent. ${{ reason: lastTry }}`
        : problem === "refused"
          ? gt`The last check failed. Linear refused it.`
          : gt`The last check failed. ${{ reason: lastTry }}`,
    );
  }
  // The draft itself tells of a problem with Linear, and of a post that is in doubt.
  if (
    actionFailure !== null &&
    actionFailure.reason !== "unsure" &&
    (actionFailure.reason !== "linear" || problem === null) &&
    !(isUnsure && actionFailure.reason === "other-poster")
  ) {
    notices.push(actionFailure.message);
  }
  if (!linked && !archived) {
    notices.push(
      gt`${{ projectName }} isn't linked to this initiative now. Link it again to post this.`,
    );
  }
  if (obstacle !== null) {
    notices.push(suggestionProblemText(obstacle, timestampFormat, m));
  } else if (hasNoAnswer && check.error !== null) {
    notices.push(check.error);
  }
  for (const warning of answer?.target?.warnings ?? []) {
    notices.push(
      warning === "archived"
        ? gt`This issue is archived in Linear.`
        : gt`This issue is no longer in ${{ projectName }}.`,
    );
  }
  const needsKey = isAsked && (isKeyProblem(obstacle?.kind ?? null) || isKeyProblem(problem));
  return (
    <>
      {isLooking ? (
        <p className="text-xs text-muted-foreground" role="status">
          <T>Checking Linear…</T>
        </p>
      ) : answer === null || (isUnsure && answer.otherPoster) ? null : (
        <p className="text-xs wrap-anywhere text-muted-foreground" role="status">
          {gt`Posts as ${{ name: answer.poster.name }} in ${{ workspace: answer.poster.workspace }}`}
        </p>
      )}
      {notices.length === 0 && !isLeftUnsaved ? null : (
        <Alert variant="warning" size="compact" controlAlignment="first-line">
          <CircleAlertIcon />
          <AlertDescription>
            {notices.map((notice) => (
              <p key={notice} role="status" className="wrap-anywhere">
                {notice}
              </p>
            ))}
            {isLeftUnsaved ? (
              <p role="status" className="wrap-anywhere">
                <T>Your changes aren't saved yet.</T>
                {saveFailure === null ? null : ` ${saveFailure.message}`}
              </p>
            ) : null}
            {canTryAgain || needsKey ? (
              <div className="flex flex-wrap gap-2">
                {needsKey ? <LinearSettingsButton environmentId={environmentId} /> : null}
                {canTryAgain ? (
                  <Button size="xs" variant="outline" onClick={tryAgain}>
                    <T>Try again</T>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

function CopyTextButton({ text }: { readonly text: string }) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy the text`,
          description: thrownErrorMessage(error, m),
        }),
      ),
  });
  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(text)}>
      {/* Always as wide as the longer label, so nothing around the button moves. */}
      <span className="grid justify-items-center *:col-start-1 *:row-start-1">
        <span className={isCopied ? "invisible" : undefined}>
          <T>Copy text</T>
        </span>
        <span className={isCopied ? undefined : "invisible"}>
          <T>Copied</T>
        </span>
      </span>
    </Button>
  );
}

function ClosedSuggestions({
  threadRef,
  closed,
  archived,
  onRestore,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly closed: ReadonlyArray<InitiativeLinearSuggestion>;
  readonly archived: boolean;
  readonly onRestore: Actions["restore"];
}) {
  const gt = useGT();
  const [restoring, setRestoring] = useState(false);
  const canRestore = useAtomValue(
    serverEnvironment.restoreInitiativeLinearSuggestion.permissionAtom(threadRef.environmentId),
  );
  const count = closed.length;
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-h-7 items-center gap-1 rounded-md text-xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        {gt`Posted and dismissed (${{ count }})`}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="divide-y divide-border/60">
          {closed.map((item) => (
            <ClosedSuggestionRow
              key={item.id}
              threadRef={threadRef}
              item={item}
              canRestore={canRestore && !restoring}
              onRestore={
                archived
                  ? undefined
                  : async () => {
                      setRestoring(true);
                      await onRestore(item);
                      setRestoring(false);
                    }
              }
            />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ClosedSuggestionRow({
  threadRef: { environmentId, threadId: initiativeId },
  item,
  canRestore,
  onRestore,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly item: InitiativeLinearSuggestion;
  readonly canRestore: boolean;
  /** Absent in an archived initiative. */
  readonly onRestore: (() => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const nameId = useId();
  const [isOpen, setOpen] = useState(false);
  const { closedAt, id, mayBePosted, postUrl, status, suggestedAt, url } = item;
  const details = useEnvironmentQuery(
    isOpen
      ? serverEnvironment.initiativeLinearSuggestionDetailsLive({
          environmentId,
          input: { initiativeId, id },
        })
      : null,
    m,
  );
  return (
    <li className="flex min-w-0 flex-col gap-2 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {status === "dismissed" ? (
            <button
              type="button"
              aria-expanded={isOpen}
              className="flex min-w-0 cursor-pointer items-center gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => setOpen(!isOpen)}
            >
              <span id={nameId} className="truncate text-sm">
                <PlaceName place={item} />
              </span>
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  isOpen && "rotate-90",
                )}
              />
            </button>
          ) : (
            <span id={nameId} className="truncate text-sm">
              <PlaceName place={item} />
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            {status === "posted" ? (
              <T>
                Posted{" "}
                <Var>
                  <RelativeTime timestamp={closedAt ?? suggestedAt} />
                </Var>
              </T>
            ) : (
              <T>
                Dismissed{" "}
                <Var>
                  <RelativeTime timestamp={closedAt ?? suggestedAt} />
                </Var>
              </T>
            )}
            {mayBePosted ? (
              <>
                {" · "}
                <T>May already be in Linear</T>
              </>
            ) : null}
          </span>
        </div>
        {status === "posted" || mayBePosted ? (
          <span className="shrink-0 text-xs">
            <OpenInLinear href={postUrl ?? url} describedBy={nameId} />
          </span>
        ) : null}
        {status === "dismissed" && onRestore !== undefined ? (
          <Button
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={!canRestore}
            aria-describedby={nameId}
            onClick={() => void onRestore()}
          >
            <T>Restore</T>
          </Button>
        ) : null}
      </div>
      {!isOpen ? null : details.data !== null ? (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <Textarea
            aria-label={gt`Text to post`}
            aria-describedby={nameId}
            rows={5}
            readOnly
            value={details.data.body}
          />
          <CopyTextButton text={details.data.body} />
        </div>
      ) : details.error === null ? (
        <Spinner size="sm" />
      ) : (
        <p className="text-sm text-muted-foreground">{details.error}</p>
      )}
    </li>
  );
}
