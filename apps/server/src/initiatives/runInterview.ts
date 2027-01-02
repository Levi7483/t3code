// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS,
  INITIATIVE_RUN_OPTION_DETAILS,
  INITIATIVE_RUN_QUESTION_MAX_CHARS,
  type InitiativeRunAnswer,
  type InitiativeRunConfidence,
  InitiativeRunDecisionId,
  type InitiativeRunDecisionKind,
  type InitiativeRunDecisionSource,
  type InitiativeRunId,
  type InitiativeRunOption,
  type InitiativeRunPullRequestState,
  type InitiativeRunReviewState,
  type InitiativeRunReworkState,
  type InitiativeRunState,
  isAnswerable,
  isAnswerRequired,
  isOneWayDoor,
  isPermission,
  isSameOption,
  findOption,
  optionName,
  recommendedOptions,
} from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import { graphemePrefix } from "@t3tools/shared/graphemes";

import type { StoredDecision, StoredPick } from "./InitiativeRunStore.ts";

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

const hashOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

const byText = (left: unknown, right: unknown) => {
  const [one, other] = [JSON.stringify(left), JSON.stringify(right)];
  return one < other ? -1 : one > other ? 1 : 0;
};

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
  return InitiativeRunDecisionId.make(hashOf([runId, ...source]));
};

/** As long as a found one can be. */
const MAX_CONTEXT_LENGTH = 400;

const cutTo = (text: string, limit: number) =>
  text.length <= limit ? text : `${graphemePrefix(text, limit - 1)}…`;

/** What the user sees of a caught question in the interview, which has no other place for its context. */
export const questionToSave = ({
  question,
  context,
}: {
  readonly question: string;
  readonly context?: string | undefined;
}) => {
  if (context === undefined) return question;
  const background = cutTo(context, MAX_CONTEXT_LENGTH);
  const left = INITIATIVE_RUN_QUESTION_MAX_CHARS - background.length - 2;
  return `${cutTo(question, left)}\n\n${background}`;
};

