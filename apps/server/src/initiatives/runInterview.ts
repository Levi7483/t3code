// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeRunDecisionId,
  type InitiativeRunDecisionKind,
  type InitiativeRunId,
  type InitiativeRunPullRequestState,
} from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";

type DecisionSource =
  | { readonly requestId: string; readonly questionId: string }
  | {
      readonly threadId: ThreadId | null;
      readonly question: string;
      readonly taskIds?: ReadonlyArray<InitiativeTaskId> | null | undefined;
      /** Counts up while another row holds the id. */
      readonly copy?: number | undefined;
    }
  /** T3's own, such as one problem per pull request and kind. */
  | { readonly key: string };

const normalizedQuestion = (question: string) => question.trim().toLowerCase().replace(/\s+/g, " ");

/** The same for the same source, so saving a decision again adds nothing. */
export const decisionId = (runId: InitiativeRunId, from: DecisionSource) => {
  const source =
    "requestId" in from
      ? ["request", from.requestId, from.questionId]
      : "question" in from
        ? [
            "question",
            from.threadId,
            normalizedQuestion(from.question),
            from.taskIds?.toSorted() ?? null,
            from.copy ?? 0,
          ]
        : ["key", from.key];
  return InitiativeRunDecisionId.make(
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([runId, ...source]))
      .digest("hex")
      .slice(0, 32),
  );
};

type NamedTasks = ReadonlyArray<InitiativeTaskId> | null;

/** Whether both name the same tasks. None named isn't the same as named as none. */
export const sameTasks = (left: NamedTasks, right: NamedTasks) =>
  left === null || right === null
    ? left === right
    : new Set(left).symmetricDifference(new Set(right)).size === 0;

/** Of a thread's own decisions, those that a question can mean. More than one is ambiguous. */
export const decisionsMeant = <
  Decision extends { readonly question: string; readonly taskIds: NamedTasks },
>(
  decisions: ReadonlyArray<Decision>,
  question: string,
  taskIds: NamedTasks | undefined,
) =>
  decisions.filter(
    (decision) =>
      normalizedQuestion(decision.question) === normalizedQuestion(question) &&
      (taskIds === undefined || sameTasks(decision.taskIds, taskIds)),
  );

const DECISION_FIELDS = ["question", "choice", "reason", "confidence", "undoable"] as const;

/** What an agent still has to pass before the item can be saved as this kind. */
export const missingFields = (
  kind: InitiativeRunDecisionKind,
  item: { readonly [Field in (typeof DECISION_FIELDS)[number]]?: unknown },
) =>
  (kind === "decision" ? DECISION_FIELDS : (["question"] as const)).filter(
    (field) => item[field] === undefined || item[field] === null,
  );

interface PullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

interface TouchablePullRequest extends PullRequestKey {
  readonly threadId: ThreadId | null;
  readonly workerIds: ReadonlyArray<ThreadId>;
  readonly taskIds: ReadonlyArray<InitiativeTaskId>;
  /** Every one it ever stood on. */
  readonly belowNumbers: ReadonlyArray<number>;
  readonly state: InitiativeRunPullRequestState;
}

/**
 * The pull requests that changing a decision could change: its own, and all stacked on those. An
 * unclear link counts, since holding too many pull requests is better than too few.
 */
export const pullRequestsTouched = <PullRequest extends TouchablePullRequest>(
  {
    workerThreadId: worker,
    taskIds,
    prKey,
  }: {
    readonly workerThreadId: ThreadId | null;
    readonly taskIds: NamedTasks;
    readonly prKey?: PullRequestKey | null | undefined;
  },
  prs: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  const isOfWorker = (pr: PullRequest) =>
    worker !== null && (pr.threadId === worker || pr.workerIds.includes(worker));
  // Joined first by the coordinator or the reviewer, whatever came later: anyone's work can be in it.
  const isUnclear = (pr: PullRequest) =>
    pr.state !== "before" && (pr.threadId === null || !pr.workerIds.includes(pr.threadId));
  let own: ReadonlyArray<PullRequest>;
  if (prKey != null && taskIds?.length !== 0) {
    const named = prs.filter(
      (pr) =>
        pr.host === prKey.host && pr.repository === prKey.repository && pr.number === prKey.number,
    );
    own = named.length > 0 ? named : prs;
  } else if (taskIds !== null && taskIds.length > 0) {
    own = prs.filter(
      (pr) => isOfWorker(pr) || isUnclear(pr) || pr.taskIds.some((id) => taskIds.includes(id)),
    );
  } else if (worker !== null) {
    own = prs.some(isOfWorker) ? prs.filter((pr) => isOfWorker(pr) || isUnclear(pr)) : prs;
  } else {
    own = taskIds === null ? prs : [];
  }
  const touched = new Set(own);
  // A set also visits what is added while it is read, so this climbs the whole stack.
  for (const below of touched) {
    for (const pr of prs) {
      if (
        pr.belowNumbers.includes(below.number) &&
        pr.host === below.host &&
        pr.repository === below.repository
      ) {
        touched.add(pr);
      }
    }
  }
  return prs.filter((pr) => touched.has(pr));
};
