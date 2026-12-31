import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeRunStatus } from "@t3tools/contracts/initiativeRun";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { EyeIcon, MoreHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useInitiativeRunStatus } from "~/state/initiativeRuns";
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
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ComposerBanner } from "../chat/ComposerBanner";
import { composerDismissals, useComposerDismissals } from "../chat/composerDismissals";
import { LandedClickGuard } from "../chat/LandedClickGuard";
import { BOARD_CARD_CLASS } from "./BoardColumn";
import { useInterviewActions } from "./interview/useInterviewActions";

type Run = NonNullable<InitiativeRunStatus["run"]>;

/** What the last run of an initiative needs from the user. Nothing when it needs nothing. */
export function RunCard({
  threadRef,
  className,
  aboveComposer = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
  readonly aboveComposer?: boolean;
}) {
  const status = useInitiativeRunStatus(threadRef);
  const saved = useComposerDismissals();
  if (status === null || status.run === null) return null;
  const { run, notReadied } = status;
  const isShown =
    run.state === "ended" || run.state === "rework" || run.state === "closed" || notReadied > 0;
  const card = {
    key: JSON.stringify(["run", threadRef.environmentId, threadRef.threadId]),
    version: JSON.stringify([
      run.id,
      run.revision,
      run.state,
      status.interviewReady,
      status.unanswered,
      status.heldPullRequests,
      notReadied,
    ]),
  };
  if (aboveComposer && saved.get(card.key) === card.version) return null;
  return isShown ? (
    <ShownCard
      threadRef={threadRef}
      run={run}
      status={status}
      className={className}
      onDismiss={aboveComposer ? () => composerDismissals.set([card], true) : undefined}
    />
  ) : null;
}

function ShownCard({
  threadRef,
  run,
  status,
  onDismiss,
  className,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly run: Run;
  readonly status: InitiativeRunStatus;
  readonly onDismiss: (() => void) | undefined;
  readonly className: string | undefined;
}) {
  const gt = useGT();
  const actions = useInterviewActions(threadRef, run.id);
  const [isBusy, setIsBusy] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { heldPullRequests, unanswered, notReadied, interviewReady: isReady } = status;
  const isOpen = run.state === "ended" || run.state === "rework";
  const change = async (request: Promise<string | null>) => {
    setIsBusy(true);
    setError(await request);
    setIsBusy(false);
  };
  return (
    <section
      aria-label={gt`Autonomous run`}
      className={cn(
        "flex flex-col gap-1 rounded-lg border border-border bg-background px-3 py-2 text-xs",
        className,
      )}
    >
      <div className={cn("flex flex-wrap items-center gap-2", onDismiss && "justify-end")}>
        <p className={cn("min-w-0 flex-1 font-medium", onDismiss ? "basis-24" : "basis-40")}>
          {isReady ? (
            <T>Interview ready</T>
          ) : run.state === "closed" ? (
            <T>Interview closed</T>
          ) : run.state === "rework" ? (
            <T>Your changed answers wait for rework</T>
          ) : (
            <T>Interview finished</T>
          )}
        </p>
        {run.state === "closed" ? (
          <>
            <Button size="xs" variant="link" render={interviewLink(threadRef)}>
              <EyeIcon />
              <T>View decisions</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={isBusy || !actions.canAnswer}
              onClick={() => void change(actions.reopen())}
            >
              <T>Reopen to answer</T>
            </Button>
          </>
        ) : (
          <Button
            size="xs"
            variant={isReady ? "default" : "outline"}
            render={interviewLink(threadRef)}
          >
            <T>Open interview</T>
          </Button>
        )}
        {isOpen ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Interview actions`} />
              }
            >
              <MoreHorizontalIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={isBusy || !actions.canAnswer} onClick={() => setIsClosing(true)}>
                <T>Close without interview</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
        {onDismiss ? (
          <ComposerBanner.Dismiss
            type="button"
            aria-label={gt`Dismiss`}
            disabled={isBusy}
            onClick={onDismiss}
          />
        ) : null}
      </div>
      {isReady ? <Unanswered count={unanswered} /> : null}
      {heldPullRequests > 0 ? (
        <p className="text-muted-foreground">
          {gt`${plural(
            { count: heldPullRequests },
            {
              one: part`${{ count: heldPullRequests }} pull request stays a draft until you finish the interview.`,
              other: part`${{ count: heldPullRequests }} pull requests stay drafts until you finish the interview.`,
            },
          )}`}
        </p>
      ) : null}
      {notReadied > 0 ? (
        <p className="text-warning-foreground">
          {gt`${plural(
            { count: notReadied },
            {
              one: part`${{ count: notReadied }} pull request couldn't be marked ready.`,
              other: part`${{ count: notReadied }} pull requests couldn't be marked ready.`,
            },
          )}`}
        </p>
      ) : null}
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      <AlertDialog open={isClosing} onOpenChange={setIsClosing}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Close without the interview?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The run's pull requests stay as they are. You can reopen the interview later.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              onClick={() => {
                setIsClosing(false);
                void change(actions.close());
              }}
            >
              <T>Close interview</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

const interviewLink = ({ environmentId, threadId }: ScopedThreadRef) => (
  <Link
    to="/initiatives/$environmentId/$initiativeId/interview"
    params={{ environmentId, initiativeId: threadId }}
  />
);

function Unanswered({ count }: { readonly count: number }) {
  const gt = useGT();
  return count === 0 ? null : (
    <p className="text-muted-foreground">
      {gt`${plural(
        { count },
        {
          one: part`${{ count }} decision needs your answer.`,
          other: part`${{ count }} decisions need your answer.`,
        },
      )}`}
    </p>
  );
}

/** Stands for the interview among what waits for the user. `RunCard` has the rest. */
export function InterviewCard({
  threadRef,
  guarded,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Something in the column moved a moment ago. */
  readonly guarded: boolean;
}) {
  const status = useInitiativeRunStatus(threadRef);
  return (
    <li data-board-card data-plan-part="interview">
      <LandedClickGuard
        guarded={guarded}
        className={cn(BOARD_CARD_CLASS, "flex flex-col items-start gap-1 text-xs")}
      >
        <p className="py-0.5 text-sm font-medium">
          <T>Interview ready</T>
        </p>
        <Unanswered count={status?.unanswered ?? 0} />
        <Button size="xs" variant="outline" render={interviewLink(threadRef)}>
          <T>Open interview</T>
        </Button>
      </LandedClickGuard>
    </li>
  );
}
