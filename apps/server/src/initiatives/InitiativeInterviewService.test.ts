import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { NodeId, RunId, RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativeRunDecisionId,
  InitiativeRunError,
  InitiativeRunId,
} from "@t3tools/contracts/initiativeRun";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type HeldPullRequestKit,
  REPOSITORY,
  withHeldPullRequests,
  withoutGit,
  type TestRepository,
} from "../../testkit/HeldPullRequestHarness.ts";
import { taskId } from "../../testkit/InitiativeLinearHarness.ts";
import { follow, judged, projectId, refusal } from "../../testkit/InitiativeRunHarness.ts";
import { taskPlanRow } from "../../testkit/InitiativeRunRows.ts";
import * as McpToolServer from "../../testkit/McpToolServer.ts";
import { layerRunPullRequestPolicy } from "../../testkit/PullRequestServiceHarness.ts";
import * as InterviewHandlers from "../mcp/toolkits/initiativeInterview/handlers.ts";
import { InitiativeInterviewToolkit } from "../mcp/toolkits/initiativeInterview/tools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as InitiativeInterviewService from "./InitiativeInterviewService.ts";
import * as InitiativeRunFeed from "./InitiativeRunFeed.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { decisionVersion, reviewCovers } from "./runInterview.ts";
import * as RunMessages from "./runMessages.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";

const ONE_WAY = { undoable: false } as const;
type Decide = Parameters<HeldPullRequestKit["decide"]>[1];

const makeInterviewKit = Effect.fn("makeInterviewKit")(function* (
  kit: Omit<HeldPullRequestKit, "service">,
) {
  const { runs, sql, host } = kit;
  const coordinator = {
    outcome: "sent" as "sent" | "later",
    told: [] as Array<{ readonly key: string; readonly text: string }>,
  };
  const background = Quiescence.makeController();
  /** A server of its own on the same database, as after a restart. */
  const serve = Effect.gen(function* () {
    const layerShared = Layer.mergeAll(
      kit.harness.layer,
      Layer.succeed(RunPullRequestPolicy.RunPullRequestPolicy, kit.policy),
      Layer.succeed(ProjectService.ProjectService, kit.harness.projectService),
      Layer.succeed(InitiativeRunStore.InitiativeRunStore, runs),
      Layer.succeed(RunMessages.RunMessages, {
        tell: ({ key, text }) =>
          Effect.sync(() => {
            if (coordinator.outcome === "sent") coordinator.told.push({ key, text });
            return coordinator.outcome;
          }),
      }),
    );
    const services = yield* Layer.build(
      InitiativeInterviewService.layer.pipe(
        Layer.provide(InitiativeRunFeed.layer.pipe(Layer.provide(InitiativeWorkerStart.layer))),
        Layer.provideMerge(InitiativeRunWatch.layer),
        Layer.provide(layerShared),
        Layer.provide(Layer.succeed(Quiescence.Quiescence, background.tracker)),
        Layer.fresh,
      ),
    );
    return {
      service: Context.get(services, InitiativeInterviewService.InitiativeInterviewService),
      watch: Context.get(services, InitiativeRunWatch.InitiativeRunWatch),
    };
  });
  const { service: server, watch } = yield* serve;
  type AnswerInput = Parameters<typeof server.answer>[0];
  const service = {
    ...server,
    /** Answers what the page shows now, unless another choice is given. */
    answer: (
      input: Omit<AnswerInput, "choice" | "round" | "answeredAt"> &
        Partial<Pick<AnswerInput, "choice" | "round" | "answeredAt">>,
    ) =>
      Effect.flatMap(runs.decisions(input.runId), (saved) =>
        server.answer({
          ...saved
            .filter(({ decisionId }) => decisionId === input.decisionId)
            .map((decision) => ({ version: decisionVersion(decision) }))[0],
          choice: saved.find(({ decisionId }) => decisionId === input.decisionId)?.choice ?? null,
          round: saved.find(({ decisionId }) => decisionId === input.decisionId)?.round ?? 1,
          answeredAt:
            saved.find(({ decisionId }) => decisionId === input.decisionId)?.answeredAt ?? null,
          ...input,
        }),
      ),
  };
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;

  /** With the head that T3 sees with Git, which there is none of here. */
  const join: HeldPullRequestKit["join"] = (threadId, number, input) =>
    kit.join(threadId, number, {
      headSha: host.pullRequests.get(number)!.headSha ?? undefined,
      ...input,
    });

  /** A run with an idle worker for each name, each with a task of that name, and a pull request. */
  const start = Effect.fn("start")(function* (
    stack: Readonly<
      Record<
        string,
        {
          readonly number?: number;
          readonly on?: number;
          readonly waitsFor?: ReadonlyArray<string>;
        }
      >
    >,
  ) {
    const run = yield* kit.running("cleanup", "lead");
    const { initiativeId, runId } = run;
    const ref = { initiativeId, runId };
    const workers = new Map<string, ThreadId>();
    for (const [name, { number, on, waitsFor }] of Object.entries(stack)) {
      const { id } = yield* kit.worker(name, initiativeId);
      workers.set(name, id);
      yield* tasks.create({ initiativeId, id: taskId(name), title: name, worker: id });
      if (waitsFor !== undefined) {
        yield* sql`INSERT INTO initiative_task_plans ${sql.insert(
          taskPlanRow({ initiativeId, at: "1970-01-01T00:00:00.000Z" }, name, {
            waits_for_json: `[${waitsFor.map((id) => `"${id}"`).join(",")}]`,
          }),
        )}`;
      }
      if (number === undefined) continue;
      yield* kit.hosted(number, on === undefined ? {} : { baseBranch: `feature-${on}` });
      yield* join(id, number);
    }
    /** Lets what goes on in the background go through. */
    const settle = Effect.andThen(TestClock.adjust("1 second"), background.awaitIdle);
    /** What the page shows once T3 has looked at the pull requests. */
    const interview = Effect.gen(function* () {
      yield* TestClock.adjust("1 minute");
      yield* watch.check(runId);
      const client = yield* follow(service.subscribe(initiativeId));
      return (yield* client.next)!;
    }).pipe(Effect.scoped);
    const review = Effect.gen(function* () {
      const now = (yield* runs.current(initiativeId))!;
      yield* runs.move({
        runId,
        from: [now.state],
        to: now.state,
        values: {
          reviewState: "done",
          reviewCovers: reviewCovers(yield* runs.pullRequests(runId), yield* runs.decisions(runId)),
        },
      });
    });
    return {
      ...run,
      ref,
      interview,
      review,
      settle,
      worker: (name: string) => workers.get(name)!,
      decide: (by: string | null, question: string, input: Decide = {}) =>
        Effect.map(
          kit.decide(by === null ? initiativeId : workers.get(by)!, {
            question,
            important: true,
            ...input,
          }),
          ({ decision }) => decision.decisionId,
        ),
      /** The user stopped the run, and what was made is checked. */
      end: Effect.andThen(kit.end(runId), review),
      finish: Effect.gen(function* () {
        const { fingerprint } = yield* interview;
        yield* service.finish({ ...ref, fingerprint });
        yield* background.awaitIdle;
        yield* settle;
      }),
      state: Effect.map(runs.current(initiativeId), (now) => now!.state),
      /** Each pull request's number with what became of it. */
      rows: Effect.map(runs.pullRequests(runId), (rows) =>
        rows.map(({ number, state, readyAt, readyError }) => [
          number,
          state,
          readyError ?? (readyAt === null ? null : "ready"),
        ]),
      ),
      decisions: Effect.map(runs.decisions(runId), (saved) =>
        Object.fromEntries(
          saved.map(({ question, answer, changedTo, reworkState }) => [
            question,
            { answer, changedTo, reworkState },
          ]),
        ),
      ),
      /** A task the coordinator proposed for a changed answer. */
      propose: Effect.fn("propose")(function* (name: string, reworks: string, round: number) {
        yield* tasks.create({ initiativeId, id: taskId(name), title: name });
        yield* sql`INSERT INTO initiative_task_plans ${sql.insert(
          taskPlanRow({ initiativeId, at: "1970-01-01T00:00:00.000Z" }, name, {
            rework_decision_id: reworks,
            rework_round: round,
          }),
        )}`;
      }),
    };
  });
  const writes = () => host.writes.splice(0);
  /** Lets what goes on in the background go through. */
  const idle = Effect.andThen(TestClock.adjust("1 second"), background.awaitIdle);
  return { ...kit, join, service, watch, serve, tasks, coordinator, start, writes, idle };
});
type InterviewKit = Effect.Success<ReturnType<typeof makeInterviewKit>>;

const withInterview = <A, E, R>(
  body: (kit: InterviewKit) => Effect.Effect<A, E, R>,
  options?: Parameters<typeof withoutGit>[2],
) => withoutGit((kit) => Effect.flatMap(makeInterviewKit(kit), body), "github", options);

const prKey = (number: number) => ({ host: "github.com", repository: "acme/web", number });

it.effect("Keep all saves all 82 answers once or none, without finishing", () =>
  withInterview(({ start, service, writes, sql, revision }) =>
    Effect.gen(function* () {
      const run = yield* start({ design: { number: 1 } });
      for (let i = 0; i < 82; i++) yield* run.decide("design", `Color ${i}?`);
      yield* run.end;
      const { fingerprint } = yield* run.interview;
      const before = yield* revision(run.runId);
      const keep = service.keepAll({ ...run.ref, fingerprint });
      yield* sql`CREATE TRIGGER fail_last BEFORE UPDATE OF answer ON initiative_run_decisions
        WHEN (SELECT count(*) FROM initiative_run_decisions WHERE answer = 'keep') = 81
        BEGIN SELECT RAISE(ABORT, 'last write failed'); END`;
      expect(yield* refusal(keep)).toMatchObject({ reason: "failed" });
      expect(yield* revision(run.runId)).toBe(before);
      expect((yield* run.interview).decisions.every((d) => d.answer === null)).toBe(true);
      yield* sql`DROP TRIGGER fail_last`;
      writes();
      yield* keep;
      expect(yield* refusal(keep)).toMatchObject({ reason: "changed" });
      expect(yield* revision(run.runId)).toBe(before! + 1);
      const saved = yield* run.interview;
      expect(saved.keepAllCount).toBe(0);
      expect(saved.decisions.filter((d) => d.answer === "keep")).toHaveLength(82);
      expect(saved.run.state).toBe("ended");
      expect(writes()).toEqual([]);
      const decisionId = saved.decisions[0]!.id;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Blue" });
      expect((yield* run.interview).decisions[0]!.answerText).toBe("Blue");
    }),
  ),
);

it.effect("Keep all refuses stale answers and preserves holds, unknowns and rework", () =>
  withInterview(({ start, service, setDecision }) =>
    Effect.gen(function* () {
      const run = yield* start({ design: { number: 1 }, research: {} });
      const eligible = yield* run.decide("design", "Theme?", { important: false });
      const changed = yield* run.decide("research", "Layout?");
      const kept = yield* run.decide("design", "Font?");
      yield* run.decide("design", "Publish?", { undoable: false });
      for (const [question, fields] of [
        ["Unknown?", { undoable: null }],
        ["Missing?", { choice: "  " }],
        ["Reworked?", { rework_state: "ready" }],
        ["Earlier?", { round: "0" }],
        ["Left?", { kind: "left-for-you" }],
      ] as const) {
        yield* setDecision(yield* run.decide("design", question), fields);
      }
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId: kept, answer: "keep" });
      const stale = yield* run.interview;
      yield* service.answer({ ...run.ref, decisionId: changed, answer: "change", text: "Grid" });
      expect(
        yield* refusal(service.keepAll({ ...run.ref, fingerprint: stale.fingerprint })),
      ).toMatchObject({ reason: "changed" });
      const fresh = yield* run.interview;
      expect(fresh.decisions.find((d) => d.id === changed)?.pick?.undecided).toEqual([prKey(1)]);
      expect(fresh.keepAllCount).toBe(1);
      yield* service.keepAll({ ...run.ref, fingerprint: fresh.fingerprint });
      const saved = yield* run.interview;
      expect(saved.decisions.find((d) => d.id === eligible)?.answer).toBe("keep");
      const others = (decisions: typeof saved.decisions) =>
        decisions.filter((d) => d.id !== eligible);
      expect(others(saved.decisions)).toEqual(others(fresh.decisions));
      expect(
        yield* refusal(service.keepAll({ ...run.ref, fingerprint: saved.fingerprint })),
      ).toMatchObject({ reason: "wrong-status" });
    }),
  ),
);

it.effect("a changed research answer holds what waited for it, and what is stacked on that", () =>
  withInterview(({ start, service, writes, coordinator }) =>
    Effect.gen(function* () {
      const run = yield* start({
        research: {},
        more: { waitsFor: ["research"] },
        build: { number: 1, waitsFor: ["more"] },
        top: { number: 2, on: 1 },
        other: { number: 3 },
      });
      const decisionId = yield* run.decide("research", "Which provider?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "The other one" });
      expect((yield* run.interview).decisions[0]!.pick).toBeNull();
      yield* run.finish;
      expect(writes()).toEqual(["ready #3"]);
      expect(coordinator.told[0]!.text).toContain("rest on it: #1, #2");
      expect(yield* run.state).toBe("rework");

      yield* service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
      yield* run.settle;
      expect(writes()).toEqual(["ready #1", "ready #2"]);
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

it.effect(
  "when nobody waited, Finish waits for the user's pick, which holds until it is over",
  () =>
    withInterview((kit) =>
      Effect.gen(function* () {
        const { service, writes, runs } = kit;
        const run = yield* kit.start({
          research: {},
          a: { number: 1 },
          b: { number: 2, on: 1 },
          c: { number: 3 },
        });
        const decisionId = yield* run.decide("research", "Which provider?", { important: false });
        yield* run.end;
        const change = { ...run.ref, decisionId, answer: "change", text: "The other one" } as const;
        const pickOf = Effect.map(run.interview, ({ decisions }) => decisions[0]!.pick);
        const saved = yield* service.answer(change);
        expect(saved).toEqual({
          answeredAt: (yield* runs.decisions(run.ref.runId))[0]!.answeredAt,
        });
        expect(yield* refusal(run.finish)).toEqual({
          reason: "wrong-status",
          message: "Say which pull requests 1 changed answer holds back.",
        });
        expect(writes()).toEqual([]);
        expect(
          yield* refusal(
            service.answer({ ...change, answer: "keep", pick: { hold: [], letGo: [] } }),
          ),
        ).toMatchObject({ reason: "invalid" });

        const letGo = [1, 2, 3].map(prKey);
        yield* service.answer({ ...change, pick: { hold: [], letGo } });
        expect(yield* pickOf).toEqual({ hold: [], letGo, undecided: [] });
        // Another change has to be looked at again, but new words for the same one don't.
        yield* service.answer({ ...change, text: "The third one" });
        expect((yield* pickOf)!.undecided).toEqual([]);
        yield* service.answer({ ...run.ref, decisionId, answer: null });
        yield* service.answer(change);
        expect((yield* pickOf)!.undecided).toEqual(letGo);

        yield* service.answer({
          ...change,
          pick: { hold: [prKey(1), prKey(99)], letGo: [prKey(2), prKey(3)] },
        });
        expect(yield* pickOf).toEqual({
          hold: [prKey(1), prKey(2)],
          letGo: [prKey(3)],
          undecided: [],
        });
        // One that came after the pick has to be decided as well.
        yield* kit.hosted(4);
        yield* kit.join(run.worker("c"), 4);
        yield* run.review;
        expect(yield* refusal(run.finish)).toMatchObject({
          message: expect.stringContaining("Say which pull requests"),
        });
        yield* service.answer({
          ...change,
          pick: { hold: [prKey(1), prKey(2)], letGo: [prKey(3), prKey(4)] },
        });
        yield* run.finish;
        expect(writes().filter((write) => write.startsWith("ready"))).toEqual([
          "ready #3",
          "ready #4",
        ]);
        expect(kit.coordinator.told[0]!.text).toContain("rest on it: #1, #2");

        // After a restart too, and with what nobody can link to it.
        yield* kit.hosted(5);
        yield* kit.join(run.worker("c"), 5);
        yield* run.review;
        const restarted = yield* kit.serve;
        yield* restarted.service.start();
        yield* run.settle;
        yield* run.finish;
        expect(writes().filter((write) => write.startsWith("ready"))).toEqual([]);
        expect(yield* pickOf).toEqual({
          hold: [prKey(1), prKey(2)],
          letGo: [],
          undecided: [prKey(5)],
        });

        yield* service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
        yield* run.settle;
        expect(writes().filter((write) => write.startsWith("ready"))).toEqual([
          "ready #1",
          "ready #2",
        ]);
        // It was in no interview yet, so it waits for the next one.
        expect((yield* runs.pullRequests(run.runId)).at(-1)).toMatchObject({
          number: 5,
          state: "held",
        });
      }),
    ),
);

const readied = (writes: ReadonlyArray<string>) =>
  writes.filter((write) => write.startsWith("ready"));

/** A run whose first decision came from research that opened no pull request, and has ended. */
const withResearch = <A, E, R>(
  stack: Parameters<InterviewKit["start"]>[0],
  body: (
    kit: InterviewKit & {
      readonly run: Effect.Success<ReturnType<InterviewKit["start"]>>;
      readonly decisionId: InitiativeRunDecisionId;
      readonly change: (
        hold?: ReadonlyArray<number>,
        letGo?: ReadonlyArray<number>,
      ) => ReturnType<InterviewKit["service"]["answer"]>;
      readonly open: (
        worker: string,
        number: number,
        on?: number,
      ) => Effect.Effect<unknown, InitiativeRunError>;
      /** Its rework is over, so the next interview asks about it again. */
      readonly reworked: Effect.Effect<unknown, InitiativeRunError>;
    },
  ) => Effect.Effect<A, E, R>,
  tasks: ReadonlyArray<string> = ["research"],
) =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ research: {}, ...stack });
      const decisionId = yield* run.decide(null, "Which provider?", {
        taskIds: tasks.map(taskId),
      });
      yield* run.end;
      kit.writes();
      return yield* body({
        ...kit,
        run,
        decisionId,
        change: (hold, letGo = []) =>
          kit.service.answer({
            ...run.ref,
            decisionId,
            answer: "change",
            text: "The other one",
            ...(hold === undefined
              ? {}
              : { pick: { hold: hold.map(prKey), letGo: letGo.map(prKey) } }),
          }),
        open: (worker, number, on) =>
          Effect.gen(function* () {
            yield* kit.hosted(number, on === undefined ? {} : { baseBranch: `feature-${on}` });
            yield* kit.join(run.worker(worker), number);
            yield* run.review;
          }).pipe(Effect.orDie),
        reworked: Effect.gen(function* () {
          const { round } = (yield* kit.runs.current(run.initiativeId))!;
          yield* kit.runs.updateDecision(run.runId, decisionId, {
            round,
            answer: null,
            answerText: null,
            reworkState: "ready",
          });
          yield* run.review;
        }),
      });
    }),
  );

