import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { describe, expect, it } from "@effect/vitest";

import { decisionId, pullRequestsTouched } from "./runInterview.ts";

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
      decisionId(run, { threadId: thread("a"), clientRequestId: "bc" }),
      decisionId(run, { requestId: "a", questionId: "bc" }),
      decisionId(run, { requestId: "ab", questionId: "c" }),
      decisionId(run, { key: "abc" }),
      // Only a question's text is made alike.
      decisionId(run, { threadId: thread("a"), clientRequestId: "BC" }),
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
      readonly tasks?: ReadonlyArray<string>;
      readonly below?: number;
    } = {},
  ) => {
    const [host, repository, number] = name.split(/:|#/) as [string, string, string];
    return {
      host,
      repository,
      number: Number(number),
      threadId: from.thread === undefined ? null : thread(from.thread),
      taskIds: tasks(from.tasks ?? []),
      belowNumber: from.below ?? null,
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
    ["of a worker without a PR", "idle", null, []],
    ["of the run as a whole", null, null, all],
  ])("a decision %s", (_, worker, named, touched) => {
    const decision = {
      workerThreadId: worker === null ? null : thread(worker),
      taskIds: named === null ? null : tasks(named),
    };
    expect(
      pullRequestsTouched(decision, prs).map(
        ({ host, repository, number }) => `${host}:${repository}#${number}`,
      ),
    ).toEqual(touched);
  });
});
