import { expect, it } from "vite-plus/test";

import { askedOf } from "./coordinatorQuestion.ts";

const question = (text: string, header = "File", maybeSecret?: true) => ({
  header,
  question: text,
  ...(maybeSecret === undefined ? {} : { maybeSecret }),
});
const marked = question("For the coordinator: is #12 open?");

it.each([
  ["one marked question", [marked], "coordinator"],
  ["a mark in bold", [question("**For the coordinator:** is #12 open?")], "coordinator"],
  ["no mark", [question("Is #12 open?")], undefined],
  ["a mark later on", [question("Is this for the coordinator: yes or no?")], undefined],
  ["one of two marked", [marked, question("May I delete it?")], undefined],
  ["a secret", [question("For the coordinator: what is the key?", "Key", true)], undefined],
  ["an interview", [question("For the coordinator: which layout?", "#5/~12 Layout")], undefined],
  ["no question", [], undefined],
])("%s", (_name, questions, expected) => {
  expect(askedOf(questions).askedOf).toBe(expected);
});
