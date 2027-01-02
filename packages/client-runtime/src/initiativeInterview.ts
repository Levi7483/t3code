import {
  findOption,
  hasOptionDetails,
  type InitiativeInterview,
  type InitiativeRunAnswer,
  type InitiativeRunDecision,
  type InitiativeRunOption,
  type InitiativeRunPick,
  type InitiativeRunPullRequest,
  isAnswerable,
  isAnswerRequired,
  isFinishing,
  isOneWayDoor,
  isSameOption,
  optionName,
  recommendedOptions,
  splitEvidence,
} from "@t3tools/contracts/initiativeRun";

import type { QuestionToExplain } from "./questionExplanation.ts";
import type { QuestionPosition } from "./questionPosition.ts";

export { isOneWayDoor };

type PullRequests = ReadonlyArray<InitiativeRunPullRequest>;
type Decisions = ReadonlyArray<InitiativeRunDecision>;
type Options = ReadonlyArray<InitiativeRunOption>;

export const pullRequestKey = ({
  host,
  repository,
  number,
}: InitiativeRunDecision["pullRequests"][number]) => `${host}/${repository}#${number}`;

export interface DecisionOption extends InitiativeRunOption {
  /** Its label as the user reads it, without a mark for the recommended one. */
  readonly name: string;
  /** What the user's answer says when they pick it. No other option has the same. */
  readonly answer: string;
  /** Whether it is what is built now, which is what keeping or approving the decision accepts. */
  readonly isCurrent: boolean;
  readonly isRecommended: boolean;
}

/** What is built now: the agent's choice, or its rework for what the user asked for instead. */
const currentOf = (decision: InitiativeRunDecision) =>
  isReworked(decision) ? decision.changedTo : decision.choice;

const isReworked = ({ changedTo, reworkState }: InitiativeRunDecision) =>
  changedTo !== null && (reworkState === "ready" || reworkState === "done");

/**
 * What the user's answer says of each option. A caught question can have the same label twice, or an
 * empty one. Then all are numbered, so that none has the label of another.
 */
function answersOf(options: Options): ReadonlyArray<string> {
  const labels = options.map(({ label }) => label.trim());
  if (!labels.includes("") && new Set(labels).size === labels.length) return labels;
  return options.map(({ label, description }, index) => {
    const said = [label, description].map((text) => text.trim()).filter((text) => text !== "");
    return [`Option ${index + 1}`, ...(said.length === 0 ? [] : [said.join(". ")])].join(": ");
  });
}

/**
 * What the user can choose from, in the agent's order. What is built now is always among them, and
 * comes first when it is none of the agent's.
 */
export function decisionOptions(decision: InitiativeRunDecision): ReadonlyArray<DecisionOption> {
  const { options, choice } = decision;
  if (options.length === 0) return [];
  const current = currentOf(decision);
  const recommended = recommendedOptions(options);
  const answers = answersOf(options);
  const labeled = current === null ? undefined : findOption(options, current);
  const answered = current === null ? undefined : options[answers.indexOf(current.trim())];
  // The user's answer says which one was reworked. An agent goes by the label.
  const built = isReworked(decision) ? (answered ?? labeled) : (labeled ?? answered);
  // The sizes were said of the choice at that time. After another one they no longer hold.
  const areSizesOld =
    (current !== null && (choice === null || !isSameOption(current, choice))) ||
    (built?.change != null && built.change !== "none");
  const shown = options.map((option, index): DecisionOption => {
    const { change, ...rest } = option;
    const isCurrent = option === built;
    return {
      ...rest,
      ...(isCurrent ? { change: "none" } : areSizesOld || change === undefined ? {} : { change }),
      name: optionName(option.label),
      answer: answers[index]!,
      isCurrent,
      isRecommended: recommended.includes(option),
    };
  });
  return current === null || built !== undefined
    ? shown
    : [
        {
          label: current,
          name: current,
          answer: current.trim(),
          description: "",
          change: "none",
          isCurrent: true,
          isRecommended: false,
        },
        ...shown,
      ];
}

/** Why the user should look at it. Null for what is only shown. */
export function attentionOf(decision: InitiativeRunDecision) {
  if (decision.awaitsPermission === true) return "permission";
  if (!isAnswerable(decision)) return null;
  if (isOneWayDoor(decision)) return decision.undoable === false ? "irreversible" : "unknown";
  if (decision.reworkState === "ready") return "rework";
  if (decision.kind === "fundamental") return "question";
  return decision.confidence === "low" ? "unsure" : "optional";
}