it.effect("what a finished interview holds stays held when the research opens its own work", () =>
  withResearch(
    { build: { number: 1, waitsFor: ["research"] } },
    ({ run, change, open, writes, sql }) =>
      Effect.gen(function* () {
        yield* change();
        yield* run.finish;
        yield* open("research", 2);
        yield* run.finish;
        expect(readied(writes())).toEqual([]);
        // The coordinator can also change what a task waited for.
        yield* sql`UPDATE initiative_task_plans SET waits_for_json = '[]'`;
        yield* run.review;
        yield* run.finish;
        expect(readied(writes())).toEqual([]);
      }),
  ),
);

it.effect("an answer from an earlier interview changes nothing in a later one", () =>
  withResearch({ a: { number: 1 } }, ({ run, change, reworked, service, runs, decisionId }) =>
    Effect.gen(function* () {
      yield* change([1]);
      yield* run.finish;
      yield* reworked;
      yield* change([1]);
      const stale = service.answer({
        ...run.ref,
        decisionId,
        round: 1,
        answer: "change",
        text: "The first one",
        pick: { hold: [], letGo: [prKey(1)] },
      });
      expect(yield* refusal(stale)).toMatchObject({ reason: "changed" });
      expect(yield* runs.decisions(run.runId)).toMatchObject([
        { answerText: "The other one", pick: { hold: [prKey(1)] } },
      ]);
    }),
  ),
);

it.effect("an answer that was under way doesn't replace a newer one", () =>
  withResearch({ a: { number: 1 } }, ({ run, change, service, runs, decisionId }) =>
    Effect.gen(function* () {
      yield* change();
      yield* TestClock.adjust("1 second");
      const { answeredAt } = (yield* runs.decisions(run.runId))[0]!;
      const send = (hold: ReadonlyArray<number>, letGo: ReadonlyArray<number>) =>
        service.answer({
          ...run.ref,
          decisionId,
          answeredAt,
          answer: "change",
          text: "The other one",
          pick: { hold: hold.map(prKey), letGo: letGo.map(prKey) },
        });
      yield* send([1], []);
      // Sent again because its reply got lost.
      yield* send([1], []);
      // The same text from a page that hasn't seen that pick, which it must not take for its own.
      const same = { ...run.ref, decisionId, answer: "change", text: "The other one" } as const;
      expect(yield* service.answer({ ...same, answeredAt })).toEqual({ answeredAt });
      expect(yield* refusal(send([], [1]))).toMatchObject({ reason: "changed" });
      expect(yield* runs.decisions(run.runId)).toMatchObject([{ pick: { hold: [prKey(1)] } }]);
    }),
  ),
);

it.effect("an answer that was under way doesn't replace one that was cleared since", () =>
  withResearch({ a: { number: 1 } }, ({ run, change, service, runs, decisionId }) =>
    Effect.gen(function* () {
      const answers = Effect.map(runs.decisions(run.runId), ([saved]) => saved!);
      const { answeredAt } = yield* answers;
      yield* change([1]);
      const first = yield* answers;
      yield* service.answer({ ...run.ref, decisionId, answer: null });
      const cleared = yield* answers;
      // All within a moment, which the clock doesn't tell apart.
      for (const seen of [answeredAt, first.answeredAt]) {
        const late = service.answer({ ...run.ref, decisionId, answer: "keep", answeredAt: seen });
        expect(yield* refusal(late)).toMatchObject({ reason: "changed" });
      }
      expect(yield* answers).toEqual(cleared);
      yield* service.answer({ ...run.ref, decisionId, answer: "keep" });
    }),
  ),
);

it.effect("each Finish saves what an answer that still waits holds by then", () =>
  withResearch(
    { build: { number: 1, waitsFor: ["research"] }, late: { waitsFor: ["research"] }, other: {} },
    ({ run, change, open, writes, sql }) =>
      Effect.gen(function* () {
        yield* change();
        yield* run.finish;
        yield* open("late", 2);
        yield* open("other", 3);
        yield* run.finish;
        expect(readied(writes())).toEqual(["ready #3"]);
        yield* sql`UPDATE initiative_task_plans SET waits_for_json = '[]' WHERE task_id = 'late'`;
        yield* run.review;
        yield* run.finish;
        expect(readied(writes())).toEqual([]);
      }),
  ),
);

it.effect("a question that stopped the run keeps the pick of its second interview", () =>
  withResearch(
    { build: { number: 1 }, other: {} },
    ({ run, change, reworked, open, writes, sql }) =>
      Effect.gen(function* () {
        yield* sql`UPDATE initiative_run_decisions SET kind = 'fundamental', choice = NULL`;
        yield* run.review;
        yield* change();
        yield* run.finish;
        yield* reworked;
        yield* open("other", 2);
        yield* change([2]);
        yield* run.finish;
        yield* run.finish;
        expect(readied(writes())).toEqual([]);
      }),
    ["research", "build"],
  ),
);

it.effect("work that stood on an undecided pull request is asked about once that is closed", () =>
  withResearch({ a: { number: 1 } }, ({ run, change, host, open, writes }) =>
    Effect.gen(function* () {
      yield* change([], [1]);
      yield* open("a", 2);
      host.set(1, { baseBranch: "feature-2" });
      yield* run.interview;
      host.set(2, { state: "closed" });
      host.set(1, { baseBranch: "main" });
      yield* run.review;
      expect(yield* refusal(run.finish)).toMatchObject({
        message: expect.stringContaining("Say which pull requests"),
      });
      yield* change([], [1, 2]);
      yield* run.finish;
      expect(readied(writes())).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("a pull request that nobody can place doesn't answer who built on the research", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ research: {}, other: { number: 1 } });
      yield* kit.hosted(2);
      yield* kit.join(run.initiativeId, 2);
      yield* kit.join(run.worker("research"), 2);
      const decisionId = yield* run.decide("research", "Which provider?");
      yield* run.end;
      yield* kit.service.answer({ ...run.ref, decisionId, answer: "change", text: "Other" });
      expect((yield* run.interview).decisions[0]!.pick).toMatchObject({ undecided: [prKey(1)] });
    }),
  ),
);

it.effect("a picked pull request stays held while it is closed", () =>
  withResearch({ a: { number: 1 } }, ({ run, change, host, writes }) =>
    Effect.gen(function* () {
      yield* change([1]);
      host.set(1, { state: "closed" });
      yield* run.finish;
      host.set(1, { state: "open" });
      yield* run.interview;
      expect(yield* run.rows).toEqual([[1, "held", null]]);
      expect(readied(writes())).toEqual([]);
    }),
  ),
);

const none = { answer: null, changedTo: null, reworkState: null };
const missing = (number: number) =>
  number === 1
    ? "1 decision still needs your answer."
    : `${number} decisions still need your answer.`;

it.effect("finishing marks ready what no changed answer touches, and holds the rest", () =>
  withInterview(({ start, service, writes, coordinator }) =>
    Effect.gen(function* () {
      // Joined from the top down, so that the order isn't the one they are marked in.
      const run = yield* start({
        c: { number: 3, on: 2 },
        b: { number: 2, on: 1 },
        a: { number: 1 },
        sorting: { number: 10 },
        filters: { number: 11, on: 10 },
      });
      const dates = yield* run.decide("a", "Dates?");
      const sorting = yield* run.decide("sorting", "Sorting?", ONE_WAY);
      yield* run.decide("b", "Small?", { important: false });
      const oneWay = { important: false, undoable: false };
      const forGood = yield* run.decide("b", "Small, for good?", oneWay);
      yield* run.end;
      writes();
      expect(yield* refusal(run.finish)).toEqual({ reason: "wrong-status", message: missing(2) });

      yield* service.answer({ ...run.ref, decisionId: dates, answer: "keep" });
      const change = { ...run.ref, decisionId: sorting, answer: "change" } as const;
      expect(yield* refusal(service.answer({ ...change, text: "  " }))).toMatchObject({
        reason: "invalid",
      });
      expect(yield* refusal(service.answer({ ...change, text: "x".repeat(2_001) }))).toMatchObject({
        reason: "invalid",
      });
      yield* service.answer({ ...change, text: "Nope" });
      yield* service.answer({ ...run.ref, decisionId: sorting, answer: null });
      expect(yield* refusal(run.finish)).toMatchObject({ message: missing(2) });
      yield* service.answer({ ...change, text: " By name " });
      expect(yield* refusal(run.finish)).toMatchObject({ message: missing(1) });
      yield* service.answer({ ...run.ref, decisionId: forGood, answer: "keep" });
      // An answer alone changes nothing on the host, and tells nobody.
      expect(writes()).toEqual([]);
      expect(coordinator.told).toEqual([]);

      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "ready #2", "ready #3"]);
      expect(yield* run.rows).toEqual([
        [3, "released", "ready"],
        [2, "released", "ready"],
        [1, "released", "ready"],
        [10, "held", null],
        [11, "held", null],
      ]);
      expect(yield* run.state).toBe("rework");
      expect(yield* run.decisions).toEqual({
        "Dates?": { ...none, answer: "keep" },
        "Sorting?": { answer: "change", changedTo: "By name", reworkState: "waiting" },
        "Small?": none,
        "Small, for good?": { ...none, answer: "keep" },
      });
      expect(coordinator.told).toHaveLength(1);
      expect(coordinator.told[0]!.text).toContain("The user wants: By name");
      expect(coordinator.told[0]!.text).not.toContain("Dates?");
      expect(yield* refusal(service.answer({ ...change, text: "Other" }))).toMatchObject({
        reason: "wrong-status",
      });
      yield* TestClock.adjust("5 minutes");
      expect(coordinator.told).toHaveLength(1);
    }),
  ),
);

it.effect("what came in since the user looked isn't finished unseen", () =>
  withInterview(({ start, service, tasks, writes, runs }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2 } });
      yield* run.end;
      const seen = (yield* run.interview).fingerprint;
      const stale = refusal(service.finish({ ...run.ref, fingerprint: seen }));
      const late = yield* run.decide("a", "Late?");
      expect(yield* stale).toMatchObject({ reason: "changed" });
      yield* service.answer({ ...run.ref, decisionId: late, answer: "keep" });

      // A task that moves to another worker changes what the answer touches, but not the revision.
      const { fingerprint, run: before } = yield* run.interview;
      yield* tasks.update({
        initiativeId: run.initiativeId,
        id: taskId("b"),
        worker: run.worker("a"),
      });
      expect((yield* runs.current(run.initiativeId))!.revision).toBe(before.revision);
      expect(yield* refusal(service.finish({ ...run.ref, fingerprint }))).toMatchObject({
        reason: "changed",
      });

      // The decision came after the check.
      expect(yield* refusal(run.finish)).toMatchObject({
        message: expect.stringContaining("haven't been checked as they are now"),
      });
      expect(writes()).toEqual([]);
      yield* run.review;
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
      // The second click of the same button.
      yield* service.finish({ ...run.ref, fingerprint });
      expect(writes()).toEqual(["ready #1", "ready #2"]);
    }),
  ),
);

it.effect("an answer isn't saved for a choice that the user didn't see", () =>
  withInterview(({ start, service }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?", { choice: "Moment" });
      yield* run.end;
      const keep = { ...run.ref, decisionId, answer: "keep" } as const;
      expect(yield* refusal(service.answer({ ...keep, choice: "Temporal" }))).toMatchObject({
        reason: "changed",
      });
      yield* service.answer({ ...keep, choice: "Moment" });
    }),
  ),
);

it.effect("an answer counts only for the kind of door that the user saw", () =>
  withInterview(({ start, service, serve, runs, decide }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      const readVersion = Effect.map(run.interview, ({ decisions }) => decisions[0]!.version!);
      const seen = yield* readVersion;
      yield* decide(run.worker("a"), { id: decisionId, undoable: false });
      const keep = { ...run.ref, decisionId, answer: "keep" } as const;
      expect(yield* refusal(service.answer({ ...keep, version: seen }))).toEqual({
        reason: "changed",
        message: "The agent changed this decision. Look at it again.",
      });
      // An older app, which can't say what it showed.
      const { service: server } = yield* serve;
      const shown = { choice: "Temporal", round: 1, answeredAt: null };
      expect(yield* refusal(server.answer({ ...keep, ...shown }))).toMatchObject({
        reason: "invalid",
      });
      expect((yield* runs.decisions(run.runId))[0]!.answer).toBeNull();
      yield* service.answer({ ...keep, version: yield* readVersion });
    }),
  ),
);

const allow = { answer: "keep" } as const;
const permission = (group: string, prepared: string): Decide => ({
  kind: "permission",
  group,
  choice: prepared,
});

it.effect("E1: a reversible choice can be changed until Finish, which doesn't need an answer", () =>
  withInterview(({ start, service, coordinator }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const unsure = { confidence: "low", important: true } as const;
      const decisionId = yield* run.decide("a", "Color?", unsure);
      yield* run.end;
      const input = { ...run.ref, decisionId };
      yield* service.answer({ ...input, answer: "change", text: "Blue" });
      yield* service.answer({ ...input, answer: "keep" });
      yield* service.answer({ ...input, answer: null });
      expect((yield* run.interview).finishBlocker).toBeNull();
      yield* run.finish;
      expect(yield* run.decisions).toEqual({ "Color?": none });
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
      expect(yield* run.state).toBe("finished");
      expect(coordinator.told).toEqual([]);
    }),
  ),
);

it.effect("a skipped choice that changes later isn't kept by what the user saw before", () =>
  withInterview(({ start, service, serve, runs, decide }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2 } });
      const skipped = yield* run.decide("a", "Color?");
      const other = yield* run.decide("b", "Sorting?");
      yield* run.end;
      const { service: server } = yield* serve;
      const seen = (yield* run.interview).decisions.find(({ id }) => id === skipped)!;
      const keep = {
        ...run.ref,
        decisionId: skipped,
        answer: "keep",
        answeredAt: null,
        choice: seen.choice,
        version: seen.version!,
      } as const;
      yield* service.answer({ ...run.ref, decisionId: other, answer: "change", text: "By name" });
      yield* run.finish;
      expect(yield* run.state).toBe("rework");
      expect(yield* refusal(server.answer({ ...keep, round: 1 }))).toMatchObject({
        reason: "wrong-status",
      });
      yield* decide(run.worker("a"), { id: skipped, reason: "Another reason" });
      for (const round of [1, 2]) {
        expect(yield* refusal(server.answer({ ...keep, round }))).toMatchObject({
          reason: "changed",
        });
      }
      const [now] = yield* runs.decisions(run.runId);
      expect(now).toMatchObject({ decisionId: skipped, round: 2, answer: null });
    }),
  ),
);

/** One one-way decision, one optional one, three permissions and two pull requests. */
const startMixed = Effect.fn("startMixed")(function* (kit: InterviewKit) {
  const run = yield* kit.start({ a: { number: 1 }, b: { number: 2 } });
  const oneWay = yield* run.decide("a", "Rename the public API?", ONE_WAY);
  yield* run.decide("b", "Color?");
  const install = yield* run.decide("a", "Install the skill here", permission("Skill", "link.sh"));
  const rules = yield* run.decide("a", "Edit the rules", permission("Skill", "rules.patch"));
  const branch = yield* run.decide("b", "Rename the old branch", permission("", "git branch -m"));
  yield* run.end;
  kit.writes();
  return { ...run, oneWay, install, rules, branch };
});

it.effect("E7: Finish needs only the one-way answer, and allows nothing by itself", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { service, coordinator, writes } = kit;
      const run = yield* startMixed(kit);
      expect(yield* refusal(run.finish)).toEqual({ reason: "wrong-status", message: missing(1) });
      yield* service.answer({ ...run.ref, decisionId: run.oneWay, answer: "keep" });
      // Keep all is for the decisions.
      const { fingerprint, keepAllCount } = yield* run.interview;
      expect(keepAllCount).toBe(1);
      yield* service.keepAll({ ...run.ref, fingerprint });
      // Only an optional choice touches #2, and until Finish it stays a draft all the same.
      const coordinatorAgent = { kind: "thread", threadId: run.initiativeId } as const;
      for (const action of ["ready", "merge"] as const) {
        const attempt = kit.pullRequests.runAction({ ...kit.ref(2), action }, coordinatorAgent);
        expect(yield* Effect.isFailure(attempt)).toBe(true);
      }
      expect(writes()).toEqual([]);
      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "ready #2"]);
      expect(yield* run.state).toBe("finished");
      const kept = { ...none, answer: "keep" };
      expect(yield* run.decisions).toEqual({
        "Rename the public API?": kept,
        "Color?": kept,
        "Install the skill here": none,
        "Edit the rules": none,
        "Rename the old branch": none,
      });
      yield* TestClock.adjust("3 minutes");
      expect(coordinator.told).toEqual([]);
    }),
  ),
);

it.effect("E8: the coordinator gets one message with exactly the allowed action", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { service, serve, coordinator, writes } = kit;
      const run = yield* startMixed(kit);
      yield* service.answer({ ...run.ref, decisionId: run.oneWay, answer: "keep" });
      yield* service.answer({ ...run.ref, decisionId: run.rules, ...allow });
      // It can be taken back until Finish, so nobody is told yet.
      yield* TestClock.adjust("3 minutes");
      expect(coordinator.told).toEqual([]);
      coordinator.outcome = "later";
      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "ready #2"]);
      expect(yield* run.interview).toMatchObject({ answersUnsent: true });
      expect(coordinator.told).toEqual([]);

      const restarted = yield* serve;
      coordinator.outcome = "sent";
      yield* restarted.service.start();
      yield* run.settle;
      yield* TestClock.adjust("5 minutes");
      expect(coordinator.told.map(({ key }) => key)).toEqual(["answers:1"]);
      const { text } = coordinator.told[0]!;
      expect(text).toContain(`- Action ${run.rules}: Edit the rules\n  Prepared: rules.patch`);
      expect(text).toContain("Do exactly this, and nothing more");
      for (const other of ["Install the skill here", "Rename the old branch", "Color?", "API"]) {
        expect(text).not.toContain(other);
      }

      // The key and text are the same after another restart, by which T3 sends it only once.
      const again = yield* serve;
      yield* again.service.start();
      yield* run.settle;
      expect(coordinator.told).toHaveLength(2);
      expect(coordinator.told[1]).toEqual(coordinator.told[0]);
    }),
  ),
);

