import { describe, expect, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { queueLimitInEffect } from "@t3tools/contracts/initiativeQueue";
import { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as TestClock from "effect/testing/TestClock";

import {
  fileDatabase,
  type InitiativeLinearKit,
  type LinkedInitiative,
  taskId,
  withServer,
} from "../../testkit/InitiativeLinearHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as InitiativePlanService from "./InitiativePlanService.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import { type ControlFacts, type ControlRequest, decideControl } from "./queueControls.ts";

const HOUR = "1970-01-01T01:00:00.000Z";
const ACTIONS = ["hold", "set-limit", "resume", "continue"] as const;
const PRESSED = "Stop was pressed on the coordinator. Only the user can continue the queue.";

const alone = (kit: InitiativeLinearKit) =>
  Effect.flatMap(kit.createProject("website", "github.com/acme/website"), (projectId) =>
    kit.createInitiative("website", projectId),
  );
const withInitiative = <A, E, R>(
  body: (website: LinkedInitiative, kit: InitiativeLinearKit) => Effect.Effect<A, E, R>,
  options: Parameters<typeof withServer>[1] = {},
) =>
  withServer((kit) => Effect.flatMap(alone(kit), (website) => body(website, kit)), {
    planApproval: true,
    ...options,
  });

const failure = <A>(call: Effect.Effect<A, InitiativeTaskError>) =>
  Effect.map(Effect.flip(call), ({ reason, message }) => ({ reason, message }));
const queueOf = ({ planned }: LinkedInitiative) => Effect.map(planned, ({ queue }) => queue!);
/** Why each queued task waits. Undefined means that its worker would start. */
const waits = ({ planned }: LinkedInitiative) =>
  Effect.map(planned, ({ tasks }) =>
    Object.fromEntries(tasks.flatMap(({ id, plan }) => (plan?.queued ? [[id, plan.waiting]] : []))),
  );
const approve = Effect.fn("approve")(function* (website: LinkedInitiative, ids: readonly string[]) {
  yield* website.propose(ids.map((id) => ({ id: taskId(id), title: id })));
  const { tasks } = yield* website.planned;
  yield* website.approve(
    tasks.flatMap(({ id, plan }) =>
      ids.includes(id) ? [{ id, fingerprint: plan!.fingerprint! }] : [],
    ),
  );
});
/** What a stopped or archived coordinator leaves behind. Returns the stop's time. */
const stop = Effect.fn("stop")(function* (
  website: LinkedInitiative,
  commandId = "0b8e2a52",
  commandType: "thread.stop" | "thread.archive" = "thread.stop",
) {
  yield* TestClock.adjust("1 second");
  const acceptedAt = yield* DateTime.now;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  yield* receipts.insertIfAbsent({
    commandId: CommandId.make(`${commandId}:${DateTime.formatIso(acceptedAt)}`),
    threadId: website.initiativeId,
    commandType,
    acceptedAt,
    resultSequence: 0,
    status: "accepted",
    error: null,
  });
  return DateTime.formatIso(acceptedAt);
});
/** Saves a stop as the queue would, with what it says. */
const saveStop = Effect.fn("saveStop")(function* (
  { sql }: InitiativeLinearKit,
  { initiativeId }: LinkedInitiative,
  reason: string | null,
) {
  yield* TestClock.adjust("1 second");
  const at = DateTime.formatIso(yield* DateTime.now);
  const values = { stopped_reason: reason, stopped_at: at };
  yield* sql`
    INSERT INTO initiative_queues ${sql.insert({
      coordinator_thread_id: initiativeId,
      created_at: at,
      updated_at: at,
      ...values,
    })}
    ON CONFLICT (coordinator_thread_id) DO UPDATE SET ${sql.update(values)}
  `;
  return at;
});
const twoFail = (kit: InitiativeLinearKit, website: LinkedInitiative) =>
  saveStop(
    kit,
    website,
    'Two workers in a row failed before finishing their first turn: "A" and "B".',
  );
const openRun = Effect.fn("openRun")(function* (
  { initiativeId }: LinkedInitiative,
  state: "first-questions" | "running" | "ended" = "running",
) {
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const runId = InitiativeRunId.make("run");
  yield* runs.open({ runId, initiativeId, goal: "Ship it" });
  if (state !== "first-questions") {
    yield* runs.move({ runId, from: ["first-questions"], to: "running" });
  }
  if (state === "ended") {
    yield* runs.move({
      runId,
      from: ["running"],
      to: "ended",
      values: { ended: { reason: "user" } },
    });
  }
  return runId;
});
const rows = ({ sql }: InitiativeLinearKit) =>
  Effect.map(
    sql<{ readonly count: number }>`SELECT COUNT(*) AS "count" FROM initiative_queue_actions`,
    ([row]) => row!.count,
  );

// Each state names what it keeps from going through, so the expected answer never repeats the code.
const BLOCKS: Record<string, ReadonlyArray<ControlRequest["action"]>> = {
  paused: ACTIONS,
  archived: ACTIONS,
  "stopped by the user": ["resume", "continue"],
  "user limit 0": ["set-limit", "resume", "continue"],
  "no hold": ["resume"],
  "no stop": ["continue"],
  "run working": ["continue"],
  "continue used": ["continue"],
};
it("a change goes through only when nothing of the user's or the run's is in its way", () => {
  const now = "2027-01-01T12:00:00.000Z";
  const at = "2027-01-01T11:00:00.000Z";
  const requests: Record<ControlRequest["action"], Partial<ControlRequest>> = {
    hold: { until: "2027-01-01T13:00:00.000Z" },
    "set-limit": { limit: 1 },
    resume: {},
    continue: { stoppedAt: at },
  };
  const wrong: Array<string> = [];
  let checked = 0;
  for (const halt of [null, "paused", "archived"] as const)
    for (const stopKind of [null, "two-failures", "user"] as const)
      for (const userLimit of [0, 1, 3])
        for (const isHeld of [false, true])
          for (const isRunWorking of [false, true])
            for (const isContinueUsed of [false, true]) {
              const states = [
                halt,
                stopKind === "user" ? "stopped by the user" : null,
                stopKind === null ? "no stop" : null,
                userLimit === 0 ? "user limit 0" : null,
                isHeld ? null : "no hold",
                isRunWorking ? "run working" : null,
                isContinueUsed ? "continue used" : null,
              ].filter((state) => state !== null);
              const facts: ControlFacts = {
                halt,
                stop: stopKind === null ? null : { kind: stopKind, reason: null, at },
                userLimit,
                controls: {
                  limit: null,
                  hold: isHeld ? { reason: "Disk", at, until: null } : null,
                },
                isContinueUsed,
                isRunWorking,
                isAtFirstQuestions: false,
                now,
              };
              for (const action of ACTIONS) {
                const refusal = decideControl(facts, {
                  action,
                  reason: "Why",
                  ...requests[action],
                });
                const isBlocked = states.some((state) => BLOCKS[state]!.includes(action));
                checked += 1;
                if ((refusal !== null) !== isBlocked) {
                  wrong.push(`${action} with ${states.join(", ")}: ${refusal}`);
                }
              }
            }
  expect(checked).toBe(864);
  expect(wrong).toEqual([]);
});

describe("what the user set stays, and the coordinator hears why", () => {
  type State = (
    website: LinkedInitiative,
    kit: InitiativeLinearKit,
  ) => Effect.Effect<
    unknown,
    { readonly message: string },
    CommandReceiptStore.CommandReceiptStoreV2 | InitiativeRunStore.InitiativeRunStore
  >;
  const paused = "The user paused this initiative. Only the user can resume it.";
  const archived =
    "The initiative is archived. Only the user can unarchive it and continue the queue.";
  const noLimit = "The user set the worker limit to 0. Only the user can raise it.";
  const another = "Another agent stopped the coordinator. Only the user can continue the queue.";
  const archiveStop = "The initiative was archived. Only the user can continue the queue.";
  const unknown = "Someday another cause. Only the user can continue the queue.";
  const textless = "The queue was stopped. Only the user can continue the queue.";
  const inRun =
    "An autonomous run is under way, and it ends because of these failures. The queue can't be continued during it.";
  const notStopped = "The queue isn't stopped, so there is nothing to continue.";
  // What hold, set-limit, resume and continue are told. Null means that they apply.
  const cases: ReadonlyArray<readonly [name: string, State, ReadonlyArray<string | null>]> = [
    ["paused", ({ pause }) => pause, [paused, paused, paused, paused]],
    ["archived", ({ archive }) => archive, [archived, archived, archived, archived]],
    [
      "being archived",
      ({ initiativeId }, { store }) => store.setArchiving(initiativeId, true),
      [archived, archived, archived, archived],
    ],
    ["stopped by the user", (website) => stop(website), [null, null, PRESSED, PRESSED]],
    [
      "stopped by another agent",
      (website) => stop(website, "command:mcp:1"),
      [null, null, another, another],
    ],
    [
      "unarchived",
      (website) => stop(website, "archive", "thread.archive"),
      [null, null, archiveStop, archiveStop],
    ],
    [
      "stopped for a reason from the future",
      (website, kit) => saveStop(kit, website, "Someday another cause."),
      [null, null, unknown, unknown],
    ],
    [
      "stopped without a reason",
      (website, kit) => saveStop(kit, website, null),
      [null, null, textless, textless],
    ],
    [
      "user limit 0",
      // Saved as it is, because a change by the user also lifts the hold.
      ({ initiativeId }, { sql }) =>
        sql`UPDATE initiative_queues SET worker_limit = 0
          WHERE coordinator_thread_id = ${initiativeId}`,
      [null, noLimit, noLimit, noLimit],
    ],
    ["two failures", (website, kit) => twoFail(kit, website), [null, null, null, null]],
    [
      "two failures and user limit 0",
      (website, kit) =>
        Effect.andThen(
          twoFail(kit, website),
          kit.sql`UPDATE initiative_queues SET worker_limit = 0`,
        ),
      [null, noLimit, noLimit, noLimit],
    ],
    [
      "two failures in a run",
      (website, kit) => Effect.andThen(openRun(website), twoFail(kit, website)),
      [null, null, null, inRun],
    ],
    [
      "two failures at a run's first questions",
      (website, kit) => Effect.andThen(openRun(website, "first-questions"), twoFail(kit, website)),
      [null, null, null, inRun],
    ],
    [
      "two failures after a run",
      (website, kit) => Effect.andThen(openRun(website, "ended"), twoFail(kit, website)),
      [null, null, null, null],
    ],
    ["nothing", () => Effect.void, [null, null, null, notStopped]],
  ];
  it.effect.each(cases)("%s", ([, arrange, expected]) =>
    Effect.forEach(ACTIONS, (action, index) =>
      withInitiative((website, kit) =>
        Effect.gen(function* () {
          yield* website.control({ action: "hold", until: HOUR });
          const before = (yield* queueOf(website)).coordinator;
          yield* Effect.orDie(arrange(website, kit));
          const [queue] = yield* kit.sql<{ readonly at: string | null }>`
            SELECT stopped_at AS "at" FROM initiative_queues
          `;
          const { holders } = yield* website.readQueue({});
          const result = yield* website.control({
            action,
            ...(action === "hold" ? { until: HOUR } : {}),
            ...(action === "set-limit" ? { limit: 1 } : {}),
            ...(action === "continue" ? { stoppedAt: queue!.at ?? HOUR } : {}),
          });
          const refusal = expected[index]!;
          // The read names the coordinator exactly where it may act.
          const kind = { resume: "coordinator-hold", continue: "two-failures" }[action as string];
          const holder = holders.find((found) => found.kind === kind);
          if (holder !== undefined) {
            expect(holder.clearedBy.includes("coordinator")).toBe(refusal === null);
          }
          expect(result.applied).toBe(refusal === null);
          if (refusal !== null) expect(result.message).toBe(refusal);
          const [newest] = yield* website.queueHistory;
          expect(newest).toMatchObject({ actor: "coordinator", action, refusal });
          if (refusal === null) return;
          const { coordinator } = yield* queueOf(website);
          expect(coordinator).toEqual({ ...before, seq: before!.seq + 1 });
        }),
      ),
    ),
  );
});

it.effect("a request that makes no sense is refused before anything else, and saved", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const number = "limit must be a whole number of at least 1. To start nothing, use hold.";
      const end = "Pass until: during an autonomous run, a hold needs an end time.";
      const time =
        "until must be a future time with a time zone, like 2027-01-01T18:00:00Z. It is now 1970-01-01T00:30:00.000Z.";
      const why = "Say why in reason, in 1 to 500 characters.";
      yield* TestClock.adjust("30 minutes");
      const now = "1970-01-01T00:30:00.000Z";
      const told = (input: Parameters<typeof website.control>[0]) =>
        Effect.map(website.control(input), ({ applied, message }) => (applied ? null : message));
      for (const limit of [0, -1, 1.5, undefined]) {
        expect(yield* told({ action: "set-limit", limit })).toBe(number);
      }
      for (const limit of [4, 11]) {
        expect(yield* told({ action: "set-limit", limit })).toBe(
          "The user's limit is 3. Choose a whole number from 1 to 3.",
        );
      }
      for (const reason of ["", "  ", "x".repeat(501)]) {
        expect(yield* told({ action: "hold", reason })).toBe(why);
      }
      const ends = [
        "soon",
        "",
        now,
        "1970-01-01T00:29:59Z",
        "1970-01-01T09:00:00",
        "1970-02-29T09:00:00Z",
        "+010000-01-01",
      ];
      for (const until of ends) expect(yield* told({ action: "hold", until })).toBe(time);
      expect((yield* queueOf(website)).coordinator).toMatchObject({ limit: null, hold: null });
      expect(yield* rows(kit)).toBe(16);

      // C2. Nothing else that is wrong lets a hold without an end through during a run.
      yield* openRun(website);
      yield* website.setWorkerLimit(0);
      for (const until of [undefined, "soon", now]) {
        expect(yield* told({ action: "hold", until })).toBe(until === undefined ? end : time);
      }
      yield* website.setWorkerLimit(2);
      yield* saveStop(kit, website, "Stop was pressed on the coordinator.");
      for (const until of [undefined, "soon"]) {
        expect(yield* told({ action: "hold", until })).toMatch(
          until === undefined ? end : /^until must be a future time/,
        );
      }
      expect((yield* website.queueHistory).filter(({ refusal }) => refusal === null)).toEqual([
        expect.objectContaining({ actor: "user", action: "set-limit", limit: 2 }),
        expect.objectContaining({ actor: "user", action: "set-limit", limit: 0 }),
      ]);
      expect((yield* queueOf(website)).coordinator!.hold).toBeNull();
      const zoned = "1970-01-01T09:00:00+02:00";
      expect(yield* told({ action: "hold", until: zoned })).toBeNull();
      expect((yield* queueOf(website)).coordinator!.hold!.until).toBe("1970-01-01T07:00:00.000Z");
    }),
  ),
);