/** What the card says of the options besides their descriptions. Empty for an older decision. */
function judgedOptions(decision: InitiativeRunDecision): ReadonlyArray<string> {
  if (!decision.options.some(hasOptionDetails)) return [];
  return decisionOptions(decision).map((option) =>
    [
      `Option "${option.name}":`,
      ...(option.isCurrent ? ["- This is what is built now."] : []),
      ...(option.isRecommended ? ["- The agent recommends it."] : []),
      ...(
        [
          ["Change size", option.change],
          ["Verdict", option.verdict],
          ["Why", option.rationale],
          ["Pros", option.pros],
          ["Cons", option.cons],
          ["Risks", option.risks],
          ["Assumptions", option.assumptions],
        ] as const
      ).flatMap(([label, value]) => (value ? [`- ${label}: ${value}`] : [])),
    ].join("\n"),
  );
}

/** What the card says of the decision itself. Empty for an older one, as its explanation exists. */
function judgedDecision(decision: InitiativeRunDecision): ReadonlyArray<string> {
  const { options, evidence, choice, confidence, undoable } = decision;
  if (splitEvidence(evidence).context === null && !options.some(hasOptionDetails)) return [];
  const current = currentOf(decision);
  return [
    ...(current === null || current === choice
      ? []
      : [`Built now instead, because the user asked for it: ${current}`]),
    `How sure the agent was: ${confidence ?? "not recorded"}`,
    `Can it be undone later: ${undoable === null ? "the agent didn't say, so it counts as no" : undoable ? "yes" : "no"}`,
  ];
}

/** What a side chat needs to explain a decision. The user's own answer is left out of it. */
export function decisionToExplain(decision: InitiativeRunDecision): QuestionToExplain | null {
  if (!isAnswerable(decision)) return null;
  const { header, question, options, threadId, choice, reason, evidence } = decision;
  const facts = [
    ["The agent chose", choice],
    ["Its reason", reason],
    ["Based on", evidence],
    ["Decided in thread", threadId],
  ].flatMap(([label, value]) => (value ? [`${label}: ${value}`] : []));
  return {
    question: { header: header || "Decision", question, options },
    // An explanation's id is made from this text, so other wording would lose the existing ones.
    context: [
      "This came up while the initiative ran on its own, without the user. The user now answers it on the initiative's interview page, not in the main thread.",
      ...facts,
      ...judgedDecision(decision),
      ...judgedOptions(decision),
    ].join("\n"),
    answeredIn: "interview",
  };
}

/** What of a decision the user saw when they began to answer it. */
export type SeenDecision = Pick<
  InitiativeRunDecision,
  "round" | "choice" | "answeredAt" | "version"
>;

export const seenDecision = ({
  round,
  choice,
  answeredAt,
  version,
}: SeenDecision): SeenDecision => ({
  round,
  choice,
  answeredAt,
  ...(version === undefined ? {} : { version }),
});

/** What changed since, so that an answer begun back then must not simply replace it. */
export const changedSince = (now: SeenDecision, seen: SeenDecision) => ({
  choice: now.round !== seen.round || now.choice !== seen.choice || now.version !== seen.version,
  answer: now.answeredAt !== seen.answeredAt,
});

const oneWayFirst = (decisions: Decisions) =>
  [...decisions].sort((left, right) => Number(isOneWayDoor(right)) - Number(isOneWayDoor(left)));
/** What an answer sends of itself. */
export interface SentAnswer {
  readonly answer: InitiativeRunAnswer | null;
  readonly text?: string | undefined;
  readonly pick?: InitiativeRunPick | undefined;
}

/** The decision as the server has it once it took this answer. */
export function withAnswer(
  decision: InitiativeRunDecision,
  { answer, text = "", pick }: SentAnswer,
  answeredAt: string,
): InitiativeRunDecision {
  const answered = {
    ...decision,
    answer,
    answerText: answer === "change" ? text.trim() : null,
    answeredAt,
  };
  const { pick: last, pullRequests } = decision;
  if (pick !== undefined) {
    const asked = new Set(last && [...last.hold, ...last.letGo].map(pullRequestKey));
    const others = pullRequests.filter((pr) => !asked.has(pullRequestKey(pr)));
    return {
      ...answered,
      pick: { ...pick, undecided: [] },
      pullRequests: [...others, ...pick.hold],
    };
  }
  if (last === null || answer !== "change" || decision.answer === "change") return answered;
  // Another answer can touch other work, so the user is asked again about what they let go.
  return {
    ...answered,
    pick: { ...last, letGo: [], undecided: [...last.undecided, ...last.letGo] },
  };
}

