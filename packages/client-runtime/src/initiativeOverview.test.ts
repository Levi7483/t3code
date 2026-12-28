import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  groupInitiativeWorkers,
  initiativeWorkerPlacement,
  initiativeWorkers,
} from "./initiativeOverview.ts";
import { presentThreadShell } from "./state/models.ts";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const coordinatorId = ThreadId.make("coordinator");

const worker = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  createdBy: "agent",
  creationSource: "mcp",
  lineage: {
    rootThreadId: coordinatorId,
    parentThreadId: coordinatorId,
    relationshipToParent: "subagent",
  },
  latestRunId: RunId.make(`run:${id}`),
  status: "completed",
  ...overrides,
});

const pullRequest = (
  number: number,
  state: PullRequestState | null,
  source: ThreadPullRequestLink["source"] = "agent",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/todo-cli",
  number,
  url: `https://github.com/acme/todo-cli/pull/${number}`,
  source,
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot:
    state === null
      ? null
      : {
          state,
          title: `Pull request ${number}`,
          headBranch: `change-${number}`,
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-06-20T00:00:00.000Z",
        },
  stack: null,
});

const asks = (kind: "command" | "user_input", minutes = 0) => ({
  status: "waiting" as const,
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request"),
    kind,
    createdAt: DateTime.add(v2Now, { minutes }),
  },
});

const settled = { settledOverride: "settled", settledAt: v2Now } as const;
const reopened = { settledOverride: "active", settledAt: null } as const;

describe("initiativeWorkerPlacement", () => {
  it.each<
    [
      name: string,
      overrides: Partial<OrchestrationV2ThreadShell>,
      expected: ReturnType<typeof initiativeWorkerPlacement>,
    ]
  >([
    [
      "an approval beats an open pull request",
      { ...asks("command"), pullRequests: [pullRequest(12, "open")] },
      { group: "waiting", reason: "approval" },
    ],
    ["a question", asks("user_input"), { group: "waiting", reason: "answer" }],
    [
      "marked resolved beats a failure",
      { status: "failed", ...settled, pullRequests: [pullRequest(12, "merged")] },
      { group: "resolved", reason: null },
    ],
    [
      "marked resolved beats a failure behind a message removed before it started",
      { status: "cancelled", lastTurnFailed: true, ...settled },
      { group: "resolved", reason: null },
    ],
    [
      "marked resolved beats a usage limit",
      { status: "failed", lastErrorClass: "usage_limit", ...settled },
      { group: "resolved", reason: null },
    ],
    [
      "an approval beats marked resolved",
      { ...asks("command"), ...settled },
      { group: "waiting", reason: "approval" },
    ],
    [
      "a question beats marked resolved",
      { ...asks("user_input"), ...settled },
      { group: "waiting", reason: "answer" },
    ],
    [
      "running beats marked resolved",
      { status: "running", ...settled },
      { group: "working", reason: null },
    ],
    [
      "a failure behind a message removed before it started",
      { status: "cancelled", lastTurnFailed: true, pullRequests: [pullRequest(12, "open")] },
      { group: "waiting", reason: "failed" },
    ],
    [
      "a usage limit",
      { status: "failed", lastErrorClass: "usage_limit" },
      { group: "waiting", reason: "limited" },
    ],
    [
      "running beats an open pull request",
      { status: "running", pullRequests: [pullRequest(12, "open")] },
      { group: "working", reason: null },
    ],
    [
      "queued beats merged pull requests",
      { status: "queued", pullRequests: [pullRequest(12, "merged")] },
      { group: "working", reason: null },
    ],
    [
      "marked resolved beats an open pull request",
      { ...settled, pullRequests: [pullRequest(12, "open")] },
      { group: "resolved", reason: null },
    ],
    [
      "every pull request merged",
      { pullRequests: [pullRequest(12, "merged"), pullRequest(13, "merged")] },
      { group: "resolved", reason: null },
    ],
    [
      "one pull request still open among merged ones",
      { pullRequests: [pullRequest(12, "merged"), pullRequest(13, "open")] },
      { group: "ready", reason: { pullRequest: 13 } },
    ],
    [
      "a linked pull request whose state is not read yet",
      { pullRequests: [pullRequest(14, null)] },
      { group: "ready", reason: { pullRequest: 14 } },
    ],
    [
      "an open pull request the user unlinked",
      { pullRequests: [pullRequest(12, "merged"), pullRequest(13, "open", "stack-dismissed")] },
      { group: "resolved", reason: null },
    ],
    [
      "reopened with every pull request merged",
      { ...reopened, pullRequests: [pullRequest(12, "merged")] },
      { group: "idle", reason: null },
    ],
    [
      "reopened with an open pull request",
      { ...reopened, pullRequests: [pullRequest(12, "open")] },
      { group: "ready", reason: { pullRequest: 12 } },
    ],
    [
      "one pull request merged and one closed",
      { pullRequests: [pullRequest(12, "merged"), pullRequest(13, "closed")] },
      { group: "idle", reason: null },
    ],
    ["finished with no pull request", {}, { group: "idle", reason: null }],
  ])("%s", (_name, overrides, expected) => {
    expect(initiativeWorkerPlacement(worker("worker", overrides))).toEqual(expected);
  });
});

