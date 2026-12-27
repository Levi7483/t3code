import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { expect, it } from "vite-plus/test";

import {
  type AwaitedPullRequest,
  type AwaitedTask,
  baseOf,
  type StackBase,
  type StackHead,
} from "./stackBase.ts";

const taskId = (id: string) => InitiativeTaskId.make(id);
/** The head of a pull request, whose commit has the same name as its branch. */
const head = (commit: string, number: number): StackHead => ({
  pullRequest: { host: "github.com", repository: "acme/web", number },
  branch: commit,
  commit,
});
const pullRequest =
  (state: AwaitedPullRequest["state"]) =>
  (commit: string, number = 1): AwaitedPullRequest => ({ state, head: head(commit, number) });
const [open, merged, closed, unread] = [
  pullRequest("open"),
  pullRequest("merged"),
  pullRequest("closed"),
  pullRequest(null),
];
/** Merged into the branch of another one. */
const mergedInto = (into: AwaitedPullRequest, commit = "b", number = 2): AwaitedPullRequest => ({
  ...merged(commit, number),
  into,
});
const openElsewhere: AwaitedPullRequest = { state: "open", head: null };
const mergedElsewhere: AwaitedPullRequest = { state: "merged", head: null };

/** One that finished its turn with everything pushed, unless told otherwise. */
const task = (
  id: string,
  pullRequests: ReadonlyArray<AwaitedPullRequest>,
  facts: Partial<AwaitedTask> = {},
): AwaitedTask => ({
  id: taskId(id),
  outcome: null,
  isRework: false,
  worker: "stopped",
  pullRequests,
  local: { commits: [], isDirty: false },
  ...facts,
});
const local = (commit: string, isDirty = false) => ({ local: { commits: [commit], isDirty } });
const done = { outcome: "done" } as const;
const rework = { isRework: true } as const;

const onDefault: StackBase = { kind: "default" };
const on = (commit: string, number = 1): StackBase => ({
  kind: "head",
  head: head(commit, number),
});
const waits = (...ids: ReadonlyArray<string>): StackBase => ({
  kind: "wait",
  wait: { kind: "tasks", taskIds: ids.map(taskId) },
});
type Reason =
  | "several"
  | "no-pull-request"
  | "not-pushed"
  | "closed"
  | "no-branch"
  | "not-in-line"
  | "unread";
const needs = (reason: Reason, ...ids: ReadonlyArray<string>): StackBase => ({
  kind: "wait",
  wait: { kind: "base", reason, taskIds: ids.map(taskId) },
});

interface Case {
  readonly awaited: ReadonlyArray<AwaitedTask>;
  readonly named?: AwaitedPullRequest;
  /** Which heads have which other commits, as in "top>low". Nothing follows from two of them. */
  readonly has?: string;
  /** The same, where only the changes are there, as after a squash merge. */
  readonly squashed?: string;
  readonly unknown?: string;
}
const base = ({ awaited, named, has = "", squashed = "", unknown = "" }: Case) =>
  baseOf({
    taskId: taskId("C"),
    awaited,
    ...(named === undefined ? {} : { named }),
    contains: (of, commit, isMerged) => {
      if (of === commit) throw new Error("A head has its own commit, so this needs no asking.");
      const isIn = (pairs: string) => pairs.split(" ").includes(`${of}>${commit}`);
      if (isIn(unknown)) return null;
      return isIn(has) || (isMerged && isIn(squashed));
    },
  });

const one = (
  pullRequests: ReadonlyArray<AwaitedPullRequest>,
  facts: Partial<AwaitedTask> = {},
  relations: Omit<Case, "awaited"> = {},
): Case => ({ awaited: [task("A", pullRequests, facts)], ...relations });

