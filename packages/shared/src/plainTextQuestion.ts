import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";

export const PLAIN_TEXT_QUESTION_REQUEST_PREFIX = "runtime-request:plain-text-question:";

/** Whether T3 Code found this question in an agent's reply, instead of the agent asking it with a tool. */
export const isPlainTextQuestionId = (requestId: RuntimeRequestId) =>
  requestId.startsWith(PLAIN_TEXT_QUESTION_REQUEST_PREFIX);

/** Whether a thread's work waits for an answer. A question found in a reply holds up no later turn. */
export const waitsForRequest = (
  requests: ReadonlyArray<{ readonly id: RuntimeRequestId; readonly status: string }>,
) => requests.some(({ id, status }) => status === "pending" && !isPlainTextQuestionId(id));