// C1.
it.effect("a Stop pressed on an empty queue under a hold outlives the hold", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      const plans = yield* InitiativePlanService.InitiativePlanService;
      const runId = yield* openRun(website);
      yield* website.control({ action: "hold", until: HOUR });
      const at = yield* stop(website);
      yield* website.propose([
        { id: taskId("A"), title: "A", insideGoal: true, goalReason: "The goal names it." },
      ]);
      yield* plans.approveForRun({
        initiativeId: website.initiativeId,
        runId,
        isChecking: () => false,
      });
      expect(yield* website.control({ action: "resume" })).toMatchObject({
        applied: false,
        message: PRESSED,
      });
      expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
      yield* TestClock.adjust("2 hours");
      expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
      yield* website.continueQueue(at);
      expect(yield* waits(website)).toEqual({ A: undefined });
    }),
  ),
);

it.effect.each([
  ["the hold's end passed before anything looked", HOUR, "after", true],
  ["the limit still holds", null, "limit", true],
  ["Stop was pressed after the hold's end", HOUR, "late", false],
  ["the coordinator never did anything", null, "never", false],
] as const)("a Stop on an empty queue: %s", ([, until, when, isKept]) =>
  withInitiative((website) =>
    Effect.gen(function* () {
      if (when === "limit") yield* website.control({ action: "set-limit", limit: 1 });
      else if (until !== null) yield* website.control({ action: "hold", until });
      if (when === "late") yield* TestClock.adjust("2 hours");
      const at = yield* stop(website);
      if (when === "after") yield* TestClock.adjust("2 hours");
      yield* approve(website, ["A"]);
      expect((yield* queueOf(website)).stopped?.at ?? null).toBe(isKept ? at : null);
      expect(yield* waits(website)).toEqual({ A: isKept ? { kind: "queue-stopped" } : undefined });
    }),
  ),
);

