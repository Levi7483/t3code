import { useAtomValue } from "@effect/atom-react";
import {
  isPickOpen,
  pickable,
  pullRequestKey,
  pullRequestName,
  withStacked,
} from "@t3tools/client-runtime/initiative-interview";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeRunDecision,
  InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { T, useGT } from "gt-react";
import { useId, useRef } from "react";

import { initiativeTasksAtom } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { useDecisionSave } from "./decisionSaves";
import { createInterviewDrafts } from "./interviewDrafts";
import { PullRequestNames } from "./PullRequestNames";
import type { InterviewActions } from "./useInterviewActions";

interface PickDraft {
  /** The decision's when this was started: it must not replace what was saved elsewhere since. */
  readonly answeredAt: string | null;
  readonly keys: ReadonlyArray<string>;
}

const usePickDrafts = createInterviewDrafts<PickDraft>("picks");

const draftOf = (
  drafts: ReturnType<typeof usePickDrafts.getState>,
  { id, answeredAt }: InitiativeRunDecision,
) => {
  const draft = drafts[id];
  return draft?.answeredAt === answeredAt ? draft.keys : undefined;
};

const canPick = ({ answer, pick }: InitiativeRunDecision) => answer === "change" && pick !== null;

/** Whether the user picked something else for one of these and hasn't saved it. */
export const useHasUnsavedPick = (decisions: ReadonlyArray<InitiativeRunDecision>) =>
  usePickDrafts((drafts) =>
    decisions.some((decision) => canPick(decision) && draftOf(drafts, decision) !== undefined),
  );

/** Asks which pull requests a changed answer holds, where T3 found none that was built on it. */
export function HoldPicker({
  threadRef,
  decision: listed,
  pullRequests,
  actions,
  onSave,
  onCancel,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decision: InitiativeRunDecision;
  readonly pullRequests: ReadonlyArray<InitiativeRunPullRequest>;
  readonly actions: InterviewActions;
  /**
   * What it returns is called once it is saved, unless the user works somewhere else by then. The
   * form is gone after this, and the focus with it.
   */
  readonly onSave: () => () => void;
  readonly onCancel: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  // Keeps the tasks up to date, whose titles say more than a number.
  useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  const tasks = useAtomValue(initiativeTasksAtom(threadKey(threadRef))) ?? [];
  const gt = useGT();
  const headingId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const { isSaving, error, decision } = useDecisionSave(actions.runId, listed, "pick");
  const draft = usePickDrafts((drafts) => draftOf(drafts, decision));
  const { id, pick, answerText, answeredAt } = decision;
  if (!canPick(decision) || pick === null || answerText === null) return null;

  const setDraft = (next: ReadonlySet<string> | undefined) =>
    usePickDrafts.setState({ [id]: next && { answeredAt, keys: [...next] } });
  const saved = new Set(pick.hold.map(pullRequestKey));
  const isOpen = isPickOpen(decision);
  if (!isOpen && draft === undefined) {
    return (
      <div>
        <Button size="xs" variant="outline" disabled={isSaving} onClick={() => setDraft(saved)}>
          <T>Change which ones to hold</T>
        </Button>
      </div>
    );
  }

  const offered = pickable(decision, pullRequests);
  // One that was merged or closed since is no longer offered, and takes only its own tick along.
  const ticked =
    draft === undefined
      ? saved
      : new Set(offered.map(pullRequestKey).filter((key) => draft.includes(key)));
  const held = withStacked(ticked, pullRequests);
  const isHeld = (pr: InitiativeRunPullRequest) => held.has(pullRequestKey(pr));
  const holdsAny = offered.some(isHeld);
  const save = async () => {
    const onSaved = onSave();
    // The form can be gone before the reply.
    const card = rootRef.current?.closest("article");
    const keysOf = (prs: ReadonlyArray<InitiativeRunPullRequest>) =>
      prs.map(({ host, repository, number }) => ({ host, repository, number }));
    const sentDraft = usePickDrafts.getState()[id];
    const failure = await actions.answer(decision, "change", answerText, {
      hold: keysOf(offered.filter(isHeld)),
      letGo: keysOf(offered.filter((pr) => !isHeld(pr))),
    });
    if (failure !== null) return;
    const focused = document.activeElement;
    if (usePickDrafts.getState()[id] === sentDraft) setDraft(undefined);
    if (
      focused === document.body ||
      rootRef.current?.contains(focused) === true ||
      // Safari focuses the card, not the button that is clicked in it.
      focused === card
    ) {
      onSaved();
    }
  };
  return (
    <div
      ref={rootRef}
      role="group"
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-md bg-muted/50 p-3"
    >
      <div className="flex flex-col gap-1">
        <p id={headingId} className="font-medium">
          <T>Which pull requests should this change hold?</T>
        </p>
        <p className="text-muted-foreground">
          <T>
            Pick those that rest on it. They stay drafts until the rework is done, with everything
            stacked on them.
          </T>
        </p>
      </div>
      <ul className="flex flex-col gap-2">
        {offered.map((pr) => {
          const key = pullRequestKey(pr);
          const name = pullRequestName(pr, pullRequests);
          const title = tasks.find((task) => task.id === pr.taskId)?.title;
          const isStacked = held.has(key) && !ticked.has(key);
          return (
            <li key={key} className="flex items-start gap-2">
              <Checkbox
                className="mt-0.5"
                aria-label={
                  title === undefined ? gt`Hold ${{ name }}` : gt`Hold ${{ name }}: ${{ title }}`
                }
                checked={held.has(key)}
                disabled={isSaving || isStacked}
                onCheckedChange={(checked) => {
                  const next = new Set(ticked);
                  if (checked) next.add(key);
                  else next.delete(key);
                  setDraft(next);
                }}
              />
              <div className="flex min-w-0 flex-wrap gap-x-2">
                <PullRequestNames shown={[pr]} all={pullRequests} />
                {title === undefined ? null : (
                  <span className="min-w-0 wrap-anywhere" dir={textDirection(title)}>
                    {title}
                  </span>
                )}
                {isStacked ? (
                  <span className="text-muted-foreground">
                    <T>Goes with one you hold</T>
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {isOpen ? null : (
          <Button
            size="sm"
            variant="ghost"
            disabled={isSaving}
            onClick={() => {
              setDraft(undefined);
              onCancel();
            }}
          >
            <T>Cancel</T>
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={isSaving || holdsAny}
          onClick={() => void save()}
        >
          <T>Hold none of them</T>
        </Button>
        <Button size="sm" disabled={isSaving || !holdsAny} onClick={() => void save()}>
          <T>Hold the selected ones</T>
        </Button>
      </div>
    </div>
  );
}
