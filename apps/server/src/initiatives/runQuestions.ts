import { CommandId, type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunDecisionId } from "@t3tools/contracts/initiativeRun";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { ProjectionStoreReadError } from "../orchestration-v2/ProjectionStore.ts";

/** Of one thread, before the user has to look at it. */
const ANSWERS_WITHOUT_USER_MAX = 10;

const isProjectionReadError = Schema.is(ProjectionStoreReadError);

export const ANSWER_COMMAND_PREFIX = "initiative-run-answer:";

/** A restart turns a question answered inside its turn into one answered with a message. */
export const runAnswerCommandId = (
  { id }: Pick<OrchestrationV2RuntimeRequest, "id">,
  type: "live" | "message",
) => CommandId.make(`${ANSWER_COMMAND_PREFIX}${id}:${type}`);

/** Whether T3 Code's own answer failed only because something couldn't be read, so it can be tried again. */
export const isUnreadRunAnswer = (commandId: CommandId, error: unknown) => {
  if (!commandId.startsWith(ANSWER_COMMAND_PREFIX)) return false;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (SqlError.isSqlError(cause) || isProjectionReadError(cause)) return true;
  }
  return false;
};

export const answerMessageId = (requestId: string) => `async-answer:${requestId}`;
export const deliveryFailureItemId = (requestId: RuntimeRequestId | string) =>
  `turn-item:runtime-request-delivery-failure:${requestId}`;

const decideYourself = (id: InitiativeRunDecisionId) =>
  `The user is away and has asked you to decide this yourself. Pick the best option, go on, and save the choice with initiative_run_record, id "${id}": what this is about in context, your judgment of each option under the label you gave it, what you chose, why, how sure you are and what that rests on, and whether it can be undone. If it can't, say in consequence what can't be undone later. Don't do more than your task because of this answer. If this needs a password, key or sign-in, leave that part out and save it as left-for-you.`;

const takesText = (question: OrchestrationV2UserInputQuestion) =>
  question.allowCustomAnswer !== false &&
  !(
    question.multiSelect === true &&
    question.required === true &&
    question.minSelections !== undefined
  );

const optionsToPick = ({
  options,
  multiSelect,
  minSelections = 1,
}: OrchestrationV2UserInputQuestion) => {
  const recommended = options.filter(({ label }) => /\(recommended\)/i.test(label));
  if (multiSelect !== true) return [recommended[0] ?? options[0]!];
  const others = options.filter((option) => !recommended.includes(option));
  const picked = [
    ...recommended,
    ...others.slice(0, Math.max(0, minSelections - recommended.length)),
  ];
  return options.filter((option) => picked.includes(option));
};

/** What T3 Code answers for the user, and the choice when it had to pick an option itself. */
export const answerFor = (
  question: OrchestrationV2UserInputQuestion,
  id: InitiativeRunDecisionId,
): {
  readonly answer: string | ReadonlyArray<string>;
  readonly choice?: string;
} => {
  if (takesText(question)) return { answer: decideYourself(id) };
  const picked = optionsToPick(question);
  const values = picked.map(({ value, label }) => value ?? label);
  return {
    answer: question.multiSelect === true ? values : values[0]!,
    choice: picked.map(({ label }) => label).join(", "),
  };
};

/** Why a question waits for the user although the run goes on without them, or null. */
export const waitsForUser = ({
  request,
  questions,
  answeredSinceMessage,
  repeatsInText,
}: {
  readonly request: Pick<OrchestrationV2RuntimeRequest, "responseCapability">;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /** The questions T3 Code answered in this thread since somebody else wrote to it. */
  readonly answeredSinceMessage: number;
  /** The thread's last two turns also ended with a question in plain text that T3 Code answered. */
  readonly repeatsInText: boolean;
}) => {
  if (request.responseCapability.type === "not_resumable") return "not-resumable";
  if (questions.some(({ maybeSecret }) => maybeSecret === true)) return "maybe-secret";
  if (answeredSinceMessage >= ANSWERS_WITHOUT_USER_MAX) return "too-many";
  if (repeatsInText) return "repeats-in-text";
  const canAnswer = (question: OrchestrationV2UserInputQuestion) =>
    takesText(question) ||
    question.options.length >= (question.multiSelect === true ? (question.minSelections ?? 1) : 1);
  return questions.length > 0 && questions.every(canAnswer) ? null : "no-possible-answer";
};
