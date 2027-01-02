import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { initiativeWorkerActivity } from "./initiativeWorkerStage.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

type Shell = Partial<OrchestrationV2ThreadShell>;

const at = (minute: number) => `2026-06-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
const time = (minute: number) => DateTime.makeUnsafe(at(minute));
const first = RunId.make("first");
const second = RunId.make("second");

const working: Shell = {
  status: "running",
  latestRunId: first,
  activeRunId: first,
  activityRunStatus: "running",
  activityRunStartedAt: time(0),
};
/** Its run ended, and what it started goes on. */
const parked: Shell = {
  status: "completed",
  latestRunId: first,
  activeRunId: null,
  activityRunStatus: null,
  pendingBackgroundTasks: [{ taskId: "task", kind: "subagent", description: "Secret text" }],
};
const reports = (phase: string, minute: number, runId = first) => [
  { runId, phase, startedAt: at(minute) },
];
const helper = (id: string, minute: number, change: Shell = {}): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  ...working,
  id: ThreadId.make(id),
  activityRunStartedAt: time(minute),
  lineage: {
    rootThreadId: ThreadId.make("lead"),
    parentThreadId: v2ThreadShell.id,
    relationshipToParent: "subagent",
    role: "review",
  },
  ...change,
});
const done: Shell = { status: "completed", activeRunId: null, activityRunStatus: null };
const unnamed: Shell = { lineage: { ...helper("any", 0).lineage, role: undefined } };

it.each<
  [
    name: string,
    worker: Shell,
    helpers: ReadonlyArray<OrchestrationV2ThreadShell>,
    reported: ReturnType<typeof reports>,
    /** `reviewers` when the time is that of the longest-running of them. */
    stage: [phase: string, minute: number, reviewers?: number] | null,
    waitsFor: unknown,
  ]
>([
  ["a reported phase", working, [], reports("planning", 2), ["planning", 2], null],
  ["nothing reported", working, [], [], null, null],
  ["a phase without a name here", working, [], reports("other", 2), null, null],
  ["a phase only a newer server knows", working, [], reports("deploying", 2), null, null],
  [
    "a follow-up queued behind the run",
    { ...working, status: "queued", latestRunId: second },
    [],
    reports("implementation", 2),
    ["implementation", 2],
    null,
  ],
  [
    "a new run before it reports",
    { ...working, latestRunId: second, activeRunId: second },
    [helper("reviewer", 5, done)],
    reports("implementation", 2),
    null,
    null,
  ],
  [
    "a run that ended with background work left",
    {
      ...parked,
      pendingBackgroundTasks: [
        { taskId: "task", kind: "command", description: "Build", awaited: true },
      ],
    },
    [],
    reports("implementation", 2),
    null,
    { kind: "background" },
  ],
  [
    "a run that ended with a reviewer left",
    parked,
    [helper("reviewer", 5)],
    reports("implementation", 2),
    ["review", 5, 1],
    { kind: "reviewers", count: 1 },
  ],
  [
    "a run that ended with a reviewer and another helper left",
    parked,
    [helper("reviewer", 5), helper("tester", 6, unnamed)],
    [],
    ["review", 5, 1],
    { kind: "helpers", count: 2 },
  ],
  [
    "a wait for one of two helpers, which it does not name",
    { ...working, blockedOnThreadWait: true },
    [helper("reviewer", 5), helper("tester", 6, unnamed)],
    reports("implementation", 8),
    ["implementation", 8],
    { kind: "thread" },
  ],
  [
    "a run that ended with another helper left",
    parked,
    [helper("builder", 5, unnamed)],
    reports("implementation", 2),
    null,
    { kind: "helpers", count: 1 },
  ],
  [
    "a reviewer that started after the report",
    working,
    [helper("late", 7), helper("early", 5), helper("finished", 3, done)],
    reports("implementation", 2),
    ["review", 5, 2],
    null,
  ],
  [
    "the later reviewer once the earlier one finished",
    working,
    [helper("late", 14), helper("early", 0, done)],
    [],
    ["review", 14, 1],
    null,
  ],
  [
    "reviewers from before and after the report",
    working,
    [helper("late", 14), helper("early", 1)],
    reports("fixing", 8),
    ["review", 1, 2],
    null,
  ],
  [
    "a report after the reviewer started",
    working,
    [helper("reviewer", 5)],
    reports("fixing", 8),
    ["fixing", 8],
    null,
  ],
  [
    "a reviewer under a reported review",
    { ...working, blockedOnThreadWait: true },
    [helper("reviewer", 5)],
    reports("review", 2),
    ["review", 2],
    { kind: "thread" },
  ],
  [
    "a reviewer of another worker",
    working,
    [
      helper("reviewer", 5, {
        lineage: { ...helper("any", 0).lineage, parentThreadId: ThreadId.make("else") },
      }),
    ],
    reports("planning", 2),
    ["planning", 2],
    null,
  ],
  [
    "tests in the queue",
    { ...working, testQueue: { ahead: 2, since: Date.parse(at(6)) } },
    [],
    reports("testing", 2),
    ["testing", 2],
    { kind: "tests", ahead: 2 },
  ],
])("says what a worker does and waits for: %s", (_, worker, helpers, reported, stage, waitsFor) => {
  expect(initiativeWorkerActivity({ ...v2ThreadShell, ...worker }, helpers, reported)).toEqual({
    stage: stage && { phase: stage[0], startedAt: at(stage[1]), reviewers: stage[2] ?? 0 },
    waitsFor,
  });
});