it.effect("E4 and E5: each action is allowed by itself, as the user saw it", () =>
  withInterview(({ start, service, serve, runs, decide }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const names = ["Install the skill here", "Edit the rules", "Link the hook"];
      const ids = yield* Effect.forEach(names, (name) =>
        run.decide("a", name, permission("Skill", `${name}.patch`)),
      );
      const sync = yield* run.decide("a", "Sync it to my laptop", permission("", "fleet sync"));
      yield* run.end;
      const answers = Effect.map(runs.decisions(run.runId), (saved) =>
        saved.map(({ answer }) => answer),
      );
      yield* service.answer({ ...run.ref, decisionId: ids[0]!, ...allow });
      expect(yield* answers).toEqual(["keep", null, null, null]);
      yield* service.answer({ ...run.ref, decisionId: ids[0]!, answer: null });
      expect(yield* answers).toEqual([null, null, null, null]);

      // "Allow all 3" sends each as it was listed, and one changed meanwhile.
      const { service: server } = yield* serve;
      const seen = (yield* run.interview).decisions;
      expect(seen.map(({ awaitsPermission, header }) => [awaitsPermission, header])).toEqual([
        [true, "Skill"],
        [true, "Skill"],
        [true, "Skill"],
        [true, ""],
      ]);
      const listed = (id: InitiativeRunDecisionId) => {
        const { round, choice, answeredAt, version } = seen.find((item) => item.id === id)!;
        return { ...run.ref, decisionId: id, round, choice, answeredAt, version: version! };
      };
      for (const [change, reason] of [
        [{ reason: "It now also replaces yours" }, "changed"],
        [{ group: "Other" }, "changed"],
        [{ choice: "other.patch" }, "changed"],
      ] as const) {
        yield* decide(run.worker("a"), {
          kind: "permission",
          id: ids[1]!,
          choice: undefined,
          question: undefined,
          ...change,
        });
        const refused = yield* refusal(server.answer({ ...listed(ids[1]!), ...allow }));
        expect(refused).toMatchObject({ reason, message: expect.stringContaining("Look at it") });
      }
      yield* server.answer({ ...listed(ids[0]!), ...allow });
      yield* server.answer({ ...listed(ids[2]!), ...allow });
      expect(yield* answers).toEqual(["keep", null, "keep", null]);

      // Only from an app that shows it, and only yes or no.
      const { version: _, ...older } = listed(sync);
      expect(yield* refusal(server.answer({ ...older, ...allow }))).toMatchObject({
        reason: "invalid",
      });
      const change = { ...listed(sync), answer: "change", text: "Later" } as const;
      expect(yield* refusal(server.answer(change))).toMatchObject({ reason: "invalid" });
      for (const pick of [{ pick: { hold: [], letGo: [] } }, {}]) {
        expect(yield* refusal(server.answer({ ...change, ...pick }))).toMatchObject({
          reason: "invalid",
        });
      }
      // A page that hasn't seen that it was taken back.
      const late = { ...listed(ids[0]!), answeredAt: "1970-01-01T00:00:09.000Z" };
      yield* service.answer({ ...run.ref, decisionId: ids[0]!, answer: null });
      expect(yield* refusal(server.answer({ ...late, ...allow }))).toMatchObject({
        reason: "changed",
      });
      expect(yield* answers).toEqual([null, null, "keep", null]);
    }),
  ),
);

it.effect("an Allow doesn't count once a detail of the options it showed has changed", () =>
  withInterview(({ start, serve, runs, decide }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const options = [judged("link.sh", { change: "none" }), judged("copy.sh")];
      const decisionId = yield* run.decide("a", "Install the skill here", {
        ...permission("Skill", "link.sh"),
        options: options.map((option, index) => ({ ...option, recommended: index === 0 })),
      });
      yield* run.end;
      const { service: server } = yield* serve;
      const allowing = Effect.map(run.interview, ({ decisions: [shown] }) => {
        const { round, choice, answeredAt, version } = shown!;
        return { ...run.ref, ...allow, decisionId, round, choice, answeredAt, version: version! };
      });
      const seen = yield* allowing;
      const [first, second] = (yield* runs.decisions(run.runId))[0]!.options;
      yield* decide(run.worker("a"), {
        kind: "permission",
        id: decisionId,
        choice: undefined,
        question: undefined,
        options: [{ ...first!, risks: "It replaces yours." }, second!],
      });
      expect(yield* refusal(server.answer(seen))).toEqual({
        reason: "changed",
        message: "The agent changed this action. Look at it again.",
      });
      expect((yield* runs.decisions(run.runId))[0]!.answer).toBeNull();
      yield* server.answer(yield* allowing);
      expect((yield* runs.decisions(run.runId))[0]!.answer).toBe("keep");
    }),
  ),
);

it.effect("an action can be allowed in a later interview, but not taken back once told", () =>
  withInterview(({ start, service, coordinator, runs, setDecision }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const changed = yield* run.decide("a", "Sorting?");
      const first = yield* run.decide("a", "Install the skill here", permission("", "link.sh"));
      const second = yield* run.decide("a", "Edit the rules", permission("", "rules.patch"));
      const left = yield* run.decide("a", "Enter the password", { kind: "left-for-you" });
      yield* run.end;
      const answer = {
        ...run.ref,
        decisionId: changed,
        answer: "change",
        text: "By name",
      } as const;
      yield* service.answer(answer);
      yield* service.answer({ ...run.ref, decisionId: first, ...allow });
      // Saved as an older version could: it stays the user's to do.
      expect(
        yield* refusal(service.answer({ ...run.ref, decisionId: left, ...allow })),
      ).toMatchObject({ reason: "invalid", message: "This item doesn't need an answer." });
      yield* run.finish;
      // One message for both.
      expect(coordinator.told.map(({ key }) => key)).toEqual(["answers:1"]);
      for (const part of ["The user wants: By name", "Prepared: link.sh"]) {
        expect(coordinator.told[0]!.text).toContain(part);
      }
      expect(coordinator.told[0]!.text).not.toContain("rules.patch");
      expect(yield* run.state).toBe("rework");
      for (const again of ["keep", null] as const) {
        const told = service.answer({ ...run.ref, decisionId: first, answer: again });
        expect(yield* refusal(told)).toMatchObject({ reason: "wrong-status" });
      }

      yield* service.answer({ ...run.ref, decisionId: second, ...allow });
      yield* service.answer({ ...run.ref, decisionId: second, answer: null });
      yield* service.answer({ ...run.ref, decisionId: second, ...allow });
      yield* run.finish;
      expect(coordinator.told.map(({ key }) => key)).toEqual(["answers:1", "answers:2"]);
      expect(coordinator.told[1]!.text).toContain("Prepared: rules.patch");
      expect(coordinator.told[1]!.text).not.toContain("link.sh");
      expect(coordinator.told[1]!.text).not.toContain("By name");
      // The changed answer still waits for its rework.
      expect(yield* run.state).toBe("rework");
      expect(yield* run.rows).toEqual([[1, "held", null]]);

      // Nor can one be allowed once all is finished.
      yield* setDecision(changed, { rework_state: "done" });
      yield* run.decide("a", "Rename the old branch", permission("", "git branch -m"));
      yield* run.review;
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
      const last = (yield* runs.decisions(run.runId)).at(-1)!;
      const late = service.answer({ ...run.ref, decisionId: last.decisionId, ...allow });
      expect(yield* refusal(late)).toMatchObject({ reason: "wrong-status" });
    }),
  ),
);

it.effect("E10: a question that nobody called reversible needs an answer", () =>
  withInterview(({ start, service, runs }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const { decision } = yield* runs.record({
        threadId: run.worker("a"),
        source: "question",
        question: "Overwrite the file?",
        request: {
          requestId: "request-1",
          questionId: "question-1",
          runId: RunId.make("turn-1"),
          plainText: false,
        },
        questionState: "answered",
        choice: "Yes",
      });
      yield* run.end;
      expect((yield* run.interview).keepAllCount).toBe(0);
      expect(yield* refusal(run.finish)).toMatchObject({ message: missing(1) });
      yield* service.answer({ ...run.ref, decisionId: decision.decisionId, answer: "keep" });
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

/**
 * A finished interview that let go of #1, of #3 on top of it and of #4, which are ready. The run
 * is still open, as #2 waits for rework.
 */
const withLetGo = <A, E, R>(
  body: (
    kit: InterviewKit & { readonly run: Effect.Success<ReturnType<InterviewKit["start"]>> },
  ) => Effect.Effect<A, E, R>,
  /** Goes on before the interview is finished. */
  before: (
    kit: InterviewKit & { readonly run: Effect.Success<ReturnType<InterviewKit["start"]>> },
  ) => Effect.Effect<unknown> = () => Effect.void,
) =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({
        a: { number: 1 },
        b: { number: 2 },
        c: { number: 3, on: 1 },
        d: { number: 4 },
      });
      const changed = yield* run.decide("b", "Sorting?");
      yield* run.end;
      const answer = { ...run.ref, decisionId: changed, answer: "change", text: "Other" } as const;
      yield* kit.service.answer(answer);
      yield* before({ ...kit, run });
      yield* run.finish;
      return yield* body({ ...kit, run });
    }),
  );
const problemsOf = ({ runs }: InterviewKit, runId: InitiativeRunId) =>
  Effect.map(runs.decisions(runId), (saved) =>
    saved.flatMap(({ kind, question }) => (kind === "problem" ? [question] : [])),
  );

it.effect("a later action awaiting permission holds no released pull request again", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, watch, writes } = kit;
      writes();
      const before = yield* run.rows;
      yield* run.decide("a", "Install the skill here", permission("", "link.sh"));
      yield* watch.check(run.runId);
      expect(writes()).toEqual([]);
      expect(yield* run.rows).toEqual(before);
    }),
  ),
);

it.effect("what a later one-way door holds again waits for its answer and the next Finish", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, service, host, runs, pullRequests, ref, writes } = kit;
      expect(writes()).toEqual(["ready #1", "ready #4", "ready #3"]);
      const [released] = yield* runs.pullRequests(run.runId);
      const door = yield* run.decide("a", "Delete the old data?", ONE_WAY);

      // Nothing has looked at it since, and no way around it is open.
      const agent = { kind: "thread", threadId: run.worker("a") } as const;
      const refused = Effect.gen(function* () {
        for (const caller of [agent, { kind: "server" }, { kind: "workflow" }] as const) {
          for (const action of ["ready", "enable-auto-merge", "merge"] as const) {
            const error = yield* Effect.flip(pullRequests.runAction({ ...ref(1), action }, caller));
            expect(error).toMatchObject({
              detail: expect.stringContaining("finished its interview"),
            });
          }
        }
        const again = service.retryReady({ ...run.ref, ...prKey(1), headSha: released!.headSha });
        expect(yield* refusal(again)).toMatchObject({ reason: "wrong-status" });
      });
      yield* refused;
      expect(writes()).toEqual([]);
      const held = [
        [1, "held", null],
        [2, "held", null],
        [3, "held", null],
        [4, "released", "ready"],
      ];
      expect(yield* run.rows).toEqual(held);

      yield* run.interview;
      expect(writes()).toEqual(["draft #1", "draft #3"]);
      yield* service.answer({ ...run.ref, decisionId: door, answer: "keep" });
      yield* refused;
      expect(yield* run.rows).toEqual(held);
      yield* run.review;
      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "ready #3"]);
      expect(host.pullRequests.get(1)).toMatchObject({ isDraft: false });
      expect((yield* run.rows)[0]).toEqual([1, "released", "ready"]);

      // The same pull request is held again for each new one.
      yield* run.decide("a", "Delete the backups?", ONE_WAY);
      yield* run.interview;
      expect(writes()).toEqual(["draft #1", "draft #3"]);
      expect(yield* problemsOf(kit, run.runId)).toEqual([]);
    }),
  ),
);

it.effect.each([
  "before the last look",
  "just after the last look",
  "during",
  "lost answer",
  "after",
  "once saved",
] as const)(
  "a one-way door that comes while T3 marks it ready makes it a held draft: %s",
  (moment) => {
    let decided = false;
    return withLetGo(
      (kit) =>
        Effect.gen(function* () {
          const { run, host, watch, writes, runs } = kit;
          if (moment === "once saved") yield* run.decide("a", "Delete it?", ONE_WAY);
          host.action = "works";
          yield* watch.check(run.runId);
          const [row] = yield* runs.pullRequests(run.runId);
          expect(row).toMatchObject({ state: "held", readyAt: null, readyError: null });
          expect(host.pullRequests.get(1)).toMatchObject({ isDraft: true });
          expect(writes().filter((write) => write.endsWith("#1"))).toEqual(
            moment === "before the last look" ? [] : ["ready #1", "draft #1"],
          );
          yield* watch.check(run.runId);
          expect(writes()).toEqual([]);
          expect(yield* problemsOf(kit, run.runId)).toEqual([]);
        }),
      ({ run, host }) =>
        Effect.sync(() => {
          const decide = (when: () => boolean) =>
            Effect.suspend(() => {
              if (decided || !when()) return Effect.void;
              decided = true;
              return run.decide("a", "Delete it?", ONE_WAY);
            }).pipe(Effect.orDie, Effect.asVoid);
          const isReadied = () => host.writes.includes("ready #1");
          if (moment === "before the last look") host.onPermissions = decide(() => true);
          if (moment === "just after the last look") host.beforeWrite = decide(() => true);
          if (moment === "during" || moment === "lost answer") host.onWrite = decide(isReadied);
          if (moment === "lost answer") host.action = "loses-answer";
          if (moment === "after") host.onRead = decide(isReadied);
        }),
    );
  },
);

it.effect("a click that the host may never have got approves nothing by itself", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { host, runs, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      yield* run.end;
      yield* run.interview;
      // T3 stopped between saving the click and sending it, and can't reach the host now.
      const [row] = yield* runs.pullRequests(run.runId);
      yield* runs.updatePullRequest(row!, { userReadied: true });
      host.down = true;
      yield* run.finish;
      expect(writes()).toEqual([]);
      expect((yield* runs.pullRequests(run.runId))[0]).toMatchObject({
        state: "released",
        readyAt: null,
        readyError: expect.any(String),
      });
    }),
  ),
);

it.effect("a one-way door leaves alone what it doesn't touch, and a two-way door everything", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, host, runs, pullRequests, ref, watch, writes } = kit;
      const other = (yield* runs.pullRequests(run.runId))[1]!;
      yield* runs.updatePullRequest(other, { userReadied: true, userMerged: "auto-merge" });
      host.set(2, { isDraft: false, autoMergeEnabled: true });
      host.set(1, { autoMergeEnabled: true });
      writes();
      yield* run.decide("a", "Which color?");
      yield* watch.check(run.runId);
      expect(writes()).toEqual([]);
      expect((yield* run.rows)[0]).toEqual([1, "released", "ready"]);

      // One that touches only #1 comes while an agent turns on auto-merge for #4.
      host.onWrite = Effect.suspend(() => {
        host.onWrite = Effect.void;
        return run.decide("a", "Delete it?", ONE_WAY).pipe(Effect.orDie, Effect.asVoid);
      });
      yield* pullRequests.runAction(
        { ...ref(4), action: "ready" },
        { kind: "thread", threadId: run.worker("d") },
      );
      yield* watch.check(run.runId);
      expect(writes()).toEqual(["ready #4", "disable-auto-merge #1", "draft #1", "draft #3"]);
      expect((yield* runs.pullRequests(run.runId))[1]).toMatchObject({
        userReadied: true,
        userMerged: "auto-merge",
      });
      expect(host.pullRequests.get(2)).toMatchObject({ isDraft: false, autoMergeEnabled: true });
    }),
  ),
);

it.effect.each(["ready", "enable-auto-merge"] as const)(
  "what the user does after seeing the one-way door stays, unless another comes: %s",
  (action) =>
    Effect.forEach(["none", "open", "changed"] as const, (second) =>
      withLetGo((kit) =>
        Effect.gen(function* () {
          const { run, service, host, pullRequests, ref, runs, watch, writes } = kit;
          const another = second !== "none";
          const shown = yield* run.decide("a", "Delete it?", ONE_WAY);
          yield* watch.check(run.runId);
          writes();
          const preview = yield* pullRequests.heldPullRequest({ ...ref(1), action });
          const doors = preview!.initiatives.flatMap(({ oneWayDoors = [] }) => oneWayDoors);
          expect(doors.map(({ id }) => id)).toEqual([shown]);
          const confirmed = {
            ...ref(1),
            action,
            confirmHeld: true as const,
            confirmedDecisions: doors.map(({ id, version }) => ({ id, version })),
          };
          // Another look at what is held comes before the host is done.
          host.onWrite = Effect.suspend(() => {
            host.onWrite = Effect.void;
            return Effect.gen(function* () {
              if (another) {
                const decisionId = yield* run.decide("a", "Drop the table?", ONE_WAY);
                if (second === "changed") {
                  const answer = { decisionId, answer: "change", text: "Keep it" } as const;
                  yield* service.answer({ ...run.ref, ...answer });
                }
              }
              yield* kit.policy.syncHolds;
            }).pipe(Effect.orDie);
          });
          const click = pullRequests.runAction(confirmed, { kind: "user" });
          expect(yield* Effect.isSuccess(click)).toBe(!another);
          yield* watch.check(run.runId);
          yield* watch.check(run.runId);
          const undo = action === "ready" ? "draft" : "disable-auto-merge";
          expect(writes()).toEqual(another ? [`${action} #1`, `${undo} #1`] : [`${action} #1`]);
          expect((yield* runs.pullRequests(run.runId))[0]).toMatchObject({
            state: "held",
            userReadied: action === "ready" && !another,
            userMerged: action === "ready" || another ? null : "auto-merge",
          });
          expect(yield* run.decisions).toMatchObject({
            "Delete it?": { answer: "keep" },
            ...(another
              ? { "Drop the table?": { answer: second === "changed" ? "change" : null } }
              : {}),
          });
        }),
      ),
    ),
);