describe("initiativeWorkers", () => {
  it("lists only the coordinator's own delegated threads", () => {
    const lineage = (parent: string, relationshipToParent: "subagent" | "fork") => ({
      rootThreadId: coordinatorId,
      parentThreadId: ThreadId.make(parent),
      relationshipToParent,
    });
    const shells = [
      { ...v2ThreadShell, id: coordinatorId },
      worker("mine"),
      worker("other-initiative", { lineage: lineage("other-coordinator", "subagent") }),
      worker("helper-of-mine", { lineage: lineage("mine", "subagent") }),
      worker("fork", { lineage: lineage("coordinator", "fork"), createdBy: "user" }),
      worker("provider-native", { creationSource: "provider" }),
      worker("archived", { archivedAt: v2Now }),
    ];
    expect(initiativeWorkers(coordinatorId, shells).map((shell) => shell.id)).toEqual(["mine"]);
  });
});

describe("groupInitiativeWorkers", () => {
  const at = (minutes: number) => {
    const updatedAt = DateTime.add(v2Now, { minutes });
    return { updatedAt, latestRunCompletedAt: updatedAt, latestUserMessageAt: updatedAt };
  };

  it("shows each worker once, groups in reading order and newest first, the longest waiting first even below a worker, without empty groups", () => {
    const groups = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      groupInitiativeWorkers(shells).map(({ group, workers }) => [
        group,
        workers.map(({ shell, reason }) => [shell.id, reason]),
      ]);
    expect(
      groups([
        worker("idle", at(9)),
        worker("resolved", { ...at(8), ...settled }),
        worker("working", { ...at(7), status: "running" }),
        worker("ready-older", { ...at(1), pullRequests: [pullRequest(12, "open")] }),
        worker("ready-newer", { ...at(2), pullRequests: [pullRequest(13, "open")] }),
        worker("waiting-newer", { ...at(0), ...asks("command", 5) }),
        worker("waiting-older", { ...at(3), ...asks("command", 4) }),
      ]),
    ).toEqual([
      [
        "waiting",
        [
          ["waiting-older", "approval"],
          ["waiting-newer", "approval"],
        ],
      ],
      [
        "ready",
        [
          ["ready-newer", { pullRequest: 13 }],
          ["ready-older", { pullRequest: 12 }],
        ],
      ],
      ["working", [["working", null]]],
      ["idle", [["idle", null]]],
      ["resolved", [["resolved", null]]],
    ]);
    const nested = presentThreadShell(
      EnvironmentId.make("test"),
      worker("nested", asks("command", 3)),
    );
    expect(
      groupInitiativeWorkers(
        [worker("asks-itself", { ...at(0), ...asks("command", 4) }), worker("nested-asks", at(9))],
        new Map([[ThreadId.make("nested-asks"), "approval"]]),
        undefined,
        (id) => (id === "nested-asks" ? [nested] : []),
      ).map(({ workers }) => workers.map(({ shell }) => shell.id)),
    ).toEqual([["nested-asks", "asks-itself"]]);
    expect(groups([worker("idle")])).toEqual([["idle", [["idle", null]]]]);
    expect(groups([])).toEqual([]);
  });
});
