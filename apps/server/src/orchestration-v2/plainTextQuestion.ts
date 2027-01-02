import {
  CommandId,
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { MAX_EARLIER_REPLIES_LENGTH } from "@t3tools/provider-core/server/waitingQuestion";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  isPlainTextQuestionId,
  PLAIN_TEXT_QUESTION_REQUEST_PREFIX,
} from "@t3tools/shared/plainTextQuestion";
import * as DateTime from "effect/DateTime";

export const PLAIN_TEXT_QUESTION_COMMAND_PREFIX = "server:plain-text-question:";

export const plainTextQuestionIds = (runId: RunId) => ({
  commandId: CommandId.make(`${PLAIN_TEXT_QUESTION_COMMAND_PREFIX}${runId}`),
  requestId: RuntimeRequestId.make(`${PLAIN_TEXT_QUESTION_REQUEST_PREFIX}${runId}`),
  nodeId: NodeId.make(`node:plain-text-question:${runId}`),
  turnItemId: TurnItemId.make(`turn-item:plain-text-question:${runId}`),
});

export const plainTextQuestionClearId = (requestId: RuntimeRequestId) =>
  CommandId.make(`server:plain-text-question-clear:${requestId}`);

/** How a found question ends that is settled or asked again in a new request. The user dismisses with "cancel". */
export const CLOSED_BY_T3 = "decline";

/** T3 Code repeats these under the same id, so a refusal must not be the answer for good. */
export const leavesNoReceipt = (command: OrchestrationV2ServerCommand) =>
  command.type === "plain_text_question.record" ||
  (command.type === "thread.user-input.dismiss" &&
    isPlainTextQuestionId(command.requestId) &&
    command.commandId === plainTextQuestionClearId(command.requestId));

type Runs = ReadonlyArray<OrchestrationV2Run>;
type Messages = ReadonlyArray<OrchestrationV2ConversationMessage>;

const isIdleCompaction = (message: OrchestrationV2ConversationMessage) =>
  message.idleCompaction !== undefined || idleCompactionOf(message) !== undefined;

const neverStarted = (run: OrchestrationV2Run) =>
  run.status === "cancelled" && run.startedAt === null;

const withoutIdleCompactions = (runs: Runs, messages: Messages) => {
  const compactions = new Set(messages.filter(isIdleCompaction).map((message) => message.id));
  return runs.filter((run) => !compactions.has(run.userMessageId));
};

export const latestRealRun = (runs: Runs, messages: Messages) =>
  latestExecutedRun(withoutIdleCompactions(runs, messages));

/** The runs whose replies can matter, the latest first. */
export const runsToRead = (runs: Runs, messages: Messages) =>
  withoutIdleCompactions(runs, messages)
    .filter((run) => run.status !== "queued" && !neverStarted(run))
    .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));

type Role = "coordinator" | "worker";

/**
 * Whose rules decide what answers a thread. In a supervised run only the user answers a worker,
 * as is always so for a coordinator.
 */
export const answeredAs = (role: Role, isSupervised: boolean): Role =>
  isSupervised ? "coordinator" : role;

/** An answer to this question resolves it by itself, so one that is a message was to another. */
const answersOtherRequest = ({ id }: OrchestrationV2ConversationMessage) =>
  /^(async-answer|approval-feedback):/.test(id);

/**
 * Whether the thread went on after the turn that asked this, or that turn is gone. Workers'
 * reports keep starting a coordinator's turns, so there only the user's message counts, and any
 * other turn is judged by its reply.
 */
export const isOvertaken = (
  asking: OrchestrationV2Run | null,
  runs: Runs,
  messages: Messages,
  role: Role,
  /** Whoever gets a question that the coordinator had first hasn't always seen later turns. */
  askedOf?: OrchestrationV2RuntimeRequest["askedOf"],
) =>
  asking === null ||
  asking.status === "rolled_back" ||
  withoutIdleCompactions(runs, messages).some(
    (run) =>
      run.ordinal > asking.ordinal &&
      // It can still be removed, and nothing would find the question again.
      run.status !== "queued" &&
      !neverStarted(run) &&
      ((role === "worker" && askedOf === undefined) ||
        messages.some(
          (message) =>
            message.runId === run.id &&
            !(askedOf !== undefined && answersOtherRequest(message)) &&
            someoneWrote(message, run, askedOf === "coordinator" ? "worker" : role),
        )),
  );

/**
 * Whether this message can answer the thread, rather than one of T3 Code or a schedule. A
 * coordinator's can only come from the user: its workers write to it too.
 */
