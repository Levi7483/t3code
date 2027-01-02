import type { InitiativeWorkerActivity } from "@t3tools/client-runtime/initiative-worker-stage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";

import { WorkingDuration } from "../sidebar/SidebarThreadRow";

type Stage = NonNullable<InitiativeWorkerActivity["stage"]>;

const STAGE_LABELS = {
  planning: msg({ context: "what an agent is doing now" })`Planning`,
  implementation: msg({ context: "what an agent is doing now" })`Implementing`,
  review: msg({ context: "what an agent is doing now" })`Reviewing`,
  fixing: msg({ context: "what an agent is doing now" })`Fixing issues`,
  testing: msg({ context: "what an agent is doing now" })`Testing`,
  research: msg({ context: "what an agent is doing now" })`Researching`,
} satisfies Record<Stage["phase"], unknown>;

/** What a working thread does, for how long, and what it waits for, as far as that is known. */
export function WorkerStage({
  environmentId,
  activity: { stage, waitsFor },
}: {
  readonly environmentId: EnvironmentId;
  readonly activity: InitiativeWorkerActivity;
}) {
  const m = useMessages();
  const gt = useGT();
  // Without a stage, the row's status already says that tests are queued.
  const wait = stage === null && waitsFor?.kind === "tests" ? null : waitsFor;
  if (stage === null && wait === null) return null;
  return (
    <span className="flex w-full min-w-0 flex-wrap gap-x-2 text-xs text-secondary-label">
      {stage === null ? null : (
        <span className="text-foreground">
          {m(STAGE_LABELS[stage.phase])}{" "}
          {stage.reviewers === 0 ? null : stage.reviewers === 1 ? (
            <T context="follows 'Reviewing'; how long that reviewer has run comes next">
              · current reviewer
            </T>
          ) : (
            <T context="follows 'Reviewing'; how long that reviewer has run comes next">
              · longest-running reviewer
            </T>
          )}{" "}
          <WorkingDuration environmentId={environmentId} startedAt={stage.startedAt} />
        </span>
      )}
      {wait === null ? null : (
        <span>
          {wait.kind === "tests" ? (
            gt`Waiting for tests to start, ${{ ahead: wait.ahead }} ahead.`
          ) : wait.kind === "reviewers" ? (
            gt`${plural(
              { count: wait.count },
              {
                one: part`Waiting for the reviewer to finish.`,
                other: part`Waiting for ${{ count: wait.count }} reviewers to finish.`,
              },
            )}`
          ) : wait.kind === "helpers" ? (
            gt`${plural(
              { count: wait.count },
              {
                one: part`Waiting for a helper to finish.`,
                other: part`Waiting for ${{ count: wait.count }} helpers to finish.`,
              },
            )}`
          ) : wait.kind === "thread" ? (
            <T>Waiting for another thread.</T>
          ) : (
            <T>Waiting for background work to finish.</T>
          )}
        </span>
      )}
    </span>
  );
}
