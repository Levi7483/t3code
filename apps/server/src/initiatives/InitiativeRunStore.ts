import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INITIATIVE_GOAL_MAX_CHARS } from "@t3tools/contracts/initiative";
import {
  InitiativeRunAnswer,
  InitiativeRunConfidence,
  InitiativeRunDecisionId,
  InitiativeRunDecisionKind,
  InitiativeRunDecisionSource,
  InitiativeRunEndReason,
  InitiativeRunError,
  InitiativeRunId,
  InitiativeRunOption,
  InitiativeRunPick,
  InitiativeRunPullRequestState,
  InitiativeRunReviewState,
  InitiativeRunReworkState,
  InitiativeRunState,
  InitiativeRunUserMerged,
  INITIATIVE_RUN_DECISIONS_MAX,
  INITIATIVE_RUN_GROUP_MAX_CHARS,
  INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS,
  INITIATIVE_RUN_OPTION_DETAILS,
  INITIATIVE_RUN_OPTION_MAX_CHARS,
  INITIATIVE_RUN_OPTIONS_MAX,
  INITIATIVE_RUN_QUESTION_MAX_CHARS,
  INITIATIVE_RUN_TEXT_MAX_CHARS,
  hasOptionDetails,
  isPermission,
  findOption,
  NO_PERMISSION_GROUP,
  splitConsequence,
  splitEvidence,
  withConsequence,
  withDetails,
} from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { PullRequestState } from "@t3tools/contracts/pullRequest";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import {
  choiceProblems,
  decisionId,
  decisionsMeant,
  detailProblems,
  missingFields,
  optionProblems,
  sizeProblems,
  reviewCovers,
  sameTasks,
} from "./runInterview.ts";

const Text = Schema.NullOr(Schema.String);

const StoredFinish = Schema.Union([
  /** Accepted, and carried out once a look at the host finds the interview as the user saw it. */
  Schema.Struct({ state: Schema.Literal("checking"), fingerprint: Schema.String }),
  /** Not carried out. The interview is open again. */
  Schema.Struct({ state: Schema.Literal("given-back"), reason: Schema.String }),
]);