const someoneWrote = (
  message: OrchestrationV2ConversationMessage,
  run: OrchestrationV2Run | undefined,
  role: Role,
) => {
  if (message.role !== "user") return false;
  if (run?.manualContinuationOfRunId !== undefined) return true;
  if (run !== undefined && (run.status === "rolled_back" || neverStarted(run))) return false;
  const continuesByItself =
    run?.usageLimitContinuationOfRunId !== undefined ||
    run?.restartContinuationOfRunId !== undefined;
  if (continuesByItself && run.userMessageId === message.id) return false;
  if (role === "coordinator" && message.createdBy === "agent") return false;
  return (
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.scheduledTaskId === undefined &&
    !isIdleCompaction(message)
  );
};

/** When someone last wrote to the thread, in milliseconds, as far as these runs go back. */
export const lastWrittenAt = (runs: Runs, messages: Messages, role: Role) => {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  return Math.max(
    ...messages
      .filter((message) =>
        someoneWrote(
          message,
          message.runId === null ? undefined : runsById.get(message.runId),
          role,
        ),
      )
      .map((message) => DateTime.toEpochMillis(message.createdAt)),
  );
};

interface Turns {
  readonly runs: Runs;
  readonly messages: Messages;
  readonly replies: ReadonlyMap<RunId, string>;
  /** "cleared" by T3 Code, or "done" for any other turn that was looked at. */
  readonly checked: ReadonlyMap<RunId, "no" | "cleared" | "done">;
  readonly role: Role;
}

/** What the agent said since someone last wrote and since a question was last looked for, latest first. */
export const unreadReplies = ({ runs, messages, replies, checked, role }: Turns) => {
  const lastWritten = lastWrittenAt(runs, messages, role);
  const unread: Array<{ readonly run: OrchestrationV2Run; readonly reply: string }> = [];
  for (const run of runsToRead(runs, messages)) {
    if (run.completedAt !== null && DateTime.toEpochMillis(run.completedAt) < lastWritten) break;
    if (checked.get(run.id) === "done") break;
    const reply = run.status === "completed" ? replies.get(run.id) : undefined;
    if (reply !== undefined && reply.trim() !== "") unread.push({ run, reply });
  }
  return unread;
};

export const repliesToRead = (turns: Turns) => {
  const [finalReply, ...earlier] = unreadReplies(turns).map(({ reply }) => reply);
  if (finalReply === undefined) return null;
  // Later reports can answer the question, but too many of them would crowd it out of the prompt.
  const fits = earlier.reduce((sum, { length }) => sum + length, 0) <= MAX_EARLIER_REPLIES_LENGTH;
  return {
    finalReply,
    earlierReplies: (fits ? earlier : earlier.filter(mayContainQuestion)).toReversed(),
  };
};

/** By hand, because a pattern with a backreference takes quadratic time on backticks without a pair. */
const withoutInlineCode = (paragraph: string) => {
  const runs = Array.from(paragraph.matchAll(/`+/g), ({ 0: { length }, index }) => ({
    index,
    length,
  }));
  const lastOfLength = new Map(runs.map(({ length }, position) => [length, position]));
  let prose = "";
  let end = 0;
  for (let opening = 0; opening < runs.length; opening += 1) {
    const { index, length } = runs[opening]!;
    if (lastOfLength.get(length)! <= opening) continue;
    let closing = opening + 1;
    while (runs[closing]!.length !== length) closing += 1;
    prose += `${paragraph.slice(end, index)} `;
    end = runs[closing]!.index + length;
    opening = closing;
  }
  return prose + paragraph.slice(end);
};

/** The text without code, with single spaces, so that the patterns below stay fast. */
const proseOf = (text: string) => {
  const kept: Array<string> = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const [, marks, rest] = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*(`{3,}|~{3,})(.*)$/s.exec(line) ?? [];
    if (fence !== null) {
      if (marks?.startsWith(fence) && rest?.trim() === "") fence = null;
      continue;
    }
    // Backticks after the marks make it inline code.
    if (marks !== undefined && !(marks.startsWith("`") && rest?.includes("`"))) {
      fence = marks;
      continue;
    }
    kept.push(line);
  }
  return kept
    .join("\n")
    .split(/\n\s*\n/)
    .map(withoutInlineCode)
    .join("\n\n")
    .replace(/[^\S\n]+/g, " ");
};

const QUESTION_MARK = /[？؟⸮]|\?(?=[^ -~\s]|[)\]}"'”’»*_~|>.,!:;]*(?:\s|$))/u;
const LETTERED_CHOICE =
  /^[ >*_\-(]*(?:[Oo]ption\s+)?([A-F])(?:[).:](?=[\s*_)]|$)|\*\*|__|\s+[-–—]\s)/gmu;
