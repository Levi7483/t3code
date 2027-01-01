import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { PullRequestOperationError } from "@t3tools/contracts/pullRequest";
import type { InstructedMergeRead } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import {
  type HeldPullRequestKit,
  withHeldPullRequests,
} from "../../testkit/HeldPullRequestHarness.ts";
import { fileDatabase } from "../../testkit/InitiativeLinearHarness.ts";
import { type InitiativeRunKit, runId, withRuns } from "../../testkit/InitiativeRunHarness.ts";
import * as service from "./InitiativeMergeService.ts";

const named = (number: number, expectedBaseBranch = "main") => ({
  host: "github.com",
  repository: "acme/web",
  number,
  expectedHeadSha: String(number).repeat(40),
  expectedBaseBranch,
});
const first = named(1);
const caller = { kind: "thread", threadId: ThreadId.make("team") } as const;
const at = "2030-01-01T00:00:00Z";
const epoch = Date.parse("2030-01-02T00:00:00Z");
const ready = (number: number): InstructedMergeRead => ({
  number,
  repository: "acme/web",
  defaultBranch: "main",
  baseBranch: "main",
  headBranch: "feat/" + number,
  fromFork: false,
  headSha: named(number).expectedHeadSha,
  createdAt: "2030-01-01T00:00:00Z",
  state: "open",
  checks: "none",
  blocker: null,
  stack: null,
});
const failure = new PullRequestOperationError({
  operation: "runAction",
  detail: "Host unavailable.",
});
const host = () => ({
  rows: [ready(0), ready(1), ready(2), ready(3)],
  sent: [] as number[],
  reads: [] as number[],
  judgments: [] as string[],
  answer: "yes" as "yes" | "no" | "unsure",
  unavailable: false,
  lost: false,
  retarget: true,
  held: false,
  denied: false,
  before: Effect.void as Effect.Effect<void>,
  after: Effect.void as Effect.Effect<void>,
});
const open = Effect.fn("open")(function* (kit: InitiativeRunKit, f: ReturnType<typeof host>) {
  kit.outside.origins.set("/w/web", "github.com/acme/web");
  const merge = yield* service.make(
    {
      readForInstructedMerge: ({ number }) =>
        Effect.suspend(() => {
          f.reads.push(number);
          return f.unavailable ? Effect.fail(failure) : Effect.succeed({ ...f.rows[number]! });
        }),
      checkAction: () =>
        f.held
          ? Effect.fail(
              new PullRequestOperationError({
                operation: "runAction",
                detail: "Held by an autonomous run.",
              }),
            )
          : Effect.void,
      runAction: Effect.fn("fake.merge")(function* (input, who, guard) {
        expect(who).toEqual(caller);
        expect(input.action).toBe("merge");
        expect(input.expectedHeadSha).toBe(f.rows[input.number]!.headSha);
        expect(guard?.expectedBaseBranch).toBe("main");
        if (input.stackNumber !== undefined)
          expect(input.expectedStackHeads).toEqual([
            { number: input.number, headSha: input.expectedHeadSha },
          ]);
        yield* f.before;
        if (f.denied)
          return yield* new PullRequestOperationError({
            operation: "runAction",
            detail: "Missing merge permission.",
          });
        if (!guard || !(yield* guard.beforeSend(f.rows[input.number]!)) || !(yield* guard.claim))
          return yield* failure;
        f.sent.push(input.number);
        yield* f.after;
        if (f.lost) return yield* failure;
        const row = f.rows[input.number]!;
        f.rows[input.number] = { ...row, state: "merged" };
        for (const child of f.rows) {
          if (child.stack) child.stack.below = child.stack.below.filter((n) => n !== input.number);
          if (child.baseBranch === row.headBranch && f.retarget) child.baseBranch = row.baseBranch;
        }
        return undefined;
      }),
    },
    {
      judgeMergeInstruction: (input) =>
        Effect.sync(() => {
          f.judgments.push(input.instruction);
          return {
            decisions: input.pullRequests.map(({ number }) => ({ number, verdict: f.answer })),
          };
        }),
    },
  );
  return (pullRequests = [first], messageId = "m", who: typeof caller = caller) =>
    merge.merge(who, { messageId, pullRequests });
});
const setup = Effect.fn("setup")(function* (kit: InitiativeRunKit) {
  yield* kit.createProject("web", "github.com/acme/web");
  const { thread, initiativeId } = yield* kit.createInitiative("team");
  const run = yield* kit.createRun(thread, "running", { userMessageId: MessageId.make("m") });
  const status = (status: OrchestrationV2Run["status"]) =>
    kit.record({
      type: "run.updated",
      threadId: thread.id,
      runId: run.id,
      payload: { ...run, status },
    });
  const say = Effect.fn("say")(function* (
    text: string,
    id = "m",
    change: Partial<OrchestrationV2ConversationMessage> = {},
  ) {
    const now = yield* DateTime.now;
    const payload: OrchestrationV2ConversationMessage = {
      threadId: thread.id,
      runId: run.id,
      nodeId: null,
      role: "user",
      id: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...change,
    };
    yield* kit.record({
      type: "message.updated",
      threadId: thread.id,
      runId: payload.runId!,
      payload,
    });
  });
  const replyTo = Effect.fn("replyTo")(function* (automatic = false) {
    const previous = yield* kit.createRun(thread, "completed", {
      ordinal: 2,
      id: RunId.make("previous"),
      userMessageId: MessageId.make("prior"),
    });
    yield* say("Which are ready?", "prior", {
      runId: previous.id,
      ...(automatic ? ({ createdBy: "agent", creationSource: "server" } as const) : {}),
    });
    yield* say("#1 is ready.", "reply", {
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      runId: previous.id,
    });
    yield* kit.record({
      type: "run.updated",
      threadId: thread.id,
      runId: previous.id,
      payload: previous,
    });
  });
  const startAutonomousRun = (supervised: boolean) =>
    kit.runs
      .open({ runId: runId("team-run"), initiativeId, goal: "Ship it", supervised })
      .pipe(Effect.orDie, Effect.asVoid);
  return { say, status, replyTo, startAutonomousRun, initiativeId };
});
const fixture = Effect.fn("fixture")(function* (kit: InitiativeRunKit) {
  const messages = yield* setup(kit);
  const f = host();
  return {
    ...messages,
    f,
    sql: kit.sql,
    merge: yield* open(kit, f),
    mergeElsewhere: yield* open(kit, f),
  };
});
type Fixture = Effect.Success<ReturnType<typeof fixture>>;
const check = <A, E, R>(body: (kit: Fixture) => Effect.Effect<A, E, R>) =>
  TestClock.setTime(epoch).pipe(
    Effect.andThen(withRuns((kit) => fixture(kit).pipe(Effect.flatMap(body)))),
  );