const StoredRun = Schema.Struct({
  runId: InitiativeRunId,
  coordinatorThreadId: ThreadId,
  goal: Schema.String,
  /** Its questions wait for the user, and T3 answers none. */
  supervised: Schema.BooleanFromBit,
  state: InitiativeRunState,
  round: Schema.Int,
  revision: Schema.Int,
  startedAt: Schema.String,
  activeSince: Schema.String,
  questionsUntil: Text,
  endsAt: Text,
  endedAt: Text,
  endReason: Schema.NullOr(InitiativeRunEndReason),
  endDetail: Text,
  defaultBranch: Text,
  startCommit: Text,
  /** At the last look: the remote's default branch, this computer's, and what its folder was on. */
  checkedCommit: Text,
  checkedLocalCommit: Text,
  checkedOutCommit: Text,
  idleAskedAt: Text,
  reviewThreadId: Schema.NullOr(ThreadId),
  reviewState: Schema.NullOr(InitiativeRunReviewState),
  reviewTries: Schema.Int,
  reviewCovers: Text,
  finish: Schema.NullOr(Schema.fromJsonString(StoredFinish)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StoredRun = typeof StoredRun.Type;

const PullRequestKey = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
});

const QuestionState = Schema.Literals(["saved", "answered", "not-answered"]);

const StoredPick = Schema.Struct({
  /** After Finish also what T3 found, which stays held whatever happens to the links. */
  hold: InitiativeRunPick.fields.hold,
  /** Null when T3 found some by itself, so that nobody was asked. */
  letGo: Schema.NullOr(InitiativeRunPick.fields.letGo),
});
export type StoredPick = typeof StoredPick.Type;

const StoredDecision = Schema.Struct({
  runId: InitiativeRunId,
  decisionId: InitiativeRunDecisionId,
  coordinatorThreadId: ThreadId,
  round: Schema.Int,
  kind: InitiativeRunDecisionKind,
  important: Schema.BooleanFromBit,
  source: InitiativeRunDecisionSource,
  threadId: Schema.NullOr(ThreadId),
  workerThreadId: Schema.NullOr(ThreadId),
  taskIds: Schema.NullOr(Schema.fromJsonString(Schema.Array(InitiativeTaskId))),
  header: Schema.String,
  question: Schema.String,
  options: Schema.fromJsonString(Schema.Array(InitiativeRunOption)),
  choice: Text,
  reason: Text,
  evidence: Text,
  confidence: Schema.NullOr(InitiativeRunConfidence),
  undoable: Schema.NullOr(Schema.BooleanFromBit),
  requestId: Text,
  askedRunId: Schema.NullOr(RunId),
  plainText: Schema.NullOr(Schema.BooleanFromBit),
  questionState: Schema.NullOr(QuestionState),
  prKey: Schema.NullOr(Schema.fromJsonString(PullRequestKey)),
  answer: Schema.NullOr(InitiativeRunAnswer),
  answerText: Text,
  answeredAt: Text,
  changedTo: Text,
  reworkState: Schema.NullOr(InitiativeRunReworkState),
  pick: Schema.NullOr(Schema.fromJsonString(StoredPick)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StoredDecision = typeof StoredDecision.Type;

const StoredRunPullRequest = Schema.Struct({
  runId: InitiativeRunId,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  coordinatorThreadId: ThreadId,
  projectId: ProjectId,
  url: Schema.String,
  headBranch: Text,
  baseBranch: Text,
  headSha: Text,
  /** What was saved as its head before. A force-push takes these off the branch, not off the run. */
  earlierHeads: Schema.fromJsonString(Schema.Array(Schema.String)),
  belowNumber: Schema.NullOr(Schema.Int),
  /** Every one it ever stood on, whose work it can still have. */
  belowNumbers: Schema.fromJsonString(Schema.Array(Schema.Int)),
  threadId: Schema.NullOr(ThreadId),
  taskId: Schema.NullOr(InitiativeTaskId),
  /** The workers that ever joined it, and the tasks they had then. */
  workerIds: Schema.fromJsonString(Schema.Array(ThreadId)),
  taskIds: Schema.fromJsonString(Schema.Array(InitiativeTaskId)),
  state: InitiativeRunPullRequestState,
  notDraft: Schema.BooleanFromBit,
  userReadied: Schema.BooleanFromBit,
  userMerged: Schema.NullOr(InitiativeRunUserMerged),
  releasedAt: Text,
  readyAt: Text,
  readyError: Text,
  seenState: Schema.NullOr(PullRequestState),
  seenDraft: Schema.NullOr(Schema.BooleanFromBit),
  seenAt: Text,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StoredRunPullRequest = typeof StoredRunPullRequest.Type;

type RunPullRequestKey = typeof PullRequestKey.Type & { readonly runId: InitiativeRunId };

type PullRequestKeyInput = typeof PullRequestKey.Type & {
  /** Adds the port of a host that has one. */
  readonly url?: string | undefined;
};

interface OpenInput {
  readonly runId: InitiativeRunId;
  readonly initiativeId: ThreadId;
  readonly goal: string;
  /** It then starts without first questions, as they can come at any time. */
  readonly supervised?: boolean | undefined;
  readonly endsAt?: string | null | undefined;
  readonly questionsUntil?: string | null | undefined;
  readonly defaultBranch?: string | null | undefined;
  readonly startCommit?: string | null | undefined;
}

interface MoveInput {
  readonly runId: InitiativeRunId;
  readonly from: ReadonlyArray<InitiativeRunState>;
  /** From a run that still works or was closed, `ended` and `rework` both mean that it ended. */
  readonly to: InitiativeRunState;
  readonly values?:
    | (Partial<
        Pick<
          StoredRun,
          | "goal"
          | "supervised"
          | "endsAt"
          | "questionsUntil"
          | "round"
          | "defaultBranch"
          | "startCommit"
          | "checkedCommit"
          | "checkedLocalCommit"
          | "checkedOutCommit"
          | "idleAskedAt"
          | "reviewThreadId"
          | "reviewState"
          | "reviewTries"
          | "reviewCovers"
          | "finish"
        >
      > & {
        readonly ended?: {
          readonly reason: InitiativeRunEndReason;
          readonly detail?: string | null | undefined;
        };
      })
    | undefined;
}

interface RecordInput {
  /** Null for what T3 saves about the run itself, which then has to name the run. */
  readonly threadId: ThreadId | null;
  readonly runId?: InitiativeRunId | undefined;
  readonly source: "agent" | "question" | "t3";
  /** Only an agent asks for a `permission`, which is saved as `isPermission` says. */
  readonly kind?: InitiativeRunDecisionKind | "permission" | undefined;
  /**
   * What makes it the same decision again: the first of these, else its thread and question, and
   * for an agent the tasks it names.
   */
  readonly id?: InitiativeRunDecisionId | undefined;
  readonly request?:
    | {
        readonly requestId: string;
        readonly questionId: string;
        readonly runId: RunId;
        readonly plainText: boolean;
      }
    | undefined;
  readonly key?: string | undefined;
  readonly question?: string | undefined;
  readonly header?: string | undefined;
  readonly options?: ReadonlyArray<InitiativeRunOption> | undefined;
  readonly choice?: string | undefined;
  readonly reason?: string | undefined;
  /** What the question is about. It is saved as the start of the evidence, like `gaps`. */
  readonly context?: string | undefined;
  readonly evidence?: string | undefined;
  /** What isn't known or wasn't checked. Blank when there is nothing any more. */
  readonly gaps?: string | undefined;
  readonly confidence?: InitiativeRunConfidence | undefined;
  readonly undoable?: boolean | undefined;
  /** What can't be undone later. It is saved as the start of the reason. */
  readonly consequence?: string | undefined;
  /** What a permission can be allowed together with. */
  readonly group?: string | undefined;
  readonly important?: boolean | undefined;
  readonly taskIds?: ReadonlyArray<InitiativeTaskId> | undefined;
  readonly pullRequestKey?: PullRequestKeyInput | undefined;
  readonly questionState?: typeof QuestionState.Type | undefined;
}

/** What the user decided, and what became of it. */
type UpdateDecisionValues = Partial<
  Pick<
    StoredDecision,
    "round" | "answer" | "answerText" | "answeredAt" | "changedTo" | "reworkState" | "pick"
  >
>;

interface JoinPullRequestInput {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly headBranch?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly headSha?: string | undefined;
  readonly state?: "held" | "before" | undefined;
  readonly notDraft?: boolean | undefined;
  readonly userReadied?: boolean | undefined;
}

interface UpdatePullRequestValues {
  /** Null for a branch of a fork. */
  readonly headBranch?: string | null | undefined;
  readonly baseBranch?: string | undefined;
  readonly headSha?: string | undefined;
  /** A released one is held again when a one-way door comes up after all. */
  readonly state?: "released" | "held" | undefined;
  /**
   * When the interview let go of it. On a held one it says that T3 still has to return it to draft
   * and turn off auto-merge.
   */
  readonly releasedAt?: string | null | undefined;
  readonly notDraft?: boolean | undefined;
  readonly userReadied?: boolean | undefined;
  readonly userMerged?: InitiativeRunUserMerged | null | undefined;
  readonly readyAt?: string | null | undefined;
  readonly readyError?: string | null | undefined;
  readonly seenState?: PullRequestState | null | undefined;
  readonly seenDraft?: boolean | null | undefined;
  readonly seenAt?: string | null | undefined;
}

export class InitiativeRunStore extends Context.Service<
  InitiativeRunStore,
  {
    /** The open run, else the last finished one. */
    readonly current: (
      initiativeId: ThreadId,
    ) => Effect.Effect<StoredRun | null, InitiativeRunError>;
    /** Null outside an initiative, and in one that never had a run. */
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<
      (InitiativeStore.InitiativeMembership & { readonly run: StoredRun }) | null,
      InitiativeRunError
    >;
    /** In the order made. Tasks that the deciding worker got later are included. */
    readonly decisions: (
      runId: InitiativeRunId,
    ) => Effect.Effect<ReadonlyArray<StoredDecision>, InitiativeRunError>;
    /** In the order joined, each with every task it is for now, reworks included. */
    readonly pullRequests: (
      runId: InitiativeRunId,
    ) => Effect.Effect<ReadonlyArray<StoredRunPullRequest>, InitiativeRunError>;
    /** Returns the run as it is now when its id is already used in this initiative. */
    readonly open: (input: OpenInput) => Effect.Effect<StoredRun, InitiativeRunError>;
    /** False when the run is in none of the states `from`, so of two moves at once one wins. */
    readonly move: (input: MoveInput) => Effect.Effect<boolean, InitiativeRunError>;
    /** Saves a decision once. One that the user answered stays as it is. */
    readonly record: (input: RecordInput) => Effect.Effect<
      {
        readonly outcome: "added" | "updated" | "answered";
        readonly decision: StoredDecision;
        /** The earlier choice, when this changed it. */
        readonly replaced: string | null;
      },
      InitiativeRunError
    >;
    /** Null when the run doesn't have this decision. Checks nothing about the answer. */
    readonly updateDecision: (
      runId: InitiativeRunId,
      id: InitiativeRunDecisionId,
      values: UpdateDecisionValues,
    ) => Effect.Effect<StoredDecision | null, InitiativeRunError>;
    /** Forgets a question T3 caught, because the user answered it after all. */
    readonly removeQuestion: (
      runId: InitiativeRunId,
      requestId: string,
    ) => Effect.Effect<void, InitiativeRunError>;
    /** Null when the thread has no open run. */
    readonly joinPullRequest: (
      input: JoinPullRequestInput,
    ) => Effect.Effect<StoredRunPullRequest | null, InitiativeRunError>;
    /** Null when the run doesn't have this pull request. */
    readonly updatePullRequest: (
      key: PullRequestKeyInput & { readonly runId: InitiativeRunId },
      values: UpdatePullRequestValues,
    ) => Effect.Effect<StoredRunPullRequest | null, InitiativeRunError>;
    /** What the runs of all initiatives hold, or only what they hold in one repository. */
    readonly held: (repository?: {
      readonly host: string;
      readonly repository: string;
      /** Of any of its pull requests. */
      readonly url?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<StoredRunPullRequest>, InitiativeRunError>;
    /**
     * Saves all of `change` or nothing, also when the caller leaves halfway, and raises the run's
     * revision once for it. `change` may open the run.
     */
    readonly transact: <A, E>(
      runId: InitiativeRunId,
      change: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | InitiativeRunError>;
    /** Emits after each saved change from now on. */
    readonly changes: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/initiatives/InitiativeRunStore") {}

/** The runs whose revision a `transact` around this will raise. */
const Transacting = Context.Reference<ReadonlySet<InitiativeRunId>>(
  "t3/initiatives/InitiativeRunStore/Transacting",
  { defaultValue: () => new Set() },
);

const MOVES: Record<InitiativeRunState, ReadonlyArray<InitiativeRunState>> = {
  "first-questions": ["first-questions", "running", "ended", "rework"],
  running: ["running", "ended", "rework"],
  ended: ["running", "ended", "rework", "finished", "closed"],
  rework: ["running", "rework", "finished", "closed"],
  closed: ["running", "ended", "rework", "closed"],
  finished: [],
};

/** What the interview doesn't show, so changing it alone leaves the revision as it is. */
const RUN_BOOKKEEPING = [
  "activeSince",
  "defaultBranch",
  "startCommit",
  "checkedCommit",
  "checkedLocalCommit",
  "checkedOutCommit",
  "idleAskedAt",
  "reviewTries",
  "reviewCovers",
  // Shown, but the user's own finish must not count as something they haven't seen.
  "finish",
];
const PULL_REQUEST_BOOKKEEPING = [
  "headBranch",
  "baseBranch",
  "headSha",
  "earlierHeads",
  "seenDraft",
  "seenAt",
];

const JSON_FIELDS = [
  "taskIds",
  "workerIds",
  "belowNumbers",
  "earlierHeads",
  "options",
  "pick",
  "finish",
];
const columnOf = (field: string) =>
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`) +
  (JSON_FIELDS.includes(field) ? "_json" : "");
const columnsOf = ({ fields }: { readonly fields: object }) =>
  Object.keys(fields)
    .map((field) => `${columnOf(field)} AS "${field}"`)
    .join(", ");

type Encoded = Readonly<Record<string, string | number | null>>;
const toColumns = (row: Encoded) =>
  Object.fromEntries(Object.entries(row).map(([field, value]) => [columnOf(field), value]));

const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(StoredRun));
const decodeDecisions = Schema.decodeUnknownEffect(Schema.Array(StoredDecision));
const decodePullRequests = Schema.decodeUnknownEffect(Schema.Array(StoredRunPullRequest));
const encodeRun = Schema.encodeEffect(StoredRun);
const encodeDecision = Schema.encodeEffect(StoredDecision);
const encodePullRequest = Schema.encodeEffect(StoredRunPullRequest);
const decodeReworked = Schema.decodeUnknownEffect(Schema.fromJsonString(PullRequestKey));

const isInitiativeRunError = Schema.is(InitiativeRunError);

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeRunError(error)
    ? error
    : new InitiativeRunError({ reason: "failed", message, cause: error });
const readFailed = failed("Could not read the autonomous run.");
const saveFailed = failed("Could not save the autonomous run.");

const refuse = (reason: InitiativeRunError["reason"], message: string) =>
  new InitiativeRunError({ reason, message });

export const noOpenRun = () =>
  refuse("wrong-status", "No autonomous run is open here. Ask the user as usual.");

const checkGoal = Effect.fnUntraced(function* (input: string) {
  const goal = input.trim();
  if (goal === "") return yield* refuse("invalid", "Enter a goal.");
  if (goal.length > INITIATIVE_GOAL_MAX_CHARS) {
    return yield* refuse("invalid", "The goal can be at most 4,000 characters.");
  }
  return goal;
});

/** The values that were passed. */
const given = <Values extends object>(values: Values) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as {
    [Key in keyof Values]?: Exclude<Values[Key], undefined>;
  };

const union = <Value>(...lists: ReadonlyArray<ReadonlyArray<Value>>) => [...new Set(lists.flat())];

const unlessBlank = (text: string | undefined) => (text?.trim() === "" ? undefined : text);

const ONLY_UNDOABLE =
  "A permission is only for a step that can be undone later at little cost, so it needs undoable true and no consequence. If it can't be undone or you can't tell, save your choice as a decision with undoable false and consequence, and the step itself as left-for-you with a different question.";

/** The texts of a decision. An agent is told what is too long; for T3's own rows it is cut. */
const checkTexts = Effect.fnUntraced(function* ({ source, ...input }: RecordInput) {
  const fit = Effect.fnUntraced(function* (name: string, text: string, max: number) {
    if (text.length <= max) return text;
    if (source === "agent") {
      return yield* refuse(
        "invalid",
        `The ${name} can be at most ${max.toLocaleString("en-US")} characters.`,
      );
    }
    return `${text.slice(0, splitsSurrogatePair(text, max - 1) ? max - 2 : max - 1)}…`;
  });
  const fitGiven = (name: string, text: string | undefined, max: number) =>
    text === undefined ? Effect.undefined : fit(name, text, max);
  const max = INITIATIVE_RUN_TEXT_MAX_CHARS;
  return {
    question: yield* fitGiven(
      "question",
      unlessBlank(input.question),
      INITIATIVE_RUN_QUESTION_MAX_CHARS,
    ),
    choice: yield* fitGiven("choice", unlessBlank(input.choice), max),
    reason: yield* fitGiven("reason", unlessBlank(input.reason), max),
    context: yield* fitGiven("context", unlessBlank(input.context), max),
    evidence: yield* fitGiven("evidence", input.evidence, max),
    gaps: yield* fitGiven("gaps", input.gaps?.trim(), max),
    consequence: yield* fitGiven("consequence", unlessBlank(input.consequence), max),
    group: yield* fitGiven("group", input.group?.trim(), INITIATIVE_RUN_GROUP_MAX_CHARS),
    options:
      input.options === undefined
        ? undefined
        : yield* Effect.forEach(
            input.options.slice(0, INITIATIVE_RUN_OPTIONS_MAX),
            Effect.fnUntraced(function* (option) {
              const { label, description, recommended, change, verdict } = option;
              const details: Partial<
                Record<(typeof INITIATIVE_RUN_OPTION_DETAILS)[number], string>
              > = {};
              for (const field of INITIATIVE_RUN_OPTION_DETAILS) {
                const text = option[field];
                if (text === undefined) continue;
                // `detailProblems` tells an agent of all that are too long at once.
                details[field] =
                  source === "agent"
                    ? text
                    : yield* fit(field, text, INITIATIVE_RUN_OPTION_DETAIL_MAX_CHARS);
              }
              return {
                label: yield* fit("option's label", label, INITIATIVE_RUN_OPTION_MAX_CHARS),
                description: yield* fit(
                  "option's description",
                  description,
                  INITIATIVE_RUN_OPTION_MAX_CHARS,
                ),
                ...given({ recommended, change, verdict }),
                ...details,
              };
            }),
          ),
  };
});

const keyOf = ({ url, ...key }: PullRequestKeyInput) =>
  normalizeThreadPullRequestKey(url === undefined ? key : { ...key, url });

/** The id of what `input` names, or null when that takes a look at the agent's decisions. */
const namedDecision = (
  runId: InitiativeRunId,
  { id, request, key, source, threadId, question }: RecordInput,
) => {
  if (id !== undefined) return id;
  if (request !== undefined) return decisionId(runId, request);
  if (key !== undefined) return decisionId(runId, { key });
  return question === undefined || source === "agent"
    ? null
    : decisionId(runId, { threadId, question });
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* InitiativeStore.InitiativeStore;
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const runColumns = sql.literal(columnsOf(StoredRun));
  const decisionColumns = sql.literal(columnsOf(StoredDecision));
  const pullRequestColumns = sql.literal(columnsOf(StoredRunPullRequest));
  const now = Effect.map(DateTime.now, DateTime.formatIso);

  /** One view of the database for all of a read's statements. */
  const reading = <A, E>(read: Effect.Effect<A, E>) =>
    sql.withTransaction(read).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));

  // SQLite has one writer, so what the change checks cannot change before it is saved.
  const changing = <A, E>(change: Effect.Effect<A, E>) =>
    sql.withTransaction(change).pipe(Effect.mapError(saveFailed), Effect.uninterruptible);

  /**
   * Call it once per change, inside its transaction. Each entry of `saved` says whether the
   * interview shows what was saved, or is null when nothing was.
   */
  const noteChange = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    ...saved: ReadonlyArray<boolean | null>
  ) {
    const transacting = yield* Transacting;
    if (saved.includes(true) && !transacting.has(runId)) {
      yield* sql`
        UPDATE initiative_runs SET revision = revision + 1, updated_at = ${yield* now}
        WHERE run_id = ${runId}
      `;
    }
    // Inside `transact`, one signal covers all of it.
    if (saved.some((shown) => shown !== null) && transacting.size === 0) {
      yield* sql.afterCommit(notifyChanged);
    }
  });

  /** Writes the fields that differ, and returns what `noteChange` needs. */
  const saveRow = Effect.fnUntraced(function* (
    update: (columns: Statement.Fragment) => Effect.Effect<unknown, SqlError.SqlError>,
    before: Encoded,
    after: Encoded,
    bookkeeping: ReadonlyArray<string> = [],
  ) {
    const changed = Object.entries(after).filter(([field, value]) => before[field] !== value);
    if (changed.length === 0) return null;
    yield* update(
      sql`${sql.update({ ...toColumns(Object.fromEntries(changed)), updated_at: yield* now })}`,
    );
    return changed.some(([field]) => !bookkeeping.includes(field));
  });

  const readRun = Effect.fnUntraced(function* (runId: InitiativeRunId) {
    const [run] = yield* sql`
      SELECT ${runColumns} FROM initiative_runs WHERE run_id = ${runId}
    `.pipe(Effect.flatMap(decodeRuns));
    return run;
  });

  const readCurrent = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [run] = yield* sql`
      SELECT ${runColumns} FROM initiative_runs WHERE coordinator_thread_id = ${initiativeId}
      ORDER BY state = 'finished', started_at DESC, rowid DESC LIMIT 1
    `.pipe(Effect.flatMap(decodeRuns));
    return run ?? null;
  });

  const readOpenRunOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const membership = yield* store.membershipOf(threadId);
    if (membership === null) return null;
    const run = yield* readCurrent(membership.initiativeId);
    return run === null || run.state === "finished" ? null : run;
  });

  /** The coordinator's direct worker that a thread is, or works for. Null for the coordinator. */
  const directWorkerOf = Effect.fnUntraced(function* (initiativeId: ThreadId, threadId: ThreadId) {
    const [row] = yield* sql<{ readonly id: string }>`
      WITH RECURSIVE family(thread_id, parent_id) AS (
        SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND thread_id <> ${initiativeId}
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        UNION
        SELECT t.thread_id, json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM family
        JOIN orchestration_v2_projection_threads t ON t.thread_id = family.parent_id
        WHERE t.thread_id <> ${initiativeId}
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT thread_id AS "id" FROM family WHERE parent_id = ${initiativeId}
    `;
    return row === undefined ? null : ThreadId.make(row.id);
  });

  const readTasks = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const rows = yield* sql<{
      readonly id: string;
      readonly workerId: string | null;
      readonly reworks: string | null;
    }>`
      SELECT t.task_id AS "id", t.worker_thread_id AS "workerId", p.rework_pr_json AS "reworks"
      FROM initiative_tasks t
      LEFT JOIN initiative_task_plans p
        ON p.coordinator_thread_id = t.coordinator_thread_id AND p.task_id = t.task_id
      WHERE t.coordinator_thread_id = ${initiativeId}
      ORDER BY t.position, t.created_at, t.task_id
    `;
    return rows.map((row) => ({ ...row, id: InitiativeTaskId.make(row.id) }));
  });
  type Tasks = Effect.Success<ReturnType<typeof readTasks>>;

  const tasksOfWorker = (tasks: Tasks, workerId: ThreadId | null) =>
    workerId === null ? [] : tasks.flatMap((task) => (task.workerId === workerId ? task.id : []));

  /** Adds the tasks its worker has now. None named stays apart from named as none. */
  const withWorkersTasks = (decision: StoredDecision, tasks: Tasks): StoredDecision => {
    const added = tasksOfWorker(tasks, decision.workerThreadId);
    return added.length === 0
      ? decision
      : { ...decision, taskIds: union(decision.taskIds ?? [], added) };
  };

  const readDecisions = (runId: InitiativeRunId, where = sql`TRUE`) =>
    sql`
      SELECT ${decisionColumns} FROM initiative_run_decisions
      WHERE run_id = ${runId} AND ${where} ORDER BY rowid
    `.pipe(Effect.flatMap(decodeDecisions));

  const readDecision = (runId: InitiativeRunId, id: InitiativeRunDecisionId) =>
    Effect.map(readDecisions(runId, sql`decision_id = ${id}`), ([decision]) => decision);

  /** The saved decision that `input` means, and the id it gets if there is none. */
  const findDecision = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    input: RecordInput,
    taskIds: ReadonlyArray<InitiativeTaskId> | undefined,
  ) {
    const { threadId, question } = input;
    const named = namedDecision(runId, input);
    if (named !== null) return { id: named, existing: yield* readDecision(runId, named) };
    if (question === undefined) return { id: null, existing: undefined };
    const own = yield* readDecisions(
      runId,
      sql`thread_id = ${threadId} AND source IN ('agent', 'reviewer', 'question')`,
    );
    // An agent that decides what T3 caught often repeats the question instead of the id.
    const allCaught =
      input.kind === "left-for-you"
        ? []
        : decisionsMeant(own, question, undefined).filter(
            (asked) =>
              asked.source === "question" &&
              (taskIds === undefined ||
                asked.taskIds === null ||
                sameTasks(asked.taskIds, taskIds)),
          );
    const caught = allCaught.at(-1);
    if (caught !== undefined && allCaught.at(-2)?.requestId === caught.requestId) {
      return yield* refuse("invalid", "You asked two questions in these words. Pass the id.");
    }
    const meant = decisionsMeant(
      own.filter(({ source }) => source !== "question"),
      question,
      taskIds,
    );
    const isCaughtMeant =
      caught !== undefined && meant.every(({ kind }) => kind === "left-for-you");
    if (!isCaughtMeant && meant.length > 1) {
      return yield* refuse(
        "invalid",
        "You saved this question for different tasks. Pass the id or the tasks.",
      );
    }
    const existing = isCaughtMeant ? caught : meant[0];
    if (existing !== undefined) return { id: existing.decisionId, existing };
    // A row whose question or tasks changed since keeps the id it got from the old ones.
    let copy = 0;
    let id = decisionId(runId, { threadId, question, taskIds });
    while ((yield* readDecision(runId, id)) !== undefined) {
      copy += 1;
      id = decisionId(runId, { threadId, question, taskIds, copy });
    }
    return { id, existing };
  });

  const readPullRequests = (where: Statement.Fragment) =>
    sql`
      SELECT ${pullRequestColumns} FROM initiative_run_pull_requests WHERE ${where} ORDER BY rowid
    `.pipe(Effect.flatMap(decodePullRequests));

  const isPullRequest = ({ runId, host, repository, number }: RunPullRequestKey) => sql`
    run_id = ${runId} AND host = ${host} AND repository = ${repository} AND number = ${number}
  `;

  const savePullRequest = Effect.fnUntraced(function* (
    before: StoredRunPullRequest,
    after: StoredRunPullRequest,
  ) {
    const isReplaced = before.headSha !== null && before.headSha !== after.headSha;
    const earlierHeads = isReplaced
      ? union(before.earlierHeads, [before.headSha])
      : before.earlierHeads;
    return yield* saveRow(
      (columns) => sql`
        UPDATE initiative_run_pull_requests SET ${columns} WHERE ${isPullRequest(before)}
      `,
      yield* encodePullRequest(before),
      yield* encodePullRequest({ ...after, earlierHeads }),
      PULL_REQUEST_BOOKKEEPING,
    );
  });

  /** Works out again what each of the run's pull requests in one repository stands on. */
  const restack = Effect.fnUntraced(function* ({ runId, host, repository }: RunPullRequestKey) {
    const all = yield* readPullRequests(
      sql`run_id = ${runId} AND host = ${host} AND repository = ${repository}`,
    );
    const saved = yield* Effect.forEach(all, (pr) => {
      const below = all.flatMap(({ number, headBranch }) =>
        headBranch !== null && headBranch === pr.baseBranch && number !== pr.number ? number : [],
      );
      // The host moves a pull request to another base once the one below is merged, so finding
      // none doesn't clear it.
      if (below.length === 0) return Effect.succeed(null);
      const belowNumber = Math.max(...below);
      const belowNumbers = union(pr.belowNumbers, below);
      return savePullRequest(pr, { ...pr, belowNumber, belowNumbers });
    });
    return saved.includes(true) ? true : null;
  });

  const current: InitiativeRunStore["Service"]["current"] = Effect.fn("InitiativeRunStore.current")(
    function* (initiativeId) {
      return yield* reading(readCurrent(initiativeId));
    },
  );

  const forThread: InitiativeRunStore["Service"]["forThread"] = Effect.fn(
    "InitiativeRunStore.forThread",
  )(function* (threadId) {
    return yield* reading(
      Effect.gen(function* () {
        const membership = yield* store.membershipOf(threadId);
        if (membership === null) return null;
        const run = yield* readCurrent(membership.initiativeId);
        return run === null ? null : { ...membership, run };
      }),
    );
  });

  const decisions: InitiativeRunStore["Service"]["decisions"] = Effect.fn(
    "InitiativeRunStore.decisions",
  )(function* (runId) {
    return yield* reading(
      Effect.gen(function* () {
        const saved = yield* readDecisions(runId);
        if (saved[0] === undefined) return [];
        const tasks = yield* readTasks(saved[0].coordinatorThreadId);
        return saved.map((decision) => withWorkersTasks(decision, tasks));
      }),
    );
  });

  const pullRequests: InitiativeRunStore["Service"]["pullRequests"] = Effect.fn(
    "InitiativeRunStore.pullRequests",
  )(function* (runId) {
    return yield* reading(
      Effect.gen(function* () {
        const saved = yield* readPullRequests(sql`run_id = ${runId}`);
        if (saved[0] === undefined) return [];
        const tasks = yield* readTasks(saved[0].coordinatorThreadId);
        const reworks = yield* Effect.forEach(
          tasks.flatMap(({ id, reworks: key }) => (key === null ? [] : { id, key })),
          ({ id, key }) => Effect.map(decodeReworked(key), (reworked) => ({ id, reworked })),
        );
        return saved.map((pr) => ({
          ...pr,
          taskIds: union(
            pr.taskIds,
            pr.taskId === null ? [] : [pr.taskId],
            pr.workerIds.flatMap((workerId) => tasksOfWorker(tasks, workerId)),
            reworks.flatMap(({ id, reworked }) =>
              threadPullRequestKeysEqual(reworked, {
                host: pr.host,
                repository: pr.repository,
                number: pr.number,
              })
                ? id
                : [],
            ),
          ),
        }));
      }),
    );
  });

  const held: InitiativeRunStore["Service"]["held"] = Effect.fn("InitiativeRunStore.held")(
    function* (repository) {
      const key =
        repository === undefined
          ? undefined
          : keyOf({
              ...repository,
              // The URL only counts together with its own number.
              number:
                sourceControlDefinitions.parseChangeRequestUrl(repository.url ?? "")?.link.number ??
                1,
            });
      return yield* readPullRequests(
        key === undefined
          ? sql`state = 'held'`
          : sql`state = 'held' AND host = ${key.host} AND repository = ${key.repository}`,
      ).pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));
    },
  );

  const open: InitiativeRunStore["Service"]["open"] = Effect.fn("InitiativeRunStore.open")(
    function* ({ runId, initiativeId, ...input }) {
      return yield* changing(
        Effect.gen(function* () {
          const existing = yield* readRun(runId);
          if (existing !== undefined) {
            return existing.coordinatorThreadId === initiativeId
              ? existing
              : yield* refuse("invalid", "This run belongs to another initiative.");
          }
          const [initiative] = yield* sql<{ readonly archived: number }>`
            SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
            FROM initiatives i
            JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
            WHERE i.coordinator_thread_id = ${initiativeId} AND t.deleted_at IS NULL
          `;
          if (initiative === undefined) {
            return yield* refuse("not-found", "Initiative not found.");
          }
          if (initiative.archived) {
            return yield* refuse("wrong-status", InitiativeStore.INITIATIVE_HALT_MESSAGES.archived);
          }
          const goal = yield* checkGoal(input.goal);
          const last = yield* readCurrent(initiativeId);
          if (last !== null && last.state !== "finished") {
            return yield* refuse("wrong-status", "This initiative already has an autonomous run.");
          }
          const at = yield* now;
          const supervised = input.supervised ?? false;
          const run: StoredRun = {
            runId,
            coordinatorThreadId: initiativeId,
            goal,
            supervised,
            state: supervised ? "running" : "first-questions",
            round: 1,
            revision: 0,
            startedAt: at,
            activeSince: at,
            questionsUntil: supervised ? null : (input.questionsUntil ?? null),
            endsAt: input.endsAt ?? null,
            endedAt: null,
            endReason: null,
            endDetail: null,
            defaultBranch: input.defaultBranch ?? null,
            startCommit: input.startCommit ?? null,
            checkedCommit: null,
            checkedLocalCommit: null,
            checkedOutCommit: null,
            idleAskedAt: null,
            reviewThreadId: null,
            reviewState: null,
            reviewTries: 0,
            reviewCovers: null,
            finish: null,
            createdAt: at,
            updatedAt: at,
          };
          yield* sql`INSERT INTO initiative_runs ${sql.insert(toColumns(yield* encodeRun(run)))}`;
          // A new run starts at revision 0, so opening it only signals.
          yield* noteChange(runId, false);
          return run;
        }),
      );
    },
  );

  const move: InitiativeRunStore["Service"]["move"] = Effect.fn("InitiativeRunStore.move")(
    function* ({ runId, from, to, values = {} }) {
      return yield* changing(
        Effect.gen(function* () {
          const run = yield* readRun(runId);
          if (run === undefined || !from.includes(run.state)) return false;
          if (!MOVES[run.state].includes(to)) {
            return yield* refuse(
              "wrong-status",
              `The run can't go from "${run.state}" to "${to}".`,
            );
          }
          const { ended, goal, ...rest } = values;
          const works = run.state === "first-questions" || run.state === "running";
          let state = to;
          if ((to === "ended" || to === "rework") && (works || run.state === "closed")) {
            const [waiting] = yield* sql`
              SELECT 1 FROM initiative_run_decisions
              WHERE run_id = ${runId} AND rework_state IN ('waiting', 'ready') LIMIT 1
            `;
            state = waiting === undefined ? "ended" : "rework";
          }
          const ends = works && (state === "ended" || state === "rework");
          if (ends && ended === undefined) {
            return yield* refuse("invalid", "Say why the run ended.");
          }
          const resumes = state === "running" && !works;
          const at = yield* now;
          const next: StoredRun = {
            ...run,
            // Closing the interview or going on with the run drops a finish.
            ...(state === run.state ? {} : { finish: null }),
            ...given(rest),
            ...(goal === undefined ? {} : { goal: yield* checkGoal(goal) }),
            state,
            // Closing and reopening keep why the run ended.
            ...(ended !== undefined && (ends || (state === run.state && !works))
              ? { endReason: ended.reason, endDetail: ended.detail ?? null }
              : {}),
            ...(ends ? { endedAt: at } : {}),
            ...(state === "first-questions" ? {} : { questionsUntil: null }),
            ...(resumes
              ? {
                  endedAt: null,
                  endReason: null,
                  endDetail: null,
                  idleAskedAt: null,
                  activeSince: at,
                }
              : {}),
          };
          yield* noteChange(
            runId,
            yield* saveRow(
              (columns) => sql`UPDATE initiative_runs SET ${columns} WHERE run_id = ${runId}`,
              yield* encodeRun(run),
              yield* encodeRun(next),
              RUN_BOOKKEEPING,
            ),
          );
          return true;
        }),
      );
    },
  );

  const readRecordingRun = Effect.fnUntraced(function* ({ threadId, runId }: RecordInput) {
    if (threadId !== null) return (yield* readOpenRunOf(threadId)) ?? (yield* noOpenRun());
    if (runId === undefined) return yield* refuse("invalid", "Name the run.");
    const run = yield* readRun(runId);
    return run === undefined || run.state === "finished" ? yield* noOpenRun() : run;
  });

  const record: InitiativeRunStore["Service"]["record"] = Effect.fn("InitiativeRunStore.record")(
    function* (input) {
      return yield* changing(
        Effect.gen(function* () {
          const { threadId, request, pullRequestKey } = input;
          const byAgent = input.source === "agent";
          const run = yield* readRecordingRun(input);
          const { runId, coordinatorThreadId: initiativeId } = run;
          const tasks = yield* readTasks(initiativeId);
          const isReviewer = threadId !== null && threadId === run.reviewThreadId;
          const namesTasks = threadId === null || threadId === initiativeId || isReviewer;
          const taskIds = namesTasks && input.taskIds ? union(input.taskIds) : undefined;
          const { id, existing } = yield* findDecision(runId, input, taskIds);
          if (existing === undefined && input.id !== undefined) {
            return yield* refuse("not-found", "There is no decision with this id in this run.");
          }
          const wasPermission = existing !== undefined && isPermission(existing);
          // The user may have allowed it before the check was done. Only finishing tells anyone.
          const corrects =
            isReviewer &&
            byAgent &&
            wasPermission &&
            (input.kind ?? "decision") === "decision" &&
            input.undoable === false &&
            (existing.answer === null || existing.round === run.round);
          if (existing !== undefined && existing.answer !== null && !corrects) {
            return {
              outcome: "answered" as const,
              decision: withWorkersTasks(existing, tasks),
              replaced: null,
            };
          }
          if (
            isReviewer &&
            byAgent &&
            existing !== undefined &&
            !corrects &&
            existing.source !== "reviewer" &&
            existing.threadId !== threadId
          ) {
            return yield* refuse(
              "invalid",
              "Another agent saved this and could change it back. Save what you found as a finding of its own: a new item without this id, with a differently worded question. Only an action that can't be undone is corrected by its id, with kind decision, undoable false, consequence and confidence.",
            );
          }
          if (isReviewer && byAgent && existing === undefined && input.question !== undefined) {
            const mislabeled = decisionsMeant(
              (yield* readDecisions(runId)).filter(isPermission),
              input.question,
              undefined,
            ).find(({ answer, round }) => answer === null || round === run.round);
            if (mislabeled !== undefined) {
              return yield* refuse(
                "invalid",
                `This would leave the prepared action as it is, and the user could still allow it. Pass its id: ${mislabeled.decisionId}.`,
              );
            }
          }
          const answersCaught = byAgent && existing?.source === "question";
          // T3 Code tells the agent to do this when the question needs the user after all.
          const leavesCaught =
            answersCaught &&
            input.id !== undefined &&
            input.kind === "left-for-you" &&
            input.choice === undefined &&
            existing.choice === null;
          // What the user was asked stays as it was asked.
          const saying: RecordInput = answersCaught
            ? {
                ...input,
                question: undefined,
                header: undefined,
                kind: leavesCaught ? "left-for-you" : undefined,
                important: undefined,
              }
            : input;
          if (
            byAgent &&
            [saying.kind, existing?.kind].some(
              (kind) => kind === "problem" || kind === "fundamental",
            )
          ) {
            return yield* refuse(
              "invalid",
              "Only T3 Code can save or change a problem or a fundamental question.",
            );
          }
          if (
            byAgent &&
            !leavesCaught &&
            existing?.kind === "decision" &&
            saying.kind === "left-for-you"
          ) {
            return yield* refuse(
              "invalid",
              "A decision can't become something left for the user. Save that as a new item with a differently worded question.",
            );
          }
          const asksPermission = byAgent && input.kind === "permission";
          if (
            byAgent &&
            ((asksPermission &&
              (existing?.kind === "decision" || existing?.source === "question")) ||
              (wasPermission && saying.kind === "decision" && !corrects))
          ) {
            return yield* refuse(
              "invalid",
              `${asksPermission ? "A decision can't become a permission" : "A permission can't become a decision"}. Save that as a new item with a differently worded question.`,
            );
          }
          if (threadId !== null && taskIds !== undefined) {
            const unknown = taskIds.filter((taskId) => !tasks.some((task) => task.id === taskId));
            if (unknown.length > 0) {
              return yield* refuse(
                "invalid",
                `This initiative has no such tasks: ${unknown.join(", ")}.`,
              );
            }
          }
          const {
            consequence,
            group,
            context,
            gaps,
            options: passedOptions,
            ...texts
          } = yield* checkTexts(saying);
          const isPermitted =
            asksPermission || (wasPermission && saying.kind === undefined && !corrects);
          const decides =
            byAgent &&
            existing?.kind === "left-for-you" &&
            !wasPermission &&
            texts.choice !== undefined;
          const kind =
            isPermitted || saying.kind === "permission"
              ? "left-for-you"
              : corrects
                ? "decision"
                : (saying.kind ?? (decides ? "decision" : (existing?.kind ?? "decision")));
          const undoable = input.undoable ?? existing?.undoable ?? null;
          const saidNow = consequence ?? splitConsequence(texts.reason ?? null).consequence;
          const saidConsequence =
            saidNow ??
            (texts.reason === undefined
              ? splitConsequence(existing?.reason ?? null).consequence
              : null);
          if (isPermitted && (undoable !== true || saidConsequence !== null)) {
            return yield* refuse("invalid", ONLY_UNDOABLE);
          }
          if (!isPermitted && group) {
            return yield* refuse(
              "invalid",
              "Only permissions can be in a group. Leave out group: each decision needs its own answer.",
            );
          }
          if (kind === "decision" && undoable === true && saidNow !== null) {
            return yield* refuse(
              "invalid",
              "consequence says what can't be undone, but undoable is true. Pass undoable false, or leave out consequence.",
            );
          }
          const had = splitEvidence(existing?.evidence ?? null);
          const says = splitEvidence(texts.evidence ?? null);
          const savedContext = context ?? says.context ?? had.context;
          const options =
            passedOptions === undefined || !answersCaught
              ? passedOptions
              : existing.options.map((asked) => {
                  const found = findOption(passedOptions, asked.label);
                  const isItsOwn =
                    found !== undefined && findOption(existing.options, found.label) === asked;
                  const same = isItsOwn ? found : undefined;
                  const { label, description } = asked;
                  return same === undefined ? asked : { ...same, label, description };
                });
          // The user still has to look at this rework, with the pull requests it holds.
          const isReworked = byAgent && existing != null && existing.reworkState !== null;
          // An agent can't keep a choice it wasn't sure about among the small ones.
          const isUnsure =
            byAgent && kind === "decision" && (input.confidence ?? existing?.confidence) === "low";
          const passed = given({
            ...texts,
            options,
            evidence:
              context === undefined && gaps === undefined && texts.evidence === undefined
                ? undefined
                : withDetails(
                    {
                      context: savedContext,
                      gaps: gaps === undefined ? (says.gaps ?? had.gaps) : gaps || null,
                    },
                    texts.evidence === undefined ? had.evidence : says.evidence,
                  ),
            // Only agents say what can't be undone. T3's own rows keep their reason as it is.
            reason:
              !byAgent || (kind === "left-for-you" && consequence === undefined)
                ? texts.reason
                : (withConsequence(
                    undoable === true && kind === "decision" ? null : saidConsequence,
                    texts.reason ?? existing?.reason ?? null,
                  ) ?? undefined),
            header: isPermitted
              ? group === undefined && wasPermission
                ? undefined
                : group || NO_PERMISSION_GROUP
              : wasPermission
                ? ""
                : saying.header,
            confidence: input.confidence,
            undoable: input.undoable,
            important: isUnsure || (isReworked && !saying.important ? undefined : saying.important),
            // The same tasks in another order are no change.
            taskIds:
              isReworked || (taskIds && sameTasks(existing?.taskIds ?? null, taskIds))
                ? undefined
                : taskIds,
            prKey: pullRequestKey && keyOf(pullRequestKey),
            questionState: input.questionState,
            requestId: request?.requestId,
            askedRunId: request?.runId,
            plainText: request?.plainText,
          });
          const { question = existing?.question } = passed;
          const missing: Array<string> =
            existing?.kind === kind && !answersCaught && isPermitted === wasPermission
              ? []
              : missingFields(byAgent ? (isPermitted ? "permission" : kind) : "left-for-you", {
                  ...existing,
                  ...passed,
                  context: savedContext,
                  reason: texts.reason ?? existing?.reason,
                });
          if (byAgent && kind === "decision" && undoable === false && saidConsequence === null) {
            missing.push("consequence");
          }
          const choosesAmong =
            options ?? (existing?.options.some(hasOptionDetails) ? existing.options : []);
          const problems = [
            ...(missing.length === 0 ? [] : [`Missing: ${missing.join(", ")}.`]),
            ...(!byAgent || !passedOptions?.length
              ? []
              : answersCaught
                ? detailProblems(passedOptions)
                : optionProblems(passedOptions)),
            ...(!byAgent ||
            answersCaught ||
            kind !== "decision" ||
            choosesAmong.length === 0 ||
            (passedOptions === undefined && texts.choice === undefined)
              ? []
              : choiceProblems(choosesAmong, texts.choice ?? existing?.choice)),
            // A rework replaced the choice, so what is built now is another one.
            ...(!byAgent || isReworked || passedOptions === undefined
              ? []
              : sizeProblems(
                  options ?? [],
                  texts.choice ?? existing?.choice,
                  answersCaught ? existing.options : [],
                )),
          ];
          if (problems.length > 0 || id === null || question === undefined) {
            return yield* refuse("invalid", problems.join(" "));
          }
          if (byAgent && existing?.source === "reviewer" && !isReviewer) {
            const lost = splitConsequence(existing.reason).consequence;
            const weakens =
              (undoable === true && existing.undoable !== true) ||
              kind !== existing.kind ||
              isPermitted !== wasPermission ||
              question !== existing.question ||
              (passed.choice ?? existing.choice) !== existing.choice ||
              passed.taskIds !== undefined ||
              (options !== undefined && !Equal.equals(options, existing.options)) ||
              (lost !== null &&
                splitConsequence(passed.reason ?? existing.reason).consequence !== lost);
            if (weakens) {
              return yield* refuse(
                "invalid",
                "The independent check found this, so only it can change what was found and whether it can be undone. Save what you think as a new item with a differently worded question.",
              );
            }
          }

          if (existing !== undefined) {
            const readCovers = Effect.gen(function* () {
              return reviewCovers(
                yield* readPullRequests(sql`run_id = ${runId}`),
                yield* readDecisions(runId),
              );
            });
            const isCovered = corrects && run.reviewCovers === (yield* readCovers);
            yield* noteChange(
              runId,
              yield* saveRow(
                // The user is asked again about what changed since the last interview.
                (columns) => sql`
                  UPDATE initiative_run_decisions SET round = ${run.round}, ${columns}
                  WHERE run_id = ${runId} AND decision_id = ${existing.decisionId}
                `,
                yield* encodeDecision(existing),
                yield* encodeDecision({
                  ...existing,
                  ...passed,
                  kind,
                  ...(corrects
                    ? {
                        source: "reviewer" as const,
                        answer: null,
                        answerText: null,
                        answeredAt: null,
                      }
                    : {}),
                }),
              ),
            );
            // What the check corrected itself needs no second check.
            if (isCovered) {
              yield* sql`
                UPDATE initiative_runs SET review_covers = ${yield* readCovers}
                WHERE run_id = ${runId}
              `;
            }
            const updated = yield* readDecision(runId, existing.decisionId);
            return {
              outcome: "updated" as const,
              decision: withWorkersTasks(updated!, tasks),
              replaced: updated!.choice === existing.choice ? null : existing.choice,
            };
          }

          // Refusing a caught question would leave its agent waiting for the user.
          if (kind !== "problem" && kind !== "fundamental" && input.source !== "question") {
            const [saved] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS "count" FROM initiative_run_decisions WHERE run_id = ${runId}
            `;
            if (saved!.count >= INITIATIVE_RUN_DECISIONS_MAX) {
              return yield* refuse("invalid", "This run already has 500 saved items.");
            }
          }
          const directWorker =
            threadId === null ? null : yield* directWorkerOf(initiativeId, threadId);
          // The reviewer judges all pull requests, so what its helpers decide can touch any too.
          const workerThreadId =
            isReviewer || directWorker === run.reviewThreadId ? null : directWorker;
          const workersTasks = tasksOfWorker(tasks, workerThreadId);
          const at = yield* now;
          const decision: StoredDecision = {
            runId,
            decisionId: id,
            coordinatorThreadId: initiativeId,
            round: run.round,
            important: true,
            source: byAgent && isReviewer ? "reviewer" : input.source,
            threadId,
            workerThreadId,
            taskIds: workersTasks.length === 0 ? null : workersTasks,
            header: "",
            options: [],
            choice: null,
            reason: null,
            evidence: null,
            confidence: null,
            undoable: null,
            requestId: null,
            askedRunId: null,
            plainText: null,
            questionState: null,
            prKey: null,
            answer: null,
            answerText: null,
            answeredAt: null,
            changedTo: null,
            reworkState: null,
            pick: null,
            createdAt: at,
            updatedAt: at,
            ...passed,
            kind,
            question,
          };
          yield* sql`
            INSERT INTO initiative_run_decisions
            ${sql.insert(toColumns(yield* encodeDecision(decision)))}
          `;
          yield* noteChange(runId, true);
          return { outcome: "added" as const, decision, replaced: null };
        }),
      );
    },
  );

  const updateDecision: InitiativeRunStore["Service"]["updateDecision"] = Effect.fn(
    "InitiativeRunStore.updateDecision",
  )(function* (runId, id, values) {
    return yield* changing(
      Effect.gen(function* () {
        const existing = yield* readDecision(runId, id);
        if (existing === undefined) return null;
        yield* noteChange(
          runId,
          yield* saveRow(
            (columns) => sql`
              UPDATE initiative_run_decisions SET ${columns}
              WHERE run_id = ${runId} AND decision_id = ${id}
            `,
            yield* encodeDecision(existing),
            yield* encodeDecision({ ...existing, ...values }),
          ),
        );
        const updated = yield* readDecision(runId, id);
        return withWorkersTasks(updated!, yield* readTasks(existing.coordinatorThreadId));
      }),
    );
  });

  const removeQuestion: InitiativeRunStore["Service"]["removeQuestion"] = Effect.fn(
    "InitiativeRunStore.removeQuestion",
  )(function* (runId, requestId) {
    yield* changing(
      Effect.gen(function* () {
        const removed = yield* sql`
          DELETE FROM initiative_run_decisions
          WHERE run_id = ${runId} AND request_id = ${requestId} AND source = 'question'
            AND answer IS NULL AND rework_state IS NULL
          RETURNING decision_id
        `;
        yield* noteChange(runId, removed.length > 0 ? true : null);
      }),
    );
  });

  const joinPullRequest: InitiativeRunStore["Service"]["joinPullRequest"] = Effect.fn(
    "InitiativeRunStore.joinPullRequest",
  )(function* ({ threadId, url, ...input }) {
    return yield* changing(
      Effect.gen(function* () {
        const run = yield* readOpenRunOf(threadId);
        if (run === null) return null;
        const { runId, coordinatorThreadId: initiativeId } = run;
        const { host, repository, number } = input;
        const key = {
          runId,
          ...keyOf({ host, repository, number, url }),
        };
        const [existing] = yield* readPullRequests(isPullRequest(key));
        const directWorker = yield* directWorkerOf(initiativeId, threadId);
        // The reviewer looks at every pull request, so its joining says nothing about whose it is.
        const workerId = directWorker === run.reviewThreadId ? null : directWorker;
        const workerIds = workerId === null ? [] : [workerId];
        const taskIds = tasksOfWorker(yield* readTasks(initiativeId), workerId);
        let saved: boolean | null = true;
        if (existing === undefined) {
          const at = yield* now;
          const pullRequest: StoredRunPullRequest = {
            ...key,
            coordinatorThreadId: initiativeId,
            projectId: input.projectId,
            url,
            headBranch: input.headBranch ?? null,
            baseBranch: input.baseBranch ?? null,
            headSha: input.headSha ?? null,
            earlierHeads: [],
            belowNumber: null,
            belowNumbers: [],
            threadId: directWorker ?? threadId,
            taskId: taskIds.length === 1 ? taskIds[0]! : null,
            workerIds,
            taskIds,
            state: input.state ?? "held",
            notDraft: input.notDraft ?? false,
            userReadied: input.userReadied ?? false,
            userMerged: null,
            releasedAt: null,
            readyAt: null,
            readyError: null,
            seenState: null,
            seenDraft: null,
            seenAt: null,
            createdAt: at,
            updatedAt: at,
          };
          yield* sql`
            INSERT INTO initiative_run_pull_requests
            ${sql.insert(toColumns(yield* encodePullRequest(pullRequest)))}
          `;
        } else {
          saved = yield* savePullRequest(existing, {
            ...existing,
            headBranch: existing.headBranch ?? input.headBranch ?? null,
            baseBranch: existing.baseBranch ?? input.baseBranch ?? null,
            headSha: existing.headSha ?? input.headSha ?? null,
            workerIds: union(existing.workerIds, workerIds),
            taskIds: union(existing.taskIds, taskIds),
          });
        }
        yield* noteChange(runId, saved, yield* restack(key));
        const [joined] = yield* readPullRequests(isPullRequest(key));
        return joined!;
      }),
    );
  });

  const updatePullRequest: InitiativeRunStore["Service"]["updatePullRequest"] = Effect.fn(
    "InitiativeRunStore.updatePullRequest",
  )(function* ({ runId, ...input }, { state, ...values }) {
    const key = { runId, ...keyOf(input) };
    return yield* changing(
      Effect.gen(function* () {
        const [existing] = yield* readPullRequests(isPullRequest(key));
        if (existing === undefined) return null;
        const saved = yield* savePullRequest(existing, {
          ...existing,
          ...given(values),
          ...(state === "released" && existing.state === "held"
            ? { state, releasedAt: yield* now }
            : state === "held" && existing.state === "released"
              ? { state }
              : {}),
        });
        yield* noteChange(runId, saved, yield* restack(key));
        const [updated] = yield* readPullRequests(isPullRequest(key));
        return updated!;
      }),
    );
  });

  const transact: InitiativeRunStore["Service"]["transact"] = Effect.fn(
    "InitiativeRunStore.transact",
  )(function* <A, E>(runId: InitiativeRunId, change: Effect.Effect<A, E>) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const around = yield* Transacting;
          const result = yield* change.pipe(
            Effect.provideService(Transacting, new Set([...around, runId])),
          );
          if (around.has(runId)) return result;
          const raised = yield* sql`
            UPDATE initiative_runs SET revision = revision + 1, updated_at = ${yield* now}
            WHERE run_id = ${runId} RETURNING run_id
          `;
          if (raised.length === 0) {
            return yield* refuse("not-found", "This autonomous run no longer exists.");
          }
          if (around.size === 0) yield* sql.afterCommit(notifyChanged);
          return result;
        }),
      )
      .pipe(
        // SQLite ends the whole transaction itself on a full disk, and with it any savepoint.
        Effect.catchCause((cause) => {
          const isDefect = cause.reasons.some(Cause.isDieReason);
          const isDatabase = cause.reasons.every(
            (reason) =>
              (Cause.isDieReason(reason) && SqlError.isSqlError(reason.defect)) ||
              (Cause.isFailReason(reason) && SqlError.isSqlError(reason.error)),
          );
          return isDefect && isDatabase
            ? Effect.fail(saveFailed(Cause.squash(cause)))
            : Effect.failCause(cause);
        }),
        Effect.catchIf(SqlError.isSqlError, (error) => Effect.fail(saveFailed(error))),
        Effect.uninterruptible,
      );
  });

  return InitiativeRunStore.of({
    current,
    forThread,
    decisions,
    pullRequests,
    open,
    move,
    record,
    updateDecision,
    removeQuestion,
    joinPullRequest,
    updatePullRequest,
    held,
    transact,
    changes: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
  });
});

export const layer = Layer.effect(InitiativeRunStore, make);
