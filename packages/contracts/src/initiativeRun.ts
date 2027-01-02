import * as Schema from "effect/Schema";

import {
  ForwardCompatibleNullable,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { INITIATIVE_TASKS_MAX, InitiativeTaskId } from "./initiativeTask.ts";
import { ModelSelection } from "./modelSelection.ts";
import { PullRequestRef, PullRequestState } from "./pullRequest.ts";

/** Limits count JavaScript string length. */
export const INITIATIVE_RUN_QUESTION_MAX_CHARS = 1_000;
/** Of an option's label, and of its description. */
export const INITIATIVE_RUN_OPTION_MAX_CHARS = 300;
/** Of each text in `INITIATIVE_RUN_OPTION_DETAILS`. */
export const INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS = 400;
export const INITIATIVE_RUN_OPTIONS_MAX = 10;
/** Of a choice, its reason, what can't be undone, its evidence, its context and its gaps. */
export const INITIATIVE_RUN_TEXT_MAX_CHARS = 2_000;
export const INITIATIVE_RUN_GROUP_MAX_CHARS = 300;
export const INITIATIVE_RUN_DECISIONS_MAX = 500;

/** Chosen by the client that opens the run, so a repeated click opens one. */
export const InitiativeRunId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("InitiativeRunId"),
);
export type InitiativeRunId = typeof InitiativeRunId.Type;

export const InitiativeRunDecisionId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("InitiativeRunDecisionId"),
);
export type InitiativeRunDecisionId = typeof InitiativeRunDecisionId.Type;

export const InitiativeRunState = Schema.Literals([
  "first-questions",
  "running",
  "ended",
  /** Ended, and an answer the user changed still waits for its rework. */
  "rework",
  "finished",
  /** Closed without the interview. Its pull requests stay held. */
  "closed",
]);
export type InitiativeRunState = typeof InitiativeRunState.Type;

export const InitiativeRunEndReason = Schema.Literals([
  "goal-reached",
  "nothing-left",
  "end-time",
  "user",
  "archived",
  "workers-failed",
  "bypassed",
  "fundamental",
]);
export type InitiativeRunEndReason = typeof InitiativeRunEndReason.Type;

export const InitiativeRunDecisionKind = Schema.Literals([
  "decision",
  "problem",
  "left-for-you",
  "fundamental",
]);
export type InitiativeRunDecisionKind = typeof InitiativeRunDecisionKind.Type;

export const InitiativeRunDecisionSource = Schema.Literals(["agent", "question", "reviewer", "t3"]);
export type InitiativeRunDecisionSource = typeof InitiativeRunDecisionSource.Type;

export const InitiativeRunConfidence = Schema.Literals(["low", "medium", "high"]);
export type InitiativeRunConfidence = typeof InitiativeRunConfidence.Type;

export const InitiativeRunReworkState = Schema.Literals(["waiting", "ready", "done", "kept"]);
export type InitiativeRunReworkState = typeof InitiativeRunReworkState.Type;

export const InitiativeRunReviewState = Schema.Literals(["running", "done", "failed", "skipped"]);
export type InitiativeRunReviewState = typeof InitiativeRunReviewState.Type;

/** `before` was there when the run started, so it is never held. */
export const InitiativeRunPullRequestState = Schema.Literals(["before", "held", "released"]);
export type InitiativeRunPullRequestState = typeof InitiativeRunPullRequestState.Type;

export const InitiativeRunAnswer = Schema.Literals(["keep", "change"]);
export type InitiativeRunAnswer = typeof InitiativeRunAnswer.Type;

export const InitiativeRunUserMerged = Schema.Literals(["merge", "auto-merge"]);
export type InitiativeRunUserMerged = typeof InitiativeRunUserMerged.Type;

/** How much would change compared with what is built now. */
export const InitiativeRunOptionChange = Schema.Literals(["none", "small", "medium", "large"]);
export type InitiativeRunOptionChange = typeof InitiativeRunOptionChange.Type;

export const InitiativeRunOptionVerdict = Schema.Literals(["implement", "maybe", "avoid"]);
export type InitiativeRunOptionVerdict = typeof InitiativeRunOptionVerdict.Type;

