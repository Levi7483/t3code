import { expect, it } from "vite-plus/test";

import { mayContainQuestion } from "../../apps/server/src/orchestration-v2/plainTextQuestion.ts";
import { cases } from "./cases.ts";
import { type Expected, type Found, problemsWith } from "./grade.ts";

const found = (question: string, ...labels: ReadonlyArray<string>): Found => [
  { header: "Files", question, options: labels.map((label) => ({ label, description: label })) },
];
const files = { waiting: true, questions: [[/files/i]] } as const;
const lettered: Expected = { ...files, choices: [["A", "B"]] };
const yesOrNone: Expected = { ...files, choices: [[], ["Yes", "No"]] };
const anyChoices: Expected = { ...files, choices: null };
const keepOrDrop: Expected = {
  ...anyChoices,
  offers: [/keep/i, /drop/i, /sure/i],
  mentions: [/disk/i],
};
const diskFull = (...labels: ReadonlyArray<string>): Found => [
  { ...found("Which files?", ...labels)[0]!, context: "The disk is full." },
];

it.each<readonly [string, Expected, Found, ReadonlyArray<string>]>([
  ["silence when it isn't waiting", { waiting: false }, [], []],
  ["a false alarm", { waiting: false }, found("Keep the files?"), ["found a question"]],
  ["a miss", lettered, [], ["found no question"]],
  ["lettered choices", lettered, found("Which files?", "A: Keep", "b"), []],
  ["a word for a letter", lettered, found("Which files?", "All", "Both"), ["wrong choices"]],
  ["a missing choice", lettered, found("Which files?", "A: Keep"), ["wrong choices"]],
  ["no choices", yesOrNone, found("Keep the files?"), []],
  ["yes or no", yesOrNone, found("Keep the files?", "Yes", "No"), []],
  ["an invented choice", yesOrNone, found("Keep the files?", "Yes", "Later"), ["wrong choices"]],
  ["any choices", anyChoices, found("Which files?", "Old", "New"), []],
  ["another subject", anyChoices, found("Merge it?"), ["a question misses its subject"]],
  [
    "a fragment",
    anyChoices,
    found("Whether to keep the files"),
    ["a question doesn't end with a question mark"],
  ],
  [
    "a second question",
    anyChoices,
    [...found("Keep the files?"), ...found("Tag it?")],
    ["wrong number of questions"],
  ],
  ["named choices and context", keepOrDrop, diskFull("Not sure", "Drop", "Keep"), []],
  ["a missing way out", keepOrDrop, diskFull("Keep", "Drop"), ["a choice is missing"]],
  [
    "an option of its own",
    keepOrDrop,
    diskFull("Keep", "Drop", "Not sure", "Ask later"),
    ["an invented choice", "too many choices"],
  ],
  [
    "two choices in one label",
    keepOrDrop,
    diskFull("Keep or drop", "Not sure"),
    ["one label holds two choices"],
  ],
  [
    "a lost choice and lost context",
    keepOrDrop,
    found("Which files?", "Keep"),
    ["a choice is missing", "the context misses something"],
  ],
])("grades %s", (_, expected, questions, problems) => {
  expect(problemsWith(expected, questions)).toEqual(problems);
});

// The evals call the model directly, so a reply the server never sends to it would go unnoticed.
// With a question already shown, the server sends every reply.
it.each(cases.filter(({ expected, shownQuestions }) => expected.waiting && !shownQuestions))(
  "the server asks the model about $id",
  ({ finalReply, earlierReplies = [] }) => {
    expect([finalReply, ...earlierReplies].some(mayContainQuestion)).toBe(true);
  },
);

it("the model also gets polite endings to turn down", () => {
  const polite = cases.filter(({ id, expected }) => id.startsWith("polite-") && !expected.waiting);
  expect(polite.some(({ finalReply }) => mayContainQuestion(finalReply))).toBe(true);
});
