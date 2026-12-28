import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeMessage, makeRun } from "../../testkit/PersistenceFixtures.ts";
import {
  joinQuestions,
  latestRealRun,
  mayContainQuestion,
  repliesToRead,
  tellApart,
} from "./plainTextQuestion.ts";

it.each([
  "Which one do you want: A, B or C?",
  "Ready. **Merge it?** I can also wait.",
  'You asked "is it safe?". It is not decided.',
  "¿Lo fusiono?\nGracias.",
  "Merge it?是",
  "マージしますか？次へ",
  "هل أدمج الطلب؟",
  "A) Keep both\nB) Drop the old one",
  "- **A.** Keep both\n- **B.** Drop the old one",
  "> Option C - keep both\n> Option D - drop the old one",
  "Option 1: keep both\nOption 2: drop the old one",
  "Let me know once the key is there.",
  "Tell me whether to merge.",
  "Which option to take is still open.",
  "The name is up to you.",
  "It is ready for your go-ahead.",
  "The release needs you.",
  "I am waiting for you.",
  "Would you prefer the shorter name. I can do both.",
  "Shall I merge.",
  "Please log in to the registry.",
  "One decision is open before I can start.",
  "I can’t continue without the key.",
  "This is blocked on the license.",
  "That is for you to decide.",
  "Ran `npm test`.\n```\nok\n```\nShip it?",
  "To write that check, I need one of these:\n\n1. An example of a bad file\n2. A description of the format\n\nOnce I have that, I'll add it.",
  "I need the key.",
  "I'd need the key.",
  "I’d need the key.",
  "I still need the key.",
  "I'll need the key.",
  "I also need the key.",
  "I need to know the date.",
  "I need to hear from legal.",
  "I need to have the key first.",
  "Once I have that, I'll add it.",
  "As soon as I get the file, I'll add it.",
  "When I hear back, I’ll add it.",
  ..."approve confirm decide reply answer choose pick give send tell share"
    .split(" ")
    .map((act) => `It ships once you ${act}.`),
  "Reply with A, B or C.",
  "Answer with a number.",
  "Respond with a date.",
  "Pick one:\n- Red\n- Blue",
  "CHOOSE ONE:\n- Red\n- Blue",
  "You can pick between red and blue.",
  "You can choose between red and blue.",
  "Pick A or B.",
  "Awaiting your review.",
  "Awaiting a decision.",
  "Awaiting approval.",
  "Awaiting confirmation.",
  "Confirm and I'll deploy.",
  "Approve and I’ll merge.",
  "Say the word and it ships.",
  "Send me the file.",
  "Give me the file.",
  "I don't have access to the registry.",
  "I don’t have permission to publish.",
  "Waiting for the user.",
  "Waiting on the coordinator.",
  "Waiting for a decision.",
  "Waiting on approval.",
  "Waiting for confirmation.",
  "The plan is above. Approve it and I'll start.",
  "The API key is missing. Add it to `.env` and I’ll rerun it.",
  "Decision needed: CSV or JSON.",
  "The format needs a decision.",
  "All checks pass. I'll merge it after you approve.",
  "If you agree, I'll run it on the real data.",
  "When you agree, I'll run it on the real data.",
  "I'll hold the release until you agree.",
  "To go on, I need\n  an example.",
  "When it is there, let me  \nknow.",
])("may contain a question: %j", (text) => {
  expect(mayContainQuestion(text)).toBe(true);
});

it.each([
  "",
  "Fixed. All 42 tests pass.",
  "Ports now come from config?.port and x??y.",
  "The log is at https://a.dev/x?y=1 for a day.",
  "Reads `should I?` from ``the `ask?` file``.",
  "Added:\n```ts\n// Merge it?\n```\nDone.",
  "Added:\n~~~\nPlease confirm\n~~~\nDone.",
  "Added:\n````\n```\nMerge it?\n```\nShip it?\n````\nDone.",
  "Added:\n```\nMerge it?",
  "A. Keep both",
  "A. Keep both\nA. Keep both",
  "1. Fixed the date\n2. Ran the tests",
  "A small fix\nBetter tests",
  "The grades were A: 3 and B: 4.",
  "I need to rerun nothing.",
  "I need to fix the tests first, then run them.",
  "The API needs a token header.",
  "Once the tests pass, the job ends.",
  "It confirms the fix and I'm done.",
  "The second run gives me the same result.",
  // A known miss: there is no mark, letter or English phrase.
  "Bitte bestätige den Merge.",
])("has nothing like a question: %j", (text) => {
  expect(mayContainQuestion(text)).toBe(false);
});

const longCode = "const a = 1;\n".repeat(2_000);
it.each([
  {
    where: "in long code",
    text: `Added:\n\`\`\`\n${longCode}// Merge it?\n\`\`\`\nDone.`,
    found: false,
  },
  { where: "after long code", text: `Added:\n\`\`\`\n${longCode}\`\`\`\nMerge it?`, found: true },
])("a question $where is found: $found", ({ text, found }) => {
  expect(mayContainQuestion(text)).toBe(found);
});