it.effect("of two Stops on an empty queue, the one pressed under a hold counts", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      yield* website.control({ action: "hold", until: HOUR });
      yield* stop(website);
      yield* TestClock.adjust("2 hours");
      yield* stop(website);
      yield* approve(website, ["A"]);
      expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
    }),
  ),
);

it.effect("a stop saved without a reason still holds the queue", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      yield* approve(website, ["A"]);
      const at = yield* saveStop(kit, website, null);
      expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
      expect((yield* queueOf(website)).stopped).toEqual({ reason: "The queue was stopped.", at });
    }),
  ),
);

// C3, and E8 after a restart.
it.effect("a request sent again after a restart gets its first answer and changes nothing", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const sent = { requestId: "fixed", action: "continue", reason: "The key was missing" } as const;
    const before = yield* withInitiative(
      (website, kit) =>
        Effect.gen(function* () {
          yield* approve(website, ["A"]);
          const stoppedAt = yield* twoFail(kit, website);
          const request = { ...sent, stoppedAt };
          const first = yield* website.control(request);
          expect(first).toMatchObject({ applied: true });
          expect(yield* waits(website)).toEqual({ A: undefined });
          return { thread: website.thread, request, first, pressed: yield* stop(website) };
        }),
      { databaseLayer },
    );
    yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = kit.initiativeOf(before.thread);
          for (const _ of [1, 2]) {
            expect(yield* website.control(before.request)).toEqual({
              ...before.first,
              replayed: true,
            });
            expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
          }
          expect((yield* queueOf(website)).stopped!.at).toBe(before.pressed);
          expect(yield* website.queueHistory).toMatchObject([
            { action: "continue", refusal: null, reason: "The key was missing" },
          ]);
        }),
      { planApproval: true, databaseLayer },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a request id names one request, whatever became of it", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const hold = { action: "hold", requestId: "1", until: HOUR } as const;
      const tooMany = { action: "set-limit", requestId: "2", limit: 4 } as const;
      const held = yield* website.control(hold);
      const refused = yield* website.control(tooMany);
      expect(refused).toMatchObject({ applied: false });
      // Now the same limit would be allowed, and the hold is lifted.
      yield* website.setWorkerLimit(5);
      yield* website.pause;
      const count = yield* rows(kit);
      expect(yield* website.control(hold)).toEqual({ ...held, replayed: true });
      expect(yield* website.control(tooMany)).toEqual({ ...refused, replayed: true });
      for (const other of [
        { ...hold, until: "1970-01-01T02:00:00.000Z" },
        { ...hold, reason: "Another" },
        { ...tooMany, limit: 2 },
        { ...tooMany, action: "resume" as const },
        { ...hold, stoppedAt: HOUR },
      ]) {
        expect(yield* failure(website.control(other))).toEqual({
          reason: "invalid",
          message:
            "You used this requestId for another request. Nothing was changed. Pass a new requestId.",
        });
      }
      expect(yield* rows(kit)).toBe(count);
      expect((yield* queueOf(website)).coordinator).toMatchObject({ limit: null, hold: null });
    }),
  ),
);