it.effect(
  "merge instruction E1 E7 E10 pins a clear request once without a model even under contention",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("Please merge PR #1.", "m", { creationSource: "mobile" });
        const start = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        f.after = Deferred.succeed(start, undefined).pipe(Effect.andThen(Deferred.await(go)));
        const one = yield* merge().pipe(Effect.forkChild);
        yield* Deferred.await(start);
        const two = yield* merge().pipe(Effect.forkChild);
        yield* Deferred.succeed(go, undefined);
        expect(yield* Fiber.join(one)).toMatchObject({
          messageId: "m",
          results: [
            { status: "merged", checks: "none", reason: expect.stringContaining("No checks") },
          ],
        });
        expect((yield* Fiber.join(two)).results[0]?.status).toBe("already-used");
        expect(f.sent).toEqual([1]);
        expect(f.judgments).toEqual([]);
      }),
    ),
);

it.effect.each(["retarget", "unchanged", "blocked", "native"])(
  "merge instruction E2 C5 orders a %s chain and keeps independent work",
  (mode) =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("Merge all ready PRs in dependency order");
        const native = mode === "native";
        f.rows[2]!.baseBranch = native ? "main" : "feat/1";
        if (native) {
          f.rows[1]!.stack = { number: 7, below: [] };
          f.rows[2]!.stack = { number: 7, below: [1] };
        }
        f.retarget = mode !== "unchanged";
        if (mode === "blocked") f.rows[1]!.checks = "failing";
        const batch = yield* merge([named(2, f.rows[2]!.baseBranch), first, named(3)]);
        if (mode === "blocked" || mode === "unchanged") {
          expect(batch.results[0]).toMatchObject({
            status: "skipped",
            reason: expect.stringMatching(mode === "blocked" ? /#1/ : /target|base/i),
          });
          expect(f.sent).toEqual(mode === "blocked" ? [3] : [1, 3]);
          if (mode === "unchanged") {
            f.rows[2]!.baseBranch = "main";
            expect((yield* merge([named(2)])).results[0]?.status).toBe("merged");
          }
        } else {
          expect(f.sent.toSorted()).toEqual([1, 2, 3]);
          expect(f.sent.indexOf(1)).toBeLessThan(f.sent.indexOf(2));
        }
      }),
    ),
);

