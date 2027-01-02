import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeRunDecisionId,
  InitiativeRunId,
  type InitiativeRunOption,
  isAnswerRequired,
  isPermission,
  NO_PERMISSION_GROUP,
  splitConsequence,
  splitEvidence,
  withConsequence,
  withDetails,
} from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { describe, expect, it } from "@effect/vitest";

import {
  decisionId,
  decisionVersion,
  finishBlocker,
  finishBlockers,
  interviewFingerprint,
  isBlocking,
  isInterviewReady,
  isReviewNeeded,
  pullRequestsOf,
  pullRequestsTouched,
  releaseKept,
  releaseOf,
  reviewCovers,
  settleAnswer,
} from "./runInterview.ts";
import { reviewBrief } from "./runReviewer.ts";

const thread = (id: string) => ThreadId.make(id);

describe("decisionId", () => {
  const run = InitiativeRunId.make("run-1");
  const asked = { threadId: thread("a"), question: "Which library parses dates?" };

  it("is the same for the same source, however the question is spaced or capitalized", () => {
    const id = decisionId(run, asked);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    for (const question of [asked.question, "  which LIBRARY\n\tparses   dates? "]) {
      expect(decisionId(run, { ...asked, question })).toBe(id);
    }
  });

  it("differs for every other run, kind of source and value", () => {
    const ids = [
      decisionId(run, asked),
      decisionId(InitiativeRunId.make("run-2"), asked),
      decisionId(run, { ...asked, threadId: thread("b") }),
      decisionId(run, { ...asked, threadId: null }),
      decisionId(run, { ...asked, question: "Which library parses date s?" }),
      // The same two values, as each kind of source, and split elsewhere.
      decisionId(run, { threadId: thread("a"), question: "bc" }),
      decisionId(run, { requestId: "a", questionId: "bc" }),
      decisionId(run, { requestId: "ab", questionId: "c" }),
      decisionId(run, { key: "abc" }),
      // Only a question's text is made alike.
      decisionId(run, { requestId: "a", questionId: "BC" }),
      decisionId(run, { key: "ABC" }),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("pullRequestsTouched", () => {
  const tasks = (ids: ReadonlyArray<string>) => ids.map((id) => InitiativeTaskId.make(id));
  const pr = (
    name: string,
    from: {
      readonly thread?: string;
      readonly workers?: ReadonlyArray<string>;
      readonly state?: "before" | "held" | "released";
      readonly tasks?: ReadonlyArray<string>;
      readonly below?: number;
      /** The number of the pull request it was merged into. */
      readonly into?: number;
    } = {},
  ) => {
    const [host, repository, number] = name.split(/:|#/) as [string, string, string];
    const first = from.thread ?? `of ${name}`;
    return {
      host,
      repository,
      number: Number(number),
      threadId: thread(first),
      taskId: null,
      workerIds: (from.workers ?? [first]).map(thread),
      taskIds: tasks(from.tasks ?? [name]),
      belowNumbers: from.below === undefined ? [] : [from.below],
      state: from.state ?? ("held" as const),
      headBranch: `branch-${number}`,
      baseBranch: (from.into === undefined ? "main" : `branch-${from.into}`) as string | null,
      seenState: from.into === undefined ? null : ("merged" as const),
    };
  };
  const prs = [
    pr("github.com:acme/web#12", { thread: "top", below: 11 }),
    pr("github.com:acme/web#10", { thread: "dates", tasks: ["dates", "sorting"], below: 9 }),
    pr("github.com:acme/web#9", { tasks: ["base"] }),
    pr("github.com:acme/web#11", { below: 10 }),
    pr("github.com:acme/web#13", { below: 12 }),
    pr("github.com:acme/api#10", { tasks: ["api"] }),
    pr("github.com:acme/api#14", { below: 10 }),
    pr("gitlab.com:acme/web#15", { below: 10 }),
    pr("github.com:acme/web#30", { tasks: ["loop"], below: 31 }),
    pr("github.com:acme/web#31", { below: 30 }),
    pr("github.com:acme/web#40", { thread: "no-task-yet" }),
  ];
  const web = (...numbers: ReadonlyArray<number>) =>
    numbers.map((number) => `github.com:acme/web#${number}`);

  const all = prs.map(({ host, repository, number }) => `${host}:${repository}#${number}`);

  it.each<
    readonly [
      decision: string,
      worker: string | null,
      tasks: ReadonlyArray<string> | null,
      touched: ReadonlyArray<string>,
    ]
  >([
    ["of a task, with the whole stack above it", null, ["dates"], web(12, 10, 11, 13)],
    ["in the middle of a stack, not what is below", "top", null, web(12, 13)],
    [
      "of a repository with the same numbers",
      null,
      ["api"],
      ["github.com:acme/api#10", "github.com:acme/api#14"],
    ],
    ["in a loop", null, ["loop"], web(30, 31)],
    ["of a task without a PR", null, ["planned"], []],
    ["of two tasks, one without a PR", null, ["planned", "loop"], web(30, 31)],
    ["of a worker without a task", "no-task-yet", null, web(40)],
    ["of a worker whose PR has no task", "no-task-yet", ["loop"], web(30, 31, 40)],
    ["of a worker without a PR", "idle", null, all],
    ["of the run as a whole", null, null, all],
  ])("a decision %s", (_, worker, named, touched) => {
    const decision = {
      workerThreadId: worker === null ? null : thread(worker),
      taskIds: named === null ? null : tasks(named),
      prKey: null,
    };
    expect(
      pullRequestsTouched(decision, prs).map(
        ({ host, repository, number }) => `${host}:${repository}#${number}`,
      ),
    ).toEqual(touched);
  });

  const linked = [
    pr("github.com:acme/web#1", { tasks: ["dates"] }),
    pr("github.com:acme/web#2", { below: 1 }),
    pr("github.com:acme/web#3", { thread: "other", workers: ["other", "later"], tasks: [] }),
    pr("github.com:acme/web#4", { thread: "maker" }),
    pr("github.com:acme/web#5", { state: "before", tasks: [], thread: "lead", workers: [] }),
    pr("github.com:acme/web#6", { below: 5 }),
  ];
  // The coordinator joined these first, so nobody knows whose work is in them, whatever came later.
  const unknown = [
    pr("github.com:acme/web#7", { thread: "lead", workers: [], tasks: [] }),
    pr("github.com:acme/web#8", { below: 7 }),
    pr("github.com:acme/web#9", { thread: "lead", workers: [], tasks: [], state: "released" }),
    pr("github.com:acme/web#10", { thread: "lead", workers: [], tasks: ["rework"] }),
    pr("github.com:acme/web#11", { thread: "lead", workers: ["fixer"], tasks: ["rework"] }),
  ];
  const touch = (
    worker: string | null,
    named: ReadonlyArray<string> | null,
    prKey: { readonly host: string; readonly repository: string; readonly number: number } | null,
    from: typeof linked,
  ) =>
    pullRequestsTouched(
      {
        workerThreadId: worker === null ? null : thread(worker),
        taskIds: named === null ? null : tasks(named),
        prKey,
      },
      from,
    ).map(({ number }) => number);
  const every = [1, 2, 3, 4, 5, 6];

  it.each<
    readonly [
      worker: string | null,
      tasks: ReadonlyArray<string> | null,
      known: ReadonlyArray<number>,
      unknown: ReadonlyArray<number>,
    ]
  >([
    [null, null, every, [7, 8, 9, 10, 11]],
    [null, [], [], []],
    [null, ["dates"], [1, 2], [7, 8, 9, 10, 11]],
    [null, ["planned"], [], [7, 8, 9, 10, 11]],
    ["later", null, [3], [7, 8, 9, 10, 11]],
    ["later", [], [3], [7, 8, 9, 10, 11]],
    ["later", ["dates"], [1, 2, 3], [7, 8, 9, 10, 11]],
    ["later", ["planned"], [3], [7, 8, 9, 10, 11]],
    ["maker", null, [4], [7, 8, 9, 10, 11]],
    ["maker", [], [4], [7, 8, 9, 10, 11]],
    ["maker", ["dates"], [1, 2, 4], [7, 8, 9, 10, 11]],
    ["maker", ["planned"], [4], [7, 8, 9, 10, 11]],
    ["idle", null, every, [7, 8, 9, 10, 11]],
    ["idle", [], every, [7, 8, 9, 10, 11]],
    ["idle", ["dates"], [1, 2], [7, 8, 9, 10, 11]],
    ["idle", ["planned"], [], [7, 8, 9, 10, 11]],
  ])("a decision of worker %s and tasks %j", (worker, named, known, unclear) => {
    expect(touch(worker, named, null, linked)).toEqual(known);
    expect(touch(worker, named, null, [...linked, ...unknown])).toEqual([...known, ...unclear]);
    // The pull request that a problem names says more than who caused it.
    const prKey = { host: "github.com", repository: "acme/web", number: 1 };
    expect(touch(worker, named, prKey, linked)).toEqual(named?.length === 0 ? known : [1, 2]);
  });

  it.each([
    ["with one on top", { number: 1 }, [1, 2]],
    ["from before the run", { number: 5 }, [5, 6]],
    ["that never joined", { number: 99 }, every],
    ["of another repository", { repository: "acme/api", number: 1 }, every],
    ["of another host", { host: "gitlab.com", number: 1 }, every],
  ])("a decision about one pull request %s", (_, key, touched) => {
    const prKey = { host: "github.com", repository: "acme/web", ...key };
    expect(touch(null, null, prKey, linked)).toEqual(touched);
  });

  it("names the pull request that a merged one went into, and what is stacked on that", () => {
    const merged = [
      pr("github.com:acme/web#1", {}),
      pr("github.com:acme/web#2", { tasks: ["dates"], below: 1, into: 1 }),
      pr("github.com:acme/web#3", { below: 1 }),
      pr("github.com:acme/web#4", {}),
    ];
    expect(touch(null, ["dates"], null, merged)).toEqual([1, 2, 3]);
    // Merged into the main branch, it is in none of the others.
    const landed = merged.map((one) => ({ ...one, baseBranch: "main" }));
    expect(touch(null, ["dates"], null, landed)).toEqual([2]);
    // Without its branches, everything it stood on counts.
    const unnamed = merged.map((one) => ({ ...one, baseBranch: null }));
    expect(touch(null, ["dates"], null, unnamed)).toEqual([1, 2, 3]);
  });
});

describe("pullRequestsOf", () => {
  const task = (id: string) => InitiativeTaskId.make(id);
  const pr = (number: number, name: string | null, more: Record<string, unknown> = {}) => ({
    host: "github.com",
    repository: "acme/web",
    number,
    threadId: thread(name ?? "lead"),
    workerIds: name === null ? [] : [thread(name)],
    taskId: name === null ? null : task(name),
    taskIds: name === null ? [] : [task(name)],
    belowNumbers: [] as ReadonlyArray<number>,
    state: "held" as "before" | "held" | "released",
    headBranch: `branch-${number}` as string | null,
    baseBranch: "main" as string | null,
    seenState: "open" as "open" | "merged" | "closed",
    ...more,
  });
  const waits = (links: Record<string, ReadonlyArray<string>>) =>
    Object.entries(links).map(([id, waitsFor]) => ({
      id: task(id),
      waitsFor: waitsFor.map(task),
    }));
  const numbers = (list: ReadonlyArray<{ readonly number: number }>) =>
    list.map(({ number }) => number);
  const touch = (
    prs: ReadonlyArray<ReturnType<typeof pr>>,
    links: Record<string, ReadonlyArray<string>>,
    more: Partial<Parameters<typeof pullRequestsOf>[0]> & {
      readonly reworks?: ReadonlyArray<string>;
    } = {},
  ) => {
    const { reworks = [], ...fields } = more;
    const { pullRequests, pick } = pullRequestsOf(
      {
        kind: "decision",
        choice: "Moment",
        reworkState: null,
        workerThreadId: thread("research"),
        taskIds: [task("research")],
        pick: null,
        ...fields,
      },
      reworks.map(task),
      waits(links),
      prs,
    );
    return pick === null
      ? { on: numbers(pullRequests) }
      : {
          on: numbers(pullRequests),
          hold: numbers(pick.hold),
          letGo: numbers(pick.letGo),
          undecided: numbers(pick.undecided),
        };
  };
  const key = (number: number) => ({ host: "github.com", repository: "acme/web", number });
  const pick = (hold: ReadonlyArray<number>, letGo: ReadonlyArray<number>) => ({
    pick: { hold: hold.map(key), letGo: letGo.map(key) },
  });

  const other = pr(9, "other");
  const chain = { research: [], second: ["research"], build: ["second"], other: [] };

  it("follows who waited, through tasks without a pull request, and takes the stack along", () => {
    const stack = pr(2, "top", { belowNumbers: [1] });
    expect(touch([pr(1, "build"), stack, other], chain)).toEqual({ on: [1, 2] });
    expect(touch([pr(1, "build"), other], { ...chain, second: ["build", "research"] })).toEqual({
      on: [1],
    });
  });

  it("also follows who waited for a task with its own pull request", () => {
    const links = { ...chain, after: ["build"] };
    expect(touch([pr(1, "build"), pr(3, "after"), other], links)).toEqual({ on: [1, 3] });
  });

  it("follows who waited for research that was done again", () => {
    const links = { research: [], again: [], built: ["again"] };
    const reworked = { reworks: ["again"], ...pick([], [9]) };
    expect(touch([pr(4, "built"), other], links, reworked)).toMatchObject({ on: [4] });
  });

  it("asks about every pull request that is still held when nobody waited", () => {
    const unknown = pr(5, null);
    const prs = [
      pr(1, "a"),
      pr(2, "b", { seenState: "closed" }),
      pr(3, "c", { state: "released" }),
      pr(4, "d", { state: "before" }),
    ];
    expect(touch(prs, chain)).toEqual({ on: [], hold: [], letGo: [], undecided: [1] });
    // One that nobody can place is held in any case, but says nothing about who waited.
    expect(touch([...prs, unknown], chain)).toMatchObject({ on: [5], undecided: [1] });
    // What came out already or was given up holds nothing back.
    for (const gone of [
      { state: "released" as const },
      { state: "released" as const, seenState: "closed" as const },
      { seenState: "closed" as const },
      { seenState: "merged" as const },
    ]) {
      expect(touch([pr(1, "build", gone), other], chain)).toMatchObject({ undecided: [9] });
    }
    const into = pr(1, "build", { seenState: "merged", baseBranch: "branch-9" });
    expect(touch([into, other], chain)).toEqual({ on: [1, 9] });
  });

  it("asks although the worker of the research made something else", () => {
    // Saved for one task, though its worker has both by now.
    const own = pr(1, "research", {
      taskId: task("header"),
      taskIds: [task("header"), task("research")],
    });
    const links = { ...chain, header: [] };
    expect(touch([own, other], links)).toMatchObject({ on: [1], undecided: [9] });
    expect(touch([{ ...own, taskId: null }, other], links)).toMatchObject({
      on: [1],
      undecided: [9],
    });
    const both = { taskIds: [task("header"), task("research")] };
    expect(touch([own, other], links, both)).toMatchObject({ on: [1], undecided: [9] });
    // It was given its only task after it had opened this.
    expect(touch([pr(1, "research", { taskId: null }), other], links)).toEqual({ on: [1] });
  });

  it("asks nothing about an open question or an item without an answer", () => {
    expect(touch([other], chain, { kind: "fundamental", choice: null })).toEqual({ on: [] });
    expect(touch([other], chain, { kind: "problem" })).toEqual({ on: [] });
    expect(touch([other], chain, { kind: "fundamental" })).toMatchObject({ undecided: [9] });
  });

  it("goes by the pick, and holds what came after it", () => {
    const top = pr(2, "b", { belowNumbers: [1] });
    const prs = [pr(1, "a"), top, pr(3, "c")];
    expect(touch(prs, chain, pick([1], [2, 3]))).toEqual({
      on: [1, 2],
      hold: [1, 2],
      letGo: [3],
      undecided: [],
    });
    expect(touch(prs, chain, pick([], [1, 2, 3]))).toMatchObject({ on: [], undecided: [] });
    expect(touch(prs, chain, pick([], [2, 3]))).toMatchObject({ letGo: [3], undecided: [1, 2] });
    // A task that waited wins over a pick that let its pull request go.
    expect(touch([...prs, pr(4, "build")], chain, pick([1], [2, 3, 4]))).toMatchObject({
      on: [1, 2, 4],
      letGo: [3],
    });
    const merged = pr(1, "a", { seenState: "merged", baseBranch: "branch-3" });
    // Its work would come out with the one it went into, though that was let go.
    const late = [merged, pr(3, "c")];
    expect(touch(late, chain, pick([], [3]))).toMatchObject({ on: [], undecided: [1, 3] });
    expect(touch(late, chain, pick([], [1, 3]))).toMatchObject({ letGo: [1, 3], undecided: [] });
    const landed = [{ ...merged, baseBranch: "main" }, pr(3, "c")];
    expect(touch(landed, chain, pick([], [3]))).toMatchObject({ letGo: [3], undecided: [] });
    expect(touch([merged, pr(3, "c")], chain, pick([1], [3]))).toMatchObject({ on: [1, 3] });
  });
});

const key = (number: number) => ({ host: "github.com", repository: "acme/web", number });

const held = (
  number: number,
  more: Partial<Parameters<typeof releaseOf>[0][number]> = {},
): Parameters<typeof releaseOf>[0][number] & { readonly headSha: string } => ({
  ...key(number),
  belowNumber: null,
  state: "held",
  notDraft: false,
  userReadied: false,
  seenState: "open",
  headSha: `sha-${number}`,
  ...more,
});

type Answered = Parameters<typeof settleAnswer>[0] & Parameters<typeof isReviewNeeded>[1][number];

const decided = (more: Partial<Answered> = {}): Answered => ({
  kind: "decision",
  round: 1,
  important: true,
  undoable: true,
  header: "",
  choice: null,
  answer: null,
  answerText: null,
  reworkState: null,
  pullRequests: [key(1)],
  pick: null,
  ...more,
});

describe("what a decision holds back", () => {
  it.each<readonly [string, Partial<Answered>, holds: boolean]>([
    ["of this round", {}, true],
    ["of this round, already kept", { answer: "keep" }, true],
    ["of this round, a small one", { important: false }, true],
    ["of a finished round", { round: 0 }, false],
    ["being reworked", { round: 0, reworkState: "waiting" }, true],
    ["reworked, not yet looked at", { round: 0, reworkState: "ready" }, true],
    ["reworked and kept", { round: 0, reworkState: "done" }, false],
    ["kept after all", { round: 0, reworkState: "kept" }, false],
    ["that is only a problem", { kind: "problem" }, false],
    ["that is an action awaiting permission", { kind: "left-for-you" }, false],
    ["that is an allowed action", { kind: "left-for-you", answer: "keep" }, false],
    ["without a pick", { pullRequests: [], pick: { undecided: [key(1)] } }, true],
  ])("a decision %s", (_, more, holds) => {
    expect(isBlocking(decided(more), 1)).toBe(holds);
    expect(
      releaseOf([held(1), held(2)], [decided(more)], 1).map((it) => it.pullRequest.number),
    ).toEqual(holds ? [2] : [1, 2]);
  });

  it("releases the lowest first and knows which have nothing to mark ready", () => {
    const released = releaseOf(
      [
        held(3, { belowNumber: 2 }),
        held(2, { belowNumber: 1 }),
        held(1),
        held(4, { notDraft: true }),
        held(5, { userReadied: true }),
        held(6, { seenState: "merged" }),
        held(7, { state: "released" }),
        held(8, { state: "before" }),
      ],
      [],
      1,
    );
    expect(released.map((it) => [it.pullRequest.number, it.marksReady])).toEqual([
      [1, true],
      [4, true],
      [5, false],
      [6, false],
      [2, true],
      [3, true],
    ]);
  });
});

it("releases a stack from the bottom when its middle was released before", () => {
  const stack = [
    held(3, { belowNumber: 2 }),
    held(2, { belowNumber: 1, state: "released" }),
    held(1),
  ];
  expect(releaseOf(stack, [], 1).map((it) => it.pullRequest.number)).toEqual([1, 3]);
});

describe("what keeping after all releases", () => {
  const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;
  const early = { createdAt: at(1) };
  const kept = { ...decided({ round: 0, reworkState: "waiting" }), updatedAt: at(2) };
  const onSecond = { ...kept, pullRequests: [key(2)] };
  const numbers = (...args: Parameters<typeof releaseKept>) =>
    releaseKept(...args).map(({ pullRequest }) => pullRequest.number);
  const stack = [
    { ...held(3, { belowNumber: 2 }), ...early },
    { ...held(2, { belowNumber: 1 }), ...early },
    { ...held(1), ...early },
  ];

  it("takes along what its own stand on, and nothing above or beside", () => {
    const beside = { ...held(4), ...early };
    expect(numbers([...stack, beside], [onSecond], onSecond, 1)).toEqual([1, 2]);
  });

  it("leaves what another answer still holds back", () => {
    const other = decided({ round: 0, reworkState: "waiting", pullRequests: [key(1), key(2)] });
    expect(numbers(stack, [onSecond, other], onSecond, 1)).toEqual([]);
  });

  it("leaves what came after the interview, and what stands on that", () => {
    const [top, middle, bottom] = stack;
    const late = { ...middle!, createdAt: at(3) };
    const all = { ...kept, pullRequests: [key(1), key(2), key(3)] };
    expect(numbers([top!, late, bottom!], [all], all, 1)).toEqual([1]);
    // One that is closed can't be marked ready any more, so nothing waits for it.
    expect(numbers([top!, { ...late, seenState: "closed" }, bottom!], [all], all, 1)).toEqual([
      1, 3,
    ]);
  });
});

describe("what Finish needs", () => {
  const covers = "now";
  const factsOf = (
    from: {
      readonly state?: "running" | "ended" | "rework" | "finished" | "closed";
      readonly review?: "running" | "done" | "failed" | "skipped" | null;
      readonly covers?: string | null;
      readonly decisions?: ReadonlyArray<Partial<Answered>>;
      readonly workers?: ReadonlyArray<string>;
    } = {},
  ) => ({
    run: {
      state: from.state ?? "ended",
      round: 1,
      reviewState: from.review === undefined ? "done" : from.review,
      reviewCovers: from.covers === undefined ? covers : from.covers,
    },
    decisions: (from.decisions ?? []).map(decided),
    pullRequests: [held(1)],
    covers,
    unfinishedWorkers: from.workers ?? [],
  });
  const finish = (from: Parameters<typeof factsOf>[0]) => finishBlocker(factsOf(from));
  const waiting = { round: 0, reworkState: "waiting" } as const;

  it.each<readonly [string, Parameters<typeof finish>[0], refusal: string | null]>([
    ["nothing to answer", {}, null],
    ["every answer", { decisions: [{ answer: "keep" }, { answer: "change" }] }, null],
    ["a small choice left alone", { decisions: [{ important: false }] }, null],
    ["an important choice that can be undone left alone", { decisions: [{}] }, null],
    [
      "an action awaiting permission, and an allowed one",
      { decisions: [{ kind: "left-for-you" }, { kind: "left-for-you", answer: "keep" }] },
      null,
    ],
    [
      "small choices that are hard to undo, or may be",
      { decisions: [false, null].map((undoable) => ({ important: false, undoable })) },
      "2 decisions still need your answer.",
    ],
    ["a problem, which has no answer", { decisions: [{ kind: "problem", undoable: null }] }, null],
    [
      "a changed answer without a pick",
      { decisions: [{ answer: "change", important: false, pick: { undecided: [key(1)] } }] },
      "Say which pull requests 1 changed answer holds back.",
    ],
    [
      "a pick to make for a kept answer",
      { decisions: [{ answer: "keep", pick: { undecided: [key(1)] } }] },
      null,
    ],
    [
      "one missing answer",
      { decisions: [{ undoable: false }, {}, { kind: "left-for-you" }] },
      "1 decision still needs your answer.",
    ],
    [
      "two missing answers",
      { decisions: [{ undoable: null }, { kind: "fundamental" }] },
      "2 decisions still need your answer.",
    ],
    [
      "a small choice that was reworked",
      { decisions: [{ important: false, reworkState: "ready" }] },
      "1 decision still needs your answer.",
    ],
    ["an answer still being reworked", { state: "rework", decisions: [waiting] }, null],
    ["a failed check, which the interview shows", { review: "failed" }, null],
    ["a check that was skipped", { review: "skipped" }, null],
    ["no check yet", { review: null }, "haven't been checked as they are now"],
    ["a check that runs", { review: "running" }, "is still running"],
    ["a check of older work", { covers: "before" }, "haven't been checked as they are now"],
    ["one worker", { workers: ["Dates"] }, '"Dates" isn\'t done yet.'],
    ["two workers", { workers: ["Dates", "Sorting"] }, 'aren\'t done yet: "Dates", "Sorting".'],
    ["a run that works", { state: "running" }, "isn't waiting for an interview"],
    ["a closed interview", { state: "closed" }, "isn't waiting for an interview"],
  ])("with %s", (_, from, refusal) => {
    if (refusal === null) expect(finish(from)).toBeNull();
    else expect(finish(from)).toContain(refusal);
  });

  it("names everything that is missing at once, in the order Finish goes by", () => {
    const decisions = [
      { undoable: false },
      { answer: "change" as const, pick: { undecided: [key(1)] } },
    ];
    const all = { decisions, workers: ["Dates"], review: "running" } as const;
    const kinds = (from: Parameters<typeof factsOf>[0]) =>
      finishBlockers(factsOf(from)).map(({ kind }) => kind);
    expect(kinds(all)).toEqual(["answers", "picks", "workers", "check-running"]);
    expect(finish(all)).toBe(finishBlockers(factsOf(all))[0]!.message);
    expect(kinds({ ...all, decisions: [], covers: "before", review: "failed" })).toEqual([
      "workers",
      "check-outdated",
    ]);
    expect(kinds({ ...all, state: "closed" })).toEqual(["not-waiting"]);
    expect(kinds({ review: "failed" })).toEqual([]);
  });

  it("needs another check after rework or a new pull request, not for one still waiting", () => {
    const reworking = [decided(waiting)];
    const rework = { state: "rework", round: 1, reviewState: "done" } as const;
    expect(isReviewNeeded({ ...rework, state: "ended" }, [], [])).toBe(true);
    expect(isReviewNeeded(rework, reworking, [held(1)])).toBe(false);
    // One that runs can still find something, also once it corrected the only new action.
    expect(isReviewNeeded({ ...rework, reviewState: "running" }, reworking, [held(1)])).toBe(true);
    expect(isReviewNeeded(rework, reworking, [held(1), held(2)])).toBe(true);
    expect(isReviewNeeded(rework, reworking, [held(2, { seenState: "closed" })])).toBe(false);
    expect(isReviewNeeded(rework, [decided({ reworkState: "ready" })], [])).toBe(true);
    const permission = { kind: "left-for-you", header: "Skills", choice: "A patch" } as const;
    expect(isReviewNeeded(rework, [...reworking, decided(permission)], [held(1)])).toBe(true);
    // An earlier check looked at it.
    const earlier = decided({ ...permission, round: 0 });
    expect(isReviewNeeded(rework, [...reworking, earlier], [held(1)])).toBe(false);
  });

  it("isn't there for an action from the rework until the check has seen it", () => {
    const action = { kind: "left-for-you", header: "Skills", choice: "A patch" } as const;
    const decisions = [waiting, { ...action, answer: "keep" as const }];
    expect(finish({ state: "rework", decisions, covers: "before" })).toContain(
      "haven't been checked as they are now",
    );
    expect(finish({ state: "rework", decisions })).toBeNull();
  });

  it.each<readonly [string, ReadonlyArray<Partial<Answered>>, prs: number[], ready: boolean]>([
    ["only rework to wait for", [waiting], [1], false],
    ["nothing to wait for any more", [], [], true],
    ["an answer to give", [waiting, {}], [1], true],
    ["an answer that was given but not finished", [waiting, { answer: "keep" }], [1], true],
    ["a pull request that nothing holds", [waiting], [1, 2], true],
    ["an action nobody allowed", [waiting, { kind: "left-for-you" }], [1], false],
    // Finishing is what tells the coordinator of it.
    ["an allowed action", [waiting, { kind: "left-for-you", answer: "keep" }], [1], true],
    [
      "an action an earlier interview allowed",
      [waiting, { kind: "left-for-you", answer: "keep", round: 0 }],
      [1],
      false,
    ],
  ])("while rework goes on, an interview with %s", (_, decisions, prs, ready) => {
    const facts = [decisions.map(decided), prs.map((number) => held(number))] as const;
    expect(isInterviewReady({ state: "rework", round: 1 }, ...facts)).toBe(ready);
    expect(isInterviewReady({ state: "ended", round: 1 }, ...facts)).toBe(true);
    expect(isInterviewReady({ state: "running", round: 1 }, ...facts)).toBe(false);
  });

  it("asks for another check when the work or its decisions changed, and not otherwise", () => {
    const decision = (id: string, source: "agent" | "reviewer" = "agent") => ({
      decisionId: InitiativeRunDecisionId.make(id),
      kind: "decision" as "decision" | "left-for-you",
      source,
      header: "",
      question: "Dates?",
      options: [],
      choice: "Temporal",
      reason: null,
      evidence: null,
      confidence: null,
      undoable: null as boolean | null,
    });
    const now = reviewCovers([held(1), held(2)], [decision("a"), decision("b")]);
    // Its agent changed it after the check.
    const amended = { ...decision("b"), choice: "Luxon" };
    expect(reviewCovers([held(1), held(2)], [decision("a"), amended])).not.toBe(now);
    // What the check itself found is no reason for another one.
    const found = [decision("b"), decision("c", "reviewer"), decision("a")];
    expect(reviewCovers([held(2, { seenState: "merged" }), held(1)], found)).toBe(now);
    const pushed = [held(1), { ...held(2), headSha: "new" }];
    expect(reviewCovers(pushed, [decision("a"), decision("b")])).not.toBe(now);
    expect(reviewCovers([held(1), held(2)], [decision("a")])).not.toBe(now);

    // The value is stored, so what was checked before an update has to keep the one it got.
    const left = { ...decision("b"), kind: "left-for-you" as const, choice: null };
    const checked = [decision("a"), left];
    const stored = "a1f22485cb34d978fec5be119d751e0c";
    expect(reviewCovers([held(1)], checked)).toBe(stored);
    const answered = { ...decision("a"), evidence: "Ran it" };
    const withOptions = { ...answered, options: [{ label: "Temporal", description: "Built in" }] };
    expect(reviewCovers([held(1)], [withOptions])).toBe("a310fa7f2a579cb80b886f16c5d31067");
    const permission = {
      ...decision("c"),
      kind: "left-for-you" as const,
      undoable: true,
      header: NO_PERMISSION_GROUP,
    };
    const withPermission = reviewCovers([held(1)], [...checked, permission]);
    expect(withPermission).not.toBe(stored);
    for (const changed of [{ choice: "Luxon" }, { header: "Skills" }, { reason: "New" }]) {
      const after = reviewCovers([held(1)], [...checked, { ...permission, ...changed }]);
      expect([stored, withPermission]).not.toContain(after);
    }
  });
});

it.each<
  readonly [string, Partial<Answered>, Parameters<typeof held>[1], ReturnType<typeof settleAnswer>]
>([
  ["keeps nothing for a kept answer", { answer: "keep" }, {}, null],
  [
    "ends a rework that is kept",
    { answer: "keep", reworkState: "ready" },
    {},
    { reworkState: "done" },
  ],
  [
    "starts a rework",
    { answer: "change", answerText: "Use ISO" },
    {},
    { reworkState: "waiting", changedTo: "Use ISO" },
  ],
  [
    "answers an open question that no open work rests on",
    { kind: "fundamental", answer: "change", answerText: "Yes" },
    { seenState: "merged" },
    { reworkState: "done", changedTo: "Yes" },
  ],
  [
    "answers an open question that open work rests on",
    { kind: "fundamental", answer: "change", answerText: "Yes" },
    {},
    { reworkState: "waiting", changedTo: "Yes" },
  ],
  ["leaves an older answer", { answer: "change", round: 0 }, {}, null],
  ["leaves a running rework", { answer: "change", reworkState: "waiting" }, {}, null],
])("finishing %s", (_, more, pullRequest, settled) => {
  expect(settleAnswer(decided(more), 1, [held(1, pullRequest)])).toEqual(settled);
});

it("tells apart what a user saw, also when only a decision's pull requests changed", () => {
  const decision = (numbers: ReadonlyArray<number>, undecided: ReadonlyArray<number> = []) => ({
    decisionId: InitiativeRunDecisionId.make("a"),
    taskIds: [],
    reworkTaskIds: [],
    answer: null,
    pullRequests: numbers.map(key),
    pick: undecided.length === 0 ? null : { undecided: undecided.map(key) },
  });
  const seen = interviewFingerprint(4, [decision([1])]);
  expect(interviewFingerprint(4, [decision([1])])).toBe(seen);
  expect(interviewFingerprint(4, [decision([1, 2])])).not.toBe(seen);
  expect(interviewFingerprint(4, [decision([1], [2])])).not.toBe(seen);
  expect(
    interviewFingerprint(4, [{ ...decision([1]), taskIds: [InitiativeTaskId.make("new")] }]),
  ).not.toBe(seen);
  expect(interviewFingerprint(5, [decision([1])])).not.toBe(seen);
});

it("only a prepared step that can be undone awaits a permission", () => {
  const kinds = ["decision", "problem", "left-for-you", "fundamental", null] as const;
  const found = kinds.flatMap((kind) =>
    [true, false, null].flatMap((undoable) =>
      ["A patch", " ", null].flatMap((choice) =>
        // An older version saved what is left for the user without any header.
        ["Skills", NO_PERMISSION_GROUP, ""].flatMap((header) =>
          isPermission({ kind, undoable, choice, header })
            ? [[kind, undoable, choice, header]]
            : [],
        ),
      ),
    ),
  );
  expect(found).toEqual([
    ["left-for-you", true, "A patch", "Skills"],
    ["left-for-you", true, "A patch", NO_PERMISSION_GROUP],
  ]);
});

it.each<
  readonly [
    kind: "decision" | "fundamental" | "problem" | "left-for-you" | null,
    undoable: boolean | null,
    required: string,
  ]
>([
  // By rework: none, waiting, ready, done, kept.
  ["decision", true, "- - + - -"],
  ["decision", false, "+ + + + +"],
  ["decision", null, "+ + + + +"],
  ["fundamental", true, "+ + + + +"],
  ["fundamental", false, "+ + + + +"],
  ["fundamental", null, "+ + + + +"],
  ["left-for-you", true, "- - - - -"],
  ["left-for-you", false, "- - - - -"],
  ["left-for-you", null, "- - - - -"],
  ["problem", true, "- - - - -"],
  ["problem", false, "- - - - -"],
  ["problem", null, "- - - - -"],
  [null, true, "- - - - -"],
  [null, false, "- - - - -"],
  [null, null, "- - - - -"],
])("an item of kind %s with undoable %s needs an answer: %s", (kind, undoable, required) => {
  const reworks = [null, "waiting", "ready", "done", "kept"] as const;
  // What an agent calls important changes nothing.
  for (const important of [true, false]) {
    const shown = reworks.map((reworkState) => {
      const item = { kind, undoable, important, reworkState };
      return isAnswerRequired(item) ? "+" : "-";
    });
    expect(shown.join(" ")).toBe(required);
  }
});

it("keeps what can't be undone as the first paragraph of the reason", () => {
  const saved = withConsequence(" Customers keep\n\nthe mail. ", "It is due.\n\nToday.");
  expect(saved).toBe("Can't be undone later: Customers keep the mail.\n\nIt is due.\n\nToday.");
  expect(splitConsequence(saved)).toEqual({
    consequence: "Customers keep the mail.",
    reason: "It is due.\n\nToday.",
  });
  // Another one replaces it, and none takes it away.
  expect(withConsequence("No refund.", saved)).toBe(
    "Can't be undone later: No refund.\n\nIt is due.\n\nToday.",
  );
  expect(withConsequence(null, saved)).toBe("It is due.\n\nToday.");
  expect(splitConsequence("Can't be undone later: No refund.")).toEqual({
    consequence: "No refund.",
    reason: null,
  });
  for (const plain of [
    null,
    "It is due.",
    "Why?\n\nCan't be undone later: No.",
    "Can't be undone later: ",
  ]) {
    expect(splitConsequence(plain)).toEqual({ consequence: null, reason: plain });
  }
});

it("keeps what a decision is about and what wasn't checked as the first paragraphs of its evidence", () => {
  const both = { context: " Visitors see\n\ndates. ", gaps: "Old browsers" };
  const saved = withDetails(both, "Ran it.\n\nTwice.");
  expect(saved).toBe(
    "What this is about: Visitors see dates.\n\nNot known or not checked: Old browsers\n\nRan it.\n\nTwice.",
  );
  const split = { context: "Visitors see dates.", gaps: "Old browsers" };
  expect(splitEvidence(saved)).toEqual({ ...split, evidence: "Ran it.\n\nTwice." });
  // Others replace them, and none takes them away.
  expect(withDetails({ context: null, gaps: "Size" }, saved)).toBe(
    "Not known or not checked: Size\n\nRan it.\n\nTwice.",
  );
  expect(withDetails({ context: null, gaps: null }, saved)).toBe("Ran it.\n\nTwice.");
  expect(splitEvidence("Not known or not checked: Size")).toEqual({
    context: null,
    gaps: "Size",
    evidence: null,
  });
  for (const plain of [
    null,
    "",
    "Ran it.",
    "Ran it.\n\nWhat this is about: dates",
    "What this is about: ",
  ]) {
    expect(splitEvidence(plain)).toEqual({ context: null, gaps: null, evidence: plain });
    expect(withDetails({ context: null, gaps: null }, plain)).toBe(plain);
  }
});

it("is another version once anything changed that the user goes by when they allow or approve", () => {
  const seen = {
    round: 1,
    kind: "left-for-you" as const,
    header: "Skills",
    question: "Install the skill",
    options: [{ label: "./fleet link", description: "" }] as ReadonlyArray<InitiativeRunOption>,
    choice: "./fleet link",
    reason: "It is ready.",
    evidence: "Tried on a copy." as string | null,
    confidence: "high" as "high" | "low",
    undoable: true as boolean | null,
    changedTo: null as string | null,
    reworkState: null,
  };
  const changes: ReadonlyArray<Partial<typeof seen>> = [
    { round: 2 },
    { header: "Other" },
    { question: "Sync the skill" },
    { choice: "./fleet sync" },
    { reason: "Can't be undone later: Others get it.\n\nIt is ready." },
    { options: [{ label: "Wait", description: "Until the release" }] },
    { evidence: "Not tried." },
    { confidence: "low" },
    { undoable: null },
    { changedTo: "Later" },
    { evidence: "Not known or not checked: Who else uses it" },
    { options: [] },
    { options: [{ label: "./fleet link", description: "", risks: "It overwrites." }] },
  ];
  const versions = [seen, ...changes.map((change) => ({ ...seen, ...change }))].map(
    decisionVersion,
  );
  expect(new Set(versions).size).toBe(14);
  expect(decisionVersion({ ...seen })).toBe(versions[0]);
});

it("shows the independent check what was called reversible, and every permission with its group", () => {
  const row = {
    kind: "decision" as "decision" | "left-for-you",
    header: "",
    options: [] as ReadonlyArray<InitiativeRunOption>,
    choice: "A" as string | null,
    reason: null,
    evidence: null,
    confidence: null,
    undoable: true as boolean | null,
  };
  const item = (id: string, more: Partial<typeof row>) => ({
    ...row,
    ...more,
    decisionId: InitiativeRunDecisionId.make(id),
    question: `About ${id}?`,
  });
  const permission = {
    kind: "left-for-you",
    choice: "A patch",
    header: NO_PERMISSION_GROUP,
  } as const;
  const brief = reviewBrief(
    { goal: "Ship it", supervised: false },
    {
      pullRequests: [],
      decisions: [
        item("easy", {}),
        item("hard", {
          undoable: false,
          options: [
            {
              label: "A",
              description: "",
              change: "none",
              verdict: "implement",
              risks: "It\nbreaks.",
            },
            { label: "B (Recommended)", description: "" },
          ],
        }),
        item("unknown", { undoable: null }),
        item("grouped", { ...permission, header: "Skills" }),
        item("alone", permission),
        item("password", { kind: "left-for-you", choice: null, undoable: null }),
      ],
    },
  );
  const lines = (id: string) =>
    brief.slice(brief.indexOf(`- ${id}: About ${id}?`)).split("\n- ")[0]!;
  expect(lines("easy")).toContain("Saved as: can be undone");
  expect(lines("hard")).toContain("Saved as: can't be undone");
  expect(lines("hard")).toContain(
    'Option "A": change: none; verdict: implement; risks: It breaks.\n  Option "B": recommended',
  );
  expect(lines("unknown")).toContain("Saved as: not said whether it can be undone");
  expect(lines("grouped")).toContain('Group: "Skills"');
  expect(lines("grouped")).toContain("Prepared: A patch");
  expect(lines("alone")).not.toContain("Group:");
  expect(brief).toContain("The pull requests to check, all drafts:\nNone.");
  expect(brief).not.toContain("About password?");
  expect(brief.indexOf("About hard?")).toBeLessThan(brief.indexOf("About grouped?"));
});
