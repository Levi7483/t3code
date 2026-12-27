import { pullRequestKey, pullRequestStanding } from "@t3tools/client-runtime/initiative-interview";
import type {
  InitiativeInterview,
  InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../../ui/button";
import { PullRequestNames } from "./PullRequestNames";
import type { InterviewActions } from "./useInterviewActions";

const STANDINGS: Record<ReturnType<typeof pullRequestStanding>, string> = {
  held: msg("Draft, waits for the interview"),
  "held-ready": msg("Not a draft, still waits for the interview"),
  merging: msg("You merged it, or auto-merge is on"),
  readying: msg("Being marked ready"),
  ready: msg("Ready"),
  "not-readied": msg("Couldn't be marked ready"),
  merged: msg("Merged"),
  "merged-into": msg("Merged"),
  closed: msg("Closed"),
};

/** Every pull request of the run, and where it stands. */
export function RunPullRequests({
  interview: { pullRequests },
  actions,
}: {
  readonly interview: InitiativeInterview;
  readonly actions: InterviewActions;
}) {
  return (
    <ul className="divide-y divide-border/60 rounded-lg border border-border text-sm">
      {pullRequests
        .filter(({ state }) => state !== "before")
        .map((pr) => (
          <RunPullRequest key={pullRequestKey(pr)} pr={pr} all={pullRequests} actions={actions} />
        ))}
    </ul>
  );
}

function RunPullRequest({
  pr,
  all,
  actions,
}: {
  readonly pr: InitiativeRunPullRequest;
  readonly all: ReadonlyArray<InitiativeRunPullRequest>;
  readonly actions: InterviewActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const [isBusy, setIsBusy] = useState(false);
  const [failed, setFailed] = useState<{
    readonly pr: InitiativeRunPullRequest;
    readonly error: string;
  } | null>(null);
  const standing = pullRequestStanding(pr);
  const retry = async () => {
    setIsBusy(true);
    const error = await actions.retryReady(pr);
    setFailed(error === null ? null : { pr, error });
    setIsBusy(false);
  };
  // What T3 has saved since, such as that new commits came, is newer than what a click ran into.
  const isCurrent = failed?.pr.headSha === pr.headSha && failed.pr.readyError === pr.readyError;
  const problem = standing === "not-readied" ? (isCurrent ? failed.error : pr.readyError) : null;
  return (
    <li className="flex flex-col gap-1 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <PullRequestNames shown={[pr]} all={all} />
        <span className="text-muted-foreground">
          {pr.seenState === null ? <T>Not read from the host yet</T> : m(STANDINGS[standing])}
        </span>
        {standing === "not-readied" ? (
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Mark #${{ number: pr.number }} ready again`}
            disabled={isBusy || !actions.canFinish}
            onClick={() => void retry()}
          >
            <T>Try again</T>
          </Button>
        ) : null}
      </div>
      {problem === null ? null : (
        <p className="text-destructive wrap-anywhere" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}