const NUMBERED_OPTION = /^[ >*_\-(]*option\s+\d/gimu;
const WAITING_PHRASES = new RegExp(
  [
    String.raw`let me know\b`,
    String.raw`tell me\b`,
    String.raw`which (?:one|option)\b`,
    String.raw`up to you\b`,
    String.raw`your (?:call|choice|decision|approval|go-ahead|input|answer)\b`,
    // Open-ended, so that "needs your key" counts too.
    "needs? you",
    String.raw`(?:awaiting|waiting (?:for|on)|wait for) (?:you|the (?:user|coordinator)\b|(?:an? |the )?(?:decision|approval|confirmation)\b)`,
    // "I need to fix it" is the agent's own work.
    String.raw`I(?:'d|'ll| would| will)?(?: still| also)? need (?!to (?!(?:know|hear|have)\b))\S`,
    String.raw`I (?:don't|do not) have (?:the |any )?(?:access|permissions?)\b`,
    String.raw`(?:once|when|as soon as) I (?:have|get|hear)\b`,
    String.raw`(?:if|after|until|when|once) you(?:'ve| have| are|'re)? (?:agreed?|approved?|confirm(?:ed)?|decided?|repl(?:y|ied)|answer(?:ed)?|choose|chosen|pick(?:ed)?|give|given|sen[dt]|tell|told|shared?|say|said|want|like|prefer|provided?|added?|ready|happy|ok(?:ay)?|fine)\b`,
    String.raw`(?:reply|answer|respond) with\b`,
    String.raw`(?:pick|choose) (?:one\b|between\b|[A-F](?:,| or) )`,
    String.raw`and I(?:'ll| will)\b`,
    String.raw`(?:send|give) me\b`,
    String.raw`say the word\b`,
    String.raw`(?:do|would) you (?:want|like|prefer)\b`,
    String.raw`want me to\b`,
    String.raw`(?:should|shall) I\b`,
    String.raw`please (?!(?:note|see|find|be aware)\b)`,
    String.raw`whether to\b`,
    String.raw`open (?:question|point|decision)s?\b`,
    String.raw`undecided\b`,
    String.raw`(?:decisions? needed|needs? a decision)\b`,
    String.raw`I (?:can't|cannot|can not|couldn't|could not)\b`,
    String.raw`before I (?:can )?(?:continue|proceed|go on|start|merge)\b`,
    String.raw`(?:can't|cannot|can not) (?:continue|proceed|go on)\b`,
    String.raw`blocked (?:on|until)\b`,
    String.raw`for you to (?:decide|choose|confirm)\b`,
  ]
    .map((phrase) => String.raw`\b${phrase}`)
    .join("|"),
  "iu",
);

/** Cheap and generous: decides only whether a reply is worth showing to a model. */
export const mayContainQuestion = (text: string) => {
  const prose = proseOf(text);
  return (
    QUESTION_MARK.test(prose) ||
    new Set(Array.from(prose.matchAll(LETTERED_CHOICE), ([, letter]) => letter)).size > 1 ||
    Array.from(prose.matchAll(NUMBERED_OPTION)).length > 1 ||
    WAITING_PHRASES.test(prose.replaceAll("’", "'").replace(/\s+/g, " "))
  );
};

/**
 * Puts the context into the text of questions that read the same, for an answer that names its
 * question by the text alone. Never save it as the question: its text has to stay the same.
 */
type AskedQuestion = Pick<OrchestrationV2UserInputQuestion, "question" | "context">;

/** Equal only for the same words about the same thing. A table "Orders" is not "orders". */
const askedKey = ({ question, context = "" }: AskedQuestion) =>
  JSON.stringify([question, context].map((text) => text.trim().replace(/\s+/g, " ")));

/**
 * What to show after a check: the shown questions that still wait, as they are, and the new ones.
 * An answer that lists an open question again adds nothing and settles nothing.
 */
export const joinQuestions = <Shown extends AskedQuestion, Found extends AskedQuestion>({
  shown,
  settled,
  found,
  openElsewhere,
}: {
  readonly shown: ReadonlyArray<Shown>;
  /** Positions in `shown`. */
  readonly settled: ReadonlyArray<number>;
  readonly found: ReadonlyArray<Found>;
  readonly openElsewhere: ReadonlyArray<AskedQuestion>;
}) => {
  const askedNow = new Set(found.map(askedKey));
  const waiting = shown.filter(
    (question, index) => !settled.includes(index) || askedNow.has(askedKey(question)),
  );
  const known = new Set([
    ...waiting.map(askedKey),
    // Without a context, the same words of another agent can be about something else.
    ...openElsewhere.filter(({ context }) => context !== undefined).map(askedKey),
  ]);
  return { waiting, added: found.filter((question) => !known.has(askedKey(question))) };
};

/** The question as an agent reads it above its answer. It can have asked in many more words. */
export const askedWithContext = ({ question, context }: AskedQuestion) =>
  context === undefined ? question : `${context} ${question}`;
