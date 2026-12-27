import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";

import {
  isSamePullRequest,
  type RunPullRequestPolicy,
  type SavedPullRequest,
} from "../../../initiatives/RunPullRequestPolicy.ts";
import type { PullRequestError } from "../../../pullRequest/PullRequestService.ts";
import { PullRequestForgeError } from "./tools.ts";

const refuse = (detail: string) => new PullRequestForgeError({ detail });

/**
 * The branch that a new pull request of this thread goes into. In an autonomous run, that is where
 * the work it was started from is now. Refuses one for a task that updates a pull request.
 */
export const baseOfStartedWork = Effect.fn("baseOfStartedWork")(function* ({
  threadId,
  base,
  startedFrom,
  read,
}: {
  readonly threadId: ThreadId;
  /** What the agent asked for. */
  readonly base: string | undefined;
  readonly startedFrom: RunPullRequestPolicy["Service"]["startedFrom"];
  /** What the host says now. */
  readonly read: (
    pullRequest: SavedPullRequest,
  ) => Effect.Effect<PullRequestSummary, PullRequestError>;
}) {
  const started = yield* startedFrom(threadId).pipe(
    Effect.mapError(() =>
      refuse(
        "T3 couldn't check which branch this work was started from, so the PR wasn't created. Try again.",
      ),
    ),
  );
  if (started === null) return base;
  const { updates, buildsOn, pullRequests } = started;
  const readNow = ({ host, repository, number }: SavedPullRequest) =>
    read({ host, repository, number }).pipe(Effect.orElseSucceed(() => null));

  if (updates !== null) {
    const { number } = updates;
    const branch =
      pullRequests.find((row) => isSamePullRequest(row, updates))?.headBranch ??
      (yield* readNow(updates))?.headBranch;
    return yield* refuse(
      branch === undefined
        ? `This task updates pull request #${number}, and T3 couldn't read its branch, so nothing was opened. Try again.`
        : `This task updates pull request #${number}. Commit here and push with \`git push origin HEAD:${branch}\`. Don't open another one.`,
    );
  }
  if (buildsOn === null) return base;

  const own = pullRequests.findLast((row) => row.threadId === threadId && row.headBranch === base);
  if (own !== undefined && (yield* readNow(own))?.state === "open") return base;

  const visited = new Set<number>();
  let below: SavedPullRequest = buildsOn;
  for (;;) {
    const { number } = below;
    visited.add(number);
    const now = yield* readNow(below);
    if (now === null) {
      return yield* refuse(
        `T3 couldn't read pull request #${number}, which this work builds on, so nothing was opened. Try again.`,
      );
    }
    if (now.state === "open") return now.headBranch;
    if (now.state === "closed") {
      return yield* refuse(
        `Pull request #${number}, which this work builds on, was closed without merging, so there is no branch to open this one against. Tell the coordinator.`,
      );
    }
    // Merged into the branch of another one, which may have been merged itself.
    const { host, repository } = below;
    const next = pullRequests.findLast(
      (row) =>
        row.headBranch === now.baseBranch &&
        isSamePullRequest(row, { host, repository, number: row.number }) &&
        !visited.has(row.number),
    );
    if (next === undefined) return now.baseBranch;
    below = next;
  }
});
