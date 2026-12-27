import { RegistryContext } from "@effect/atom-react";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeHeldPullRequestResult } from "@t3tools/contracts/initiativeRun";
import type { PullRequestAction, PullRequestRef } from "@t3tools/contracts/pullRequest";
import { msg, part, plural, select, T, useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { environmentPresentations } from "~/state/presentation";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { type ChangeRequestTermKind, changeRequestTermKind } from "./changeRequestTerm";
import { readableFailure } from "./pullRequestDetail.logic";

const SHOWN_QUESTIONS = 5;

type HeldAction = "ready" | "merge" | "enable-auto-merge";
type HeldPullRequest = NonNullable<InitiativeHeldPullRequestResult>;

interface Question {
  readonly held: HeldPullRequest;
  readonly action: HeldAction;
  readonly number: number;
  readonly answer: (isConfirmed: boolean) => void;
}

const isHeldAction = (action: PullRequestAction): action is HeldAction =>
  action === "ready" || action === "merge" || action === "enable-auto-merge";

/**
 * Asks the user before an action touches what an autonomous run holds for its interview. `ask`
 * answers what to add to the action, or null to send nothing. Render `question` for its dialog.
 */
export function useHeldPullRequestQuestion({
  environmentId,
  terminology,
}: {
  environmentId: EnvironmentId;
  terminology: ChangeRequestTerminology;
}) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const readHeld = useAtomQueryRunner(pullRequestEnvironment.heldPullRequest, {
    reportFailure: false,
    refresh: true,
  });
  const [asked, setAsked] = useState<Question | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const term = changeRequestTermKind(terminology);

  const ask = async (
    reference: PullRequestRef,
    action: PullRequestAction,
    stackNumbers?: ReadonlyArray<number>,
  ): Promise<{ readonly confirmHeld?: true } | null> => {
    const { capabilities } =
      registry.get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment ??
      {};
    if (!isHeldAction(action) || capabilities?.initiativeRuns !== true) return {};
    const result = await readHeld({
      environmentId,
      input: { ...reference, action, ...(stackNumbers === undefined ? {} : { stackNumbers }) },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(unchecked(term)),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The server didn't answer. Nothing was changed. Try again.")),
        ),
      });
      return null;
    }
    const held = result.value;
    if (held === null) return {};
    const isConfirmed = await new Promise<boolean>((resolve) => {
      setAsked({ held, action, number: reference.number, answer: resolve });
      setIsOpen(true);
    });
    return isConfirmed ? { confirmHeld: true } : null;
  };

  const answer = (isConfirmed: boolean) => {
    setIsOpen(false);
    asked?.answer(isConfirmed);
  };
  const question =
    asked === null ? null : (
      <AlertDialog
        open={isOpen}
        onOpenChange={(open) => {
          if (!open) answer(false);
        }}
      >
        <HeldPullRequestPopup {...asked} term={term} onConfirm={() => answer(true)} />
      </AlertDialog>
    );
  return { ask, question };
}

const unchecked = (term: ChangeRequestTermKind) =>
  msg`T3 couldn't check this ${select(
    { term },
    { mr: "merge request", cr: "change request", other: "pull request" },
  )}`;

const namesOf = (held: HeldPullRequest["lands"]) =>
  held.map(({ number }) => `#${number}`).join(", ");

function HeldPullRequestPopup({
  held,
  action,
  number,
  term,
  onConfirm,
}: Omit<Question, "answer"> & {
  readonly term: ChangeRequestTermKind;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { initiatives, into } = held;
  const others = held.lands.filter((landed) => landed.number !== number);
  return (
    <AlertDialogPopup>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {initiatives.length === 0
            ? m(unchecked(term))
            : gt`This ${select(
                { term },
                { mr: "merge request", cr: "change request", other: "pull request" },
              )} waits for an interview`}
        </AlertDialogTitle>
        <AlertDialogDescription render={<div />} className="space-y-3">
          {initiatives.map(({ initiativeId, name, unanswered }) => (
            <div key={initiativeId}>
              {unanswered.length === 0 ? (
                <p>{gt`Every decision of “${{ name }}” so far is answered, but its interview isn't finished.`}</p>
              ) : (
                <>
                  <p>
                    {gt`${plural(
                      { count: unanswered.length },
                      {
                        one: part`“${{ name }}” still has ${{ count: unanswered.length }} decision for you:`,
                        other: part`“${{ name }}” still has ${{ count: unanswered.length }} decisions for you:`,
                      },
                    )}`}
                  </p>
                  <ul className="list-disc ps-5 text-start">
                    {unanswered.slice(0, SHOWN_QUESTIONS).map((text, index) => (
                      // oxlint-disable-next-line react/no-array-index-key -- two decisions can have the same text, and the list never changes
                      <li key={`${index}:${text}`}>{text}</li>
                    ))}
                  </ul>
                  {unanswered.length > SHOWN_QUESTIONS ? (
                    <p>{gt`and ${{ count: unanswered.length - SHOWN_QUESTIONS }} more`}</p>
                  ) : null}
                </>
              )}
            </div>
          ))}
          {others.length > 0 ? (
            <p>{gt`This also merges ${{ numbers: namesOf(others) }}.`}</p>
          ) : null}
          {into.length > 0 ? (
            <p>{gt`This merges into the branch of ${{ numbers: namesOf(into) }}.`}</p>
          ) : null}
          {held.unchecked ? (
            <p>
              {initiatives.length === 0 ? (
                <T>It may belong to an autonomous run that still waits for your interview.</T>
              ) : (
                <T>T3 couldn't check everything, so there may be more.</T>
              )}
            </p>
          ) : null}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button onClick={onConfirm}>
          {action === "merge" ? (
            <T>Merge anyway</T>
          ) : action === "ready" ? (
            <T>Mark ready anyway</T>
          ) : (
            <T>Enable auto-merge anyway</T>
          )}
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}