/** An agent repeats a caught question without its context, or with it in front as in its answer. */
const asksTheSame = (saved: string, question: string) => {
  const [text = "", ...context] = saved.split("\n\n");
  const asked = normalizedQuestion(question);
  const background = context.join("\n\n");
  return (
    [saved, text, `${background} ${text}`].map(normalizedQuestion).includes(asked) ||
    // Saved without its end, to leave room for the context.
    (background !== "" &&
      text.endsWith("…") &&
      ["", `${background} `].some((before) =>
        asked.startsWith(normalizedQuestion(before + text.slice(0, -1))),
      ))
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
  Decision extends {
    readonly question: string;
    readonly taskIds: NamedTasks;
    readonly plainText?: boolean | null;
  },
>(
  decisions: ReadonlyArray<Decision>,
  question: string,
  taskIds: NamedTasks | undefined,
) =>
  decisions.filter(
    (decision) =>
      (decision.plainText === true
        ? asksTheSame(decision.question, question)
        : normalizedQuestion(decision.question) === normalizedQuestion(question)) &&
      (taskIds === undefined || sameTasks(decision.taskIds, taskIds)),
  );

const DECISION_FIELDS = [
  "question",
  "context",
  "choice",
  "reason",
  "confidence",
  "undoable",
] as const;
const PERMISSION_FIELDS = ["question", "context", "choice", "reason", "undoable"] as const;

/** What an agent still has to pass before the item can be saved as this kind. */
export const missingFields = (
  kind: InitiativeRunDecisionKind | "permission",
  item: { readonly [Field in (typeof DECISION_FIELDS)[number]]?: unknown },
) =>
  (kind === "decision"
    ? DECISION_FIELDS
    : kind === "permission"
      ? PERMISSION_FIELDS
      : (["question"] as const)
  ).filter((field) => item[field] === undefined || item[field] === null);

/** What keeps each option from being judged on its own. */
export const detailProblems = (options: ReadonlyArray<InitiativeRunOption>) =>
  options.flatMap((option, index) => {
    const name = optionName(option.label) || `number ${index + 1}`;
    const missing = [
      ...(option.label.trim() === "" ? ["label"] : []),
      ...(["change", "verdict"] as const).filter((field) => option[field] == null),
      ...INITIATIVE_RUN_OPTION_DETAILS.filter((field) => !option[field]?.trim()),
    ];
    const tooLong = INITIATIVE_RUN_OPTION_DETAILS.filter(
      (field) => (option[field]?.length ?? 0) > INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS,
    );
    return [
      ...(missing.length === 0 ? [] : [`Option "${name}" has no ${missing.join(", ")}.`]),
      ...(tooLong.length === 0
        ? []
        : [
            `Option "${name}" can have at most ${INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS} characters in each of: ${tooLong.join(", ")}.`,
          ]),
    ];
  });

/** What keeps the user from choosing among the options an agent gives. */
export const optionProblems = (options: ReadonlyArray<InitiativeRunOption>) => [
  ...(options.length >= 2 && options.length <= 4
    ? []
    : [
        "Pass 2-4 options. If there is no real alternative, leave options out and say why in context.",
      ]),
  ...detailProblems(options),
  ...(options.some(({ label }, index) =>
    options.slice(0, index).some((other) => isSameOption(label, other.label)),
  )
    ? ["Give each option its own label."]
    : []),
  ...(recommendedOptions(options).length === 1
    ? []
    : ["Set recommended to true for exactly one option."]),
];

/** What keeps the user from seeing which of the options the agent built. */
export const choiceProblems = (
  options: ReadonlyArray<InitiativeRunOption>,
  choice: string | null | undefined,
) =>
  choice == null || findOption(options, choice) !== undefined
    ? []
    : [
        `choice has to be the label of one of the options, word for word: ${options.map(({ label }) => `"${optionName(label)}"`).join(", ")}. Put the rest in reason.`,
      ];

/** What keeps the sizes from being compared with what is built. */
export const sizeProblems = (
  options: ReadonlyArray<InitiativeRunOption>,
  choice: string | null | undefined,
  /** These the agent didn't pass now. */
  kept: ReadonlyArray<InitiativeRunOption> = [],
) => {
  const built = choice == null ? undefined : findOption(options, choice);
  return built?.change == null || built.change === "none" || kept.includes(built)
    ? []
    : [
        `change of "${optionName(built.label)}" has to be none: it is your choice, and the others are compared with it.`,
      ];
};

interface PullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

interface TouchablePullRequest extends PullRequestKey {
  readonly threadId: ThreadId | null;
  /** The one task it was made for, or null when there were several or none. */
  readonly taskId: InitiativeTaskId | null;
  readonly workerIds: ReadonlyArray<ThreadId>;
  readonly taskIds: ReadonlyArray<InitiativeTaskId>;
  /** Every one it ever stood on. */
  readonly belowNumbers: ReadonlyArray<number>;
  readonly state: InitiativeRunPullRequestState;
  readonly headBranch: string | null;
  readonly baseBranch: string | null;
  readonly seenState: PullRequestState | null;
}

/** Whether `lower` got the work of `pr` when that was merged into its branch. */
export const wasMergedInto = (pr: TouchablePullRequest, lower: TouchablePullRequest) =>
  pr !== lower &&
  pr.host === lower.host &&
  pr.repository === lower.repository &&
  pr.seenState === "merged" &&
  (pr.baseBranch === null || lower.headBranch === null
    ? pr.belowNumbers.includes(lower.number)
    : pr.baseBranch === lower.headBranch);

/** Joined first by the coordinator or the reviewer, whatever came later: anyone's work can be in it. */
const isUnclear = (pr: TouchablePullRequest) =>
  pr.state !== "before" && (pr.threadId === null || !pr.workerIds.includes(pr.threadId));

/**
 * The pull requests that changing a decision could change: its own, those these were merged into,
 * and all stacked on them. An unclear link counts, since holding too many pull requests is better
 * than too few.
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
  { withUnclear = true }: { readonly withUnclear?: boolean } = {},
): ReadonlyArray<PullRequest> => {
  const isOfWorker = (pr: PullRequest) =>
    worker !== null && (pr.threadId === worker || pr.workerIds.includes(worker));
  const counts = (pr: PullRequest) => withUnclear && isUnclear(pr);
  let own: ReadonlyArray<PullRequest>;
  if (prKey != null && taskIds?.length !== 0) {
    const named = prs.filter(
      (pr) =>
        pr.host === prKey.host && pr.repository === prKey.repository && pr.number === prKey.number,
    );
    own = named.length > 0 ? named : prs;
  } else if (taskIds !== null && taskIds.length > 0) {
    own = prs.filter(
      (pr) => isOfWorker(pr) || counts(pr) || pr.taskIds.some((id) => taskIds.includes(id)),
    );
  } else if (worker !== null) {
    own = prs.some(isOfWorker) ? prs.filter((pr) => isOfWorker(pr) || counts(pr)) : prs;
  } else {
    own = taskIds === null ? prs : [];
  }
  return withStacks(own, prs);
};

/** These, those they were merged into, and all stacked on them. */
const withStacks = <PullRequest extends TouchablePullRequest>(
  own: ReadonlyArray<PullRequest>,
  prs: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  const touched = new Set(own);
  // A set also visits what is added while it is read, so this climbs the whole stack.
  for (const next of touched) {
    for (const pr of prs) {
      if (
        pr.host === next.host &&
        pr.repository === next.repository &&
        (pr.belowNumbers.includes(next.number) || wasMergedInto(next, pr))
      ) {
        touched.add(pr);
      }
    }
  }
  return prs.filter((pr) => touched.has(pr));
};

/** These tasks and all that waited for them, directly or through others. */
const withWaiting = (
  taskIds: ReadonlyArray<InitiativeTaskId>,
  tasks: ReadonlyArray<WaitingTask>,
): ReadonlyArray<InitiativeTaskId> => {
  const found = new Set(taskIds);
  // A set also visits what is added while it is read, so this climbs through every wait.
  for (const id of found) {
    for (const task of tasks) if (task.waitsFor.includes(id)) found.add(task.id);
  }
  return [...found];
};

interface WaitingTask {
  readonly id: InitiativeTaskId;
  readonly waitsFor: ReadonlyArray<InitiativeTaskId>;
}

/** What changing a decision could change, and what the user has to say about it. */
export const pullRequestsOf = <PullRequest extends TouchablePullRequest>(
  decision: Parameters<typeof pullRequestsTouched>[0] & {
    readonly kind: InitiativeRunDecisionKind;
    readonly choice: string | null;
    readonly reworkState: InitiativeRunReworkState | null;
    readonly pick: StoredPick | null;
  },
  reworkTaskIds: ReadonlyArray<InitiativeTaskId>,
  tasks: ReadonlyArray<WaitingTask>,
  prs: ReadonlyArray<PullRequest>,
): {
  readonly pullRequests: ReadonlyArray<PullRequest>;
  /** What Finish saves, so that no later change to the links lets go of any. */
  readonly pickToSave: StoredPick;
  /** Null when there is nothing to pick. */
  readonly pick: {
    readonly hold: ReadonlyArray<PullRequest>;
    readonly letGo: ReadonlyArray<PullRequest>;
    /** Held as well: too many is better than too few. */
    readonly undecided: ReadonlyArray<PullRequest>;
  } | null;
} => {
  const { taskIds, pick } = decision;
  const own = { ...decision, taskIds: taskIds === null ? null : withWaiting(taskIds, tasks) };
  const linked = new Set([
    ...pullRequestsTouched(own, prs),
    // A pull request that only its rework changes has to wait for the answer as well.
    ...(reworkTaskIds.length === 0
      ? []
      : pullRequestsTouched(
          { workerThreadId: null, taskIds: withWaiting(reworkTaskIds, tasks) },
          prs,
        )),
  ]);
  const holdsWork = (pr: PullRequest) => withStacks([pr], prs).some(isOpenHeld);
  // Its worker's other work says nothing about who built on this task.
  const isFoundFor = (id: InitiativeTaskId) => {
    const waiting = withWaiting([id], tasks);
    return prs.some(
      (pr) =>
        holdsWork(pr) &&
        !isUnclear(pr) &&
        (pr.taskId === null
          ? pr.taskIds.length > 0 && pr.taskIds.every((other) => waiting.includes(other))
          : waiting.includes(pr.taskId)),
    );
  };
  const isFound =
    decision.prKey == null && taskIds !== null && taskIds.length > 0
      ? taskIds.every(isFoundFor)
      : pullRequestsTouched(own, prs, { withUnclear: false }).some(holdsWork);
  const isOpenQuestion =
    decision.kind === "fundamental" && decision.choice === null && decision.reworkState !== "ready";
  const asks = isAnswerable(decision) && (pick?.letGo != null || (!isFound && !isOpenQuestion));
  const isIn =
    (keys: ReadonlyArray<PullRequestKey> | null = null) =>
    (pr: PullRequest) =>
      keys?.some((key) => isSame(key, pr)) === true;
  const isPicked = isIn(pick?.hold);
  const isLetGo = isIn(pick?.letGo);
  const held = new Set(withStacks(prs.filter(isPicked), prs));
  const touched = prs.filter((pr) => linked.has(pr) || held.has(pr));
  const saved = {
    hold: touched
      .filter(({ state }) => state === "held")
      .map(({ host, repository, number }) => ({ host, repository, number })),
    letGo: asks ? (pick?.letGo ?? []) : null,
  };
  // One that is closed or merged still counts while open work stands on it or came to have it.
  const others = asks
    ? prs.filter(
        (pr) =>
          pr.state === "held" &&
          !linked.has(pr) &&
          withStacks([pr], prs).some((other) => isOpenHeld(other) && !linked.has(other)),
      )
    : [];
  const unknown = new Set(
    withStacks(
      others.filter((pr) => !isPicked(pr) && !isLetGo(pr)),
      prs,
    ),
  );
  return {
    pullRequests: touched,
    pickToSave: saved,
    pick:
      others.length === 0
        ? null
        : {
            hold: others.filter((pr) => held.has(pr)),
            letGo: others.filter((pr) => !held.has(pr) && !unknown.has(pr)),
            undecided: others.filter((pr) => !held.has(pr) && unknown.has(pr)),
          },
  };
};

interface AnsweredDecision {
  readonly kind: InitiativeRunDecisionKind;
  readonly round: number;
  readonly important: boolean;
  /** Null while unknown. */
  readonly undoable: boolean | null;
  readonly answer: InitiativeRunAnswer | null;
  readonly reworkState: InitiativeRunReworkState | null;
  /** What changing it would touch. */
  readonly pullRequests: ReadonlyArray<PullRequestKey>;
  readonly pick: { readonly undecided: ReadonlyArray<PullRequestKey> } | null;
}

/** All that wait for a decision, also those of which nobody said yet whether they rest on it. */
const heldBy = ({ pullRequests, pick }: Pick<AnsweredDecision, "pullRequests" | "pick">) =>
  pick === null ? pullRequests : [...pullRequests, ...pick.undecided];

interface HeldPullRequest extends PullRequestKey {
  readonly belowNumber: number | null;
  readonly state: InitiativeRunPullRequestState;
  readonly notDraft: boolean;
  readonly userReadied: boolean;
  readonly seenState: PullRequestState | null;
}

const isSame = (left: PullRequestKey, right: PullRequestKey) =>
  left.host === right.host && left.repository === right.repository && left.number === right.number;

/** Unlike its answer, a rework that isn't over says for sure that the work may still change. */
const isReworking = ({ reworkState }: Pick<AnsweredDecision, "reworkState">) =>
  reworkState === "waiting" || reworkState === "ready";

/** Whether the pull requests it touches have to wait: no interview has settled it yet. */
export const isBlocking = (
  decision: Pick<AnsweredDecision, "kind" | "round" | "reworkState">,
  round: number,
) => isReworking(decision) || (isAnswerable(decision) && decision.round === round);

const isClosed = ({ seenState }: Pick<HeldPullRequest, "seenState">) =>
  seenState === "merged" || seenState === "closed";
const isOpenHeld = (pr: Pick<HeldPullRequest, "state" | "seenState">) =>
  pr.state === "held" && !isClosed(pr);

/** The held pull requests that no decision holds back, lowest of each stack first. */
export const releaseOf = <PullRequest extends HeldPullRequest>(
  prs: ReadonlyArray<PullRequest>,
  decisions: ReadonlyArray<AnsweredDecision>,
  round: number,
): ReadonlyArray<{
  readonly pullRequest: PullRequest;
  /** False when there is nothing left to mark ready, nor to check. */
  readonly marksReady: boolean;
}> => {
  const blocked = decisions.filter((decision) => isBlocking(decision, round)).flatMap(heldBy);
  return lowestFirst(prs)
    .filter((pr) => pr.state === "held" && !blocked.some((key) => isSame(key, pr)))
    .map((pullRequest) => ({
      pullRequest,
      marksReady: !isClosed(pullRequest) && !pullRequest.userReadied,
    }));
};

/**
 * What keeping `decision` after all releases: its own pull requests and those they stand on, which
 * an earlier Keep after all may have left. None goes ahead of one below it that stays held.
 */
export const releaseKept = <PullRequest extends HeldPullRequest & { readonly createdAt: string }>(
  prs: ReadonlyArray<PullRequest>,
  decisions: ReadonlyArray<AnsweredDecision>,
  decision: AnsweredDecision & { readonly updatedAt: string },
  round: number,
) => {
  const belowOf = (pr: PullRequest) =>
    prs.find((below) => isSame(below, { ...pr, number: pr.belowNumber ?? 0 }));
  const free = new Map<PullRequest, ReturnType<typeof releaseOf<PullRequest>>[number]>();
  const others = decisions.filter((other) => other !== decision);
  for (const entry of releaseOf(prs, others, round)) {
    const { pullRequest } = entry;
    const below = belowOf(pullRequest);
    const waitsForBelow =
      below !== undefined && below.state === "held" && !isClosed(below) && !free.has(below);
    // One that came later has been in no interview yet.
    if (pullRequest.createdAt <= decision.updatedAt && !waitsForBelow) free.set(pullRequest, entry);
  }
  const kept = new Set(
    [...free.keys()].filter((pr) => heldBy(decision).some((key) => isSame(key, pr))),
  );
  // A set also visits what is added while it is read, so this goes down the whole stack.
  for (const pr of kept) {
    const below = belowOf(pr);
    if (below !== undefined && free.has(below)) kept.add(below);
  }
  return [...free].flatMap(([pr, entry]) => (kept.has(pr) ? [entry] : []));
};

/** In an order in which none comes before one it stands on. Give it the whole stack. */
export const lowestFirst = <
  PullRequest extends PullRequestKey & { readonly belowNumber: number | null },
>(
  prs: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  const depthOf = (pr: PullRequest) => {
    const passed = new Set<PullRequest>();
    for (let next: PullRequest | undefined = pr; next !== undefined && !passed.has(next);) {
      const above: PullRequest = next;
      passed.add(above);
      next = prs.find((below) => isSame(below, { ...above, number: above.belowNumber ?? 0 }));
    }
    return passed.size;
  };
  return prs
    .map((pr) => ({ pr, depth: depthOf(pr) }))
    .toSorted((left, right) => left.depth - right.depth)
    .map(({ pr }) => pr);
};

interface ReviewedDecision {
  readonly decisionId: InitiativeRunDecisionId;
  readonly kind: InitiativeRunDecisionKind;
  readonly source: InitiativeRunDecisionSource;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<InitiativeRunOption>;
  readonly choice: string | null;
  readonly reason: string | null;
  readonly evidence: string | null;
  readonly confidence: InitiativeRunConfidence | null;
  readonly undoable: boolean | null;
}

/** Another value means that the independent check looked at something else than there is now. */
export const reviewCovers = (
  prs: ReadonlyArray<
    Pick<HeldPullRequest, keyof PullRequestKey | "state"> & {
      readonly headSha: string | null;
    }
  >,
  decisions: ReadonlyArray<ReviewedDecision>,
) => {
  // An agent can still change its own. What the user answers changes none of these.
  const factsOf = (decision: ReviewedDecision) => [
    decision.decisionId,
    decision.question,
    decision.options,
    decision.choice,
    decision.reason,
    decision.evidence,
    decision.confidence,
    decision.undoable,
  ];
  const byOthers = decisions.filter(({ source }) => source !== "reviewer");
  const permissions = byOthers.filter(isPermission);
  return hashOf([
    prs
      // One that was merged or closed since keeps its place: that is no new work to check.
      .filter(({ state }) => state === "held")
      .map(({ host, repository, number, headSha }) => [host, repository, number, headSha])
      .toSorted(byText),
    byOthers.filter(isAnswerable).map(factsOf).toSorted(byText),
    // The value is stored, so a run without any keeps the one it has.
    ...(permissions.length === 0
      ? []
      : [permissions.map((item) => [item.header, ...factsOf(item)]).toSorted(byText)]),
  ]);
};

/** What the user answers or allows. Another value means that it, or its rework, has changed since. */
export const decisionVersion = ({
  round,
  kind,
  header,
  question,
  choice,
  reason,
  evidence,
  confidence,
  options,
  undoable,
  changedTo,
  reworkState,
}: Omit<ReviewedDecision, "decisionId" | "source"> & {
  readonly round: number;
  readonly changedTo: string | null;
  readonly reworkState: InitiativeRunReworkState | null;
}) =>
  hashOf([
    round,
    kind,
    header,
    question,
    choice,
    reason,
    evidence,
    confidence,
    options,
    undoable,
    changedTo,
    reworkState,
  ]);

export const keepAllChoices = (
  run: { readonly state: InitiativeRunState; readonly round: number },
  decisions: ReadonlyArray<
    Omit<StoredDecision, "pick"> & {
      readonly reworkTaskIds: ReadonlyArray<InitiativeTaskId>;
    }
  >,
) =>
  decisions.filter(
    (decision) =>
      (run.state === "ended" || run.state === "rework") &&
      decision.round === run.round &&
      decision.kind === "decision" &&
      decision.undoable === true &&
      decision.choice?.trim() &&
      decision.answer === null &&
      decision.changedTo === null &&
      decision.reworkState === null &&
      decision.reworkTaskIds.length === 0,
  );

/** Task assignments and holds can change without raising the run revision. */
export const interviewFingerprint = (
  revision: number,
  decisions: ReadonlyArray<
    Pick<AnsweredDecision, "pullRequests" | "pick" | "answer"> & {
      readonly decisionId: InitiativeRunDecisionId;
      readonly taskIds: NamedTasks;
      readonly reworkTaskIds: ReadonlyArray<InitiativeTaskId>;
    }
  >,
) =>
  hashOf([
    revision,
    decisions.map(({ decisionId, taskIds, reworkTaskIds, answer, pullRequests, pick }) => [
      decisionId,
      taskIds,
      reworkTaskIds,
      answer,
      ...[pullRequests, pick?.undecided ?? []].map((keys) =>
        keys.map(({ host, repository, number }) => [host, repository, number]),
      ),
    ]),
  ]);

/** An action in an interview, with what tells it from what is left for the user. */
type AskedDecision = AnsweredDecision & Pick<ReviewedDecision, "header" | "choice">;

/** Whether an action came or changed in this round, or was allowed in it and nobody was told yet. */
export const hasNewPermission = (decisions: ReadonlyArray<AskedDecision>, round: number) =>
  decisions.some((decision) => decision.round === round && isPermission(decision));

/**
 * Whether the interview needs the independent check. One that runs is waited for, as it can correct
 * the only new action and still find more. Whoever starts checks must go by this and `isReviewed`,
 * or an interview could wait for one that never comes.
 */
export const isReviewNeeded = (
  {
    state,
    round,
    reviewState,
  }: {
    readonly state: InitiativeRunState;
    readonly round: number;
    readonly reviewState: InitiativeRunReviewState | null;
  },
  decisions: ReadonlyArray<AskedDecision>,
  prs: ReadonlyArray<HeldPullRequest>,
) =>
  state === "ended" ||
  reviewState === "running" ||
  hasNewPermission(decisions, round) ||
  decisions.some(({ reworkState }) => reworkState === "ready") ||
  releaseOf(
    prs,
    decisions.filter(({ reworkState }) => reworkState === "waiting"),
    0,
  ).some(({ pullRequest }) => !isClosed(pullRequest));

/**
 * Whether the user can go on with the interview, and not only wait for rework. The page decides
 * the same for itself, as `onlyWaits` of `finishPreview`.
 */
export const isInterviewReady = (
  { state, round }: { readonly state: InitiativeRunState; readonly round: number },
  decisions: ReadonlyArray<AnsweredDecision>,
  prs: ReadonlyArray<HeldPullRequest>,
) => {
  if (state !== "rework") return state === "ended";
  const waiting = decisions.filter(({ reworkState }) => reworkState === "waiting");
  return (
    waiting.length === 0 ||
    decisions.some(
      (decision) =>
        decision.round === round &&
        (isAnswerable(decision)
          ? decision.reworkState !== "waiting"
          : // Only an action can be allowed, and finishing tells the coordinator of it.
            decision.answer === "keep"),
    ) ||
    releaseOf(prs, waiting, 0).some(({ pullRequest }) => !isClosed(pullRequest))
  );
};

/** Whether the independent check is over and looked at what there is now. */
export const isReviewed = (
  run: {
    readonly reviewState: InitiativeRunReviewState | null;
    readonly reviewCovers: string | null;
  },
  covers: string,
) => run.reviewState !== null && run.reviewState !== "running" && run.reviewCovers === covers;

/** What keeps an interview from being finished. */
export interface FinishBlocker {
  readonly kind:
    | "not-waiting"
    | "answers"
    | "picks"
    | "workers"
    | "check-running"
    | "check-outdated";
  readonly message: string;
}

interface FinishFacts {
  readonly run: {
    readonly state: InitiativeRunState;
    readonly round: number;
    readonly reviewState: InitiativeRunReviewState | null;
    readonly reviewCovers: string | null;
  };
  readonly decisions: ReadonlyArray<AskedDecision>;
  readonly pullRequests: ReadonlyArray<HeldPullRequest>;
  /** `reviewCovers` of what there is now. */
  readonly covers: string;
  /** The titles of the workers that aren't done, tasks that are being started included. */
  readonly unfinishedWorkers: ReadonlyArray<string>;
}

/** Everything that keeps the interview from being finished now. Empty when it can be. */
export const finishBlockers = ({
  run,
  decisions,
  pullRequests,
  covers,
  unfinishedWorkers,
}: FinishFacts): ReadonlyArray<FinishBlocker> => {
  if (run.state !== "ended" && run.state !== "rework") {
    return [{ kind: "not-waiting", message: "This run isn't waiting for an interview." }];
  }
  const blockers: Array<FinishBlocker> = [];
  const unanswered = decisions.filter((decision) => needsAnswer(decision, run.round)).length;
  if (unanswered > 0) {
    blockers.push({
      kind: "answers",
      message:
        unanswered === 1
          ? "1 decision still needs your answer."
          : `${unanswered} decisions still need your answer.`,
    });
  }
  const unpicked = decisions.filter((decision) => needsPick(decision, run.round)).length;
  if (unpicked > 0) {
    blockers.push({
      kind: "picks",
      message:
        unpicked === 1
          ? "Say which pull requests 1 changed answer holds back."
          : `Say which pull requests ${unpicked} changed answers hold back.`,
    });
  }
  if (unfinishedWorkers.length > 0) {
    const names = unfinishedWorkers.map((title) => `"${title}"`).join(", ");
    blockers.push({
      kind: "workers",
      message:
        unfinishedWorkers.length === 1
          ? `${names} isn't done yet. Wait for it, answer it, or stop it.`
          : `These workers aren't done yet: ${names}. Wait for them, answer them, or stop them.`,
    });
  }
  if (!isReviewed(run, covers) && isReviewNeeded(run, decisions, pullRequests)) {
    blockers.push(
      run.reviewState === "running"
        ? {
            kind: "check-running",
            message: "The check of the pull requests is still running. Try again when it is done.",
          }
        : {
            kind: "check-outdated",
            message:
              "The pull requests haven't been checked as they are now. Try again when that is done.",
          },
    );
  }
  return blockers;
};

/** Why the interview can't be finished yet: the first that applies, or null when it can. */
export const finishBlocker = (facts: FinishFacts): string | null =>
  finishBlockers(facts)[0]?.message ?? null;

/**
 * Whether the user has allowed an action that the independent check could still correct, which
 * clears their answer.
 */
export const hasCorrectableAnswer = (decisions: ReadonlyArray<AskedDecision>, round: number) =>
  decisions.some(
    (decision) => isPermission(decision) && decision.round === round && decision.answer !== null,
  );

/** Whether it still needs an answer before the interview can be finished. */
export const needsAnswer = (
  decision: Omit<AnsweredDecision, "pullRequests" | "pick">,
  round: number,
) =>
  isAnswerRequired(decision) &&
  decision.round === round &&
  decision.reworkState !== "waiting" &&
  decision.answer === null;

/** Whether it is a one-way door that still needs the user's answer. */
export const isOpenDoor = (decision: Parameters<typeof needsAnswer>[0], round: number) =>
  isOneWayDoor(decision) && needsAnswer(decision, round);

/** Which of these wait for a decision. */
export const touchedBy = <PullRequest extends PullRequestKey>(
  decision: Pick<AnsweredDecision, "pullRequests" | "pick">,
  prs: ReadonlyArray<PullRequest>,
) => prs.filter((pr) => heldBy(decision).some((key) => isSame(key, pr)));

/** Whether the user still has to say which pull requests their changed answer holds. */
export const needsPick = ({ answer, pick, ...decision }: AnsweredDecision, round: number) =>
  answer === "change" &&
  decision.round === round &&
  decision.reworkState !== "waiting" &&
  pick !== null &&
  pick.undecided.length > 0;

/** What finishing the interview makes of a decision, or null when it stays as it is. */
export const settleAnswer = (
  decision: AnsweredDecision & { readonly answerText: string | null },
  round: number,
  prs: ReadonlyArray<HeldPullRequest>,
): {
  readonly reworkState: InitiativeRunReworkState;
  readonly changedTo?: string | null;
} | null => {
  if (!isAnswerable(decision) || decision.round !== round || decision.reworkState === "waiting") {
    return null;
  }
  if (decision.answer === "change") {
    const touchesOpen = prs.some(
      (pr) =>
        pr.state !== "before" && !isClosed(pr) && heldBy(decision).some((key) => isSame(key, pr)),
    );
    // An answered question that no open pull request rests on is only something to know.
    const reworkState = decision.kind === "fundamental" && !touchesOpen ? "done" : "waiting";
    return { reworkState, changedTo: decision.answerText };
  }
  return decision.answer === "keep" && decision.reworkState === "ready"
    ? { reworkState: "done" }
    : null;
};