it.each<[string, Case, StackBase]>([
  // One task, in the order in which the rules are checked.
  ["canceled", one([open("a")], { outcome: "canceled" }), waits("A")],
  ["done and merged", one([merged("a")], done), onDefault],
  ["done without a pull request", one([], done), onDefault],
  ["done, its pull request closed", one([closed("a")], done), onDefault],
  ["done, one still open", one([merged("m"), open("a", 2)], done, { has: "a>m" }), on("a", 2)],
  ["done, one unread", one([merged("m"), unread("a", 2)], done), needs("unread", "A")],
  ["done, but working again", one([open("a")], { ...done, worker: "active" }), waits("A")],
  ["done after a failed turn", one([open("a")], { ...done, worker: "cut-short" }), on("a")],
  ["done, its worker deleted", one([open("a")], { ...done, worker: "none" }), on("a")],
  ["a rework whose pull request was merged", one([merged("a")], rework), onDefault],
  ["a rework without a pull request", one([], rework), needs("no-pull-request", "A")],
  ["a merged rework that goes on", one([merged("a")], { ...rework, worker: "active" }), waits("A")],
  [
    "a merged rework that failed",
    one([merged("a")], { ...rework, worker: "cut-short" }),
    waits("A"),
  ],
  ["working", one([open("a")], { worker: "active" }), waits("A")],
  ["worker unread", one([open("a")], { worker: "unread" }), needs("unread", "A")],
  ["not started", one([], { worker: "none" }), waits("A")],
  ["cut short", one([open("a")], { worker: "cut-short" }), waits("A")],
  ["one unread beside an open one", one([open("a"), unread("b", 2)]), needs("unread", "A")],
  ["merged, then reopened", one([merged("a")]), waits("A")],
  ["finished without a pull request", one([]), needs("no-pull-request", "A")],
  ["closed", one([closed("a")]), needs("closed", "A")],
  ["one closed, one merged", one([closed("a"), merged("b", 2)]), needs("closed", "A")],
  ["from another repository", one([openElsewhere]), needs("no-branch", "A")],
  ["one of two from another repository", one([open("a"), openElsewhere]), needs("no-branch", "A")],
  ["one open", one([open("a")]), on("a")],
  ["one closed beside an open one", one([closed("b", 2), open("a")]), on("a")],
  ["in one line, top first", one([open("top"), open("low", 2)], {}, { has: "top>low" }), on("top")],
  [
    "in one line, top last",
    one([open("low", 2), open("top")], {}, { has: "top>low", unknown: "low>top" }),
    on("top"),
  ],
  ["side by side", one([open("a"), open("b", 2)]), needs("several", "A")],
  [
    "a third one beside the line",
    one([open("top"), open("low", 2), open("side", 3)], {}, { has: "top>low" }),
    needs("several", "A"),
  ],
  [
    "whether they are in line is unread",
    one([open("a"), open("b", 2)], {}, { unknown: "a>b" }),
    needs("unread", "A"),
  ],
  [
    "without what was merged",
    one([open("a"), merged("m", 2)], {}, { has: "m>a" }),
    needs("several", "A"),
  ],
  [
    "with what was merged, squashed",
    one([open("a"), merged("m", 2)], {}, { squashed: "a>m" }),
    on("a"),
  ],
  [
    "only the changes of an open one",
    one([open("a"), open("b", 2)], {}, { squashed: "a>b" }),
    needs("several", "A"),
  ],
  ["merged into an open one", one([mergedInto(open("a"))], done), on("a")],
  ["through two, into an open one", one([mergedInto(mergedInto(open("a"), "m"))], done), on("a")],
  ["merged into one that was merged", one([mergedInto(merged("a"))], done), onDefault],
  ["merged into a closed one", one([mergedInto(closed("a"))], done), needs("closed", "A")],
  [
    "merged into a closed one, but working again",
    one([mergedInto(closed("a"))], { ...done, worker: "active" }),
    waits("A"),
  ],
  [
    "merged into a closed one, then opened again",
    one([mergedInto(closed("a")), open("new", 3)], done),
    on("new", 3),
  ],
  [
    "merged into a closed one, and not in the one opened since",
    one([mergedInto(closed("a")), open("new", 3)], { ...done, ...local("b") }),
    needs("not-pushed", "A"),
  ],
  [
    "merged into a closed one, then on the default branch",
    one([mergedInto(closed("a")), merged("new", 3)], done),
    onDefault,
  ],
  ["merged into an unread one", one([mergedInto(unread("a"))], done), needs("unread", "A")],
  ["squashed into an open one", one([mergedInto(open("a"))], { ...done, ...local("b") }), on("a")],
  [
    "a commit left out of what was squashed into an open one",
    one([mergedInto(open("a"))], { ...done, ...local("new") }),
    needs("not-pushed", "A"),
  ],
  ["merged from another repository", one([open("a"), mergedElsewhere]), on("a")],
  ["the worktree can't be read", one([open("a")], { local: null }), needs("unread", "A")],
  ["uncommitted changes", one([open("a")], local("a", true)), needs("not-pushed", "A")],
  ["the pushed commit itself", one([open("a")], local("a")), on("a")],
  ["an older local commit", one([open("a")], local("old"), { has: "a>old" }), on("a")],
  [
    "a commit that isn't pushed",
    one([open("a")], local("new"), { has: "new>a" }),
    needs("not-pushed", "A"),
  ],
  [
    "whether it is pushed is unread",
    one([open("a")], local("new"), { unknown: "a>new" }),
    needs("unread", "A"),
  ],

  // Several tasks.
  ["nothing to wait for", { awaited: [] }, onDefault],
  ["all merged", { awaited: [task("A", [merged("a")], done), task("B", [], done)] }, onDefault],
  [
    "two that wait, after one the coordinator has to help",
    {
      awaited: [
        task("A", []),
        task("B", [open("b")], { worker: "active" }),
        task("D", [], { worker: "none" }),
        task("E", [open("e", 2)]),
      ],
    },
    waits("B", "D"),
  ],
  [
    "two the coordinator has to help",
    { awaited: [task("A", [open("a")]), task("B", [closed("b", 2)]), task("D", [])] },
    needs("closed", "B"),
  ],
  [
    "the first has the second's work",
    { awaited: [task("A", [open("a", 7)]), task("B", [open("b", 9)])], has: "a>b" },
    on("a", 7),
  ],
  [
    "the last has the work of all",
    {
      awaited: [task("A", [open("a")]), task("B", [open("b", 2)]), task("D", [open("d", 3)])],
      has: "d>a d>b b>a",
    },
    on("d", 3),
  ],
  [
    "neither has the other's work",
    { awaited: [task("A", [open("a")]), task("B", [open("b", 2)])] },
    needs("not-in-line", "A", "B"),
  ],
  [
    "one was merged into the other's branch",
    { awaited: [task("A", [open("a")]), task("B", [mergedInto(open("a"))], done)] },
    on("a"),
  ],
  [
    "one was merged into a branch beside the other's",
    {
      awaited: [task("B", [mergedInto(open("a"))], done), task("D", [open("d", 3)])],
    },
    needs("not-in-line", "B", "D"),
  ],
  [
    "one is merged and in the other",
    {
      awaited: [task("A", [merged("a")], done), task("B", [open("b", 2)])],
      squashed: "b>a",
    },
    on("b", 2),
  ],
  [
    "one is merged and not in the other",
    { awaited: [task("A", [merged("a")], done), task("B", [open("b", 2)])], has: "a>b" },
    needs("not-in-line", "B", "A"),
  ],
  [
    "one of the two side by side has the merged one",
    {
      awaited: [
        task("M", [merged("m", 3)], done),
        task("A", [open("a")]),
        task("B", [open("b", 2)]),
      ],
      has: "a>m",
    },
    needs("not-in-line", "A", "B"),
  ],
  [
    "one is done without a commit to look for",
    { awaited: [task("A", [mergedElsewhere], done), task("B", [open("b", 2)])] },
    on("b", 2),
  ],
  [
    "which has the other's work is unread",
    { awaited: [task("A", [open("a")]), task("B", [open("b", 2)])], unknown: "b>a" },
    needs("unread", "A", "B"),
  ],
  [
    "unread, but the other has it",
    { awaited: [task("A", [open("a")]), task("B", [open("b", 2)])], has: "b>a", unknown: "a>b" },
    on("b", 2),
  ],

  // A rework, which goes on with a pull request that it names.
  ["named", { awaited: [], named: open("own", 5) }, on("own", 5)],
  ["named, on top", { awaited: [task("A", [open("a")])], named: open("own", 5) }, on("own", 5)],
  [
    "named, while the one below is worked on",
    { awaited: [task("A", [open("a")], { worker: "active" })], named: open("own", 5) },
    waits("A"),
  ],
  [
    "named, while the one below isn't pushed",
    { awaited: [task("A", [open("a")], local("new"))], named: closed("own", 5) },
    needs("not-pushed", "A"),
  ],
  [
    "named and unread",
    { awaited: [task("A", [], done)], named: unread("own", 5) },
    needs("unread", "C"),
  ],
  ["named and unread, alone", { awaited: [], named: unread("own", 5) }, needs("unread", "C")],
  [
    "named and closed",
    { awaited: [task("A", [open("a")])], named: closed("own", 5) },
    needs("closed", "C"),
  ],
  ["named and merged", { awaited: [], named: merged("own", 5) }, needs("closed", "C")],
  ["named, its branch gone", { awaited: [], named: openElsewhere }, needs("no-branch", "C")],
])("where work starts: %s", (_name, given, expected) => {
  expect(base(given)).toEqual(expected);
});