it.effect("a click stays when the user changed an answer before it, also once rework starts", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, service, host, pullRequests, ref, runs, watch, writes } = kit;
      const decisionId = yield* run.decide("a", "Delete it?", ONE_WAY);
      yield* watch.check(run.runId);
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Keep it" });
      writes();
      const click = { ...ref(1), action: "ready", confirmHeld: true } as const;
      yield* pullRequests.runAction(click, { kind: "user" });
      yield* run.review;
      yield* run.finish;
      yield* watch.check(run.runId);
      expect(yield* run.decisions).toMatchObject({ "Delete it?": { reworkState: "waiting" } });
      expect(writes()).toEqual(["ready #1"]);
      expect(host.pullRequests.get(1)).toMatchObject({ isDraft: false });
      expect((yield* runs.pullRequests(run.runId))[0]).toMatchObject({ userReadied: true });
    }),
  ),
);

/** A server of its own on the same database, which remembers nothing of before. */
const restarted = Effect.fn("restarted")(function* (kit: InterviewKit) {
  const services = yield* Layer.build(
    layerRunPullRequestPolicy(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, kit.sql),
        Layer.succeed(InitiativeStore.InitiativeStore, kit.store),
        Layer.succeed(InitiativeRunStore.InitiativeRunStore, kit.runs),
      ),
    ),
  );
  const policy = Context.get(services, RunPullRequestPolicy.RunPullRequestPolicy);
  return yield* makeInterviewKit({ ...kit, policy });
});

it.effect.each(
  (["ready", "enable-auto-merge"] as const).flatMap((action) =>
    (["never", "before it", "after its answer"] as const).flatMap((restart) =>
      (["keep", "change"] as const).map((answer) => ({ action, restart, answer })),
    ),
  ),
)(
  "a later one-way door ends the user's $action, answered $answer before T3 looks, restarted $restart",
  ({ action, restart, answer }) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { run, host, pullRequests, ref, writes } = kit;
        yield* run.decide("a", "Delete it?", ONE_WAY);
        yield* kit.watch.check(run.runId);
        const preview = yield* pullRequests.heldPullRequest({ ...ref(1), action });
        const confirmedDecisions = preview!.initiatives
          .flatMap(({ oneWayDoors = [] }) => oneWayDoors)
          .map(({ id, version }) => ({ id, version }));
        yield* pullRequests.runAction(
          { ...ref(1), action, confirmHeld: true, confirmedDecisions },
          { kind: "user" },
        );
        yield* TestClock.adjust("1 minute");
        writes();

        let server = restart === "before it" ? yield* restarted(kit) : kit;
        // What was clicked stays through a restart as such.
        yield* server.watch.check(run.runId);
        expect(writes()).toEqual([]);
        const decisionId = yield* run.decide("a", "Drop the table?", ONE_WAY);
        yield* server.service.answer({
          ...run.ref,
          decisionId,
          answer,
          ...(answer === "change" ? { text: "Keep it" } : {}),
        });
        if (restart === "after its answer") server = yield* restarted(kit);
        for (let look = 0; look < 2; look += 1) {
          yield* TestClock.adjust("1 minute");
          yield* server.watch.check(run.runId);
        }
        expect(writes()).toEqual([action === "ready" ? "draft #1" : "disable-auto-merge #1"]);
        expect(host.pullRequests.get(1)).toMatchObject({ isDraft: true, autoMergeEnabled: false });
      }),
    ),
);

it.effect("a click ends at a decision that it doesn't cover while the host still has it", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, host, pullRequests, ref, runs, service } = kit;
      yield* kit.watch.check(run.runId);
      let during: unknown;
      host.onWrite = Effect.suspend(() => {
        host.onWrite = Effect.void;
        return Effect.gen(function* () {
          const decisionId = yield* run.decide("a", "Drop the table?", ONE_WAY);
          yield* service.answer({ ...run.ref, decisionId, answer: "keep" });
          during = (yield* runs.pullRequests(run.runId))[0];
        }).pipe(Effect.orDie);
      });
      yield* run.decide("a", "Delete it?", ONE_WAY);
      const preview = yield* pullRequests.heldPullRequest({ ...ref(1), action: "ready" });
      const confirmedDecisions = preview!.initiatives
        .flatMap(({ oneWayDoors = [] }) => oneWayDoors)
        .map(({ id, version }) => ({ id, version }));
      const click = pullRequests.runAction(
        { ...ref(1), action: "ready", confirmHeld: true, confirmedDecisions },
        { kind: "user" },
      );
      expect(yield* Effect.exit(click)).toMatchObject({ _tag: "Failure" });
      // If T3 stops now, the next start still returns it to draft.
      expect(during).toMatchObject({ userReadied: false, releasedAt: expect.any(String) });
    }),
  ),
);

it.effect("a click isn't saved once another decision came after T3 looked", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { run, host, policy, pullRequests, ref, runs, writes } = kit;
      yield* run.decide("a", "Delete it?", ONE_WAY);
      yield* kit.watch.check(run.runId);
      writes();
      const action = "enable-auto-merge";
      const preview = yield* pullRequests.heldPullRequest({ ...ref(1), action });
      const confirmedDecisions = preview!.initiatives
        .flatMap(({ oneWayDoors = [] }) => oneWayDoors)
        .map(({ id, version }) => ({ id, version }));
      const [row] = yield* runs.pullRequests(run.runId);
      const saved: Array<unknown> = [];
      host.onPermissions = Effect.gen(function* () {
        saved.push((yield* runs.pullRequests(run.runId))[0]!.userMerged);
      }).pipe(Effect.orDie);
      // The click is through its look, and waits to be saved, when the decision comes.
      const meanwhile = Effect.sleep("1 second").pipe(
        Effect.andThen(run.decide("a", "Drop the table?", ONE_WAY)),
      );
      host.onRead = Effect.suspend(() => {
        host.onRead = Effect.void;
        return policy
          .unlessChanged(row!, Number.MAX_SAFE_INTEGER, meanwhile)
          .pipe(Effect.orDie, Effect.forkDetach({ startImmediately: true }), Effect.asVoid);
      });
      const click = yield* pullRequests
        .runAction({ ...ref(1), action, confirmHeld: true, confirmedDecisions }, { kind: "user" })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      // Lets it get that far.
      yield* Effect.repeat(Effect.yieldNow, { times: 500 });
      yield* TestClock.adjust("1 second");
      expect(String(yield* Fiber.join(click))).toContain("Drop the table?");
      expect(saved).toEqual([]);
      expect(writes()).toEqual([]);
      expect(yield* run.decisions).toMatchObject({ "Delete it?": { answer: null } });
    }),
  ),
);

it.effect("Keep after all doesn't release half-done rework", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ a: { number: 1 }, b: { number: 2 } });
      const { service, writes } = kit;
      const first = yield* run.decide("a", "First?");
      const second = yield* run.decide("b", "Second?");
      yield* run.end;
      for (const decisionId of [first, second]) {
        yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Other" });
      }
      yield* run.finish;
      writes();
      const helper = yield* kit.worker("helper", run.worker("a"));
      const working = yield* kit.startTurn(helper);
      yield* service.keepAfterAll({ ...run.ref, decisionId: first, round: 1 });
      yield* kit.record({
        type: "run.updated",
        threadId: helper.id,
        runId: working.id,
        payload: { ...working, status: "completed" },
      });
      const row = (yield* kit.runs.pullRequests(run.runId)).find(({ number }) => number === 2);
      yield* kit.runs.updatePullRequest(row!, { headSha: "2".repeat(40) });
      kit.host.set(2, { headSha: "2".repeat(40) });
      yield* service.keepAfterAll({ ...run.ref, decisionId: second, round: 1 });
      yield* run.settle;
      expect(writes()).toEqual([]);
      expect(yield* run.state).toBe("rework");
      expect(kit.coordinator.told.map(({ key }) => key)).toEqual([
        "answers:1",
        `kept:1:${first}`,
        `kept:1:${second}`,
      ]);
      const pending = (yield* run.interview).finishBlocker;
      expect(pending).toContain("haven't been checked as they are now");
      expect((yield* refusal(run.finish)).message).toBe(pending);
      yield* run.review;
      expect((yield* run.interview).finishBlocker).toBeNull();
      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "ready #2"]);
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

it.effect("Keep after all doesn't end a run with an allowed action that nobody was told of", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { service, coordinator } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const changed = yield* run.decide("a", "Color?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId: changed, answer: "change", text: "Blue" });
      yield* run.finish;
      const prepared = permission("Skill", "link.sh");
      const decisionId = yield* run.decide("a", "Install the skill here", prepared);
      yield* run.review;
      yield* service.answer({ ...run.ref, decisionId, ...allow });
      yield* service.keepAfterAll({ ...run.ref, decisionId: changed, round: 1 });
      yield* run.settle;
      expect(yield* run.state).toBe("rework");
      expect((yield* run.interview).finishBlocker).toBeNull();
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
      expect(coordinator.told.map(({ key }) => key)).toEqual([
        "answers:1",
        `kept:1:${changed}`,
        "answers:2",
      ]);
      expect(coordinator.told[2]!.text).toContain("Prepared: link.sh");
    }),
  ),
);

it.effect.each(["an action that wasn't allowed yet", "a check that still runs"] as const)(
  "Keep after all doesn't end a run with %s",
  (left) =>
    withInterview((kit) =>
      Effect.gen(function* () {
        const { service, runs } = kit;
        const run = yield* kit.start({ a: {} });
        const changed = yield* run.decide("a", "Color?");
        yield* run.end;
        yield* service.answer({ ...run.ref, decisionId: changed, answer: "change", text: "Blue" });
        yield* run.finish;
        if (left === "a check that still runs") {
          yield* runs.move({
            runId: run.runId,
            from: ["rework"],
            to: "rework",
            values: { reviewState: "running" },
          });
        } else {
          yield* run.decide("a", "Install the skill here", permission("Skill", "link.sh"));
          yield* run.review;
        }
        yield* service.keepAfterAll({ ...run.ref, decisionId: changed, round: 1 });
        yield* run.settle;
        expect(yield* run.state).toBe("rework");
        yield* run.review;
        yield* run.finish;
        expect(yield* run.state).toBe("finished");
      }),
    ),
);

it.effect("no interview is finished while a worker or its helper isn't done", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ a: { number: 1 } });
      const helper = yield* kit.worker("helper", run.worker("a"));
      const working = yield* kit.startTurn(helper);
      yield* run.end;
      const refused = yield* refusal(run.finish);
      expect(refused.reason).toBe("wrong-status");
      expect(refused.message).toContain("isn't done yet");
      yield* kit.record({
        type: "run.updated",
        threadId: helper.id,
        runId: working.id,
        payload: { ...working, status: "completed" },
      });
      // Neither of these goes on without the user, so none of them counts as working.
      const asking = yield* kit.worker("asking", run.initiativeId);
      const asked = yield* kit.createRun(asking, "waiting");
      const at = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request"),
        nodeId: NodeId.make("node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at,
        resolvedAt: null,
      } as const;
      const ask = (payload: OrchestrationV2RuntimeRequest) =>
        kit.record({ type: "runtime-request.updated", threadId: asking.id, payload });
      yield* ask(request);
      expect((yield* refusal(run.finish)).message).toContain("isn't done yet");
      yield* ask({ ...request, status: "resolved", resolvedAt: at });
      yield* kit.record({
        type: "run.updated",
        threadId: asking.id,
        runId: asked.id,
        payload: { ...asked, status: "completed" },
      });
      const retries = yield* Effect.forEach(["checkout", "receipts"], (name) =>
        Effect.gen(function* () {
          const worker = yield* kit.worker(name, run.initiativeId);
          return yield* kit.createRun(worker, "queued", { queueHeld: true });
        }),
      );
      const client = yield* follow(kit.service.subscribe(run.initiativeId));
      const blocked = (yield* client.next)!;
      expect(blocked.decisions).toEqual([]);
      expect(blocked.finishBlocker).toContain("checkout");
      expect(blocked.finishBlocker).toContain("receipts");
      expect((yield* refusal(run.finish)).message).toBe(blocked.finishBlocker);
      for (const held of retries) {
        yield* kit.record({
          type: "run.updated",
          threadId: held.threadId,
          runId: held.id,
          payload: { ...held, status: "cancelled" },
        });
        const next = (yield* client.next)!;
        expect(next.fingerprint).toBe(blocked.fingerprint);
        if (held === retries[0]) {
          expect(next.finishBlocker).not.toContain("checkout");
          expect(next.finishBlocker).toContain("receipts");
        } else expect(next.finishBlocker).toBeNull();
      }
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

const pendingRequest = (id: string, type: "message" | "live" = "message") =>
  Effect.map(DateTime.now, (createdAt): OrchestrationV2RuntimeRequest => ({
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node:${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type } as OrchestrationV2RuntimeRequest["responseCapability"],
    createdAt,
    resolvedAt: null,
  }));

it.effect("a worker counts by what its own thread records, not by its parent's old task", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { service, sql } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const asking = yield* kit.worker("asking", run.initiativeId);
      yield* kit.createRun(asking, "completed");
      yield* run.end;
      const workers = Effect.map(service.diagnose(run.initiativeId), (found) => found!.workers);
      const save = (threadId: ThreadId, payload: OrchestrationV2RuntimeRequest) =>
        kit.record({ type: "runtime-request.updated", threadId, payload });
      const resolve = (threadId: ThreadId, request: OrchestrationV2RuntimeRequest) =>
        save(threadId, { ...request, status: "resolved", resolvedAt: request.createdAt });
      const waits = [{ threadId: asking.id, title: "asking", state: "needs-user" }];
      const tasksSayRunning = sql`
        SELECT 1 FROM orchestration_v2_projection_subagents WHERE status = 'running'
      `;
      // The coordinator hasn't recorded that either worker stopped.
      expect(yield* tasksSayRunning).toHaveLength(3);
      expect(yield* workers).toEqual([]);

      // Nothing else of an idle thread shows that it asked.
      const [first, second] = [yield* pendingRequest("first"), yield* pendingRequest("second")];
      yield* save(asking.id, first);
      yield* save(asking.id, second);
      expect(yield* workers).toEqual(waits);
      expect((yield* refusal(run.finish)).message).toContain('"asking" isn\'t done yet');
      // What the user writes and a completed turn don't answer a question.
      yield* kit.createRun(asking, "completed", { id: RunId.make("later"), ordinal: 2 });
      expect(yield* workers).toEqual(waits);
      yield* resolve(asking.id, first);
      yield* resolve(asking.id, first);
      expect(yield* workers).toEqual(waits);
      const helper = yield* kit.worker("helper", asking.id);
      yield* kit.createRun(helper, "completed");
      const below = yield* pendingRequest("below");
      yield* save(helper.id, below);
      yield* resolve(asking.id, second);
      expect(yield* workers).toEqual(waits);
      yield* resolve(helper.id, below);
      expect(yield* workers).toEqual([]);
      expect(yield* tasksSayRunning).toHaveLength(4);
      const restarted = yield* kit.serve;
      expect((yield* restarted.service.diagnose(run.initiativeId))!.workers).toEqual([]);

      // Nobody can say what this one does.
      yield* sql`
        UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = 'helper'
      `;
      expect(yield* refusal(service.diagnose(run.initiativeId))).toEqual({
        reason: "failed",
        message: "Couldn't check. Nothing was changed. Try again.",
      });
    }),
  ),
);

/** A run that ended, whose independent check T3 gave up after its last try. */
const withFailedCheck = <A, E, R>(
  body: (
    kit: InterviewKit & {
      readonly run: Effect.Success<ReturnType<InterviewKit["start"]>>;
      readonly retry: Effect.Effect<string, InitiativeRunError>;
      readonly current: Effect.Effect<InitiativeRunStore.StoredRun, InitiativeRunError>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ a: { number: 1 } });
      yield* run.decide("a", "Dates?", ONE_WAY);
      yield* run.end;
      const check = yield* kit.worker("check", run.initiativeId);
      yield* kit.createRun(check, "failed");
      yield* kit.runs.move({
        runId: run.runId,
        from: ["ended"],
        to: "ended",
        values: { reviewState: "failed", reviewTries: 3, reviewThreadId: check.id },
      });
      // By then its turn can no longer go on by itself.
      yield* TestClock.adjust("5 minutes");
      return yield* body({
        ...kit,
        run,
        retry: kit.service.recover({ ...run.ref, action: "retry-check", target: "check" }),
        current: Effect.map(kit.runs.current(run.initiativeId), (now) => now!),
      });
    }),
  );

it.effect("the coordinator sees all that Finish needs, and a failed check apart from it", () =>
  withFailedCheck((kit) =>
    Effect.gen(function* () {
      const { service, run, current, sql } = kit;
      const before = [yield* current, yield* kit.runs.decisions(run.runId)];
      const [dates] = yield* kit.runs.decisions(run.runId);
      kit.writes();
      const reads = kit.host.reads;
      const found = (yield* service.diagnose(run.initiativeId))!;
      expect(found).toEqual({
        runId: run.runId,
        state: "ended",
        round: 1,
        blockers: [{ kind: "answers", message: missing(1) }],
        unanswered: [{ id: dates!.decisionId, question: "Dates?" }],
        workers: [],
        check: {
          state: "failed",
          threadId: "check",
          note: "The check of the pull requests failed. That doesn't keep the user from finishing.",
        },
        finish: null,
        recoveries: [{ action: "retry-check", target: "check" }],
      });
      expect([yield* current, yield* kit.runs.decisions(run.runId)]).toEqual(before);
      expect([kit.writes(), kit.host.reads]).toEqual([[], reads]);
      expect((yield* refusal(run.finish)).message).toBe(found.blockers[0]!.message);

      yield* service.answer({ ...run.ref, decisionId: dates!.decisionId, answer: "keep" });
      expect((yield* service.diagnose(run.initiativeId))!.blockers).toEqual([]);
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
      expect(yield* service.diagnose(run.initiativeId)).toMatchObject({ recoveries: [] });
      yield* sql`DELETE FROM initiative_runs`;
      expect(yield* service.diagnose(run.initiativeId)).toBeNull();
    }),
  ),
);

