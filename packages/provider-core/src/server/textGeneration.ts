import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { BranchNamingOptions } from "@t3tools/contracts/settings";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** Limits the model's answer, and separately any wait for a provider update. Startup is not counted. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  /** Titles of the existing threads the message names by chip, link, or id. */
  referencedThreadTitles?: ReadonlyArray<string> | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
  /** The model would not title the thread, so `title` is not one. */
  declined?: boolean | undefined;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

interface AskedQuestion {
  readonly question: string;
  readonly context?: string | undefined;
}

export interface WaitingQuestionsInput {
  cwd: string;
  finalReply: string;
  /** Replies nobody has responded to since, oldest first. */
  earlierReplies: ReadonlyArray<string>;
  /** Questions that other agents of the same work already have open. They are left out. */
  openQuestions: ReadonlyArray<AskedQuestion>;
  /** Whether the user approves new tasks with a button, so that a reply about it asks nothing. */
  approvesTasksInApp: boolean;
  /** Whether a coordinator gave the agent its work and can settle some questions itself. */
  hasCoordinator: boolean;
  /** What this thread already asks the user, found in its earlier replies. */
  shownQuestions: ReadonlyArray<AskedQuestion>;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface WaitingQuestionsResult {
  /** Empty when the agent isn't waiting for its user. */
  questions: ReadonlyArray<{
    header: string;
    question: string;
    /** What the user needs to know to answer. Missing when the question is clear alone. */
    context?: string;
    options: ReadonlyArray<{ label: string; description: string }>;
    /** The agent's coordinator can settle it, so the user needn't be asked first. */
    forCoordinator?: true;
  }>;
  /** The positions in `shownQuestions` of those the agent no longer needs answered. */
  settled: ReadonlyArray<number>;
}

/** Where a task stood when the run started, as T3 saved it itself. */
export type GoalFitBoard =
  | { readonly state: "unchanged" }
  /** With its text from then. */
  | { readonly state: "changed"; readonly title: string; readonly description: string }
  | { readonly state: "added-later" };

export interface GoalFitInput {
  cwd: string;
  /** Of an initiative's autonomous run. */
  goal: string;
  /** Of a task that its coordinator proposed. */
  title: string;
  description: string;
  /** Null when T3 doesn't know. */
  board: GoalFitBoard | null;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface GoalFitResult {
  inside: boolean;
  reason: string;
}

export interface MergeInstructionInput {
  cwd: string;
  modelSelection: ModelSelection;
  projectId?: ProjectId;
  instruction: string;
  previous: string;
  context: readonly string[];
  automatic: boolean;
  later: readonly string[];
  pullRequests: ReadonlyArray<{
    host: string;
    repository: string;
    number: number;
    expectedBaseBranch: string;
    expectedHeadSha: string;
  }>;
}

export interface ProviderTextGeneration {
  readonly judgeMergeInstruction: (input: MergeInstructionInput) => Effect.Effect<
    {
      readonly decisions: ReadonlyArray<{
        readonly number: number;
        readonly verdict: "yes" | "no" | "unsure";
      }>;
    },
    TextGenerationError
  >;

  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;

  readonly findWaitingQuestions: (
    input: WaitingQuestionsInput,
  ) => Effect.Effect<WaitingQuestionsResult, TextGenerationError>;

  /** Never answered by another model than the one asked for. */
  readonly judgeGoalFit: (input: GoalFitInput) => Effect.Effect<GoalFitResult, TextGenerationError>;
}