const threadId = ThreadId.make("thread:worker");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 12, minute));

interface Turn {
  /** The minute its message was written. */
  readonly sent: number;
  readonly ended?: number;
  readonly reply?: string;
  readonly checked?: "cleared" | "done";
  readonly run?: Partial<OrchestrationV2Run>;
  readonly message?: Partial<OrchestrationV2ConversationMessage>;
  /** The minute the user sent another message into the running turn. */
  readonly steered?: number;
}
const notice = {
  source: { kind: "monitor" },
  outcome: "updated",
  summary: "Tests",
} as const satisfies OrchestrationV2ConversationMessage["notification"];
const automatic = { createdBy: "agent", notification: notice } as const;

/** The thread after these turns. Turn 1 has run `run:1`. */
const thread = (turns: ReadonlyArray<Turn>) => {
  const runIds = turns.map((_, index) => RunId.make(`run:${index + 1}`));
  return {
    runIds,
    runs: turns.map(({ sent, ended, run }, index) =>
      makeRun(threadId, runIds[index]!, at(sent), {
        ordinal: index + 1,
        userMessageId: MessageId.make(`message:${index + 1}`),
        completedAt: ended === undefined ? null : at(ended),
        ...run,
      }),
    ),
    messages: turns.flatMap(({ sent, message, steered }, index) => {
      const written = { role: "user", runId: runIds[index]! } as const;
      const id = `message:${index + 1}`;
      return [
        makeMessage(threadId, MessageId.make(id), at(sent), { ...written, ...message }),
        ...(steered === undefined
          ? []
          : [makeMessage(threadId, MessageId.make(`${id}:steer`), at(steered), written)]),
      ];
    }),
    replies: new Map(
      turns.flatMap(({ reply }, index) => (reply === undefined ? [] : [[runIds[index]!, reply]])),
    ),
    checked: new Map(turns.map(({ checked }, index) => [runIds[index]!, checked ?? "no"] as const)),
  };
};

const asked = { sent: 0, ended: 5, reply: "Merge it?" } satisfies Turn;
const latest = { sent: 6, ended: 8, reply: "Noted.", message: automatic } satisfies Turn;
const both = { finalReply: "Noted.", earlierReplies: ["Merge it?"] };
const onlyLatest = { finalReply: "Noted.", earlierReplies: [] };
/** A turn between the question and the latest reply, which says nothing itself. */
const between = (turn: Partial<Turn>): ReadonlyArray<Turn> => [
  asked,
  { sent: 6, ended: 7, message: automatic, ...turn },
  { ...latest, sent: 8, ended: 9 },
];

it.each<{
  readonly when: string;
  readonly turns: ReadonlyArray<Turn>;
  readonly expected: ReturnType<typeof repliesToRead>;
}>([
  {
    when: "a message was queued before the question was asked",
    turns: [asked, { ...latest, sent: 2, message: {} }],
    expected: both,
  },
  {
    when: "someone wrote after the question",
    turns: [asked, { ...latest, message: {} }],
    expected: onlyLatest,
  },
  {
    when: "an automatic turn cleared the question",
    turns: [{ ...asked, checked: "cleared" }, latest],
    expected: both,
  },
  {
    when: "the user dismissed the question",
    turns: [{ ...asked, checked: "done" }, latest],
    expected: onlyLatest,
  },
  {
    when: "a turn after the question was judged",
    turns: between({ reply: "Tests pass.", checked: "done" }),
    expected: onlyLatest,
  },
  {
    when: "the latest turn said nothing",
    turns: [asked, { sent: 6, ended: 8, message: automatic }],
    expected: { finalReply: "Merge it?", earlierReplies: [] },
  },
  {
    when: "nothing unread was said",
    turns: [
      { ...asked, checked: "done" },
      { sent: 6, ended: 8, message: automatic },
    ],
    expected: null,
  },
  {
    when: "several turns spoke",
    turns: between({ reply: "Tests pass." }),
    expected: { finalReply: "Noted.", earlierReplies: ["Merge it?", "Tests pass."] },
  },
  {
    when: "a turn between failed",
    turns: between({ reply: "Partly.", run: { status: "failed" } }),
    expected: both,
  },
  {
    when: "the user pressed Continue",
    turns: between({ run: { manualContinuationOfRunId: RunId.make("run:1") } }),
    expected: onlyLatest,
  },
  {
    when: "the user's turn was rolled back",
    turns: between({ message: {}, run: { status: "rolled_back" } }),
    expected: both,
  },
  {
    when: "the user's queued message was cancelled",
    turns: between({ message: {}, run: { status: "cancelled", startedAt: null } }),
    expected: both,
  },
  {
    when: "a usage limit ended",
    turns: between({ message: {}, run: { usageLimitContinuationOfRunId: RunId.make("run:1") } }),
    expected: both,
  },
  {
    when: "a restart was continued",
    turns: between({ message: {}, run: { restartContinuationOfRunId: RunId.make("run:1") } }),
    expected: both,
  },
  {
    when: "a worker's result came in",
    turns: between({
      message: {
        delegatedCompletion: { parentRunId: RunId.make("run:1"), generation: 1, taskIds: [] },
      },
    }),
    expected: both,
  },
  {
    when: "a scheduled message ran",
    turns: between({ message: { scheduledTaskId: ScheduledTaskId.make("daily") } }),
    expected: both,
  },
  {
    when: "T3 Code compacted the idle thread",
    turns: between({ message: { idleCompaction: "onReturn" }, reply: "Compacted." }),
    expected: both,
  },
  {
    when: "another agent wrote",
    turns: between({ message: { createdBy: "agent" } }),
    expected: onlyLatest,
  },
  {
    when: "someone wrote during the latest turn",
    turns: [asked, { ...latest, steered: 7 }],
    expected: onlyLatest,
  },
  {
    when: "many long reports came after the question",
    turns: [
      asked,
      ...Array.from({ length: 20 }, (_, index) => ({
        sent: 6 + index,
        ended: 7 + index,
        reply: `Task ${index + 1} is done. ${"It works. ".repeat(30)}`,
        message: automatic,
      })),
      { sent: 30, ended: 31, reply: "Noted.", message: automatic },
    ],
    expected: both,
  },
])("the replies to read when $when", ({ turns, expected }) => {
  const { runs, messages, replies, checked } = thread(turns);
  expect(repliesToRead({ runs, messages, replies, checked, role: "worker" })).toEqual(expected);
});