it.effect("a failed check is saved to be tried once more, once, whoever asks and how often", () =>
  withFailedCheck((kit) =>
    Effect.gen(function* () {
      const { run, retry, current, service } = kit;
      const { fingerprint } = yield* run.interview;
      const decisions = yield* kit.runs.decisions(run.runId);
      const { revision } = yield* current;
      kit.writes();
      const both = yield* Effect.all([Effect.exit(retry), Effect.exit(retry)], {
        concurrency: "unbounded",
      });
      expect(both.map(({ _tag }) => _tag).toSorted()).toEqual(["Failure", "Success"]);
      const now = yield* current;
      expect(now).toMatchObject({ reviewState: "running", reviewTries: 4, state: "ended" });
      expect(now.revision).toBe(revision + 1);
      expect(now.reviewThreadId).not.toBe("check");
      expect(yield* refusal(retry)).toEqual({
        reason: "wrong-status",
        message: "A check is already under way.",
      });
      // The user's own page is from before it.
      expect(yield* refusal(service.finish({ ...run.ref, fingerprint }))).toMatchObject({
        reason: "changed",
      });
      yield* kit.runs.move({
        runId: run.runId,
        from: ["ended"],
        to: "ended",
        values: { reviewState: "failed" },
      });
      const last = now.reviewThreadId!;
      yield* kit.createRun(yield* kit.worker(last, run.initiativeId), "failed");
      yield* TestClock.adjust("5 minutes");
      expect(
        yield* refusal(service.recover({ ...run.ref, action: "retry-check", target: last })),
      ).toMatchObject({ message: expect.stringContaining("already checked once more") });
      expect(yield* refusal(retry)).toMatchObject({ reason: "changed" });
      expect(yield* kit.runs.decisions(run.runId)).toEqual(decisions);
      expect(kit.writes()).toEqual([]);
    }),
  ),
);

const NOT_RETRIED = {
  "another run is current": "no longer the current one",
  "it is paused": "is paused",
  "it is archived": "is archived",
  "the user closed it": "The user closed this interview",
  "the user has finished it": "T3 is checking it now",
  "no check failed": "No check has failed",
  "a commit came since": "T3 starts a new one by itself",
  "its pull request is closed": "Nothing is left to check",
  "the user allowed an action": "could take that answer back",
  "a worker works": '"b".',
  "a worker asks": '"asking".',
  "a task is starting": '"Next".',
  "a worker can't be found": "couldn't check whether every worker is done",
  "its thread was stopped": "was stopped",
  "the coordinator was stopped with it": "was stopped",
  "its thread was archived": "archived or deleted",
  "its thread was deleted": "archived or deleted",
  "its thread works again": "is working again",
  "its thread was completed since": "completed in its thread since",
} as const;

it.effect.each(Object.keys(NOT_RETRIED) as ReadonlyArray<keyof typeof NOT_RETRIED>)(
  "a failed check isn't tried again when %s",
  (when) =>
    withFailedCheck((kit) =>
      Effect.gen(function* () {
        const { run, retry, runs, current, service, sql } = kit;
        const { initiativeId, runId } = run;
        const move = (values: NonNullable<Parameters<typeof runs.move>[0]["values"]>) =>
          runs.move({ runId, from: ["ended"], to: "ended", values });
        const stopped = (threadId: string) => sql`
          INSERT INTO orchestration_command_receipts ${sql.insert({
            command_id: `stop:${threadId}`,
            command_type: "thread.stop",
            aggregate_kind: "thread",
            aggregate_id: threadId,
            accepted_at: "1970-01-01T00:04:00.000Z",
            result_sequence: 1,
            status: "accepted",
          })}`;
        const turn = (status: string) => sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE thread_id = 'check'`;
        const thread = (column: "archived_at" | "deleted_at") =>
          sql`UPDATE orchestration_v2_projection_threads
            SET ${sql.update({ [column]: "1970-01-01T00:04:00.000Z" })} WHERE thread_id = 'check'`;
        const happens: Record<typeof when, Effect.Effect<unknown, unknown>> = {
          "another run is current": Effect.void,
          "it is paused": run.pause,
          "it is archived": run.archive,
          "the user closed it": service.close(run.ref),
          "the user has finished it": move({ finish: { state: "checking", fingerprint: "x" } }),
          "no check failed": move({ reviewState: "done" }),
          "a commit came since": Effect.flatMap(runs.pullRequests(runId), ([row]) =>
            runs.updatePullRequest(row!, { headSha: "2".repeat(40) }),
          ),
          "its pull request is closed": Effect.flatMap(runs.pullRequests(runId), ([row]) =>
            runs.updatePullRequest(row!, { seenState: "closed" }),
          ),
          "the user allowed an action": Effect.gen(function* () {
            const decisionId = yield* run.decide("a", "Install it", permission("Skill", "link.sh"));
            yield* run.review;
            yield* move({ reviewState: "failed" });
            yield* service.answer({ ...run.ref, decisionId, answer: "keep" });
          }),
          "a worker works": Effect.flatMap(kit.worker("b", initiativeId), kit.startTurn),
          "a worker asks": Effect.gen(function* () {
            const { id: threadId } = yield* kit.worker("asking", initiativeId);
            const payload = yield* pendingRequest("request");
            yield* kit.record({ type: "runtime-request.updated", threadId, payload });
          }),
          "a task is starting": Effect.gen(function* () {
            yield* run.propose("Next", "none", 1);
            yield* sql`UPDATE initiative_task_plans SET start_command_id = 'start'`;
          }),
          "a worker can't be found": Effect.gen(function* () {
            yield* kit.worker("lost", initiativeId);
            yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'lost'`;
          }),
          "its thread was stopped": stopped("check"),
          "the coordinator was stopped with it": Effect.andThen(
            stopped(initiativeId),
            turn("interrupted"),
          ),
          "its thread was archived": thread("archived_at"),
          "its thread was deleted": thread("deleted_at"),
          "its thread works again": turn("running"),
          "its thread was completed since": turn("completed"),
        };
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Any failure fails the test.
        yield* happens[when];
        const before = yield* current;
        const answers = yield* runs.decisions(runId);
        kit.writes();
        const refused = yield* refusal(
          when === "another run is current"
            ? service.recover({
                initiativeId,
                runId: "older" as InitiativeRunId,
                action: "retry-check",
                target: "check",
              })
            : retry,
        );
        expect(refused.message).toContain(NOT_RETRIED[when]);
        expect(yield* current).toEqual(before);
        expect(yield* runs.decisions(runId)).toEqual(answers);
        expect(kit.writes()).toEqual([]);
        if (when !== "another run is current") {
          expect((yield* service.diagnose(initiativeId))!.recoveries).not.toContainEqual(
            expect.objectContaining({ action: "retry-check" }),
          );
        }
      }),
    ),
);