// C4.
it.effect("the coordinator continues once, and again only after the user has", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const used =
        "You already continued after two failures once, and the user hasn't continued since. Only the user can now.";
      yield* approve(website, ["A"]);
      const go = (stoppedAt: string | undefined) =>
        website.control({ action: "continue", stoppedAt });
      const first = yield* twoFail(kit, website);
      for (const stoppedAt of [undefined, "1970-01-01T00:00:00.000Z"]) {
        expect((yield* go(stoppedAt)).message).toBe(
          "stoppedAt doesn't name the stop that holds the queue now. Read the queue again, then pass its stoppedAt.",
        );
      }
      expect(yield* go(first)).toMatchObject({ applied: true });
      expect(yield* waits(website)).toEqual({ A: undefined });

      const second = yield* twoFail(kit, website);
      yield* website.setWorkerLimit(2);
      yield* website.control({ action: "hold" });
      yield* website.lift((yield* queueOf(website)).coordinator!.seq);
      yield* website.pause;
      yield* website.resume;
      expect(yield* go(second)).toMatchObject({ applied: false, message: used });
      expect(yield* waits(website)).toEqual({ A: { kind: "queue-stopped" } });
      yield* website.continueQueue(second);

      const third = yield* twoFail(kit, website);
      // A Stop on top of it that nothing has looked at yet is the user's.
      const pressed = yield* stop(website);
      expect((yield* go(third)).message).toBe(PRESSED);
      yield* website.continueQueue(pressed);
      const fourth = yield* twoFail(kit, website);
      expect(yield* go(fourth)).toMatchObject({ applied: true });
      const fifth = yield* twoFail(kit, website);
      expect(yield* go(fifth)).toMatchObject({ applied: false, message: used });
    }),
  ),
);