/** An option of a caught question, or one saved by an older server, has only the first two. */
export const InitiativeRunOption = Schema.Struct({
  label: Schema.String,
  description: Schema.String,
  recommended: Schema.optionalKey(Schema.Boolean),
  change: Schema.optionalKey(ForwardCompatibleNullable(InitiativeRunOptionChange)),
  verdict: Schema.optionalKey(ForwardCompatibleNullable(InitiativeRunOptionVerdict)),
  rationale: Schema.optionalKey(Schema.String),
  pros: Schema.optionalKey(Schema.String),
  cons: Schema.optionalKey(Schema.String),
  risks: Schema.optionalKey(Schema.String),
  assumptions: Schema.optionalKey(Schema.String),
});
export type InitiativeRunOption = typeof InitiativeRunOption.Type;

/** The texts that judge an option. */
export const INITIATIVE_RUN_OPTION_DETAILS = [
  "rationale",
  "pros",
  "cons",
  "risks",
  "assumptions",
] as const;

export const hasOptionDetails = (option: InitiativeRunOption) =>
  option.change != null ||
  option.verdict != null ||
  INITIATIVE_RUN_OPTION_DETAILS.some((detail) => option[detail] !== undefined);

const RECOMMENDED_END = /\s*\(recommended\)$/i;

/** Agents mark an option as recommended in its label, and leave that out when they name it. */
export const optionName = (label: string) => label.trim().replace(RECOMMENDED_END, "");

/** Goes by case too: `git branch -d` and `git branch -D` are not the same. */
export const isSameOption = (left: string, right: string) => optionName(left) === optionName(right);

/** The option with this label. None when several could be meant, rather than a wrong one. */
export function findOption<Option extends InitiativeRunOption>(
  options: ReadonlyArray<Option>,
  label: string,
): Option | undefined {
  const exact = options.filter((option) => option.label.trim() === label.trim());
  const named =
    exact.length > 0 ? exact : options.filter((option) => isSameOption(option.label, label));
  return named.length === 1 ? named[0] : undefined;
}

/** The ones marked as such. Only without any, those whose label says so. */
export const recommendedOptions = <Option extends InitiativeRunOption>(
  options: ReadonlyArray<Option>,
): ReadonlyArray<Option> => {
  const marked = options.filter(({ recommended }) => recommended === true);
  return marked.length > 0
    ? marked
    : options.filter(({ label }) => RECOMMENDED_END.test(label.trim()));
};

const PullRequestKey = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
});

/** Which of the run's pull requests a changed answer holds, where T3 found none by itself. */
export const InitiativeRunPick = Schema.Struct({
  hold: Schema.Array(PullRequestKey),
  letGo: Schema.Array(PullRequestKey),
});
export type InitiativeRunPick = typeof InitiativeRunPick.Type;

