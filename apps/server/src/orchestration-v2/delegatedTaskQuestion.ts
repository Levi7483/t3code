import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";

/** What a parent is told when its delegated task asks a question. */
export function delegatedTaskQuestionNotice(input: {
  readonly taskId: string;
  readonly childThreadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly stillWorking: boolean;
  /**
   * Whether the parent coordinates an initiative, where the user already sees its workers'
   * questions. Null when that could not be read.
   */
  readonly coordinator: boolean | null;
}): string {
  const situation = input.stillWorking
    ? `Delegated task ${input.taskId} asked a question and is still working.`
    : `Delegated task ${input.taskId} is blocked on a question and cannot continue until it is answered.`;
  const answer = input.coordinator
    ? "Answer it with action respond only when the user already decided that same point. Otherwise leave it open and end your turn: the user sees it in this initiative and answers it there."
    : input.coordinator === null
      ? "Answer it with action respond only when the user already decided that same point; otherwise ask the user, then answer it."
      : "Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it.";
  return `${situation} Read it with t3_pending_request action read, threadId ${input.childThreadId}, and requestId ${input.requestId}. ${answer} If it is no longer pending, it was answered or dismissed.`;
}