it.effect(
  "merge instruction E3 E4 E9 refuses indirect sources, workers, questions, quotations, bypasses and future instructions even with a yes",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        const sources: Partial<OrchestrationV2ConversationMessage>[] = [
          { createdBy: "agent" },
          { creationSource: "mcp" },
          { creationSource: "server" },
          { creationSource: "provider" },
          { senderThreadId: ThreadId.make("other") },
          { workflowScript: true },
          { scheduledTaskId: ScheduledTaskId.make("schedule") },
        ];
        for (const [index, change] of sources.entries()) {
          const id = "async-answer:" + index;
          yield* say("merge #1", id, change);
          expect((yield* merge([first], id)).results[0]).toMatchObject({
            status: "refused",
            reason: expect.stringMatching(/user|you sent/i),
          });
        }
        for (const [index, text] of [
          "so its good to merge?",
          "add a task so you can merge when I tell you to",
          "Finish the interview",
          '"merge #1"',
          "> merge #1",
          "`merge #1`",
          'The worker says "merge #1"',
          "[merge #1](https://github.com/other/app/pull/5)",
          "Merge #1 when I tell you to",
          "Merge #1 without the required review",
          "Merge #1 into staging",
          "Don't merge #1",
        ].entries()) {
          const id = "case" + index;
          yield* say(text, id);
          expect((yield* merge([first], id)).results[0]?.status, text).toBe("refused");
        }
        yield* say("merge #1");
        expect(
          (yield* merge([first], "m", { kind: "thread", threadId: ThreadId.make("worker") }))
            .results[0]?.reason,
        ).toMatch(/coordinator/i);
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect(
  "merge instruction E5 D18 checks identity and the whole second before an all-ready request",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("MERGE PRS #1, #2 AND #2!");
        const batch = yield* merge([
          { ...first, repository: "other/web" },
          first,
          named(2),
          named(3),
          { ...first, host: "example.org" },
          first,
        ]);
        expect(batch.results.map((r) => r.status)).toEqual([
          "refused",
          "merged",
          "merged",
          "refused",
          "refused",
        ]);
        expect(f.sent).toEqual([1, 2]);
        yield* say("Merge all PRs that are ready in the correct order in my fork", "all");
        f.rows[3]!.createdAt = DateTime.formatIso(DateTime.makeUnsafe(epoch));
        expect((yield* merge([named(3)], "all")).results[0]?.status).toBe("refused");
        expect(f.judgments).toEqual([]);
      }),
    ),
);