export const InitiativeRunDecision = Schema.Struct({
  id: InitiativeRunDecisionId,
  /** The interview it belongs to. */
  round: Schema.Int,
  kind: ForwardCompatibleNullable(InitiativeRunDecisionKind),
  /** False for a small choice. It only sorts: whether an answer is needed doesn't depend on it. */
  important: Schema.Boolean,
  /**
   * An agent prepared this step and wasn't allowed to do it. The user may allow it, by keeping it.
   * Its `choice` is what is prepared, and its `header` the group of actions it belongs to, if any.
   */
  awaitsPermission: Schema.optionalKey(Schema.Boolean),
  source: ForwardCompatibleNullable(InitiativeRunDecisionSource),
  threadId: Schema.NullOr(ThreadId),
  /** Null when none were named; empty when it was said to concern none. */
  taskIds: Schema.NullOr(Schema.Array(InitiativeTaskId)),
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(InitiativeRunOption),
  choice: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(Schema.String),
  confidence: ForwardCompatibleNullable(InitiativeRunConfidence),
  /** Null while unknown, which counts as hard to undo. */
  undoable: Schema.NullOr(Schema.Boolean),
  answer: ForwardCompatibleNullable(InitiativeRunAnswer),
  answerText: Schema.NullOr(Schema.String),
  /** When the user last answered it or cleared the answer. */
  answeredAt: Schema.NullOr(IsoDateTime),
  /** The last changed answer that a finished interview confirmed. */
  changedTo: Schema.NullOr(Schema.String),
  reworkState: ForwardCompatibleNullable(InitiativeRunReworkState),
  /** What was proposed for the answer as it is now. */
  reworkTaskIds: Schema.Array(InitiativeTaskId),
  /** What a changed answer would touch, stacked pull requests included, also from before the run. */
  pullRequests: Schema.Array(PullRequestKey),
  /** Null when there is nothing to pick. The three lists have no pull request in common. */
  pick: Schema.NullOr(
    Schema.Struct({
      ...InitiativeRunPick.fields,
      /** Held as well, until the user picks. */
      undecided: Schema.Array(PullRequestKey),
    }),
  ),
  /** Another value means that the agent changed what the user decides about. Older servers have none. */
  version: Schema.optionalKey(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type InitiativeRunDecision = typeof InitiativeRunDecision.Type;

/** Whether the user can answer it in an interview. The other kinds are only shown. */
export const isAnswerable = ({ kind }: Pick<InitiativeRunDecision, "kind">) =>
  kind === "decision" || kind === "fundamental";

/** Whether it was the user's to make, being hard to undo. Unknown counts as such. */
export const isOneWayDoor = ({
  kind,
  undoable,
}: Pick<InitiativeRunDecision, "kind" | "undoable">) => kind === "decision" && undoable !== true;

/**
 * Whether there is nothing to keep: nothing was made from an earlier answer, and no choice was
 * recorded for the question or for which of its options is built.
 */
export const isOpenQuestion = ({
  kind,
  choice,
  options,
  reworkState,
}: Pick<InitiativeRunDecision, "kind" | "choice" | "options" | "reworkState">) =>
  choice === null &&
  reworkState !== "ready" &&
  (kind === "fundamental" || (kind === "decision" && options.length > 0));

/** The saved `header` of a permission that is in no group. */
export const NO_PERMISSION_GROUP = " ";

/**
 * Whether a saved item is a step that awaits the user's permission. It has no kind of its own, so
 * that older clients and servers show it as left for the user. Its header tells it from what an
 * older server saved as left for the user, which has none. Clients go by `awaitsPermission`.
 */
export const isPermission = ({
  kind,
  undoable,
  choice,
  header,
}: Pick<InitiativeRunDecision, "kind" | "undoable" | "choice" | "header">) =>
  kind === "left-for-you" &&
  undoable === true &&
  choice !== null &&
  choice.trim() !== "" &&
  header !== "";

const CONSEQUENCE_START = "Can't be undone later: ";

/** What can't be undone later is saved as the first paragraph of a one-way door's reason. */
export const splitConsequence = (
  reason: string | null,
): { readonly consequence: string | null; readonly reason: string | null } => {
  const [first = "", ...rest] = (reason ?? "").split("\n\n");
  const consequence = first.startsWith(CONSEQUENCE_START)
    ? first.slice(CONSEQUENCE_START.length).trim()
    : "";
  return consequence === ""
    ? { consequence: null, reason }
    : { consequence, reason: rest.length === 0 ? null : rest.join("\n\n") };
};

/** The reason to save with this consequence, or with none, in place of an earlier one. */
export const withConsequence = (consequence: string | null, reason: string | null) => {
  const { reason: own } = splitConsequence(reason);
  if (consequence === null) return own;
  const first = `${CONSEQUENCE_START}${consequence.trim().replace(/\s+/g, " ")}`;
  return own === null ? first : `${first}\n\n${own}`;
};

const CONTEXT_START = "What this is about: ";
const GAPS_START = "Not known or not checked: ";

const asParagraph = (text: string) => text.trim().replace(/\s+/g, " ");

/** What a decision is about, and what wasn't checked, are saved as the first paragraphs of its evidence. */
export const splitEvidence = (
  evidence: string | null,
): {
  readonly context: string | null;
  readonly gaps: string | null;
  readonly evidence: string | null;
} => {
  let rest = (evidence ?? "").split("\n\n");
  const take = (start: string) => {
    const [first = ""] = rest;
    const text = first.startsWith(start) ? first.slice(start.length).trim() : "";
    if (text === "") return null;
    rest = rest.slice(1);
    return text;
  };
  const context = take(CONTEXT_START);
  const gaps = take(GAPS_START);
  return context === null && gaps === null
    ? { context, gaps, evidence }
    : { context, gaps, evidence: rest.length === 0 ? null : rest.join("\n\n") };
};

/** The evidence to save with these, in place of earlier ones. */
export const withDetails = (
  { context, gaps }: { readonly context: string | null; readonly gaps: string | null },
  evidence: string | null,
) => {
  const { evidence: own } = splitEvidence(evidence);
  const first = [
    ...(context === null ? [] : [`${CONTEXT_START}${asParagraph(context)}`]),
    ...(gaps === null ? [] : [`${GAPS_START}${asParagraph(gaps)}`]),
  ];
  if (first.length === 0) return own;
  return [...first, ...(own === null || own === "" ? [] : [own])].join("\n\n");
};

/** Whether its interview can't be finished without an answer, also after one was given. */
export const isAnswerRequired = (
  decision: Pick<InitiativeRunDecision, "kind" | "undoable" | "reworkState">,
) =>
  decision.kind === "fundamental" ||
  isOneWayDoor(decision) ||
  (isAnswerable(decision) && decision.reworkState === "ready");

export const InitiativeRunPullRequest = Schema.Struct({
  ...PullRequestKey.fields,
  url: Schema.String,
  projectId: ProjectId,
  taskId: Schema.NullOr(InitiativeTaskId),
  threadId: Schema.NullOr(ThreadId),
  /** The run's pull request it stands on, also after that one was merged. */
  belowNumber: Schema.NullOr(Schema.Int),
  /** Every one it ever stood on, whose work it can still have. */
  belowNumbers: Schema.Array(Schema.Int),
  /** The run's pull request that got its work when this one was merged. */
  mergedIntoNumber: Schema.NullOr(Schema.Int),
  state: ForwardCompatibleNullable(InitiativeRunPullRequestState),
  /** The commit T3 last saw, or the one it was released with. */
  headSha: Schema.NullOr(Schema.String),
  /** The host couldn't make it a draft. */
  notDraft: Schema.Boolean,
  userReadied: Schema.Boolean,
  userMerged: ForwardCompatibleNullable(InitiativeRunUserMerged),
  readyAt: Schema.NullOr(IsoDateTime),
  readyError: Schema.NullOr(Schema.String),
  seenState: ForwardCompatibleNullable(PullRequestState),
  seenDraft: Schema.NullOr(Schema.Boolean),
});
export type InitiativeRunPullRequest = typeof InitiativeRunPullRequest.Type;

export const InitiativeRunFinishState = Schema.Literals([
  /** Accepted. T3 looks for new work before it settles anything. */
  "checking",
  /** That found something, so nothing was settled and the interview is open again. */
  "given-back",
]);

export const InitiativeRun = Schema.Struct({
  id: InitiativeRunId,
  initiativeId: ThreadId,
  goal: Schema.String,
  /** Questions wait for the user instead of being decided for them. Older servers don't say. */
  supervised: Schema.optionalKey(Schema.Boolean),
  state: ForwardCompatibleNullable(InitiativeRunState),
  round: Schema.Int,
  /**
   * Goes up with each change to the run, its decisions and its pull requests. A task that moves to
   * another worker doesn't raise it, though that can change which pull requests a decision has.
   */
  revision: Schema.Int,
  startedAt: IsoDateTime,
  questionsUntil: Schema.NullOr(IsoDateTime),
  endsAt: Schema.NullOr(IsoDateTime),
  ended: Schema.NullOr(
    Schema.Struct({
      at: IsoDateTime,
      reason: ForwardCompatibleNullable(InitiativeRunEndReason),
      detail: Schema.NullOr(Schema.String),
    }),
  ),
  /** The independent check of the pull requests. */
  review: Schema.NullOr(
    Schema.Struct({
      threadId: Schema.NullOr(ThreadId),
      state: ForwardCompatibleNullable(InitiativeRunReviewState),
    }),
  ),
  /** The user's Finish that isn't settled. Older servers settle it before they answer. */
  finish: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        state: ForwardCompatibleNullable(InitiativeRunFinishState),
        /** Why it was given back. */
        reason: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type InitiativeRun = typeof InitiativeRun.Type;

export const InitiativeRunInput = Schema.Struct({ initiativeId: ThreadId });
export type InitiativeRunInput = typeof InitiativeRunInput.Type;

/** Whether the user is done with the interview though T3 hasn't settled it yet. */
export const isFinishing = ({
  finish,
}: {
  readonly finish?: { readonly state: string | null } | null;
}) => finish?.state === "checking";

export const InitiativeRunStatus = Schema.Struct({
  /** The open run, else the last finished one. */
  run: Schema.NullOr(InitiativeRun),
  /** Held ones that are still drafts, so not those the user has marked ready already. */
  heldPullRequests: Schema.Int,
  /** Released, but T3 couldn't mark them ready. */
  notReadied: Schema.Int,
  /** Decisions of the current round that need an answer and have none. */
  unanswered: Schema.Int,
  /** Changed answers whose rework isn't done. */
  awaitingRework: Schema.Int,
  /** The user can go on with the interview, and not only wait for rework. */
  interviewReady: Schema.Boolean,
  workersWorking: Schema.Int,
  goalCheck: Schema.Struct({
    enabled: Schema.Boolean,
    modelSelection: Schema.NullOr(ModelSelection),
  }),
});
export type InitiativeRunStatus = typeof InitiativeRunStatus.Type;

export const InitiativeInterview = Schema.Struct({
  run: InitiativeRun,
  /** Older servers do not support Keep all. */
  keepAllCount: Schema.optionalKey(Schema.Int),
  /** Present once answers and picks are complete. Null means no known blocker. Finish checks again. */
  finishBlocker: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Names the interview the user saw when they chose Keep all or Finish. */
  fingerprint: Schema.String,
  /** The coordinator hasn't been told yet what the user changed. */
  answersUnsent: Schema.optionalKey(Schema.Boolean),
  decisions: Schema.Array(InitiativeRunDecision),
  pullRequests: Schema.Array(InitiativeRunPullRequest),
  /** The tasks T3 approved for the user. */
  approvedTasks: Schema.Array(
    Schema.Struct({
      taskId: InitiativeTaskId,
      title: Schema.String,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});
export type InitiativeInterview = typeof InitiativeInterview.Type;

const InitiativeRunRef = { initiativeId: ThreadId, runId: InitiativeRunId };

/** Can be changed, or taken back with null, until the interview is finished. */
export const InitiativeRunAnswerInput = Schema.Struct({
  ...InitiativeRunRef,
  decisionId: InitiativeRunDecisionId,
  /** The decision's, as the user saw it: a later question about it isn't meant. */
  round: Schema.Int,
  /** The decision's, as the user saw it: a newer answer from elsewhere isn't replaced. */
  answeredAt: Schema.NullOr(IsoDateTime),
  answer: Schema.NullOr(InitiativeRunAnswer),
  /** What the agent had chosen when the user saw it. Another choice since then is refused. */
  choice: Schema.NullOr(Schema.String),
  /** The decision's, as the user saw it. Older clients don't say, and can't answer a one-way door. */
  version: Schema.optionalKey(Schema.String),
  /** What to do instead. Unchecked here so the server can refuse it with a message. */
  text: Schema.optionalKey(Schema.String),
  /** Only for a changed answer. Without it, an earlier pick for the same answer stays. */
  pick: Schema.optionalKey(InitiativeRunPick),
});
export type InitiativeRunAnswerInput = typeof InitiativeRunAnswerInput.Type;

export const InitiativeRunAnswerResult = Schema.Struct({
  /** The decision's from now on, by which a client knows its own answer. Older servers don't say. */
  answeredAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type InitiativeRunAnswerResult = typeof InitiativeRunAnswerResult.Type;

export const InitiativeRunFinishInput = Schema.Struct({
  ...InitiativeRunRef,
  /** The interview's, as the user saw it. */
  fingerprint: Schema.String,
});
export type InitiativeRunFinishInput = typeof InitiativeRunFinishInput.Type;

export const InitiativeRunKeepAfterAllInput = Schema.Struct({
  ...InitiativeRunRef,
  decisionId: InitiativeRunDecisionId,
  /** The decision's, as the user saw it: a later answer to it isn't meant. */
  round: Schema.Int,
});
export type InitiativeRunKeepAfterAllInput = typeof InitiativeRunKeepAfterAllInput.Type;

export const InitiativeRunRetryReadyInput = Schema.Struct({
  ...InitiativeRunRef,
  ...PullRequestKey.fields,
  /** What the user looked at. */
  headSha: Schema.NullOr(Schema.String),
});
export type InitiativeRunRetryReadyInput = typeof InitiativeRunRetryReadyInput.Type;

/** To close the interview unfinished, and to open it again. */
export const InitiativeRunCloseInput = Schema.Struct(InitiativeRunRef);
export type InitiativeRunCloseInput = typeof InitiativeRunCloseInput.Type;

export const InitiativeRunStartInput = Schema.Struct({
  initiativeId: ThreadId,
  /** The open run's id to go on with it, else a new one. Starting twice with an id is safe. */
  runId: InitiativeRunId,
  /**
   * To go on with a run that has ended: the end that the user saw. Without it, or after another
   * end, nothing starts, so a request that arrives late can't undo a stop.
   */
  continues: Schema.optionalKey(IsoDateTime),
  goal: Schema.String,
  /**
   * Whether questions wait for the user. Without it, a run that goes on stays as it was. A server
   * without the `initiativeSupervisedRuns` capability would ignore it and decide for the user.
   */
  supervised: Schema.optionalKey(Schema.Boolean),
  endsAt: Schema.NullOr(IsoDateTime),
  /** Whether a second model also checks each task that the coordinator calls part of the goal. */
  goalCheck: Schema.Struct({
    enabled: Schema.Boolean,
    modelSelection: Schema.NullOr(ModelSelection),
  }),
  /** The proposals that the user approves with this, each as they saw it. */
  approve: Schema.Array(Schema.Struct({ id: InitiativeTaskId, fingerprint: Schema.String })).check(
    Schema.isMaxLength(INITIATIVE_TASKS_MAX),
  ),
  /** The proposals that the user goes on deciding about. */
  leave: Schema.Array(InitiativeTaskId).check(Schema.isMaxLength(INITIATIVE_TASKS_MAX)),
});
export type InitiativeRunStartInput = typeof InitiativeRunStartInput.Type;

/** To end the run, or to end its first questions early. */
export const InitiativeRunControlInput = Schema.Struct(InitiativeRunRef);
export type InitiativeRunControlInput = typeof InitiativeRunControlInput.Type;

/** Asked before the app marks a pull request ready or merges it. */
export const InitiativeHeldPullRequestInput = Schema.Struct({
  ...PullRequestRef.fields,
  action: Schema.Literals(["ready", "merge", "enable-auto-merge"]),
  /** The layers that a merge of a native stack lands. */
  stackNumbers: Schema.optional(Schema.Array(PositiveInt)),
});
export type InitiativeHeldPullRequestInput = typeof InitiativeHeldPullRequestInput.Type;

const HeldPullRequestName = Schema.Struct({ repository: Schema.String, number: PositiveInt });

/** Null when no autonomous run holds anything that the action would touch. */
export const InitiativeHeldPullRequestResult = Schema.NullOr(
  Schema.Struct({
    initiatives: Schema.Array(
      Schema.Struct({
        initiativeId: ThreadId,
        name: Schema.String,
        /** The questions that still wait for the user. */
        unanswered: Schema.Array(Schema.String),
        /** Those of them that going on approves. The action has to name them as confirmed. */
        oneWayDoors: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              id: InitiativeRunDecisionId,
              version: Schema.String,
              kind: InitiativeRunDecision.fields.kind,
              question: InitiativeRunDecision.fields.question,
              choice: InitiativeRunDecision.fields.choice,
              /** Starts with what can't be undone later. Older servers don't say. */
              reason: Schema.optionalKey(InitiativeRunDecision.fields.reason),
              undoable: InitiativeRunDecision.fields.undoable,
              changedTo: InitiativeRunDecision.fields.changedTo,
              reworkState: InitiativeRunDecision.fields.reworkState,
            }),
          ),
        ),
      }),
    ),
    /** The held pull requests that would be marked ready or merged. */
    lands: Schema.Array(HeldPullRequestName),
    /** The held pull requests whose branches it would be merged into. */
    into: Schema.Array(HeldPullRequestName),
    /** T3 couldn't tell whether there are more. */
    unchecked: Schema.Boolean,
  }),
);
export type InitiativeHeldPullRequestResult = typeof InitiativeHeldPullRequestResult.Type;

export class InitiativeRunError extends Schema.TaggedError<InitiativeRunError>()(
  "InitiativeRunError",
  {
    /** Never add a value: clients already shipped fail to read an error with an unknown one. */
    reason: Schema.Literals(["invalid", "not-found", "wrong-status", "changed", "failed"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
