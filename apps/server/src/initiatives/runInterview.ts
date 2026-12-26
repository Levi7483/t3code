// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeRunDecisionId, type InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";

type DecisionSource =
  | { readonly requestId: string; readonly questionId: string }
  | { readonly threadId: ThreadId | null; readonly clientRequestId: string }
  | { readonly threadId: ThreadId | null; readonly question: string }
  /** T3's own, such as one problem per pull request and kind. */
  | { readonly key: string };

/** The same for the same source, so saving a decision again adds nothing. */
export const decisionId = (runId: InitiativeRunId, from: DecisionSource) => {
  const source =
    "requestId" in from
      ? ["request", from.requestId, from.questionId]
      : "clientRequestId" in from
        ? ["client", from.threadId, from.clientRequestId]
        : "question" in from
          ? ["question", from.threadId, from.question.trim().toLowerCase().replace(/\s+/g, " ")]
          : ["key", from.key];
  return InitiativeRunDecisionId.make(
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([runId, ...source]))
      .digest("hex")
      .slice(0, 32),
  );
};

interface TouchablePullRequest {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly threadId: ThreadId | null;
  readonly taskIds: ReadonlyArray<InitiativeTaskId>;
  readonly belowNumber: number | null;
}

/** The pull requests that changing a decision could change: its own, and all stacked on those. */
export const pullRequestsTouched = <PullRequest extends TouchablePullRequest>(
  {
    workerThreadId,
    taskIds,
  }: {
    readonly workerThreadId: ThreadId | null;
    readonly taskIds: ReadonlyArray<InitiativeTaskId> | null;
  },
  prs: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  if (workerThreadId === null && taskIds === null) return prs;
  const touched = new Set(
    prs.filter(
      (pr) =>
        (workerThreadId !== null && pr.threadId === workerThreadId) ||
        pr.taskIds.some((id) => taskIds?.includes(id)),
    ),
  );
  // A set also visits what is added while it is read, so this climbs the whole stack.
  for (const below of touched) {
    for (const pr of prs) {
      if (
        pr.belowNumber === below.number &&
        pr.host === below.host &&
        pr.repository === below.repository
      ) {
        touched.add(pr);
      }
    }
  }
  return prs.filter((pr) => touched.has(pr));
};