/** Whether the user's answer in `saved` was given after the one in `listed`. */
export const isAnsweredLater = (saved: SeenDecision, listed: SeenDecision) =>
  saved.round === listed.round &&
  saved.answeredAt !== null &&
  (listed.answeredAt === null || Date.parse(saved.answeredAt) > Date.parse(listed.answeredAt));

/** One-way doors first, then what the agent was least sure of. Unknown counts as the worse one. */
const urgency = (decision: InitiativeRunDecision) =>
  (isOneWayDoor(decision) ? 0 : 3) + confidenceRank(decision);

const confidenceRank = ({ confidence }: InitiativeRunDecision) =>
  confidence === "high" ? 2 : confidence === "medium" ? 1 : 0;

/** Those that matter more or that the agent wasn't sure of first. */
const optionalFirst = (left: InitiativeRunDecision, right: InitiativeRunDecision) =>
  Number(right.important) - Number(left.important) ||
  confidenceRank(left) - confidenceRank(right) ||
  left.createdAt.localeCompare(right.createdAt);

/** What the interview shows, in the order in which it shows it. */
export function interviewSections({ run, decisions }: InitiativeInterview) {
  const isWaiting = ({ reworkState }: InitiativeRunDecision) => reworkState === "waiting";
  const now = decisions.filter((decision) => decision.round === run.round && !isWaiting(decision));
  const toAnswer = now.filter(isAnswerable);
  const permissions = decisions.filter(({ awaitsPermission }) => awaitsPermission === true);
  /** Finishing that interview told the coordinator, so it can't be taken back. */
  const isToldOf = ({ awaitsPermission, answer, round }: InitiativeRunDecision) =>
    awaitsPermission === true && answer === "keep" && round < run.round;
  return {
    problems: now.filter(({ kind }) => kind === "problem"),
    fundamental: toAnswer.filter(({ kind }) => kind === "fundamental"),
    /** Besides the fundamental ones, those without which the interview can't be finished. */
    needed: toAnswer
      .filter((decision) => decision.kind === "decision" && isAnswerRequired(decision))
      .sort(
        (left, right) =>
          urgency(left) - urgency(right) || left.createdAt.localeCompare(right.createdAt),
      ),
    optional: toAnswer.filter((decision) => !isAnswerRequired(decision)).sort(optionalFirst),
    /** Changed in an earlier interview, and not reworked yet. */
    waiting: oneWayFirst(decisions.filter(isWaiting)),
    /** Settled by an earlier interview. */
    settled: oneWayFirst(
      decisions.filter(
        (decision) =>
          decision.round < run.round &&
          (decision.kind !== "left-for-you" || isToldOf(decision)) &&
          !isWaiting(decision),
      ),
    ),
    // Nobody does these until the user says so, so another interview doesn't end them.
    permissions: permissions.filter((permission) => !isToldOf(permission)),
    leftForYou: decisions.filter(
      (decision) => decision.kind === "left-for-you" && !permissions.includes(decision),
    ),
  };
}

/** Actions with the same group together, in the order of the first. One without a group is alone. */
export function permissionGroups(
  permissions: Decisions,
): ReadonlyArray<{ readonly name: string | null; readonly permissions: Decisions }> {
  const groups: Array<{ name: string | null; permissions: Array<InitiativeRunDecision> }> = [];
  for (const permission of permissions) {
    const name = permission.header.trim() || null;
    const group = name === null ? undefined : groups.find((other) => other.name === name);
    if (group === undefined) groups.push({ name, permissions: [permission] });
    else group.permissions.push(permission);
  }
  return groups;
}

const isClosed = ({ seenState }: InitiativeRunPullRequest) =>
  seenState === "merged" || seenState === "closed";

/** Whether it waits for the interview, still open. */
export const isHeld = (pr: InitiativeRunPullRequest) => pr.state === "held" && !isClosed(pr);

/** Whether there is nothing to keep: nothing was chosen, nor made from an earlier answer. */
export const isOpenQuestion = ({ kind, choice, reworkState }: InitiativeRunDecision) =>
  kind === "fundamental" && choice === null && reworkState !== "ready";

