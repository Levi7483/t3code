import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";

import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import type { StoredRunPullRequest } from "./InitiativeRunStore.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";

type SeenPullRequest = PullRequestSummary | PullRequestDetail;

/** Whether the host will merge it without another request. */
export const mergesItself = ({
  state,
  autoMergeEnabled,
  mergeQueue,
}: Pick<SeenPullRequest, "state" | "autoMergeEnabled" | "mergeQueue">) =>
  state === "open" && (autoMergeEnabled === true || mergeQueue !== undefined);

interface PullRequestReference {
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/** Turns off auto-merge that is still on when a run gets a pull request, or tells the user. Answers whether it is off. */
export const turnOffAutoMerge = Effect.fn("turnOffAutoMerge")(
  function* (row: StoredRunPullRequest, ref: PullRequestReference) {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const policy = yield* RunPullRequestPolicy.RunPullRequestPolicy;
    return yield* pullRequests
      .runAction({ ...ref, action: "disable-auto-merge" }, { kind: "server" })
      .pipe(
        Effect.as(true),
        Effect.tapError((error) =>
          Effect.logWarning("could not turn off auto-merge of an autonomous run's pull request", {
            error,
          }),
        ),
        Effect.catch(() => Effect.as(policy.recordUndo(row, "disable-auto-merge", false), false)),
      );
  },
  Effect.catchCause((cause) => Effect.as(Effect.logWarning(cause), false)),
);