it.effect("a check that a restart or the coordinator's own stop ended can be tried again", () =>
  withFailedCheck(({ retry, current, sql, run }) =>
    Effect.gen(function* () {
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET status = 'interrupted', payload_json = json_set(payload_json, '$.status', 'interrupted')
        WHERE thread_id = 'check'`;
      expect(yield* run.state).toBe("ended");
      yield* retry;
      expect(yield* current).toMatchObject({ reviewState: "running", reviewTries: 4 });
    }),
  ),
);

/** A run whose user gave a Finish that T3 accepted, with what a restart left of it. */
const SETTLED =
  "T3 has settled what the user finished. It hasn't marked any pull request ready or sent you the answers yet, and tries what is due within about a minute.";
const NOT_SETTLED =
  "T3 hasn't settled the user's Finish yet: a pull request or the repository has to be read or changed first. T3's regular check goes on with it within about a minute.";

/** One pass of what T3 does each minute, by a server that has just started. */
const nextPass = (kit: InterviewKit) =>
  Effect.gen(function* () {
    const { service } = yield* kit.serve;
    yield* service.start();
    yield* kit.idle;
  }).pipe(Effect.scoped);

/** With a repository: a recovery settles nothing without having looked at that too. */
const withGitInterview = <A, E, R>(
  body: (
    kit: InterviewKit & {
      readonly repository: TestRepository;
      readonly pass: ReturnType<typeof nextPass>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  withHeldPullRequests(({ repository, ...held }) =>
    Effect.gen(function* () {
      for (const number of [1, 2, 3]) yield* repository.branch(`feature-${number}`);
      const kit = yield* makeInterviewKit({ ...held, repository });
      return yield* body({ ...kit, repository, pass: nextPass(kit) });
    }),
  );

const withAccepted = <A, E, R>(
  body: (
    kit: Parameters<Parameters<typeof withGitInterview>[0]>[0] & {
      readonly run: Effect.Success<ReturnType<InterviewKit["start"]>>;
      readonly decisionId: InitiativeRunDecisionId;
      readonly fingerprint: string;
      readonly accept: Effect.Effect<string, InitiativeRunError>;
      readonly resume: (fingerprint: string) => Effect.Effect<string, InitiativeRunError>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  withGitInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({ a: { number: 1 }, b: { number: 2 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* kit.service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      const accept = Effect.gen(function* () {
        const { fingerprint } = yield* run.interview;
        yield* kit.runs.move({
          runId: run.runId,
          from: ["ended"],
          to: "ended",
          values: { finish: { state: "checking", fingerprint } },
        });
        return fingerprint;
      });
      const fingerprint = yield* accept;
      kit.writes();
      return yield* body({
        ...kit,
        run,
        decisionId,
        fingerprint,
        accept,
        resume: (target) => kit.service.recover({ ...run.ref, action: "resume-finish", target }),
      });
    }),
  );

it.effect("an accepted finish is settled once, by whichever request comes first", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, fingerprint, resume, service } = kit;
      expect((yield* service.diagnose(run.initiativeId))!).toMatchObject({
        finish: { state: "checking", reason: null },
        recoveries: [{ action: "resume-finish", target: fingerprint }],
      });
      // The loop that goes on with it each minute starts beside them.
      yield* service.start();
      const both = yield* Effect.all(
        [Effect.exit(resume(fingerprint)), Effect.exit(resume(fingerprint))],
        { concurrency: "unbounded" },
      );
      expect(both.filter(({ _tag }) => _tag === "Success").length).toBeLessThanOrEqual(1);
      yield* run.settle;
      yield* TestClock.adjust("3 minutes");
      expect(yield* kit.runs.current(run.initiativeId)).toMatchObject({
        state: "rework",
        round: 2,
        finish: null,
      });
      expect(kit.writes()).toEqual(["ready #2"]);
      expect(kit.coordinator.told).toHaveLength(1);
      expect(yield* refusal(resume(fingerprint))).toEqual({
        reason: "wrong-status",
        message: "No Finish of the user waits to be settled. T3 may already have done it.",
      });
    }),
  ),
);

it.effect("a resumed finish says that it is settled, or why the user has to look again", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, fingerprint, resume, host } = kit;
      host.onRead = Effect.suspend(() => {
        host.onRead = Effect.void;
        return run.decide("b", "Late?").pipe(Effect.orDie, Effect.asVoid);
      });
      const back = yield* refusal(resume(fingerprint));
      expect(back.message).toContain("gave that back to the user");
      expect(back.message).toContain("Something was added");
      expect(yield* refusal(resume(fingerprint))).toEqual(back);
      expect((yield* run.decisions)["Dates?"]).toEqual({ ...none, answer: "change" });
      expect((yield* run.rows).map(([, state]) => state)).toEqual(["held", "held"]);
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);

      yield* kit.sql`UPDATE initiative_run_decisions SET answer = 'keep' WHERE question = 'Late?'`;
      yield* run.review;
      expect(yield* resume(yield* kit.accept)).toBe(SETTLED);
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
      yield* kit.pass;
      expect(kit.writes()).toEqual(["ready #2"]);
      expect(kit.coordinator.told).toHaveLength(1);
    }),
  ),
);

it.effect("a request for an earlier finish leaves the next one alone", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, decisionId, fingerprint, resume, host, service, runs } = kit;
      // Another release is under way, so the request has to wait for its turn.
      const answered = yield* Deferred.make<void>();
      host.onRead = Deferred.await(answered);
      const first = yield* Effect.forkScoped(Effect.exit(resume(fingerprint)), {
        startImmediately: true,
      });
      const late = yield* Effect.forkScoped(refusal(resume(fingerprint)), {
        startImmediately: true,
      });
      yield* runs.move({
        runId: run.runId,
        from: ["ended"],
        to: "ended",
        values: { finish: { state: "given-back", reason: "Look again." } },
      });
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Day.js" });
      const shown = yield* follow(service.subscribe(run.initiativeId));
      const next = (yield* shown.next)!.fingerprint;
      expect(next).not.toBe(fingerprint);
      const accepted = { state: "checking", fingerprint: next } as const;
      yield* runs.move({
        runId: run.runId,
        from: ["ended"],
        to: "ended",
        values: { finish: accepted },
      });
      yield* Deferred.succeed(answered, undefined);
      expect((yield* Fiber.join(first))._tag).toBe("Failure");
      expect((yield* Fiber.join(late)).message).toContain("finished again since");
      expect(yield* runs.current(run.initiativeId)).toMatchObject({ round: 1, finish: accepted });
      expect(kit.writes()).toEqual([]);

      yield* resume(next);
      expect((yield* run.decisions)["Dates?"]).toMatchObject({ changedTo: "Day.js" });
      expect(kit.writes()).toEqual([]);
      yield* kit.pass;
      expect(kit.writes()).toEqual(["ready #2"]);
    }),
  ),
);

it.effect.each([
  "only answered",
  "released earlier",
  "given back",
  "closed",
  "paused",
  "old",
] as const)("without an accepted finish, resuming changes nothing: %s", (when) =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, resume, runs, service } = kit;
      const { runId, initiativeId } = run;
      const finish = when === "given back" ? { state: when, reason: "Look again." } : null;
      if (when !== "paused" && when !== "old" && when !== "closed") {
        yield* runs.move({
          runId,
          from: ["ended"],
          to: "ended",
          values: {
            finish: finish === null ? null : { state: "given-back", reason: finish.reason },
          },
        });
      }
      // The minute loop goes on with this one. A recovery is no other way to do so.
      const [row] = yield* runs.pullRequests(runId);
      yield* runs.updatePullRequest(row!, { state: "released" });
      if (when === "closed") yield* service.close(run.ref);
      if (when === "paused") yield* run.pause;
      const before = yield* runs.current(initiativeId);
      const rows = yield* run.rows;
      const reads = kit.host.reads;
      const refused = yield* refusal(
        when === "old"
          ? service.recover({
              initiativeId,
              runId: "older" as InitiativeRunId,
              action: "resume-finish",
              target: kit.fingerprint,
            })
          : resume(kit.fingerprint),
      );
      expect(refused.message).toContain(
        {
          "only answered": "No Finish of the user waits",
          "released earlier": "No Finish of the user waits",
          "given back": "only they can finish again: Look again.",
          closed: "The user closed this interview",
          paused: "is paused",
          old: "no longer the current one",
        }[when],
      );
      expect(yield* runs.current(initiativeId)).toEqual(before);
      expect(yield* run.rows).toEqual(rows);
      expect([kit.writes(), kit.host.reads, kit.coordinator.told]).toEqual([[], reads, []]);
    }),
  ),
);

it.effect("closing while a finish is resumed marks nothing ready, also from before", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, resume, runs, service, host } = kit;
      const [row] = yield* runs.pullRequests(run.runId);
      yield* runs.updatePullRequest(row!, { state: "released" });
      const fingerprint = yield* kit.accept;
      kit.writes();
      host.onRead = Effect.suspend(() => {
        host.onRead = Effect.void;
        return Effect.orDie(service.close(run.ref));
      });
      expect((yield* refusal(resume(fingerprint))).message).toContain("The user closed");
      expect(yield* run.state).toBe("closed");
      expect(kit.writes()).toEqual([]);
    }),
  ),
);

it.effect.each(["a worker starts", "a commit is pushed", "a decision is added"] as const)(
  "an accepted finish settles nothing when %s before its pull requests were looked at",
  (event) =>
    withInterview((kit) =>
      Effect.gen(function* () {
        const { host, service } = kit;
        const run = yield* kit.start({ a: { number: 1 }, b: { number: 2 } });
        const decisionId = yield* run.decide("a", "Dates?");
        yield* run.end;
        yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
        const { fingerprint } = yield* run.interview;
        const helper = yield* kit.worker("helper", run.worker("a"));
        const happens = {
          "a worker starts": kit.startTurn(helper).pipe(Effect.orDie, Effect.asVoid),
          // As the look at the repository saves it, which there is none of here.
          "a commit is pushed": Effect.gen(function* () {
            host.set(2, { headSha: "2".repeat(40) });
            const row = (yield* kit.runs.pullRequests(run.runId)).find((pr) => pr.number === 2);
            yield* kit.runs.updatePullRequest(row!, { headSha: "2".repeat(40) });
          }).pipe(Effect.orDie),
          "a decision is added": run.decide("b", "Late?").pipe(Effect.orDie, Effect.asVoid),
        }[event];
        host.onRead = Effect.suspend(() => {
          host.onRead = Effect.void;
          return happens;
        });
        kit.writes();
        yield* service.finish({ ...run.ref, fingerprint });
        yield* run.settle;
        const { run: shown } = yield* run.interview;
        expect(shown).toMatchObject({ state: "ended", round: 1 });
        expect(shown.finish).toEqual({
          state: "given-back",
          reason: expect.stringContaining(
            {
              "a worker starts": "isn't done yet",
              "a commit is pushed": "haven't been checked as they are now",
              "a decision is added": "Something was added",
            }[event],
          ),
        });
        expect((yield* run.decisions)["Dates?"]).toEqual({ ...none, answer: "change" });
        expect(yield* run.rows).toEqual([
          [1, "held", null],
          [2, "held", null],
        ]);
        expect(kit.writes()).toEqual([]);
        expect(kit.coordinator.told).toEqual([]);
        if (event !== "a commit is pushed") return;
        yield* run.review;
        yield* run.finish;
        expect(yield* run.state).toBe("rework");
        expect((yield* run.interview).run.finish).toBeNull();
        expect(kit.writes()).toEqual(["ready #2"]);
      }),
    ),
);

it.effect("nothing changes an accepted finish until it is settled, and closing drops it", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { host, runs, service, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "keep" });
      const { fingerprint } = yield* run.interview;
      const answered = yield* Deferred.make<void>();
      const accept = Effect.gen(function* () {
        host.onRead = Deferred.await(answered);
        yield* service.finish({ ...run.ref, fingerprint });
      });
      writes();
      yield* accept;
      yield* service.finish({ ...run.ref, fingerprint });
      const checking = { reason: "wrong-status", message: expect.stringContaining("checking") };
      const change = { ...run.ref, decisionId, answer: "change", text: "Luxon" } as const;
      expect(yield* refusal(service.answer(change))).toMatchObject(checking);
      expect(yield* refusal(service.keepAll({ ...run.ref, fingerprint }))).toMatchObject(checking);
      const shown = yield* follow(service.subscribe(run.initiativeId));
      expect(yield* shown.next).toMatchObject({
        run: { state: "ended", finish: { state: "checking", reason: null } },
      });
      expect(yield* run.rows).toEqual([[1, "held", null]]);

      yield* service.close(run.ref);
      yield* Deferred.succeed(answered, undefined);
      yield* run.settle;
      expect(yield* run.state).toBe("closed");
      expect((yield* runs.current(run.initiativeId))!.finish).toBeNull();
      expect(yield* run.rows).toEqual([[1, "held", null]]);
      expect(writes()).toEqual([]);
    }),
  ),
);

it.effect("Keep after all is refused while an accepted finish is checked", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { host, service, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      yield* run.finish;
      yield* run.decide("a", "Late?");
      const late = (yield* run.interview).decisions.find(({ question }) => question === "Late?")!;
      yield* service.answer({ ...run.ref, decisionId: late.id, answer: "keep" });
      const { fingerprint } = yield* run.interview;
      const answered = yield* Deferred.make<void>();
      host.onRead = Deferred.await(answered);
      writes();
      yield* service.finish({ ...run.ref, fingerprint });
      const keep = service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
      expect(yield* refusal(keep)).toMatchObject({
        reason: "wrong-status",
        message: expect.stringContaining("checking"),
      });
      yield* Deferred.succeed(answered, undefined);
      yield* run.settle;
      expect((yield* run.decisions)["Dates?"]).toMatchObject({ reworkState: "waiting" });
      expect(writes()).toEqual([]);
    }),
  ),
);

it.effect("a finish that was dropped doesn't spoil the next one", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { host, service, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      yield* run.end;
      const { fingerprint } = yield* run.interview;
      const answered = yield* Deferred.make<void>();
      host.onRead = Deferred.await(answered);
      writes();
      yield* service.finish({ ...run.ref, fingerprint });
      yield* service.close(run.ref);
      yield* service.reopen(run.ref);
      const reopened = (yield* (yield* follow(service.subscribe(run.initiativeId))).next)!;
      yield* service.finish({ ...run.ref, fingerprint: reopened.fingerprint });
      yield* Deferred.succeed(answered, undefined);
      yield* run.settle;
      expect(yield* run.state).toBe("finished");
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("a restart settles a finish that was accepted, once", () =>
  withInterview(({ start, serve, runs, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      yield* run.end;
      const { fingerprint } = yield* run.interview;
      yield* runs.move({
        runId: run.runId,
        from: ["ended"],
        to: "ended",
        values: { finish: { state: "checking", fingerprint } },
      });
      writes();
      const restarted = yield* serve;
      yield* restarted.service.start();
      yield* run.settle;
      yield* TestClock.adjust("3 minutes");
      expect(yield* runs.current(run.initiativeId)).toMatchObject({
        state: "finished",
        round: 2,
        finish: null,
      });
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("one pull request that can't be marked ready keeps no other back", () =>
  withInterview(({ start, service, host, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2, on: 1 }, c: { number: 3 } });
      yield* run.end;
      yield* run.interview;
      // Turned on outside T3, so that the host would merge it as soon as it is ready.
      host.set(3, { autoMergeEnabled: true });
      host.refusing.add(1);
      writes();
      yield* run.finish;
      expect(writes()).toEqual(["ready #1", "disable-auto-merge #3", "ready #3", "ready #2"]);
      const [first, ...rest] = yield* run.rows;
      expect(first).toEqual([1, "released", expect.stringContaining("HTTP 504")]);
      expect(rest).toEqual([
        [2, "released", "ready"],
        [3, "released", "ready"],
      ]);
      expect(yield* run.state).toBe("finished");

      const key = { host: "github.com", repository: "acme/web", headSha: "0".repeat(40) };
      yield* TestClock.adjust("5 minutes");
      expect(writes()).toEqual([]);
      host.refusing.clear();
      yield* service.retryReady({ ...run.ref, ...key, number: 1 });
      yield* run.settle;
      yield* service.retryReady({ ...run.ref, ...key, number: 1 });
      yield* run.settle;
      expect(writes()).toEqual(["ready #1"]);
      expect((yield* run.rows)[0]).toEqual([1, "released", "ready"]);
    }),
  ),
);

it.effect("a restart carries on the pull requests and the message that were left over", () =>
  withInterview(({ start, service, serve, host, runs, writes, coordinator }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2 }, c: { number: 3 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      coordinator.outcome = "later";
      yield* run.finish;
      expect(yield* run.interview).toMatchObject({ answersUnsent: true });
      // As if the server had stopped after the save: one was even done on the host already.
      for (const number of [2, 3]) {
        const [row] = (yield* runs.pullRequests(run.runId)).filter((pr) => pr.number === number);
        yield* runs.updatePullRequest(row!, { readyAt: null });
      }
      host.set(3, { isDraft: true });
      writes();
      const restarted = yield* serve;
      yield* restarted.service.start();
      yield* run.settle;
      expect(writes()).toEqual(["ready #3"]);
      expect(yield* run.rows).toEqual([
        [1, "held", null],
        [2, "released", "ready"],
        [3, "released", "ready"],
      ]);
      expect(coordinator.told).toEqual([]);
      coordinator.outcome = "sent";
      yield* TestClock.adjust("3 minutes");
      expect(coordinator.told.map(({ key }) => key)).toEqual(["answers:1"]);
    }),
  ),
);

it.effect("a restart goes on from the bottom, and a message that had to wait is sent later", () =>
  withInterview(({ start, service, serve, host, runs, writes, coordinator }) =>
    Effect.gen(function* () {
      const run = yield* start({
        c: { number: 3, on: 2 },
        b: { number: 2, on: 1 },
        a: { number: 1 },
      });
      yield* service.start();
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      yield* run.finish;
      coordinator.outcome = "later";
      yield* service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
      yield* run.settle;
      expect(yield* run.state).toBe("finished");
      coordinator.outcome = "sent";
      yield* TestClock.adjust("3 minutes");
      expect(coordinator.told.map(({ key }) => key)).toEqual(["answers:1", `kept:1:${decisionId}`]);
      // As if the server had stopped once the middle one was done.
      for (const row of yield* runs.pullRequests(run.runId)) {
        if (row.number === 2) continue;
        yield* runs.updatePullRequest(row, { readyAt: null });
        host.set(row.number, { isDraft: true });
      }
      writes();
      const restarted = yield* serve;
      yield* restarted.service.start();
      yield* run.settle;
      expect(writes()).toEqual(["ready #1", "ready #3"]);
    }),
  ),
);

/** A finished interview that let go of #1 at commit 1111…, which the host refused to mark ready. */
const withReleased = <A, E, R>(
  body: (
    kit: InterviewKit & {
      readonly run: Effect.Success<ReturnType<InterviewKit["start"]>>;
      readonly push: (digit: string) => void;
      /** "Try again" of someone who saw the commit of this digit. */
      readonly again: (digit: string) => ReturnType<InterviewKit["service"]["retryReady"]>;
      readonly retry: (headSha: string | null) => ReturnType<InterviewKit["service"]["retryReady"]>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { host, runs, service, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const push = (digit: string) => void host.set(1, { headSha: digit.repeat(40) });
      push("1");
      const [row] = yield* runs.pullRequests(run.runId);
      yield* runs.updatePullRequest(row!, { headSha: "1".repeat(40) });
      yield* run.end;
      host.refusing.add(1);
      yield* run.finish;
      host.refusing.clear();
      writes();
      const retry = (headSha: string | null) =>
        service
          .retryReady({
            ...run.ref,
            host: "github.com",
            repository: "acme/web",
            number: 1,
            headSha,
          })
          .pipe(Effect.tap(run.settle));
      const again = (digit: string) => retry(digit.repeat(40));
      return yield* body({ ...kit, run, push, again, retry });
    }),
  );
const failedWith = (text: string) => [[1, "released", expect.stringContaining(text)]];

it.effect("marks only the commits ready that the interview was about", () =>
  withReleased(({ run, push, again, host, writes }) =>
    Effect.gen(function* () {
      push("2");
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("stays a draft"));
      push("3");
      yield* again("2");
      // A second device that still shows the message about the commit before.
      expect(yield* refusal(again("2"))).toMatchObject({ reason: "changed" });
      expect(yield* run.rows).toEqual(failedWith("stays a draft"));
      expect(writes()).toEqual([]);
      yield* again("3");
      expect(writes()).toEqual(["ready #1"]);
      expect(host.pinned.at(-1)).toBe("3".repeat(40));
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
    }),
  ),
);

it.effect("an agent can't mark ready what T3 itself couldn't yet", () =>
  withReleased(({ run, push, pullRequests, ref, writes, again }) =>
    Effect.gen(function* () {
      push("2");
      const ready = (caller: Parameters<typeof pullRequests.runAction>[1]) =>
        pullRequests.runAction({ ...ref(1), action: "ready" }, caller);
      const others = (["client", "workflow", "unknown"] as const).map((kind) => ({ kind }));
      for (const caller of [{ kind: "thread", threadId: run.worker("a") } as const, ...others]) {
        const refused = yield* Effect.flip(ready(caller));
        expect(refused).toMatchObject({ detail: expect.stringContaining("Try again") });
      }
      expect(writes()).toEqual([]);
      yield* again("1");
      yield* again("2");
      expect(writes()).toEqual(["ready #1"]);
      yield* ready({ kind: "thread", threadId: run.worker("a") });
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("a restart doesn't approve commits that were just found", () =>
  withReleased(({ run, push, again, runs, serve, writes }) =>
    Effect.gen(function* () {
      const { updatePullRequest } = runs;
      // The server stops right after it has saved the new head.
      Object.assign(runs, {
        updatePullRequest: ((row, values) =>
          values.headSha === undefined
            ? updatePullRequest(row, values)
            : Effect.andThen(
                updatePullRequest(row, values),
                Effect.die("stopped"),
              )) satisfies typeof updatePullRequest,
      });
      push("2");
      yield* again("1");
      Object.assign(runs, { updatePullRequest });
      yield* (yield* serve).service.start();
      yield* run.settle;
      expect(writes()).toEqual([]);
      expect(yield* run.rows).toEqual(failedWith("stays a draft"));
    }),
  ),
);

it.effect("commits that come while it is marked ready make it a draft again", () =>
  withReleased(({ run, push, again, host, writes }) =>
    Effect.gen(function* () {
      const meanwhile = (change: () => void) => {
        host.onWrite = Effect.sync(() => {
          host.onWrite = Effect.void;
          change();
        });
      };
      meanwhile(() => push("2"));
      yield* again("1");
      expect(writes()).toEqual(["ready #1", "draft #1"]);
      expect(host.pullRequests.get(1)).toMatchObject({ isDraft: true });
      expect(yield* run.rows).toEqual(failedWith("stays a draft"));

      meanwhile(() => {
        push("3");
        meanwhile(() => host.refusing.add(1));
      });
      yield* again("2");
      expect(writes()).toEqual(["ready #1", "draft #1"]);
      expect(yield* run.rows).toEqual(failedWith("It is ready, but with new commits"));
      // They have been looked at now.
      yield* again("3");
      expect(writes()).toEqual([]);
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
    }),
  ),
);

it.effect("says so when nobody could check what was marked ready", () =>
  withReleased(({ run, push, again, host, writes }) =>
    Effect.gen(function* () {
      host.onWrite = Effect.sync(() => void (host.down = true));
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      host.down = false;
      host.onWrite = Effect.void;
      push("2");
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("It is ready, but with new commits"));
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("doesn't call it ready while the host still says that it is a draft", () =>
  withReleased(({ run, again, host, writes }) =>
    Effect.gen(function* () {
      host.action = "ignores";
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      host.action = "works";
      yield* again("1");
      expect(writes()).toEqual(["ready #1", "ready #1"]);
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
    }),
  ),
);

it.effect("marks nothing ready without both the commit it let go of and the host's", () =>
  withReleased(({ run, again, retry, host, runs, sql, serve, writes }) =>
    Effect.gen(function* () {
      const forget = sql`UPDATE initiative_run_pull_requests SET head_sha = NULL`;
      yield* forget;
      yield* retry(null);
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      // It now shows the commit that is there, which the user can look at.
      expect((yield* runs.pullRequests(run.runId))[0]).toMatchObject({ headSha: "1".repeat(40) });

      host.set(1, { headSha: null });
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));

      // Also after a restart.
      host.set(1, { headSha: "1".repeat(40) });
      yield* forget;
      yield* sql`UPDATE initiative_run_pull_requests SET ready_error = NULL`;
      yield* (yield* serve).service.start();
      yield* run.settle;
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      expect(writes()).toEqual([]);
      yield* again("1");
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("never calls it ready while it can't tell which commit went ready", () =>
  withReleased(({ run, again, host, runs, sql, serve, writes }) =>
    Effect.gen(function* () {
      const head = "1".repeat(40);
      host.onWrite = Effect.sync(() => void host.set(1, { headSha: null }));
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      host.onWrite = Effect.void;
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));
      // As if the server had stopped before it read it once more.
      yield* sql`UPDATE initiative_run_pull_requests SET ready_error = NULL`;
      yield* (yield* serve).service.start();
      yield* run.settle;
      expect(yield* run.rows).toEqual(failedWith("couldn't check"));

      host.set(1, { headSha: head });
      yield* again("1");
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
      expect((yield* runs.pullRequests(run.runId))[0]).toMatchObject({ headSha: head });
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("tells of new commits that were merged as soon as it was ready", () =>
  withReleased(({ run, push, again, host, writes }) =>
    Effect.gen(function* () {
      host.onWrite = Effect.sync(() => {
        push("2");
        host.set(1, { state: "merged" });
      });
      yield* again("1");
      expect(yield* run.rows).toEqual(failedWith("It was merged with new commits"));
      // They have been looked at now.
      yield* again("2");
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("one that never was a draft is checked for new commits as well", () =>
  withInterview(({ start, host, runs, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2 } });
      for (const row of yield* runs.pullRequests(run.runId)) {
        yield* runs.updatePullRequest(row, { notDraft: true });
        host.set(row.number, { isDraft: false });
        // The first look tries to make it a draft.
        host.refusing.add(row.number);
      }
      yield* run.interview;
      yield* run.end;
      host.set(1, { headSha: "2".repeat(40) });
      writes();
      yield* run.finish;
      expect(writes()).toEqual([]);
      expect(yield* run.rows).toEqual([
        [1, "released", expect.stringContaining("It is ready, but with new commits")],
        [2, "released", "ready"],
      ]);
    }),
  ),
);

it.effect("looks at everything again after it has turned off auto-merge", () =>
  withReleased(({ run, push, again, host, writes }) =>
    Effect.gen(function* () {
      const whileTurnedOff = (change: () => void) => {
        host.set(1, { autoMergeEnabled: true, isDraft: true });
        host.onWrite = Effect.sync(() => {
          host.onWrite = Effect.void;
          change();
        });
      };
      whileTurnedOff(() => push("2"));
      yield* again("1");
      expect(writes()).toEqual(["disable-auto-merge #1"]);
      expect(yield* run.rows).toEqual(failedWith("stays a draft"));

      // Someone marks it ready by hand, which T3 doesn't undo.
      whileTurnedOff(() => {
        push("3");
        host.set(1, { isDraft: false });
      });
      yield* again("2");
      expect(writes()).toEqual(["disable-auto-merge #1"]);
      expect(host.pullRequests.get(1)).toMatchObject({ isDraft: false });
      expect(yield* run.rows).toEqual(failedWith("It is ready, but with new commits"));

      whileTurnedOff(() => host.set(1, { state: "closed" }));
      yield* again("3");
      expect(writes()).toEqual(["disable-auto-merge #1"]);
    }),
  ),
);

it.effect("marks nothing ready that would merge itself", () =>
  withInterview(({ start, host, runs, writes, pullRequests, ref }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2 }, c: { number: 3 } });
      yield* run.end;
      yield* run.interview;
      for (const row of yield* runs.pullRequests(run.runId)) {
        if (row.number === 1) continue;
        yield* runs.updatePullRequest(row, {
          userMerged: row.number === 2 ? "merge" : "auto-merge",
        });
      }
      yield* run.review;
      // T3 has just read them, so it would have an answer from before the change.
      for (const number of [1, 2, 3]) {
        yield* pullRequests.detail({ ...ref(number), allowStale: false });
        host.set(number, { autoMergeEnabled: true });
      }
      writes();
      yield* run.finish;
      expect(writes()).toEqual([
        "disable-auto-merge #1",
        "ready #1",
        "disable-auto-merge #2",
        "ready #2",
      ]);
      // The user turned this one on, so it stays on, and the draft stays a draft.
      expect(host.pullRequests.get(3)).toMatchObject({ isDraft: true, autoMergeEnabled: true });
      expect((yield* run.rows)[2]).toEqual([
        3,
        "released",
        expect.stringContaining("Auto-merge is on"),
      ]);
    }),
  ),
);

it.effect("canceled rework doesn't let go of the draft that it made", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const { service, host, hosted, join, tasks, writes } = kit;
      const run = yield* kit.start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      host.set(1, { state: "merged" });
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      yield* run.finish;
      yield* run.propose("rework", decisionId, 2);
      const { id: worker } = yield* kit.worker("reworker", run.initiativeId);
      const { initiativeId } = run;
      yield* tasks.update({ initiativeId, id: taskId("rework"), worker }, "user");
      yield* hosted(2);
      yield* join(worker, 2);
      yield* tasks.update({ initiativeId, id: taskId("rework"), resolution: "canceled" }, "user");
      yield* run.interview;
      yield* run.review;
      writes();
      yield* run.finish;
      expect(writes()).toEqual([]);
      expect((yield* run.rows).at(-1)).toEqual([2, "held", null]);
    }),
  ),
);

it.effect("Keep after all takes back only the answer that the user saw", () =>
  withInterview(({ start, service, runs, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      const change = (text: string) =>
        Effect.andThen(
          service.answer({ ...run.ref, decisionId, answer: "change", text }),
          run.finish,
        );
      yield* change("Luxon");
      yield* runs.updateDecision(run.runId, decisionId, {
        reworkState: "ready",
        answer: null,
        answerText: null,
        round: 2,
      });
      yield* run.review;
      yield* change("Temporal");
      writes();
      const keep = (round: number) => service.keepAfterAll({ ...run.ref, decisionId, round });
      expect(yield* refusal(keep(1))).toMatchObject({ reason: "changed" });
      expect(yield* run.decisions).toMatchObject({ "Dates?": { reworkState: "waiting" } });
      yield* keep(2);
      yield* run.settle;
      expect(writes()).toEqual(["ready #1"]);
    }),
  ),
);

it.effect("Keep after all leaves the run open while a worker is busy", () =>
  withInterview((kit) =>
    Effect.gen(function* () {
      const run = yield* kit.start({});
      const decisionId = yield* run.decide(null, "Dates?", { taskIds: [] });
      yield* run.end;
      yield* kit.service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      yield* run.finish;
      const worker = yield* kit.worker("late", run.initiativeId);
      const working = yield* kit.startTurn(worker);
      yield* kit.service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
      expect(yield* run.state).toBe("rework");
      expect((yield* refusal(run.finish)).message).toContain("isn't done yet");
      yield* kit.record({
        type: "run.updated",
        threadId: worker.id,
        runId: working.id,
        payload: { ...working, status: "completed" },
      });
      yield* run.finish;
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

it.effect("Keep after all releases only what nothing else holds", () =>
  withInterview(({ start, service, runs, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 }, b: { number: 2, on: 1 }, c: { number: 3 } });
      const first = yield* run.decide("a", "First?");
      const second = yield* run.decide("b", "Second?");
      const third = yield* run.decide("c", "Third?");
      yield* run.end;
      const keep = (decisionId: typeof first) =>
        Effect.andThen(service.keepAfterAll({ ...run.ref, decisionId, round: 1 }), run.settle);
      expect(yield* refusal(keep(first))).toMatchObject({ reason: "wrong-status" });
      for (const decisionId of [first, second, third]) {
        yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Other" });
      }
      yield* run.finish;
      writes();
      yield* run.propose("rework", first, 2);

      yield* keep(first);
      expect(writes()).toEqual(["ready #1"]);
      expect(yield* run.interview).toMatchObject({ run: { state: "rework" } });
      yield* keep(first);
      expect(writes()).toEqual([]);

      // Its rework is ready to look at, so only an interview can release it.
      yield* runs.updateDecision(run.runId, second, {
        reworkState: "ready",
        answer: null,
        round: 2,
      });
      yield* keep(third);
      expect(writes()).toEqual(["ready #3"]);
      yield* run.review;
      expect(yield* refusal(run.finish)).toMatchObject({ message: missing(1) });
      yield* service.answer({ ...run.ref, decisionId: second, answer: "keep" });
      yield* run.finish;
      expect(writes()).toEqual(["ready #2"]);
      expect(yield* run.state).toBe("finished");
      expect(yield* run.decisions).toMatchObject({
        "First?": { answer: "keep", reworkState: "kept" },
        "Second?": { reworkState: "done" },
        "Third?": { reworkState: "kept" },
      });
    }),
  ),
);

it.effect("Keep after all doesn't release what no interview has shown", () =>
  withInterview(({ start, service, writes, hosted, join }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const decisionId = yield* run.decide("a", "Dates?");
      yield* run.end;
      yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
      yield* run.finish;
      yield* TestClock.adjust("1 minute");
      yield* hosted(2, { baseBranch: "feature-1" });
      yield* join(run.worker("a"), 2);
      yield* run.interview;
      yield* run.review;
      writes();
      yield* service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
      yield* run.settle;
      expect(writes()).toEqual(["ready #1"]);
      expect(yield* run.state).toBe("rework");
      yield* run.finish;
      expect(writes()).toEqual(["ready #2"]);
      expect(yield* run.state).toBe("finished");
    }),
  ),
);

it.effect("Keep after all cancels proposed rework, and is refused once that has a worker", () =>
  withInterview(
    ({ start, service, tasks, sql }) =>
      Effect.gen(function* () {
        const run = yield* start({ a: { number: 1 }, b: { number: 2 } });
        const { initiativeId } = run;
        const decisionId = yield* run.decide("a", "Dates?");
        const other = yield* run.decide("b", "Other?");
        yield* run.end;
        yield* service.answer({ ...run.ref, decisionId, answer: "change", text: "Luxon" });
        yield* service.answer({ ...run.ref, decisionId: other, answer: "change", text: "No" });
        yield* run.finish;
        yield* run.propose("rework", decisionId, 2);
        // Another interview doesn't make the proposal of a waiting answer outdated.
        yield* run.finish;
        const shown = (yield* run.interview).decisions[0]!;
        expect(shown).toMatchObject({ reworkState: "waiting", reworkTaskIds: ["rework"] });

        const keep = service.keepAfterAll({ ...run.ref, decisionId, round: 1 });
        const outcome = Effect.map(
          tasks.list(initiativeId),
          ({ tasks: list }) => list.find(({ id }) => id === "rework")?.resolution?.outcome,
        );
        const assign = (worker: ThreadId | null) =>
          tasks.update({ initiativeId, id: taskId("rework"), worker }, "user");
        yield* assign(run.worker("b"));
        expect(yield* refusal(keep)).toEqual({
          reason: "wrong-status",
          message:
            "The rework has already started. Wait for it, or stop its worker and cancel the task first.",
        });
        expect(yield* outcome).toBeUndefined();
        yield* assign(null);
        yield* sql`UPDATE initiative_task_plans SET start_command_id = 'start' WHERE task_id = 'rework'`;
        expect(yield* refusal(keep)).toMatchObject({ reason: "wrong-status" });
        yield* sql`UPDATE initiative_task_plans SET start_command_id = NULL`;
        yield* keep;
        expect(yield* outcome).toBe("canceled");
      }),
    { planApproval: true },
  ),
);

it.effect("an open question of the run needs what the user wants", () =>
  withInterview(({ start, service, host, runs, coordinator }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const { decision } = yield* runs.record({
        threadId: null,
        runId: run.runId,
        source: "t3",
        key: "goal",
        kind: "fundamental",
        important: true,
        question: "Whose data?",
      });
      yield* run.end;
      host.set(1, { state: "merged" });
      const input = { ...run.ref, decisionId: decision.decisionId };
      expect(yield* refusal(service.answer({ ...input, answer: "keep" }))).toMatchObject({
        reason: "invalid",
      });
      yield* service.answer({ ...input, answer: "change", text: "The customer's" });
      // Rework that is done can be kept, though the agent never chose anything.
      const rework = (reworkState: "ready" | null) =>
        runs.updateDecision(run.runId, decision.decisionId, { reworkState });
      yield* rework("ready");
      yield* service.answer({ ...input, answer: "keep" });
      yield* rework(null);
      yield* service.answer({ ...input, answer: "change", text: "The customer's" });
      yield* run.finish;
      // Nothing open rests on it, so nothing waits for rework.
      expect(yield* run.state).toBe("finished");
      expect(yield* run.rows).toEqual([[1, "released", "ready"]]);
      expect(coordinator.told[0]!.text).toContain("Go by it from now on");
    }),
  ),
);

it.effect("a choice that was never recorded can't be approved", () =>
  withInterview(({ start, service, runs }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      const { decision } = yield* runs.record({
        threadId: run.worker("a"),
        source: "question",
        question: "Which framework?",
        request: {
          requestId: "request-1",
          questionId: "question-1",
          runId: RunId.make("turn-1"),
          plainText: false,
        },
        questionState: "answered",
        options: ["Astro", "Hugo"].map((label) => ({ label, description: "" })),
      });
      yield* run.end;
      const input = { ...run.ref, decisionId: decision.decisionId };
      yield* service.answer({ ...input, answer: "change", text: "Hugo" });
      expect(yield* refusal(service.answer({ ...input, answer: "keep" }))).toMatchObject({
        reason: "invalid",
      });
      yield* service.answer({ ...input, answer: null });
      expect(yield* refusal(run.finish)).toMatchObject({ message: missing(1) });
      yield* service.answer({ ...input, answer: "change", text: "Hugo" });
      yield* run.finish;
      expect(yield* run.rows).toEqual([[1, "held", null]]);
    }),
  ),
);

it.effect("a closed interview holds everything until it is opened again", () =>
  withInterview(({ start, service, writes }) =>
    Effect.gen(function* () {
      const run = yield* start({ a: { number: 1 } });
      expect(yield* refusal(service.close(run.ref))).toMatchObject({ reason: "wrong-status" });
      yield* run.end;
      writes();
      yield* service.close(run.ref);
      yield* service.close(run.ref);
      expect(yield* run.state).toBe("closed");
      expect(yield* refusal(run.finish)).toMatchObject({ reason: "wrong-status" });
      expect(yield* run.rows).toEqual([[1, "held", null]]);
      yield* service.reopen(run.ref);
      yield* service.reopen(run.ref);
      expect(yield* run.state).toBe("ended");
      // Without a single decision there is still something to finish.
      yield* run.finish;
      expect(writes()).toEqual(["ready #1"]);
      expect(yield* run.state).toBe("finished");
      expect(yield* refusal(service.reopen(run.ref))).toMatchObject({ reason: "wrong-status" });
      const other = "cleanup-run-2" as InitiativeRunId;
      expect(yield* refusal(service.close({ ...run.ref, runId: other }))).toMatchObject({
        reason: "not-found",
      });
    }),
  ),
);

/** Takes the worker's own records away, as opposed to the user deleting it. */
const lose = (kit: InterviewKit, threadId: string) =>
  kit.sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;

it.effect.each(["worker", "helper"] as const)(
  "a %s that T3 can't find keeps the check and the finish from going on, a deleted one doesn't",
  (depth) =>
    Effect.gen(function* () {
      const add = (kit: InterviewKit, run: { readonly initiativeId: ThreadId; worker: ThreadId }) =>
        kit.worker("lost", depth === "worker" ? run.initiativeId : run.worker);
      const unknown = [{ threadId: "lost", title: "lost", state: "unknown" }];
      for (const ending of ["lost", "deleted"] as const) {
        const end = (kit: InterviewKit) =>
          ending === "lost"
            ? lose(kit, "lost")
            : kit.sql`UPDATE orchestration_v2_projection_threads
                SET deleted_at = '1970-01-01T00:04:00.000Z' WHERE thread_id = 'lost'`;
        yield* withFailedCheck((kit) =>
          Effect.gen(function* () {
            const { initiativeId } = kit.run;
            yield* add(kit, { initiativeId, worker: kit.run.worker("a") });
            yield* end(kit);
            const found = (yield* kit.service.diagnose(initiativeId))!;
            if (ending === "deleted") {
              expect(found).toMatchObject({ workers: [], recoveries: [{ target: "check" }] });
              yield* kit.retry;
              return;
            }
            expect(found).toMatchObject({ workers: unknown, recoveries: [] });
            expect(found.blockers.map(({ kind }) => kind)).toEqual(["answers", "workers"]);
            const before = yield* kit.current;
            expect((yield* refusal(kit.retry)).message).toContain("couldn't check whether every");
            expect(yield* kit.current).toEqual(before);
          }),
        );
        yield* withAccepted((kit) =>
          Effect.gen(function* () {
            const { initiativeId } = kit.run;
            yield* add(kit, { initiativeId, worker: kit.run.worker("a") });
            yield* end(kit);
            if (ending === "deleted") {
              expect(yield* kit.resume(kit.fingerprint)).toBe(SETTLED);
              expect(kit.writes()).toEqual([]);
              yield* kit.pass;
              expect(kit.writes()).toEqual(["ready #2"]);
              return;
            }
            expect((yield* kit.service.diagnose(initiativeId))!.workers).toEqual(unknown);
            const answers = yield* kit.run.decisions;
            expect((yield* refusal(kit.resume(kit.fingerprint))).message).toContain("lost");
            expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
            expect((yield* kit.run.rows).map(([, state]) => state)).toEqual(["held", "held"]);
            expect(yield* kit.run.decisions).toEqual(answers);
          }),
        );
      }
    }),
);

it.effect.each(["failed", "done"] as const)(
  "a follow-up in the thread of a check that is %s has to end first",
  (reviewState) =>
    withAccepted((kit) =>
      Effect.gen(function* () {
        const { run, runs, service } = kit;
        const check = yield* kit.worker("check", run.initiativeId);
        yield* kit.createRun(check, "completed");
        yield* runs.move({
          runId: run.runId,
          from: ["ended"],
          to: "ended",
          values: { reviewState, reviewThreadId: check.id, reviewTries: 3 },
        });
        // It is over, and doesn't keep the user from finishing.
        expect((yield* service.diagnose(run.initiativeId))!).toMatchObject({
          blockers: [],
          workers: [],
        });
        const fingerprint = yield* kit.accept;
        const followUp = { id: RunId.make("follow-up"), ordinal: 2 };
        yield* kit.createRun(check, "running", followUp);
        const found = (yield* service.diagnose(run.initiativeId))!;
        expect(found.workers).toEqual([{ threadId: "check", title: "check", state: "working" }]);
        expect(found.blockers.map(({ kind }) => kind)).toEqual(["workers"]);
        expect((yield* refusal(kit.resume(fingerprint))).message).toContain('"check"');
        expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
        expect((yield* run.rows).map(([, state]) => state)).toEqual(["held", "held"]);

        yield* kit.createRun(check, "completed", followUp);
        expect(yield* kit.resume(yield* kit.accept)).toBe(SETTLED);
        expect(kit.writes()).toEqual([]);
        yield* kit.pass;
        expect(kit.writes()).toEqual(["ready #2"]);
      }),
    ),
);

it.effect.each(["pause", "archive"] as const)(
  "a resumed finish goes no further after a %s before it is settled",
  (act) =>
    withAccepted((kit) =>
      Effect.gen(function* () {
        const { run, runs, host, resume, fingerprint } = kit;
        let isHalted = false;
        host.onRead = Effect.suspend(() => {
          host.onRead = Effect.void;
          isHalted = true;
          return act === "pause"
            ? run.pause.pipe(Effect.orDie)
            : run.archive.pipe(Effect.orDie, Effect.asVoid);
        });
        const answers = yield* run.decisions;
        const refused = yield* refusal(resume(fingerprint));
        expect(isHalted).toBe(true);
        expect(refused.message).toContain(`is ${act}d`);
        expect(yield* refusal(resume(fingerprint))).toEqual(refused);
        expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
        expect(yield* runs.current(run.initiativeId)).toMatchObject({
          state: "ended",
          round: 1,
          finish: { state: "checking", fingerprint },
        });
        expect(yield* run.decisions).toEqual(answers);
      }),
    ),
);

/** When #2, which another initiative has as well, gets auto-merge on the host. */
const AUTO_MERGE_COMES = [
  "never",
  "before",
  "held again",
  "at read 1",
  "at read 2",
  "at read 3",
] as const;

it.effect.each(AUTO_MERGE_COMES)(
  "resuming a finish changes no host and no other initiative, with auto-merge on a shared pull request: %s",
  (when) =>
    withAccepted((kit) =>
      Effect.gen(function* () {
        const { run, runs, host, sql } = kit;
        // Lets #2 merge by itself, as its user allowed there.
        const other = yield* kit.running("different", "other-lead");
        const worker = yield* kit.worker("other-worker", other.initiativeId);
        yield* kit.join(worker.id, 2);
        yield* kit.end(other.runId);
        const [shared] = yield* runs.pullRequests(other.runId);
        yield* runs.updatePullRequest(shared!, { userMerged: "auto-merge" });
        // Released #3, which T3's next look at all initiatives holds again.
        const third = yield* kit.running("third", "third-lead");
        const builder = yield* kit.worker("builder", third.initiativeId);
        yield* kit.hosted(3);
        yield* kit.join(builder.id, 3);
        yield* kit.decide(builder.id, { question: "Other?", important: true, ...ONE_WAY });
        yield* kit.end(third.runId);
        const [outdated] = yield* runs.pullRequests(third.runId);
        yield* runs.updatePullRequest(outdated!, { state: "released" });

        const armed = Effect.sync(() => void host.set(2, { autoMergeEnabled: true }));
        if (when === "before") {
          // T3 couldn't look at it yet since the run has it.
          yield* sql`UPDATE initiative_run_pull_requests SET seen_at = NULL
            WHERE run_id = ${run.runId} AND number = 2`;
          yield* armed;
        }
        if (when === "held again") {
          yield* sql`UPDATE initiative_run_pull_requests SET released_at = created_at
            WHERE run_id = ${run.runId} AND number = 2`;
          yield* armed;
        }
        let reads = 0;
        host.onRead = Effect.suspend(() =>
          (reads += 1) === Number(when.at(-1)) ? armed : Effect.void,
        );
        const all = Effect.forEach([other, third], ({ initiativeId, runId }) =>
          Effect.all([runs.current(initiativeId), runs.pullRequests(runId), runs.decisions(runId)]),
        );
        const before = yield* all;
        kit.writes();
        const outcome = yield* Effect.exit(kit.resume(kit.fingerprint));
        expect(kit.writes()).toEqual([]);
        expect(yield* all).toEqual(before);
        expect(kit.coordinator.told).toEqual([]);
        // What it saw too late is for the loop. What it saw in time isn't what the user finished.
        const isSettled = when === "never" || when === "at read 2" || when === "at read 3";
        expect(outcome._tag).toBe(isSettled ? "Success" : "Failure");
        if (when !== "never") return;

        // T3's own check then goes by the other initiative, and says so without trying again.
        yield* kit.pass;
        const refused = [2, "released", expect.stringContaining("belongs to an autonomous run")];
        const ofShared = Effect.map(run.rows, (rows) => rows.find(([number]) => number === 2));
        expect(yield* ofShared).toEqual(refused);
        expect(kit.writes()).toEqual([]);
        yield* runs.updatePullRequest(shared!, { state: "released", readyError: "Look at it." });
        yield* kit.pass;
        expect(yield* ofShared).toEqual(refused);
        expect(kit.writes()).toEqual([]);
        const { headSha } = (yield* kit.row(run.runId, 2))!;
        yield* kit.service.retryReady({ ...run.ref, ...prKey(2), headSha });
        yield* kit.idle;
        expect(yield* ofShared).toEqual([2, "released", "ready"]);
        expect(kit.writes()).toEqual(["ready #2"]);
      }),
    ),
);

it.effect.each(["auto-merge", "not a draft", "held again"] as const)(
  "what the host still has to be told is left to T3's own check, which then sees it as new: %s",
  (due) =>
    withAccepted((kit) =>
      Effect.gen(function* () {
        const { run, runs, host, sql, fingerprint } = kit;
        const of2 = sql`run_id = ${run.runId} AND number = 2`;
        if (due === "auto-merge") {
          host.set(2, { autoMergeEnabled: true });
          yield* sql`UPDATE initiative_run_pull_requests SET seen_at = NULL WHERE ${of2}`;
        }
        if (due === "not a draft") {
          host.set(2, { isDraft: false });
          yield* sql`UPDATE initiative_run_pull_requests SET seen_at = NULL, not_draft = 1,
            seen_draft = NULL WHERE ${of2}`;
        }
        if (due === "held again") {
          host.set(2, { isDraft: false });
          yield* sql`UPDATE initiative_run_pull_requests SET released_at = ${"1970-01-01T00:00:00.000Z"}
            WHERE ${of2}`;
        }
        const row = yield* kit.row(run.runId, 2);
        const answers = yield* runs.decisions(run.runId);
        for (let times = 0; times < 2; times++) {
          expect(yield* refusal(kit.resume(fingerprint))).toEqual({
            reason: "wrong-status",
            message: NOT_SETTLED,
          });
        }
        expect(yield* kit.row(run.runId, 2)).toEqual(row);
        expect(yield* runs.decisions(run.runId)).toEqual(answers);
        expect(yield* runs.current(run.initiativeId)).toMatchObject({
          round: 1,
          finish: { state: "checking", fingerprint },
        });
        expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);

        yield* kit.pass;
        // A change of the draft or of what is held is news to the user, as always.
        const isNews = due !== "auto-merge";
        expect(kit.writes()).toEqual(isNews ? ["draft #2"] : ["disable-auto-merge #2", "ready #2"]);
        expect((yield* runs.decisions(run.runId)).map(({ kind }) => kind)).toEqual(["decision"]);
        expect(yield* kit.row(run.runId, 2)).toMatchObject({
          state: isNews ? "held" : "released",
          ...(isNews ? { notDraft: false, releasedAt: null } : {}),
        });
        expect(yield* runs.current(run.initiativeId)).toMatchObject(
          isNews ? { round: 1, finish: { state: "given-back" } } : { round: 2, finish: null },
        );
      }),
    ),
);

/** As the worker's thread has it since its agent opened it. */
const link = (
  kit: InterviewKit,
  threadId: ThreadId,
  number: number,
  snapshotState: "open" | "closed" | null,
  { source = "created", branch }: { source?: "created" | "manual"; branch?: string } = {},
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.getThread(threadId);
    const { url, title, headBranch, baseBranch } = kit.host.pullRequests.get(number)!;
    yield* kit.saveThread("thread.metadata-updated", {
      ...thread,
      branch: branch ?? thread.branch,
      pullRequests: [
        {
          ...prKey(number),
          repository: REPOSITORY,
          url,
          source,
          linkedAt: "1970-01-01T00:00:00.000Z",
          snapshot:
            snapshotState === null
              ? null
              : {
                  title,
                  headBranch,
                  baseBranch,
                  state: snapshotState,
                  isDraft: true,
                  updatedAt: null,
                  syncedAt: "1970-01-01T00:00:00.000Z",
                },
          stack: null,
        },
      ],
    });
  });

it.effect("a resumed finish stops at the first change that the host needs, also when it goes", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, runs, host, fingerprint } = kit;
      yield* kit.hosted(3, { isDraft: false, autoMergeEnabled: true });
      yield* link(kit, run.worker("b"), 3, null);
      // Every later read says that nothing has to be done.
      host.onRead = Effect.sync(() => {
        host.onRead = Effect.void;
        host.set(3, { isDraft: true, autoMergeEnabled: false });
      });
      expect((yield* refusal(kit.resume(fingerprint))).message).toBe(NOT_SETTLED);
      expect(kit.writes()).toEqual([]);
      const row = yield* kit.row(run.runId, 3);
      expect(row).toMatchObject({ state: "held", seenAt: null, headSha: null });
      expect((yield* runs.current(run.initiativeId))!.finish?.state).toBe("checking");

      host.set(3, { autoMergeEnabled: true });
      yield* kit.pass;
      // It is new in the interview, so the user has to look at it.
      expect(kit.writes()).toEqual(["disable-auto-merge #3"]);
      expect((yield* runs.decisions(run.runId)).map(({ kind }) => kind)).toEqual(["decision"]);
      expect((yield* runs.current(run.initiativeId))!.finish?.state).toBe("given-back");
    }),
  ),
);

it.effect("a resumed finish waits when a newly linked pull request can't be read", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, runs, host, fingerprint } = kit;
      yield* kit.hosted(3);
      yield* link(kit, run.worker("b"), 3, null);
      host.failingReads = 1;
      expect((yield* refusal(kit.resume(fingerprint))).message).toBe(NOT_SETTLED);
      expect(host.failingReads).toBe(0);
      expect(yield* runs.current(run.initiativeId)).toMatchObject({
        round: 1,
        finish: { state: "checking", fingerprint },
      });
      expect((yield* run.rows).map(([number, state]) => [number, state])).toEqual([
        [1, "held"],
        [2, "held"],
      ]);
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
    }),
  ),
);

it.effect("a resumed finish finds a pull request that was opened again", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, fingerprint } = kit;
      yield* kit.hosted(3);
      yield* link(kit, run.worker("b"), 3, "closed");
      expect((yield* refusal(kit.resume(fingerprint))).message).toContain("gave that back");
      expect((yield* run.rows).map(([number, state]) => [number, state])).toEqual([
        [1, "held"],
        [2, "held"],
        [3, "held"],
      ]);
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
    }),
  ),
);

// Only one of two workers that have it linked made it. The threads are read in the order a, b.
it.effect.each(
  (["a", "b"] as const).flatMap((maker) =>
    (["created it", "has its branch", "created it in a fork"] as const).flatMap((how) =>
      (["closed", "open", null] as const).map((seen) => ({ maker, how, seen })),
    ),
  ),
)(
  "a resumed finish finds a new pull request whoever else has it linked: $maker $how, last seen $seen",
  ({ maker, how, seen }) =>
    withAccepted((kit) =>
      Effect.gen(function* () {
        const { run, runs, host, fingerprint } = kit;
        const isFork = how === "created it in a fork";
        yield* kit.hosted(3, isFork ? { headRepositoryNameWithOwner: "someone/web" } : {});
        // In a fork, the other one's branch has the same name, which makes it no less somebody else's.
        yield* link(kit, run.worker(maker === "a" ? "b" : "a"), 3, seen, {
          source: "manual",
          branch: isFork ? "feature-3" : "notes",
        });
        yield* link(kit, run.worker(maker), 3, "open", {
          source: how === "has its branch" ? "manual" : "created",
          branch: isFork ? "mine" : "feature-3",
        });
        const answers = yield* run.decisions;
        const readsBefore = host.reads;
        expect((yield* refusal(kit.resume(fingerprint))).message).toContain("Something was added");
        // The new one is read no more often than one that a single worker has linked.
        expect(host.reads - readsBefore).toBe(4);
        expect((yield* run.rows).map(([number, state]) => [number, state])).toEqual([
          [1, "held"],
          [2, "held"],
          [3, "held"],
        ]);
        const worker = run.worker(maker);
        expect(yield* kit.row(run.runId, 3)).toMatchObject({
          threadId: worker,
          workerIds: [worker],
          headBranch: isFork ? null : "feature-3",
        });
        expect(yield* runs.current(run.initiativeId)).toMatchObject({
          round: 1,
          finish: { state: "given-back" },
        });
        expect(yield* run.decisions).toEqual(answers);
        expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
      }),
    ),
);

it.effect("a pull request that no worker made isn't the run's, however many have it linked", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, fingerprint } = kit;
      yield* kit.hosted(3);
      for (const name of ["a", "b"]) {
        yield* link(kit, run.worker(name), 3, name === "a" ? "closed" : "open", {
          source: "manual",
          branch: `notes-${name}`,
        });
      }
      expect(yield* kit.resume(fingerprint)).toBe(SETTLED);
      expect((yield* run.rows).map(([number, state]) => [number, state]).toSorted()).toEqual([
        [1, "held"],
        [2, "released"],
      ]);
    }),
  ),
);

it.effect("a resumed finish is settled only when everything about it could be read", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, runs, host, repository } = kit;
      // The user's auto-merge of #4 covers #2 as well, so T3 has to look at #4 too.
      yield* repository.branch("feature-4", "feature-2");
      yield* kit.hosted(4);
      yield* kit.pullRequests.runAction(
        { ...kit.ref(4), action: "enable-auto-merge", confirmHeld: true },
        { kind: "user" },
      );
      kit.writes();
      yield* TestClock.adjust("1 minute");
      yield* run.review;
      const fingerprint = yield* kit.accept;
      const clicked = { state: "held", userMerged: "auto-merge" };
      expect(yield* kit.row(run.runId, 2)).toMatchObject(clicked);
      const answers = yield* runs.decisions(run.runId);
      const isUntouched = Effect.gen(function* () {
        expect((yield* refusal(kit.resume(fingerprint))).message).toBe(NOT_SETTLED);
        expect(yield* runs.current(run.initiativeId)).toMatchObject({
          round: 1,
          finish: { state: "checking", fingerprint },
        });
        expect(yield* kit.row(run.runId, 2)).toMatchObject(clicked);
        expect(yield* runs.decisions(run.runId)).toEqual(answers);
      });
      yield* repository.disconnect;
      yield* isUntouched;
      yield* repository.reconnect;
      const reads = host.reads;
      yield* repository.disconnect;
      yield* isUntouched;
      yield* repository.reconnect;
      const count = host.reads - reads;
      expect(count).toBeGreaterThan(2);
      // Each of them in turn.
      for (let failing = 1; failing <= count; failing++) {
        let seen = 1;
        if (failing === 1) host.failingReads = 1;
        host.onRead = Effect.sync(() => {
          seen += 1;
          if (seen === failing) host.failingReads = 1;
        });
        yield* isUntouched;
        expect(host.failingReads).toBe(0);
      }
      host.onRead = Effect.void;
      // The user's click comes while the host answers, which makes that answer old.
      yield* TestClock.adjust("1 second");
      host.onRead = Effect.suspend(() => {
        host.onRead = Effect.void;
        return kit.policy.exclusively({ ...prKey(2), repository: REPOSITORY }, Effect.void);
      });
      yield* isUntouched;
      yield* TestClock.adjust("1 second");
      expect(yield* kit.resume(fingerprint)).toBe(SETTLED);
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
    }),
  ),
);

it.effect("a one-way door that comes up after a resumed finish holds what it had let go of", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run } = kit;
      expect(yield* kit.resume(kit.fingerprint)).toBe(SETTLED);
      const ofB = Effect.map(run.rows, (rows) => rows.find(([number]) => number === 2));
      expect(yield* ofB).toEqual([2, "released", null]);
      yield* run.decide("b", "Publish?", ONE_WAY);
      yield* kit.pass;
      expect(yield* ofB).toEqual([2, "held", null]);
      expect(kit.writes()).toEqual([]);
    }),
  ),
);

it.effect.each(["an allowed action", "a changed answer", "a released draft"] as const)(
  "after a restart, T3's own check does what a resumed finish left: %s",
  (left) =>
    withGitInterview((kit) =>
      Effect.gen(function* () {
        const { service, coordinator } = kit;
        const isDraft = left === "a released draft";
        const run = yield* kit.start({ a: isDraft ? { number: 1 } : {} });
        const permission = (question: string) =>
          run.decide("a", question, { kind: "permission", choice: `Run ${question}` });
        if (left === "an allowed action") {
          const allowed = yield* permission("deploy.sh");
          yield* permission("delete.sh");
          yield* run.end;
          yield* service.answer({ ...run.ref, decisionId: allowed, answer: "keep" });
        } else {
          const decisionId = yield* run.decide("a", "Dates?");
          yield* run.end;
          yield* service.answer({
            ...run.ref,
            decisionId,
            ...(isDraft ? { answer: "keep" } : { answer: "change", text: "Luxon" }),
          });
        }
        const { fingerprint } = yield* run.interview;
        const { state } = (yield* kit.runs.current(run.initiativeId))!;
        yield* kit.runs.move({
          runId: run.runId,
          from: [state],
          to: state,
          values: { finish: { state: "checking", fingerprint } },
        });
        kit.writes();
        const resumed = { ...run.ref, action: "resume-finish", target: fingerprint } as const;
        expect(yield* service.recover(resumed)).toBe(SETTLED);
        expect([kit.writes(), coordinator.told]).toEqual([[], []]);

        coordinator.outcome = "later";
        yield* kit.pass;
        expect(coordinator.told).toEqual([]);
        coordinator.outcome = "sent";
        // Each on a server of its own. The same key is never sent twice.
        yield* kit.pass;
        yield* kit.pass;
        expect(kit.writes()).toEqual(isDraft ? ["ready #1"] : []);
        expect([...new Set(coordinator.told.map(({ key }) => key))]).toEqual(
          isDraft ? [] : ["answers:1"],
        );
        for (const { text } of coordinator.told) {
          expect(text).toContain(left === "an allowed action" ? "deploy.sh" : "Luxon");
          expect(text).not.toContain("delete.sh");
        }
      }),
    ),
);

const READ = "initiative_interview_read";
const RECOVER = "initiative_interview_recover";

/** The interview's tools on a real `/mcp`. */
const serveInterviewTools = ({ service }: Pick<InterviewKit, "service">) =>
  McpToolServer.serveTools(InitiativeInterviewToolkit, InterviewHandlers.layer).pipe(
    Effect.provideService(InitiativeInterviewService.InitiativeInterviewService, service),
  );

it.effect("the coordinator's agent reads why Finish is blocked and has the check tried again", () =>
  withFailedCheck((kit) =>
    Effect.gen(function* () {
      const { run, current } = kit;
      const agentOf = yield* serveInterviewTools(kit);
      yield* kit.startTurn(run.thread);
      const lead = yield* agentOf(run.initiativeId);
      expect(yield* lead.tools).toEqual([READ, RECOVER]);
      const before = yield* current;
      const found = (yield* lead.call(READ, {})) as InitiativeInterviewService.InterviewDiagnosis;
      expect(found).toEqual(yield* kit.service.diagnose(run.initiativeId));
      expect(found).toMatchObject({
        blockers: [{ kind: "answers" }],
        unanswered: [{ question: "Dates?" }],
        check: { state: "failed", note: expect.stringContaining("doesn't keep the user") },
      });
      expect(yield* current).toEqual(before);

      const input = { runId: found.runId, ...found.recoveries[0]!, reason: "Its provider failed." };
      for (const reason of [undefined, "  ", "x".repeat(501)]) {
        expect(yield* lead.call(RECOVER, { ...input, reason })).toEqual(expect.any(String));
      }
      for (const action of ["finish", "close", "answer", "allow"]) {
        expect(yield* lead.call(RECOVER, { ...input, action })).toEqual(expect.any(String));
      }
      expect(yield* lead.call(RECOVER, { ...input, runId: "older" })).toEqual({
        done: false,
        outcome: expect.stringMatching(/^Not done: .*no longer the current one/),
      });
      expect(yield* current).toEqual(before);

      const done = { done: true, outcome: expect.stringContaining("check") };
      expect(yield* lead.call(RECOVER, input)).toEqual(done);
      const retried = yield* current;
      expect(retried).toMatchObject({ reviewState: "running", reviewTries: 4, state: "ended" });
      expect(yield* (yield* agentOf(run.initiativeId)).call(RECOVER, input)).toEqual({
        done: false,
        outcome: "Not done: A check is already under way.",
      });
      expect(yield* current).toEqual(retried);
      expect(yield* run.decisions).toEqual({
        "Dates?": { answer: null, changedTo: null, reworkState: null },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  ),
);

it.effect("nobody but the initiative's own coordinator reads or recovers the interview", () =>
  withFailedCheck((kit) =>
    Effect.gen(function* () {
      const { run, current, service } = kit;
      const agentOf = yield* serveInterviewTools(kit);
      const other = yield* kit.createInitiative("release");
      const ordinary = yield* kit.createThread("ordinary", projectId);
      const { id: worker } = yield* kit
        .worker("worker", run.initiativeId)
        .pipe(Effect.tap(kit.startTurn));
      yield* kit.startTurn(ordinary);
      const input = {
        runId: run.runId,
        action: "retry-check",
        target: "check",
        reason: "Its provider failed.",
      };
      const before = yield* current;
      for (const id of [worker, ordinary.id]) {
        const agent = yield* agentOf(id);
        expect(yield* agent.tools).toEqual([]);
        expect(yield* agent.call(RECOVER, input)).toBe(`Tool '${RECOVER}' not found`);
      }
      // Hiding a tool isn't what protects the run: the handler refuses these callers too.
      const attempt = (
        caller: Parameters<typeof McpToolServer.handleAs>[2],
        tool: typeof READ | typeof RECOVER,
      ) =>
        McpToolServer.handleAs(
          InitiativeInterviewToolkit,
          InterviewHandlers.layer,
          caller,
          tool,
          tool === READ ? {} : input,
        ).pipe(
          Effect.provideService(InitiativeInterviewService.InitiativeInterviewService, service),
        );
      const client = { sessionId: "client", label: "client", access: "auto" } as const;
      const denied = { code: "capability_denied" };
      const outside = { code: "invalid_request", message: expect.stringContaining("not part of") };
      for (const [caller, read, recovered] of [
        [McpToolServer.threadCaller(worker), denied, denied],
        [McpToolServer.threadCaller(ordinary.id), outside, outside],
        [{ thread: undefined, client }, outside, outside],
        [{ thread: undefined, client: { ...client, linked: true } }, outside, denied],
        [{ thread: undefined, client: { ...client, access: "read-only" } }, outside, denied],
      ] as const) {
        expect(yield* attempt(caller, READ)).toMatchObject(read);
        expect(yield* attempt(caller, RECOVER)).toMatchObject(recovered);
      }

      const lead = yield* agentOf(other.initiativeId);
      yield* kit.startTurn(other.thread);
      expect(yield* lead.call(READ, {})).toMatchObject({ code: "invalid_request" });
      expect(yield* lead.call(RECOVER, input)).toMatchObject({ done: false });
      expect(yield* current).toEqual(before);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  ),
);

it.effect("the coordinator's agent has only an accepted finish settled", () =>
  withAccepted((kit) =>
    Effect.gen(function* () {
      const { run, fingerprint } = kit;
      const agentOf = yield* serveInterviewTools(kit);
      yield* kit.startTurn(run.thread);
      const lead = yield* agentOf(run.initiativeId);
      const resume = (target: string) =>
        lead.call(RECOVER, {
          runId: run.runId,
          action: "resume-finish",
          target,
          reason: "It was interrupted.",
        });
      expect(yield* resume("another")).toMatchObject({ done: false });
      expect(kit.writes()).toEqual([]);
      kit.host.down = true;
      expect(yield* resume(fingerprint)).toEqual({
        done: false,
        outcome: `Not done: ${NOT_SETTLED}`,
      });
      kit.host.down = false;
      expect(yield* resume(fingerprint)).toEqual({
        done: true,
        outcome: SETTLED,
      });
      expect(yield* resume(fingerprint)).toMatchObject({ done: false });
      expect([kit.writes(), kit.coordinator.told]).toEqual([[], []]);
      yield* kit.pass;
      expect(kit.writes()).toEqual(["ready #2"]);
      expect(kit.coordinator.told).toHaveLength(1);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  ),
);