// C5, as far as the list shows it.
it.effect("a hold and a limit show before there is a queue, and stay after a restart", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const at = "1970-01-01T00:00:00.000Z";
    const reason = "The disk is almost full";
    const shown = {
      limit: 3,
      stopped: null,
      coordinator: {
        seq: 2,
        limit: { value: 1, reason, at },
        hold: { reason, at, until: null },
      },
    };
    const thread = yield* withInitiative(
      (website, kit) =>
        Effect.gen(function* () {
          yield* website.control({ action: "hold" });
          yield* website.control({ action: "set-limit", limit: 1 });
          expect(yield* queueOf(website)).toEqual(shown);
          yield* kit.sql`DELETE FROM initiative_queues`;
          expect(yield* queueOf(website)).toEqual(shown);
          return website.thread;
        }),
      { databaseLayer },
    );
    yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = kit.initiativeOf(thread);
          expect(yield* queueOf(website)).toEqual(shown);
          yield* approve(website, ["A", "B"]);
          const held = { kind: "held" };
          expect(yield* waits(website)).toEqual({ A: held, B: held });
          expect(yield* website.control({ action: "resume" })).toMatchObject({ applied: true });
          expect(yield* waits(website)).toEqual({ A: undefined, B: undefined });
          const queue = yield* queueOf(website);
          expect(queue).toMatchObject({
            limit: 3,
            coordinator: { hold: null, limit: { value: 1 } },
          });
          expect(queueLimitInEffect(queue)).toBe(1);
        }),
      { planApproval: true, databaseLayer },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a hold ends by itself, and a limit equal to the user's is none", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      yield* approve(website, ["A"]);
      yield* website.control({ action: "set-limit", limit: 2 });
      yield* website.control({ action: "hold", until: HOUR });
      expect(yield* waits(website)).toEqual({ A: { kind: "held", until: HOUR } });
      yield* TestClock.adjust("59 minutes");
      expect(yield* waits(website)).toEqual({ A: { kind: "held", until: HOUR } });
      yield* TestClock.adjust("1 minute");
      expect(yield* waits(website)).toEqual({ A: undefined });
      expect((yield* website.control({ action: "resume" })).applied).toBe(false);
      expect(queueLimitInEffect(yield* queueOf(website))).toBe(2);
      yield* website.control({ action: "set-limit", limit: 3 });
      expect(yield* queueOf(website)).toMatchObject({ limit: 3, coordinator: { limit: null } });
    }),
  ),
);