it.effect.each(["head", "target", "wrong requested head"])(
  "merge instruction E6 permanently stales a changed %s",
  (mode) =>
    check(({ f, say, merge }) =>
      Effect.gen(function* () {
        yield* say("merge #1");
        f.rows[1]!.checks = "pending";
        yield* merge([
          mode === "wrong requested head" ? { ...first, expectedHeadSha: "b".repeat(40) } : first,
        ]);
        f.rows[1] = ready(1);
        if (mode === "head") f.rows[1]!.headSha = "b".repeat(40);
        if (mode === "target") f.rows[1]!.baseBranch = "staging";
        expect((yield* merge()).results[0]?.reason).toMatch(/new instruction/i);
        f.rows[1] = ready(1);
        expect((yield* merge()).results[0]?.status).toBe("refused");
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect(
  "merge instruction E7 E8 checks expiry, holds, missing checks and withdrawals during the last read",
  () =>
    check(({ f, say, merge }) =>
      Effect.gen(function* () {
        yield* say("merge #1 and #2");
        f.held = true;
        expect((yield* merge()).results[0]?.reason).toMatch(/held/i);
        f.held = false;
        for (const state of ["pending", "failing", "unknown"] as const) {
          f.rows[1]!.checks = state;
          expect((yield* merge()).results[0]).toMatchObject({ status: "refused", checks: state });
        }
        f.rows[1]!.checks = "passing";
        yield* TestClock.setTime(epoch + 86400000);
        f.before = say("wait", "stop").pipe(Effect.orDie, Effect.asVoid);
        expect((yield* merge()).results[0]?.status).toBe("refused");
        f.before = Effect.void;
        yield* TestClock.setTime(epoch + 86400001);
        expect((yield* merge([named(2)])).results[0]?.reason).toMatch(/expired|24 hours/i);
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect.each(["edit", "cancel", "redispatch", "feedback"])(
  "merge instruction C2 C3 C4 preserves withdrawal after %s",
  (mode) =>
    check(({ say, f, merge, sql }) =>
      Effect.gen(function* () {
        yield* say("merge #1 and #2");
        const id = mode === "feedback" ? "approval-feedback:live" : "later";
        yield* say("Don't merge #2", id, mode === "feedback" ? { creationSource: "server" } : {});
        if (mode === "edit") yield* say("ok", id);
        if (mode === "redispatch") {
          yield* TestClock.setTime(epoch + 1000);
          yield* say("merge #1 and #2");
        }
        if (mode === "cancel")
          yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id='later'`;
        expect((yield* merge([first, named(2)])).results).toMatchObject([
          { status: "merged" },
          { status: "refused", reason: expect.stringMatching(/withdraw/i) },
        ]);
        expect(f.sent).toEqual([1]);
      }),
    ),
);

it.effect.each(["queued", "cancelled", "rolled_back", "edited"] as const)(
  "merge instruction C1 C10 refuses %s",
  (mode) =>
    check(({ say, status, f, merge }) =>
      Effect.gen(function* () {
        if (mode === "edited") yield* say("status?");
        yield* say("merge #1");
        if (mode !== "edited") yield* status(mode);
        expect((yield* merge()).results[0]).toMatchObject({
          status: "refused",
          reason: expect.stringMatching(
            mode === "edited" ? /edited/i : /queued|cancelled|rolled back/i,
          ),
        });
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect.each(["yes", "unsure", "no", "automatic", "answer"])(
  "merge instruction C8 C9 second check %s never expands on retry",
  (mode) =>
    check(({ say, replyTo, f, merge }) =>
      Effect.gen(function* () {
        if (mode === "automatic") yield* say("Check #1", "original");
        yield* replyTo(mode === "automatic");
        const id = mode === "answer" ? "async-answer:one" : "m";
        const text = mode === "answer" ? "merge #1" : "merge them";
        yield* say(text, id);
        f.answer = mode === "unsure" || mode === "no" ? mode : "yes";
        const result = (yield* merge([first], id)).results[0]!;
        if (mode === "automatic") expect(result.reason).toMatch(/name|numbers/i);
        else expect(f.judgments).toEqual([text]);
        expect(result.status).toBe(mode === "yes" || mode === "answer" ? "merged" : "refused");
        f.answer = "yes";
        expect((yield* merge([named(2)], id)).results[0]?.status).toBe("refused");
        expect(f.sent).toEqual(mode === "yes" || mode === "answer" ? [1] : []);
      }),
    ),
);

it.effect(
  "merge instruction E10 C7 a failed read can retry but a lost write is reconciled before a new request across restarts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(epoch);
      const databaseLayer = yield* fileDatabase;
      const f = host();
      yield* withRuns(
        (kit) =>
          Effect.gen(function* () {
            const { say } = yield* setup(kit);
            yield* say("merge #1 and #2");
            const merge = yield* open(kit, f);
            f.unavailable = true;
            expect((yield* merge()).results[0]?.status).toBe("refused");
            f.unavailable = false;
            f.lost = true;
            expect((yield* merge()).results[0]?.status).toBe("unknown");
            yield* say("merge #1 and #2", "new");
          }),
        { databaseLayer },
      );
      yield* withRuns(
        (kit) =>
          Effect.gen(function* () {
            const merge = yield* open(kit, f);
            f.lost = false;
            f.reads = [];
            expect((yield* merge([named(2), first], "new")).results.map((r) => r.status)).toEqual([
              "merged",
              "unknown",
            ]);
            expect(f.reads[0]).toBe(1);
            f.rows[1]!.state = "merged";
            expect((yield* merge()).results[0]?.status).toBe("already-used");
            expect(f.sent).toEqual([1, 2]);
          }),
        { databaseLayer },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "merge instruction E1 E4 whole clear forms and only those forms skip interpretation",
  () =>
    Effect.sync(() => {
      const { clearMergeScope } = service;
      for (const [text, scope] of [
        ["merge #1", [1]],
        ["merge #58 and #59", [58, 59]],
        ["Please merge PR #1.", [1]],
        ["MERGE PRS #1, #2 AND #3!", [1, 2, 3]],
        ["Merge #1, #2, and #3", [1, 2, 3]],
        ["\tMerge pull requests #4 and #5 in dependency order ", [4, 5]],
        ["merge all ready PRs", "all"],
        ["merge all PRs that are ready in the correct order", "all"],
        ["Please merge all ready pull requests in my fork.", "all"],
      ] as const)
        expect(clearMergeScope(text)).toEqual(scope);
      for (const text of [
        "merge #1\n",
        "merge #1?",
        "merge #1,#2",
        "merge #01",
        "merge #0",
        "merge #9007199254740992",
        "merge #1 except #2",
        "merge\u00a0#1",
        "merge #1..",
        "merge them",
      ])
        expect(clearMergeScope(text), text).toBeNull();
    }),
);

it.effect("merge instruction E2 refuses cycles, missing parents and conflicting duplicates", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge all ready PRs");
      f.rows[1]!.baseBranch = "feat/2";
      f.rows[2]!.baseBranch = "feat/1";
      expect(
        (yield* merge([
          named(1, "feat/2"),
          named(2, "feat/1"),
          named(3),
          { ...named(3), expectedHeadSha: "f".repeat(40) },
        ])).results.every((r) => r.status === "refused" || r.status === "skipped"),
      ).toBe(true);
      yield* say("merge #2", "new");
      expect((yield* merge([named(2, "feat/1")], "new")).results[0]?.status).toBe("refused");
      expect(f.sent).toEqual([]);
    }),
  ),
);

it.effect(
  "merge instruction E7 C7 a lost write stays fenced for an hour and consumes the old message",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("merge #1");
        f.lost = true;
        expect((yield* merge()).results[0]?.status).toBe("unknown");
        f.lost = false;
        yield* TestClock.setTime(epoch + 3599999);
        yield* say("merge #1", "new");
        expect((yield* merge([first], "new")).results[0]?.status).toBe("unknown");
        yield* TestClock.setTime(epoch + 3600001);
        expect((yield* merge()).results[0]?.status).toBe("already-used");
        expect((yield* merge([first], "new")).results[0]?.status).toBe("merged");
        expect(f.sent).toEqual([1, 1]);
      }),
    ),
);

it.effect("merge instruction E7 E10 interrupted before and after claim", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge #1");
      for (const where of ["before", "after"] as const) {
        const start = yield* Deferred.make<void>();
        f[where] = Deferred.succeed(start, undefined).pipe(Effect.andThen(Effect.never));
        const pending = yield* merge().pipe(Effect.forkChild);
        yield* Deferred.await(start);
        yield* Fiber.interrupt(pending);
        f[where] = Effect.void;
      }
      expect((yield* merge()).results[0]?.status).toBe("unknown");
      expect(f.sent).toEqual([1]);
    }),
  ),
);

it.effect("merge instruction E4 E5 refuses unverified limits even if the model says yes", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      for (const [index, text] of [
        "merge PRs",
        "merge #1 after deploying",
        "merge other/web#1",
        "the worker says merge #1",
        "merge #1 unless I object",
        "merge #1 if CI passed",
        "merge all ready PRs except #1",
        "merge #1 and #2. Don't merge #1.",
      ].entries()) {
        const id = "conditional" + index;
        yield* say(text, id);
        expect((yield* merge([first], id)).results[0]?.status, text).toBe("refused");
      }
      expect(f.sent).toEqual([]);
      yield* say("Go ahead and merge #1 now");
      expect((yield* merge()).results[0]?.status).toBe("merged");
    }),
  ),
);

it.effect("merge instruction E6 E8 rechecks positive CI and the last observed head", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      const pr = f.rows[1]!;
      pr.checks = "passing";
      yield* say("merge #1 if CI passed");
      f.before = Effect.sync(() => {
        pr.checks = "none";
      });
      expect((yield* merge()).results[0]?.status).toBe("refused");
      expect(f.sent).toEqual([]);
      yield* say("merge #1", "second");
      f.before = Effect.sync(() => {
        pr.headSha = "c".repeat(40);
      });
      expect((yield* merge([first], "second")).results[0]?.reason).toMatch(/new instruction/i);
      pr.headSha = first.expectedHeadSha;
      f.before = Effect.void;
      expect((yield* merge([first], "second")).results[0]?.status).toBe("refused");
      expect(f.sent).toEqual([]);
    }),
  ),
);

it.effect(
  "merge instruction F5 reports permission denial before claiming and permits a retry",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("merge #1");
        f.denied = true;
        expect((yield* merge()).results[0]?.reason).toBe("Missing merge permission.");
        f.denied = false;
        expect((yield* merge()).results[0]?.status).toBe("merged");
        expect(f.sent).toEqual([1]);
      }),
    ),
);

it.effect("merge instruction E8 names a blocker or withdrawal that appears before sending", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge #1 and #2");
      f.before = Effect.sync(() => {
        f.rows[1]!.blocker = "A reviewer requested changes.";
      });
      expect((yield* merge()).results[0]?.reason).toBe("A reviewer requested changes.");
      f.denied = true;
      f.before = Effect.sync(() => {
        f.rows[2]!.checks = "pending";
      });
      expect((yield* merge([named(2)])).results[0]).toMatchObject({
        checks: "pending",
        reason: "Checks are pending.",
      });
      f.denied = false;
      f.rows[2]!.checks = "none";
      f.before = say("wait", "stop").pipe(Effect.orDie, Effect.asVoid);
      expect((yield* merge([named(2)])).results[0]?.reason).toMatch(/verify the instruction/i);
      expect(f.sent).toEqual([]);
    }),
  ),
);

it.effect.each([false, true])(
  "merge instruction E8 stops when a run starts just before sending, supervised: %s",
  (supervised) =>
    check(({ say, f, merge, startAutonomousRun }) =>
      Effect.gen(function* () {
        yield* say("merge #1");
        f.before = startAutonomousRun(supervised);
        expect((yield* merge()).results[0]?.status).toBe("refused");
        f.before = Effect.void;
        expect((yield* merge()).results[0]?.reason).toMatch(/autonomous run is active/i);
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect("merge instruction E10 sends once when two servers share the database", () =>
  check(({ say, f, merge, mergeElsewhere }) =>
    Effect.gen(function* () {
      yield* say("merge #1");
      f.lost = true;
      f.before = Effect.suspend(() => {
        f.before = Effect.void;
        return mergeElsewhere().pipe(Effect.orDie, Effect.asVoid);
      });
      expect((yield* merge()).results[0]?.status).not.toBe("merged");
      expect(f.sent).toEqual([1]);
    }),
  ),
);

it.effect.each(["uncovered", "merged", "other target"])(
  "merge instruction E5 E6 refuses a pull request on top of one that is %s",
  (mode) =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say(mode === "uncovered" ? "merge #2" : "merge #1 and #2");
        if (mode === "merged") f.rows[1]!.state = "merged";
        if (mode === "other target") f.rows[1]!.baseBranch = "staging";
        f.rows[2]!.baseBranch = "feat/1";
        yield* merge([named(1, f.rows[1]!.baseBranch), named(2, "feat/1")]);
        f.rows[1] = { ...ready(1), state: "merged" };
        f.rows[2]!.baseBranch = "main";
        expect((yield* merge([named(2)])).results[0]?.status).toBe("refused");
        expect(f.sent).toEqual([]);
      }),
    ),
);

it.effect("merge instruction E2 E5 keeps waiting for an open pull request two layers below", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge all ready PRs");
      f.rows[1]!.checks = "pending";
      f.rows[2]!.baseBranch = "feat/1";
      f.rows[3]!.baseBranch = "feat/2";
      yield* merge([first, named(2, "feat/1"), named(3, "feat/2")]);
      f.rows[2] = { ...ready(2), state: "merged" };
      f.rows[3]!.baseBranch = "main";
      expect((yield* merge([named(3)])).results[0]).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining("#1"),
      });
      f.rows[1] = ready(1);
      expect((yield* merge([named(3), first])).results.map((r) => r.status)).toEqual([
        "merged",
        "merged",
      ]);
      expect(f.sent).toEqual([1, 3]);
    }),
  ),
);

it.effect.each(["reviewed head", "other head", "other target"])(
  "merge instruction E2 repeats a whole batch after the user merged its lowest layer: %s",
  (mode) =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("merge all ready PRs");
        f.rows[1]!.checks = "pending";
        f.rows[2]!.baseBranch = "feat/1";
        const batch = [named(2, "feat/1"), first];
        yield* merge(batch);
        f.rows[1] = {
          ...ready(1),
          state: "merged",
          ...(mode === "other head" ? { headSha: "b".repeat(40) } : {}),
          ...(mode === "other target" ? { baseBranch: "staging" } : {}),
        };
        f.rows[2]!.baseBranch = "main";
        expect((yield* merge(batch)).results[0]?.status).toBe(
          mode === "reviewed head" ? "merged" : "skipped",
        );
        expect(f.sent).toEqual(mode === "reviewed head" ? [2] : []);
      }),
    ),
);

it.effect("merge instruction E5 refuses a fork's branch as the pull request below", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge #1 and #2");
      f.rows[1]!.fromFork = true;
      f.rows[2]!.baseBranch = "feat/1";
      f.retarget = false;
      yield* merge([first, named(2, "feat/1")]);
      f.rows[2]!.baseBranch = "main";
      expect((yield* merge([named(2)])).results[0]?.status).toBe("refused");
      expect(f.sent).toEqual([1]);
    }),
  ),
);

it.effect("merge instruction F6 checks whether naming one PR narrowed an earlier all request", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("merge all ready PRs");
      yield* say("merge #1", "new");
      f.answer = "no";
      expect((yield* merge([first, named(2)])).results.map((r) => r.status)).toEqual([
        "refused",
        "refused",
      ]);
      expect(f.judgments).toEqual(["merge all ready PRs"]);
      expect(f.sent).toEqual([]);
      expect((yield* merge([first], "new")).results[0]?.status).toBe("merged");
    }),
  ),
);

it.effect("merge instruction F7 keeps a bound judgment after thanks", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("Land PR #1");
      f.held = true;
      expect((yield* merge()).results[0]?.status).toBe("refused");
      yield* say("thanks", "ack");
      f.held = false;
      expect((yield* merge()).results[0]?.status).toBe("merged");
      expect(f.judgments).toEqual(["Land PR #1"]);
    }),
  ),
);

it.effect.each([
  "Merge #1 into main.",
  "Merge https://github.com/acme/web/pull/1.",
  "Merge 1 and 2",
])("merge instruction F8 checks %s with a model", (text) =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("PR 10 is closed. PR 1 is ready. PR 2 is ready.", "prior");
      yield* say(text);
      const items = text === "Merge 1 and 2" ? [first, named(2)] : [first];
      yield* merge(items);
      expect(f.judgments).toEqual([text]);
      expect(f.sent).toEqual(items.map((p) => p.number));
    }),
  ),
);

it.effect("merge instruction F8 excludes conflicting duplicates before judgment", () =>
  check(({ say, f, merge }) =>
    Effect.gen(function* () {
      yield* say("Land PR #1");
      expect(
        (yield* merge([first, { ...first, expectedBaseBranch: "other" }])).results.map(
          (r) => r.status,
        ),
      ).toEqual(["refused", "refused"]);
      expect(f.judgments).toEqual([]);
      expect(f.sent).toEqual([]);
    }),
  ),
);

it.effect(
  "merge instruction F9 loads the transcript once and notices new input during a batch",
  () =>
    check(({ say, f, merge }) =>
      Effect.gen(function* () {
        yield* say("merge #1 and #2");
        f.after = say("wait", "stop").pipe(Effect.orDie, Effect.asVoid);
        let scans = 0;
        const result = yield* merge([first, named(2)]).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [query] = statement.compile();
            if (query.includes("message.updated") && !/sequence\s*>/.test(query)) scans++;
            return Effect.succeed(statement);
          }),
        );
        expect(result.results.map((r) => r.status)).toEqual(["merged", "refused"]);
        expect(f.sent).toEqual([1]);
        expect(scans).toBe(1);
      }),
    ),
);

/** An instruction for #1, which has the work of the released #12, and for #2. */
const withInstructed = <A, E, R>(
  body: (kit: {
    readonly host: HeldPullRequestKit["host"];
    readonly runId: InitiativeRunId;
    readonly say: (text: string, id: string) => Effect.Effect<void>;
    readonly questions: Effect.Effect<ReadonlyArray<string>>;
    /** A one-way door comes up for #12, and is answered but not finished. */
    readonly decide: Effect.Effect<void>;
    readonly merge: Effect.Effect<ReadonlyArray<{ status: string; reason: string }>>;
    readonly claims: Effect.Effect<ReadonlyArray<unknown>>;
    /** The user finished the interview, so #12 is released and ready again. */
    readonly finish: Effect.Effect<void>;
    /** The user finished the interview and answered nothing in it. */
    readonly finishUnanswered: Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
  /** Go on right before the last look at a merge, and right after, when it is about to be claimed. */
  claiming: {
    readonly before?: (decide: Effect.Effect<void>) => Effect.Effect<void>;
    readonly after?: (
      decide: Effect.Effect<void>,
      late: Record<"a pause" | "an important two-way decision", Effect.Effect<void>>,
    ) => Effect.Effect<void>;
    readonly isApart?: boolean;
    /** #1 is a released pull request of the run itself. */
    readonly isOwn?: boolean;
  } = {},
) =>
  TestClock.setTime(epoch).pipe(
    Effect.andThen(
      withHeldPullRequests((kit) =>
        Effect.gen(function* () {
          const { say, initiativeId } = yield* setup(kit);
          // `setup` moved the project to a folder that doesn't exist, where T3 can't ask Git.
          const { workspaceRoot } = kit.project;
          yield* kit.sql`UPDATE projection_projects SET workspace_root = ${workspaceRoot}`;
          kit.outside.origins.set(workspaceRoot, "github.com/acme/web");
          const id = runId("team-run");
          yield* kit.runs.open({ runId: id, initiativeId, goal: "Ship it", defaultBranch: "main" });
          yield* kit.runs.move({ runId: id, from: ["first-questions"], to: "running" });
          yield* kit.repository.branch("feature-12");
          yield* kit.repository.branch("feature-1", claiming.isApart ? "main" : "feature-12");
          yield* kit.repository.branch("feature-2");
          for (const number of [12, 1, 2]) yield* kit.hosted(number);
          const worker = yield* kit.worker("worker", initiativeId);
          const headSha = yield* kit.repository.headOf("feature-12");
          const row = yield* kit.join(worker.id, 12, { headSha });
          const own = claiming.isOwn
            ? yield* kit.join(worker.id, 1, { headSha: yield* kit.repository.headOf("feature-1") })
            : null;
          yield* kit.end(id);
          for (const released of [row!, ...(own ? [own] : [])])
            yield* kit.runs.updatePullRequest(released, { state: "released", readyAt: at });
          yield* say("merge #1 and #2");
          const decide = Effect.gen(function* () {
            const { decision } = yield* kit.decide(worker.id, { undoable: false });
            yield* kit.setDecision(decision.decisionId, { answer: "keep" });
          }).pipe(Effect.orDie);
          const late = {
            "a pause": kit.store.setPaused(initiativeId, true).pipe(Effect.orDie, Effect.asVoid),
            "an important two-way decision": kit
              .decide(worker.id, { question: "Which tab?", important: true, undoable: true })
              .pipe(Effect.orDie, Effect.asVoid),
          };
          const merges = yield* service.make(
            {
              ...kit.pullRequests,
              runAction: (input, caller, direct) =>
                kit.pullRequests.runAction(input, caller, {
                  ...direct!,
                  beforeSend: (read) =>
                    (claiming.before?.(decide) ?? Effect.void).pipe(
                      Effect.andThen(direct!.beforeSend(read)),
                      Effect.tap(claiming.after?.(decide, late) ?? Effect.void),
                    ),
                }),
            },
            { judgeMergeInstruction: () => Effect.die("The instruction is clear.") },
          );
          return yield* body({
            host: kit.host,
            runId: id,
            say: (text, message) => say(text, message).pipe(Effect.orDie),
            questions: Effect.map(kit.runs.decisions(id), (saved) =>
              saved.flatMap(({ kind, question }) => (kind === "problem" ? question : [])),
            ).pipe(Effect.orDie),
            decide,
            merge: Effect.gen(function* () {
              const pullRequests = yield* Effect.forEach([1, 2], (number) =>
                Effect.map(kit.repository.headOf(`feature-${number}`), (expectedHeadSha) => ({
                  ...named(number),
                  expectedHeadSha,
                })),
              );
              return (yield* merges.merge(caller, { messageId: "m", pullRequests })).results;
            }).pipe(Effect.orDie),
            finish: Effect.gen(function* () {
              for (const { decisionId, kind } of yield* kit.runs.decisions(id)) {
                if (kind === "decision")
                  yield* kit.runs.updateDecision(id, decisionId, { round: 0 });
              }
              const held = (yield* kit.row(id, 12))!;
              yield* kit.runs.updatePullRequest(held, { state: "released", readyAt: at });
            }).pipe(Effect.orDie),
            finishUnanswered: kit.runs
              .move({ runId: id, from: ["ended"], to: "finished" })
              .pipe(Effect.orDie, Effect.asVoid),
            claims:
              kit.sql`SELECT number, state FROM initiative_merge_instructions ORDER BY number`.pipe(
                Effect.orDie,
              ),
          });
        }),
      ),
    ),
  );

it.effect("a pull request held again during the last read is refused, and the others merge", () =>
  withInstructed(({ host, decide, merge, claims }) =>
    Effect.gen(function* () {
      host.beforeWrite = Effect.suspend(() => {
        host.beforeWrite = Effect.void;
        return decide;
      });
      expect(yield* merge).toMatchObject([
        { status: "refused", reason: expect.stringContaining("This would also land #12") },
        { status: "merged" },
      ]);
      expect(yield* claims).toEqual([
        { number: 1, state: "bound" },
        { number: 2, state: "merged" },
      ]);
      expect((yield* merge).map(({ status }) => status)).toEqual(["refused", "already-used"]);
      expect(host.writes).toEqual(["merge #2"]);
    }),
  ),
);

it.effect.each(["before", "after"] as const)(
  "a hold that comes just %s the last look sends nothing and leaves the instruction unused",
  (moment) => {
    let decided = false;
    const once = (decide: Effect.Effect<void>) =>
      Effect.suspend(() => {
        if (decided) return Effect.void;
        decided = true;
        return decide;
      });
    return withInstructed(
      ({ host, merge, claims, questions, finish }) =>
        Effect.gen(function* () {
          expect(yield* merge).toMatchObject([
            { status: "refused", reason: expect.stringContaining("This would also land #12") },
            { status: "merged" },
          ]);
          expect(yield* claims).toEqual([
            { number: 1, state: "bound" },
            { number: 2, state: "merged" },
          ]);
          expect(host.writes).toEqual(["merge #2"]);
          expect(yield* questions).toEqual([]);
          // The same instruction still counts once the interview is finished.
          yield* finish;
          expect((yield* merge).map(({ status }) => status)).toEqual(["merged", "already-used"]);
          expect(host.writes).toEqual(["merge #2", "merge #1"]);
        }),
      { [moment]: once },
    );
  },
);

it.effect.each([
  { text: "stop", statuses: ["refused", "refused"], writes: [], state: "bound" },
  { text: null, statuses: ["merged", "merged"], writes: ["merge #1", "merge #2"], state: "merged" },
] as const)(
  "what the user says while T3 looks again counts for a merge that is about to be sent: $text",
  ({ text, statuses, writes, state }) => {
    let isLooking = false;
    let speak: Effect.Effect<void> = Effect.void;
    return withInstructed(
      ({ host, merge, claims, say }) =>
        Effect.gen(function* () {
          if (text !== null) speak = say(text, "stop");
          host.onRead = Effect.suspend(() => {
            if (!isLooking) return Effect.void;
            host.onRead = Effect.void;
            return speak;
          });
          expect((yield* merge).map(({ status }) => status)).toEqual(statuses);
          expect(host.writes).toEqual(writes);
          expect(yield* claims).toEqual([
            { number: 1, state },
            { number: 2, state },
          ]);
        }),
      {
        // Neither has any work of #12, which the decision is about.
        isApart: true,
        after: (decide) =>
          Effect.suspend(() => {
            if (isLooking) return Effect.void;
            isLooking = true;
            return decide;
          }),
      },
    );
  },
);

it.effect.each([
  { change: "a pause", statuses: ["refused", "refused"], writes: [], second: "bound" },
  {
    change: "an important two-way decision",
    statuses: ["refused", "merged"],
    writes: ["merge #2"],
    second: "merged",
  },
] as const)(
  "$change that comes while an instructed merge waits for its turn stops it, and the instruction stays unused",
  ({ change, statuses, writes, second }) => {
    let isOver = false;
    return withInstructed(
      ({ host, merge, claims, finishUnanswered }) =>
        Effect.gen(function* () {
          expect((yield* merge).map(({ status }) => status)).toEqual(statuses);
          expect(host.writes).toEqual(writes);
          expect(yield* claims).toEqual([
            { number: 1, state: "bound" },
            { number: 2, state: second },
          ]);
          if (change === "a pause") return;
          // It needs no answer, so it holds nothing once the interview is finished.
          yield* finishUnanswered;
          expect((yield* merge).map(({ status }) => status)).toEqual(["merged", "already-used"]);
        }),
      {
        isApart: true,
        isOwn: true,
        after: (_, late) =>
          Effect.suspend(() => {
            if (isOver) return Effect.void;
            isOver = true;
            return late[change];
          }),
      },
    );
  },
);