/** Whether it is out as ready already. T3 holds back only its merge then. */
export const isReadyAlready = (pr: InitiativeRunPullRequest) =>
  pr.notDraft || pr.userReadied || pr.seenDraft === false;

/** The pull request that carries the work of this one now: another one after a merge into it. */
function carrierOf(pr: InitiativeRunPullRequest, all: PullRequests): InitiativeRunPullRequest {
  const seen = new Set([pr]);
  let now = pr;
  while (now.seenState === "merged" && now.mergedIntoNumber !== null) {
    const { host, repository, mergedIntoNumber: number } = now;
    const next = all.find(
      (other) => pullRequestKey(other) === pullRequestKey({ host, repository, number }),
    );
    if (next === undefined || seen.has(next)) break;
    seen.add(next);
    now = next;
  }
  return now;
}

/** Whether the user still has to say of a pull request if a changed answer holds it. */
export const isPickOpen = ({ pick }: InitiativeRunDecision) =>
  pick !== null && pick.undecided.length > 0;

/** Those the user picks from, in the order of the run. */
export function pickable({ pick }: InitiativeRunDecision, pullRequests: PullRequests) {
  if (pick === null) return [];
  const keys = new Set([...pick.hold, ...pick.letGo, ...pick.undecided].map(pullRequestKey));
  return pullRequests.filter((pr) => keys.has(pullRequestKey(pr)));
}

/** The keys of `picked`, of what they were merged into, and of all that stands on those. */
export function withStacked(picked: ReadonlySet<string>, pullRequests: PullRequests) {
  const held = new Set(picked);
  // A set also visits what is added while it is read, so this climbs the whole stack.
  for (const key of held) {
    for (const pr of pullRequests) {
      const { host, repository, belowNumbers, mergedIntoNumber: into } = pr;
      const own = pullRequestKey(pr);
      if (belowNumbers.some((number) => pullRequestKey({ host, repository, number }) === key)) {
        held.add(own);
      }
      if (into !== null && own === key)
        held.add(pullRequestKey({ host, repository, number: into }));
    }
  }
  return held;
}

/** What asking for something else would do to the pull requests of a decision. */
export function changeEffect(decision: InitiativeRunDecision, pullRequests: PullRequests) {
  const keys = new Set(decision.pullRequests.map(pullRequestKey));
  // T3 never holds what was there before the run.
  const touched = pullRequests.filter(
    (pr) => pr.state !== "before" && keys.has(pullRequestKey(pr)),
  );
  const { pick, answer } = decision;
  // Asking for something else anew takes back what was let go for the last answer.
  const needsPick =
    isPickOpen(decision) || (answer !== "change" && pick !== null && pick.letGo.length > 0);
  const reworked = touched.filter((pr) => isHeld(carrierOf(pr, pullRequests)));
  const out = touched.filter(
    (pr) => !reworked.includes(pr) && (pr.seenState === "merged" || pr.state === "released"),
  );
  return {
    /** They stay drafts until the rework is done. */
    reworked,
    /** Merged, or released by an earlier interview: the rework can only follow as a new change. */
    out,
    /** T3 found none that rests on it, so the user has to say which do. */
    needsPick,
    /** The user said that none does. */
    pickedNone: pick !== null && !needsPick && reworked.length === 0,
    needsConfirmation:
      reworked.length + out.length > 1 || (decision.undoable !== true && !isOpenQuestion(decision)),
  };
}

/** What finishing now would do, as far as this side can tell. */
export function finishPreview(interview: InitiativeInterview) {
  const { decisions, pullRequests, run } = interview;
  const { fundamental, needed, optional, permissions } = interviewSections(interview);
  const current: Decisions = [...fundamental, ...needed, ...optional];
  const allowed = permissions.filter(({ answer }) => answer === "keep");
  const changed = current.filter(({ answer }) => answer === "change");
  const required = current.filter(isAnswerRequired);
  const blocking = new Set(
    [...changed, ...decisions.filter(({ reworkState }) => reworkState === "waiting")].flatMap(
      ({ pullRequests: touched, pick }) =>
        [...touched, ...(pick?.undecided ?? [])].map(pullRequestKey),
    ),
  );
  const held = pullRequests.filter(isHeld);
  const released = held.filter((pr) => !blocking.has(pullRequestKey(pr)));
  return {
    /** Between two interviews only the rework of the last one is left. Without any, only Finish is. */
    onlyWaits:
      run.state === "rework" &&
      current.length === 0 &&
      allowed.length === 0 &&
      released.length === 0 &&
      decisions.some(({ reworkState }) => reworkState === "waiting"),
    /** What the user can answer now. */
    toAnswer: current,
    changed,
    required: required.length,
    unanswered: required.filter(({ answer }) => answer === null),
    /** Changed, and the user hasn't said yet which pull requests that holds. */
    unpicked: changed.filter(isPickOpen),
    /** The actions that the coordinator is told to do. */
    allowed,
    /** The actions that stay undone. */
    notAllowed: permissions.filter((permission) => !allowed.includes(permission)),
    released,
    kept: held.filter((pr) => blocking.has(pullRequestKey(pr))),
    canAnswer: (run.state === "ended" || run.state === "rework") && !isFinishing(run),
  };
}