it.effect("the answer says what goes on and what still holds the queue", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* kit.createRun(worker, "running");
      const stoppedAt = yield* twoFail(kit, website);
      const failed = 'Two workers in a row failed before finishing their first turn: "A" and "B".';
      expect(yield* website.control({ action: "hold", until: HOUR })).toEqual({
        applied: true,
        running: 1,
        message: `No new worker starts until ${HOUR}. 1 already running, and no control stops those. Still holding the queue: ${failed}`,
      });
      expect((yield* website.control({ action: "set-limit", limit: 2 })).message).toBe(
        `At most 2 run at once. The user's limit stays 3. 1 already running, and no control stops those. Still holding the queue: ${failed} You hold the queue until ${HOUR}: The disk is almost full`,
      );
      expect((yield* website.control({ action: "continue", stoppedAt })).message).toBe(
        `The queue goes on. If two workers in a row fail again, only the user can continue it. Still holding the queue: You hold the queue until ${HOUR}: The disk is almost full`,
      );
      yield* twoFail(kit, website);
      expect((yield* website.control({ action: "resume" })).message).toBe(
        `Your hold is over. Still holding the queue: ${failed}`,
      );
      expect((yield* website.control({ action: "resume" })).message).toBe(
        `You have no hold in force. What holds the queue: ${failed}`,
      );
    }),
  ),
);

