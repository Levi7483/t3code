import type { TextGeneration } from "../../apps/server/src/textGeneration/TextGeneration.ts";
import type * as Effect from "effect/Effect";

export type Found = Effect.Success<
  ReturnType<TextGeneration["Service"]["findWaitingQuestions"]>
>["questions"];

export type Expected =
  | { readonly waiting: false }
  | {
      readonly waiting: true;
      /** What each question has to say, in order. */
      readonly questions: ReadonlyArray<ReadonlyArray<RegExp>>;
      /** The sets of choices the first question may have, by letter or name. Null allows any. */
      readonly choices: ReadonlyArray<ReadonlyArray<string>> | null;
      /** The choices the first question must have, one label each, in any order and no others. */
      readonly offers?: ReadonlyArray<RegExp>;
      /** What the first question or its context has to say. */
      readonly mentions?: ReadonlyArray<RegExp>;
      /** Whether the coordinator gets the questions first. Left out, the user must get them. */
      readonly forCoordinator?: true;
    };

const names = (label: string, choice: string) =>
  label.toLowerCase().startsWith(choice.toLowerCase()) &&
  !/^[\p{L}\p{N}]/u.test(label.slice(choice.length));

/** What is wrong with the questions a model found. Empty when they are right. */
export function problemsWith(expected: Expected, found: Found): ReadonlyArray<string> {
  if (!expected.waiting) return found.length === 0 ? [] : ["found a question"];
  if (found.length === 0) return ["found no question"];
  const problems: Array<string> = [];
  if (found.length !== expected.questions.length) problems.push("wrong number of questions");
  for (const { question } of found) {
    if (!/[?？]$/.test(question)) problems.push("a question doesn't end with a question mark");
  }
  expected.questions.forEach((words, index) => {
    const question = found[index]?.question;
    if (question !== undefined && !words.every((word) => word.test(question)))
      problems.push("a question misses its subject");
  });
  const labels = found[0]!.options.map(({ label }) => label);
  const isExpected = (choices: ReadonlyArray<string>) =>
    choices.length === labels.length &&
    choices.every((choice, index) => names(labels[index]!, choice));
  if (expected.choices !== null && !expected.choices.some(isExpected))
    problems.push("wrong choices");
  const { offers } = expected;
  if (offers !== undefined) {
    const count = (label: string) => offers.filter((choice) => choice.test(label)).length;
    if (!offers.every((choice) => labels.some((label) => choice.test(label))))
      problems.push("a choice is missing");
    if (labels.some((label) => count(label) > 1)) problems.push("one label holds two choices");
    if (labels.some((label) => count(label) === 0)) problems.push("an invented choice");
    if (labels.length > offers.length) problems.push("too many choices");
  }
  if (found.some((question) => question.forCoordinator !== expected.forCoordinator))
    problems.push(expected.forCoordinator ? "asks the user" : "asks the coordinator");
  const { question, context = "" } = found[0]!;
  if (!(expected.mentions ?? []).every((words) => words.test(`${question}\n${context}`)))
    problems.push("the context misses something");
  return problems;
}