function numberedQuestions(interview: InitiativeInterview): Decisions {
  const { canAnswer, toAnswer } = finishPreview(interview);
  return canAnswer ? toAnswer.filter(isAnswerRequired) : [];
}

/** The place of each question that needs an answer, in the order of the page. No answer moves one. */
export function questionPositions(
  interview: InitiativeInterview,
  isAbout: boolean,
): ReadonlyMap<InitiativeRunDecision["id"], QuestionPosition> {
  const questions = numberedQuestions(interview);
  const total = questions.length;
  return new Map(questions.map(({ id }, index) => [id, { position: index + 1, total, isAbout }]));
}

/** What the interview shows at once when it goes one question at a time: a question, or the rest. */
export type InterviewStep = "overview" | "summary" | InitiativeRunDecision["id"];

/** All steps in order, or none when there is no question to go through. */
export function interviewSteps(interview: InitiativeInterview): ReadonlyArray<InterviewStep> {
  const questions = numberedQuestions(interview);
  return questions.length === 0 ? [] : ["overview", ...questions.map(({ id }) => id), "summary"];
}

/** The step that shows a decision. */
export function interviewStepOf(
  interview: InitiativeInterview,
  id: InitiativeRunDecision["id"],
): InterviewStep {
  if (interviewSteps(interview).includes(id)) return id;
  const { problems, waiting } = interviewSections(interview);
  return [...problems, ...waiting].some((decision) => decision.id === id) ? "overview" : "summary";
}

/**
 * Where a saved answer leads: the next question that still needs the user, or the summary. The same
 * question, as long as it needs an answer or a pick itself.
 */
export function interviewStepAfter(
  interview: InitiativeInterview,
  answered: InitiativeRunDecision["id"],
): InterviewStep {
  const { unanswered, unpicked } = finishPreview(interview);
  const questions = numberedQuestions(interview);
  const next = questions
    .slice(
      Math.max(
        0,
        questions.findIndex(({ id }) => id === answered),
      ),
    )
    .find((question) => unanswered.includes(question) || unpicked.includes(question));
  return next?.id ?? "summary";
}

/** The first after `last` in the order of the page that needs the user, or else from the top. */
export function nextUnanswered(
  interview: InitiativeInterview,
  last: InitiativeRunDecision["id"] | null,
): InitiativeRunDecision | null {
  const { toAnswer, unanswered, unpicked } = finishPreview(interview);
  const from = toAnswer.findIndex(({ id }) => id === last) + 1;
  const isNext = (decision: InitiativeRunDecision) =>
    unanswered.includes(decision) || unpicked.includes(decision);
  return toAnswer.slice(from).find(isNext) ?? toAnswer.find(isNext) ?? null;
}

/** The one thing to say about where a pull request stands. */
export function pullRequestStanding(pr: InitiativeRunPullRequest) {
  if (pr.seenState === "merged") return pr.mergedIntoNumber === null ? "merged" : "merged-into";
  if (pr.seenState === "closed") return "closed";
  if (pr.state === "released") {
    if (pr.readyError !== null) return "not-readied";
    return pr.readyAt === null ? "readying" : "ready";
  }
  if (pr.userMerged !== null) return "merging";
  return isReadyAlready(pr) ? "held-ready" : "held";
}

/** Names a pull request, with its repository only when the run has more than one. */
export function pullRequestName(
  { repository, number }: { readonly repository: string; readonly number: number },
  all: PullRequests,
) {
  return all.some((pr) => pr.repository !== repository) ? `${repository}#${number}` : `#${number}`;
}