// C6 and E9.
it.effect("only what the user really changes lifts the hold and the limit", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const control = Effect.map(queueOf(website), ({ coordinator }) => [
        coordinator?.limit?.value ?? null,
        coordinator?.hold != null,
      ]);
      const slow = Effect.andThen(
        website.control({ action: "set-limit", limit: 1 }),
        website.control({ action: "hold" }),
      );
      const seq = Effect.map(queueOf(website), ({ coordinator }) => coordinator!.seq);
      yield* website.setWorkerLimit(2);
      expect(yield* rows(kit)).toBe(0);
      yield* slow;
      const count = yield* rows(kit);
      yield* website.setWorkerLimit(2);
      yield* website.resume;
      yield* website.continueQueue(HOUR);
      const outdated =
        "The queue's controls changed since you last looked. Check them, then try again.";
      expect(yield* failure(website.lift((yield* seq) - 1))).toEqual({
        reason: "wrong-status",
        message: outdated,
      });
      yield* website.archive;
      yield* website.unarchive;
      expect(yield* control).toEqual([1, true]);
      expect(yield* rows(kit)).toBe(count);

      const stopThenContinue = Effect.gen(function* () {
        const older = yield* stop(website);
        yield* website.propose([{ id: taskId("A"), title: "A" }]);
        const newer = yield* stop(website);
        expect((yield* failure(website.continueQueue(older))).reason).toBe("wrong-status");
        expect(yield* control).toEqual([1, true]);
        yield* website.continueQueue(newer);
      });
      for (const [action, lift] of [
        ["set-limit", website.setWorkerLimit(3)],
        ["resume", Effect.andThen(website.pause, website.resume)],
        ["continue", stopThenContinue],
        ["lift", Effect.flatMap(seq, website.lift)],
      ] as const) {
        expect(yield* control).toEqual([1, true]);
        yield* lift;
        expect(yield* control).toEqual([null, false]);
        expect((yield* website.queueHistory)[0]).toMatchObject({ actor: "user", action });
        yield* slow;
      }
      // Sent twice, the second one finds the first.
      const shown = yield* seq;
      yield* website.lift(shown);
      expect((yield* failure(website.lift(shown))).message).toBe(outdated);
    }),
  ),
);