it("another agent's message doesn't answer a coordinator", () => {
  const read = (message: NonNullable<Turn["message"]>) =>
    repliesToRead({ ...thread(between({ message })), role: "coordinator" });
  expect(read({ createdBy: "agent" })).toEqual(both);
  expect(read({})).toEqual(onlyLatest);
});

it.each<{ readonly top: string; readonly turn: Turn; readonly expected: number }>([
  {
    top: "T3 Code's own compaction",
    turn: { sent: 6, ended: 7, message: { idleCompaction: "onReturn" } },
    expected: 1,
  },
  {
    top: "T3 Code's own compaction, still running",
    turn: { sent: 6, run: { status: "running" }, message: { idleCompaction: "onReturn" } },
    expected: 1,
  },
  {
    top: "a message cancelled in the queue",
    turn: { sent: 6, ended: 7, run: { status: "cancelled", startedAt: null } },
    expected: 1,
  },
  { top: "a queued message", turn: { sent: 6, run: { status: "queued" } }, expected: 1 },
  {
    top: "the user's /compact",
    turn: { sent: 6, ended: 7, message: { text: "/compact" } },
    expected: 2,
  },
  {
    top: "a stopped turn",
    turn: { sent: 6, ended: 7, run: { status: "interrupted" } },
    expected: 2,
  },
])("the latest real run under $top", ({ turn, expected }) => {
  const { runs, messages, runIds } = thread([asked, turn]);
  expect(latestRealRun(runs, messages)?.id).toBe(runIds[expected - 1]);
});

it("questions that read the same are told apart by their context", () => {
  const questions = [
    { question: "Delete it?", context: "The backup is old." },
    { question: "Delete it?", context: "The archive is big." },
    { question: "Delete it?" },
    { question: "Ship it?", context: "It is ready." },
  ];
  expect(tellApart(questions)).toEqual([
    { question: "The backup is old. Delete it?" },
    { question: "The archive is big. Delete it?" },
    ...questions.slice(2),
  ]);
});

it("a check shows each question once, and one that still waits keeps its text and id", () => {
  const ask = (question: string, context?: string) => ({
    header: "Cleanup",
    question,
    ...(context === undefined ? {} : { context }),
    options: [],
  });
  const backup = { ...ask("Delete it?", "The backup is old."), id: "question-1" };
  const port = { ...ask("Which port?"), id: "question-3" };
  const join = (
    settled: ReadonlyArray<number>,
    found: ReadonlyArray<ReturnType<typeof ask>>,
    shown = [backup, port],
  ) =>
    joinQuestions({
      shown,
      settled,
      found,
      openElsewhere: [ask("Ship it?", "The docs are done."), ask("Merge it?")],
    });
  const archive = ask("Delete it?", "The archive is big.");
  const again = ask("delete  it?", "The backup is old. ");

  expect(join([], [again, ask("Which port?")])).toEqual({ waiting: [backup, port], added: [] });
  expect(join([], [archive]).added).toEqual([{ ...archive, id: "question-4" }]);
  expect(join([0], [again]).waiting, "settled and asked again").toEqual([backup, port]);
  expect(join([0, 1], [archive])).toEqual({
    waiting: [],
    added: [{ ...archive, id: "question-4" }],
  });
  const found = [ask("Ship it?", "The docs are done."), ask("Merge it?")];
  expect(join([], found).added).toMatchObject([{ question: "Merge it?" }]);
  // Two open requests from before questions were joined.
  const both = join([], [], [backup, { ...port, id: backup.id }]);
  expect(both.waiting.map(({ id }) => id)).toEqual(["question-1", "question-2"]);
});
