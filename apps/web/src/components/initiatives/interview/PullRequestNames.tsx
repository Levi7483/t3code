import { pullRequestKey, pullRequestName } from "@t3tools/client-runtime/initiative-interview";
import type { InitiativeRunPullRequest } from "@t3tools/contracts/initiativeRun";
import { useGT } from "gt-react";

/** Links to pull requests of a run. One that was merged into another names both. */
export function PullRequestNames({
  shown,
  all,
}: {
  readonly shown: ReadonlyArray<InitiativeRunPullRequest>;
  /** Every one of the run. */
  readonly all: ReadonlyArray<InitiativeRunPullRequest>;
}) {
  const gt = useGT();
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1">
      {shown.map((pr) => {
        const name = pullRequestName(pr, all);
        const into =
          pr.mergedIntoNumber === null
            ? null
            : pullRequestName({ ...pr, number: pr.mergedIntoNumber }, all);
        return (
          <li key={pullRequestKey(pr)}>
            <a
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              className="font-medium underline-offset-4 hover:underline"
            >
              {into === null ? name : gt`${{ name }} (merged into ${{ into }})`}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