it.effect("a Stop that nothing has looked at yet outlives the user's resume", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      yield* website.control({ action: "hold" });
      const at = yield* stop(website);
      yield* website.pause;
      yield* website.resume;
      expect(yield* queueOf(website)).toMatchObject({
        stopped: { at },
        coordinator: { hold: null },
      });
    }),
  ),
);

it.effect("what the user does to one initiative gives another's coordinator nothing", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const other = yield* kit.createInitiative("other", website.projectId);
      const go = Effect.flatMap(twoFail(kit, website), (stoppedAt) =>
        website.control({ action: "continue", stoppedAt }),
      );
      expect((yield* go).applied).toBe(true);
      yield* other.control({ action: "hold" });
      yield* other.continueQueue(yield* twoFail(kit, other));
      expect((yield* other.queueHistory)[0]).toMatchObject({ actor: "user", action: "continue" });
      expect((yield* go).applied).toBe(false);
    }),
  ),
);

it.effect("an archived initiative keeps the hold until it is back", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      yield* website.control({ action: "hold" });
      yield* website.archive;
      const { seq } = (yield* queueOf(website)).coordinator!;
      expect((yield* failure(website.lift(seq))).reason).toBe("wrong-status");
      expect((yield* queueOf(website)).coordinator).toMatchObject({ seq, hold: { until: null } });
    }),
  ),
);

it.effect("a long queue can be read to its end", () =>
  withInitiative((website) =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 51 }, (_, index) => `T${index + 1}`);
      for (const from of [0, 20, 40]) yield* approve(website, ids.slice(from, from + 20));
      const first = yield* website.readQueue({});
      expect(first).toMatchObject({ queuedTotal: 51, nextOffset: 50 });
      const last = yield* website.readQueue({ offset: 50 });
      expect(last).toMatchObject({ queuedTotal: 51 });
      expect(last.nextOffset).toBeUndefined();
      expect([...first.queued, ...last.queued].map(({ id }) => id)).toEqual(ids);
    }),
  ),
);

it.effect("nothing is half saved, and a failed change can be sent again", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const request = { action: "hold", requestId: "1" } as const;
      const refuseRows = kit.sql`
        CREATE TRIGGER refuse_rows BEFORE INSERT ON initiative_queue_actions
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      yield* refuseRows;
      expect(yield* failure(website.control(request))).toEqual({
        reason: "failed",
        message: "Nothing was changed. Try again with the same requestId.",
      });
      yield* kit.sql`DROP TRIGGER refuse_rows`;
      expect(yield* rows(kit)).toBe(0);
      expect((yield* website.control(request)).applied).toBe(true);

      yield* website.pause;
      const at = yield* saveStop(kit, website, "Stop was pressed on the coordinator.");
      yield* refuseRows;
      for (const change of [website.setWorkerLimit(7), website.continueQueue(at), website.resume]) {
        yield* Effect.flip(change as Effect.Effect<void, { readonly message: string }>);
      }
      expect(yield* queueOf(website)).toMatchObject({
        limit: 3,
        stopped: { at },
        coordinator: { hold: { until: null } },
      });
      expect((yield* kit.store.list()).initiatives[0]!.status).toBe("paused");
    }),
  ),
);

it.effect("a deleted initiative keeps nothing, and the newest 50 actions are shown", () =>
  withInitiative((website, kit) =>
    Effect.gen(function* () {
      const numbers = Array.from({ length: 52 }, (_, index) => index + 4);
      for (const limit of numbers) yield* website.control({ action: "set-limit", limit });
      const history = yield* website.queueHistory;
      expect(history.map(({ limit }) => limit)).toEqual(numbers.slice(2).toReversed());
      yield* website.delete;
      expect(yield* rows(kit)).toBe(0);
      expect((yield* failure(website.control({ action: "hold" }))).reason).toBe("not-found");
      expect(yield* rows(kit)).toBe(0);
    }),
  ),
);
