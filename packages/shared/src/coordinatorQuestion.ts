import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";

/** How a worker begins a question that only its coordinator has to settle. */
export const COORDINATOR_QUESTION_MARK = "For the coordinator:";

const isMarked = (text: string) =>
  text
    .replace(/^[\s*_#>]+/u, "")
    .toLowerCase()
    .startsWith(COORDINATOR_QUESTION_MARK.toLowerCase());

/** In a planned interview, headers begin with their position, such as "#5/12 Layout". */
const isOfInterview = (header: string) => /^\s*#\s*\d+\s*\//u.test(header);

/**
 * Whom an agent asks with its question tool, for its runtime request. A request goes to the user
 * unless every question in it is plainly for the coordinator.
 */
export const askedOf = (
  questions: ReadonlyArray<
    Pick<OrchestrationV2UserInputQuestion, "header" | "question" | "maybeSecret">
  >,
): Pick<OrchestrationV2RuntimeRequest, "askedOf"> =>
  questions.length > 0 &&
  questions.every(
    ({ header, question, maybeSecret }) =>
      isMarked(question) && maybeSecret !== true && !isOfInterview(header),
  )
    ? { askedOf: "coordinator" }
    : {};
