import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { InitiativeTaskProposal } from "@t3tools/contracts/initiativePlan";
import type { InitiativeRunId, InitiativeRunStartInput } from "@t3tools/contracts/initiativeRun";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { GoalFitBoard } from "@t3tools/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  type HeldPullRequestKit,
  REPOSITORY,
  withoutGit,
} from "../../testkit/HeldPullRequestHarness.ts";
import { taskId } from "../../testkit/InitiativeLinearHarness.ts";
import { follow, judged, refusal, runId } from "../../testkit/InitiativeRunHarness.ts";
import * as McpToolServer from "../../testkit/McpToolServer.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeTurnItem, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as InitiativeRunHandlers from "../mcp/toolkits/initiativeRuns/handlers.ts";
import { InitiativeRunReportToolkit } from "../mcp/toolkits/initiativeRuns/tools.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { initiativeWorkerThreadId } from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SetupDiskSpaceMock from "../../testkit/SetupDiskSpaceMock.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as InitiativeInterviewService from "./InitiativeInterviewService.ts";
import * as InitiativeQueueService from "./InitiativeQueueService.ts";
import * as InitiativeRunFeed from "./InitiativeRunFeed.ts";
import * as InitiativeRunService from "./InitiativeRunService.ts";
import { InitiativeRuns } from "./InitiativeRuns.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as InitiativeStackBase from "./InitiativeStackBase.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { decisionVersion } from "./runInterview.ts";
import * as RunMessages from "./runMessages.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";

const codex = McpToolkitSupport.makeScriptedProviderAdapter({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  model: "gpt-5",
  cwd: "/w/web",
  capabilities: CodexProviderCapabilities,
  turns: [],
});
const HAIKU: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "haiku",
};
const OPUS: ModelSelection = { ...HAIKU, model: "opus" };
const inside = { insideGoal: true, goalReason: "The goal names it." } as const;

/** Long enough for the next look at the runs. */
const TICK = TestClock.adjust("10 seconds");
const REQUEST = {
  providerTurnId: null,
  nativeRequestRef: null,
} as const;
const ON = "Autonomous mode is on";
const IDLE = "Nothing is going on in the autonomous run";
const ENDED = "The autonomous run has ended";
const REMINDER = "Asked for the decisions it made for you";

const proposal = (
  id: string,
  {
    waitsFor = [],
    ...input
  }: { waitsFor?: ReadonlyArray<string> } & Partial<
    Omit<InitiativeTaskProposal, "id" | "waitsFor">
  > = {},
): InitiativeTaskProposal => ({
  id: taskId(id),
  title: id,
  waitsFor: waitsFor.map(taskId),
  ...input,
});

type Server = Pick<
  InitiativeRunService.InitiativeRunService["Service"],
  "start" | "stop" | "skipQuestions" | "report"
>;
type Ending = Extract<OrchestrationV2Run["status"], "completed" | "failed" | "interrupted">;

const makeServiceKit = Effect.fn("makeServiceKit")(function* (kit: HeldPullRequestKit) {
  const { runs, sql } = kit;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* kit.createProject("web", null);
  yield* kit.harness.seedProject(kit.project);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const outside = {
    /** What a second model says of a task, by its title. No answer means that it fails. */
    verdicts: new Map<string, { readonly inside: boolean; readonly reason: string }>(),
    /** Held back until this is done. */
    thinking: null as Deferred.Deferred<void> | null,
    reviewerFails: false,
    /** Goes on while a reviewer is being started, which can take minutes. */
    beforeReviewerIsSaved: Effect.void as Effect.Effect<void>,
  };
  const asked: Array<string> = [];
  /** What the second model was told of the board at the start, by the task's title. */
  const boards = new Map<string, GoalFitBoard | null>();
  const reviews: Array<{ readonly commandId: CommandId; readonly brief: string }> = [];

  const layerStart = Layer.effect(
    InitiativeWorkerStart.InitiativeWorkerStart,
    Effect.map(InitiativeWorkerStart.InitiativeWorkerStart, (real) => ({
      ...real,
      start: Effect.fn("start")(function* ({ coordinatorThreadId, commandId, brief, onSave }) {
        reviews.push({ commandId, brief });
        yield* outside.beforeReviewerIsSaved;
        const isWanted =
          onSave === undefined ||
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The caller's save may fail with anything.
          (yield* onSave({ commitsLeftOut: 0, sharesFolder: false }).pipe(Effect.orDie));
        if (outside.reviewerFails || !isWanted) {
          return yield* new InitiativeWorkerStart.InitiativeWorkerStartError({
            reason: isWanted ? "failed" : "not-wanted",
            message: "No room.",
            commandIdSpent: false,
          });
        }
        const workerThreadId = initiativeWorkerThreadId(commandId);
        yield* startWorker(workerThreadId, coordinatorThreadId).pipe(Effect.orDie);
        return { workerThreadId, commitsLeftOut: 0 };
      }),
    })),
  ).pipe(Layer.provide(InitiativeWorkerStart.layer));

  /** A server of its own on the same database. Closing its scope is a crash. */
  const serve = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const layerShared = Layer.mergeAll(
      kit.harness.layer,
      Layer.succeed(RunPullRequestPolicy.RunPullRequestPolicy, kit.policy),
      Layer.succeed(ProjectService.ProjectService, kit.harness.projectService),
      Layer.succeed(InitiativeRunStore.InitiativeRunStore, runs),
      Layer.succeed(GitVcsDriver.GitVcsDriver, {
        ...git,
        resolveDefaultBranchName: () => Effect.succeed("main"),
        resolveCommit: () => Effect.succeed({ commitSha: "a".repeat(40) } as never),
        execute: (input) =>
          input.operation === "InitiativeRunService.checkStacked"
            ? Effect.succeed({ exitCode: 0 } as never)
            : git.execute(input),
      }),
      Layer.succeed(TextGeneration.TextGeneration, {
        ...textGeneration,
        judgeGoalFit: Effect.fn("judgeGoalFit")(function* ({ title, goal, board, modelSelection }) {
          boards.set(title, board);
          asked.push(`${title} | ${goal} | ${modelSelection.model}`);
          if (outside.thinking !== null) yield* Deferred.await(outside.thinking);
          return (
            outside.verdicts.get(title) ??
            (yield* new TextGenerationError({ operation: "judgeGoalFit", detail: "Unavailable" }))
          );
        }),
      }),
      ProviderRegistryMock.layer([]),
      SetupDiskSpaceMock.layerRoomy,
      Layer.succeed(InitiativeStackBase.InitiativeStackBase, {
        bases: () => Effect.succeed(new Map()),
        resolve: () => Effect.die("Unused in these tests."),
      }),
      Layer.succeed(InitiativeRuns, true),
    );
    const services = yield* InitiativeRunService.layer.pipe(
      Layer.provideMerge(
        InitiativeInterviewService.layer.pipe(Layer.provide(InitiativeRunFeed.layer)),
      ),
      Layer.provideMerge(InitiativeQueueService.layer),
      Layer.provideMerge(Layer.mergeAll(layerStart, InitiativeRunWatch.layer, RunMessages.layer)),
      Layer.provide(layerShared),
      Layer.fresh,
      Layer.buildWithScope(scope),
    );
    const service = Context.get(services, InitiativeRunService.InitiativeRunService);
    yield* service.work().pipe(Scope.provide(scope));
    return {
      ...service,
      interview: Context.get(services, InitiativeInterviewService.InitiativeInterviewService),
      watch: Context.get(services, InitiativeRunWatch.InitiativeRunWatch),
      crash: Scope.close(scope, Exit.void),
    };
  });

  const runsOf = (threadId: ThreadId) =>
    Effect.map(projections.getThreadRecords(threadId, ["runs"]), (records) => records.runs);
  const beginTurn = Effect.fn("beginTurn")(function* (threadId: ThreadId) {
    const { thread, runs: earlier } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const ordinal = earlier.length + 1;
    return yield* kit.createRun(thread, "running", {
      id: RunId.make(`turn:${threadId}:${ordinal}`),
      ordinal,
      userMessageId: MessageId.make(`asked:${threadId}:${ordinal}`),
    });
  });
  const isOver = ({ status }: { readonly status: string }) =>
    ["completed", "failed", "interrupted", "cancelled"].includes(status);
  /** Ends what the thread does now, as its agent would, and what its parent knows of it. */
  const endTurn = Effect.fn("endTurn")(function* (
    threadId: ThreadId,
    status: Ending = "completed",
  ) {
    const { thread } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const completedAt = yield* DateTime.now;
    for (const run of (yield* runsOf(threadId)).filter((turn) => !isOver(turn))) {
      yield* kit.record({
        type: "run.updated",
        threadId,
        runId: run.id,
        payload: { ...run, status, startedAt: run.startedAt ?? completedAt, completedAt },
      });
    }
    const parent = thread.lineage.parentThreadId;
    if (parent === null) return;
    const { subagents } = yield* projections.getThreadRecords(parent, ["subagents"]);
    const task = subagents.find(({ childThreadId }) => childThreadId === threadId);
    yield* kit.record({
      type: "subagent.updated",
      threadId: parent,
      payload: { ...task!, status, completedAt, updatedAt: completedAt },
    });
  });
  const startWorker = Effect.fn("startWorker")(function* (name: string, parent: ThreadId) {
    const thread = yield* kit.worker(name, parent);
    yield* beginTurn(thread.id);
    return thread.id;
  });

  /** An initiative whose coordinator has done nothing yet, and what the user does with its runs. */
  const create = Effect.fn("create")(function* (server: Server, name = "cleanup") {
    const initiative = yield* kit.createInitiative(name);
    const { initiativeId } = initiative;
    const start = (change: Partial<InitiativeRunStartInput> = {}) =>
      Effect.flatMap(runs.current(initiativeId), (known) =>
        server.start({
          initiativeId,
          runId: runId("first"),
          ...(known?.endedAt == null || known.state === "finished"
            ? {}
            : { continues: known.endedAt }),
          goal: "Clean up",
          endsAt: null,
          goalCheck: { enabled: false, modelSelection: null },
          approve: [],
          leave: [],
          ...change,
        }),
      );
    const run = Effect.map(runs.current(initiativeId), (now) => now!);
    /** What T3 wrote to a thread, by the short line that the user sees. */
    const told = (threadId: ThreadId = initiativeId) =>
      Effect.map(
        sql<{ readonly summary: string | null }>`
          SELECT json_extract(payload_json, '$.notification.summary') AS "summary"
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId} AND message_id LIKE 'message:initiative-run:%'
          ORDER BY rowid
        `,
        (rows) => rows.map(({ summary }) => summary),
      );
    return {
      ...initiative,
      start,
      run,
      told,
      ref: { initiativeId, runId: runId("first") },
      state: Effect.map(run, ({ state }) => state),
      /** Why the run ended, and with what of it not done. */
      ended: Effect.map(run, ({ state, endReason, endDetail }) => ({
        state,
        reason: endReason,
        detail: endDetail,
      })),
      /** A run past its first questions, with a coordinator that waits. */
      running: Effect.fn("running")(function* (change?: Partial<InitiativeRunStartInput>) {
        yield* start(change);
        yield* server.skipQuestions({ initiativeId, runId: change?.runId ?? runId("first") });
        yield* TICK;
        yield* endTurn(initiativeId);
      }),
      approvals: Effect.map(initiative.planned, ({ tasks }) =>
        Object.fromEntries(tasks.map(({ id, plan }) => [id, plan!.approval])),
      ),
      /** A task with a worker that works on it. */
      busy: Effect.fn("busy")(function* (title: string) {
        const worker = yield* startWorker(`${title}-worker`, initiativeId);
        yield* initiative.create(title, { worker });
        return worker;
      }),
    };
  });
  return {
    ...kit,
    orchestrator,
    outside,
    asked,
    boards,
    reviews,
    serve,
    beginTurn,
    endTurn,
    startWorker,
    create,
    /** A question that the coordinator asks with its question tool. */
    ask: Effect.fn("ask")(function* (
      threadId: ThreadId,
      responseCapability: OrchestrationV2RuntimeRequest["responseCapability"] = { type: "message" },
    ) {
      const run = (yield* runsOf(threadId)).findLast((turn) => !isOver(turn))!;
      const request = {
        id: RuntimeRequestId.make(`request:${threadId}:${run.ordinal}`),
        nodeId: NodeId.make(`node:${threadId}:${run.ordinal}`),
        kind: "user_input" as const,
        createdAt: yield* DateTime.now,
        resolvedAt: null,
      };
      const save = (
        change: Pick<OrchestrationV2RuntimeRequest, "status"> &
          Partial<OrchestrationV2RuntimeRequest>,
      ) =>
        kit.record({
          type: "runtime-request.updated",
          threadId,
          runId: run.id,
          nodeId: request.nodeId,
          payload: { ...REQUEST, ...request, responseCapability, ...change },
        });
      yield* save({ status: "pending" });
      return Effect.flatMap(DateTime.now, (resolvedAt) => save({ status: "resolved", resolvedAt }));
    }),
  };
});
type ServiceKit = Effect.Success<ReturnType<typeof makeServiceKit>>;

const withRunService = <A, E, R>(body: (kit: ServiceKit) => Effect.Effect<A, E, R>) =>
  withoutGit((kit) => Effect.flatMap(makeServiceKit(kit), body), "github", {
    planApproval: true,
    // So that the coordinator and its workers can be sent a message.
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codex]),
  });

it.effect("the first questions end after the coordinator's turn, or 15 quiet minutes", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const none = yield* kit.create(server, "none");
      yield* none.start();
      yield* TICK;
      expect(yield* none.told()).toEqual([ON]);
      yield* TestClock.adjust("5 minutes");
      expect(yield* none.state).toBe("first-questions");
      yield* kit.endTurn(none.initiativeId);
      // A question in plain text is only found a while after its turn.
      yield* TestClock.adjust("20 seconds");
      expect(yield* none.state).toBe("first-questions");
      yield* TestClock.adjust("20 seconds");
      expect(yield* none.state).toBe("running");

      const asks = yield* kit.create(server, "asks");
      yield* asks.start({ runId: runId("asks") });
      yield* TICK;
      yield* TestClock.adjust("10 minutes");
      const answer = yield* kit.ask(asks.initiativeId);
      yield* kit.endTurn(asks.initiativeId);
      yield* TestClock.adjust("14 minutes");
      expect(yield* asks.state).toBe("first-questions");
      yield* answer;
      yield* kit.beginTurn(asks.initiativeId);
      yield* TestClock.adjust("14 minutes");
      expect(yield* asks.state).toBe("first-questions");
      yield* TestClock.adjust("2 minutes");
      expect(yield* asks.state).toBe("running");
      expect(yield* asks.told()).toEqual([ON]);
    }),
  ),
);

it.effect("a pause and a restart leave the user their 15 minutes", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const first = yield* kit.serve;
      const run = yield* kit.create(first);
      yield* run.start();
      yield* TICK;
      yield* TestClock.adjust("10 minutes");
      yield* first.crash;
      const second = yield* kit.serve;
      yield* TestClock.adjust("4 minutes");
      expect(yield* run.state).toBe("first-questions");
      yield* run.pause;
      yield* TestClock.adjust("1 hour");
      expect(yield* run.state).toBe("first-questions");
      yield* run.resume;
      yield* TestClock.adjust("14 minutes");
      expect(yield* run.state).toBe("first-questions");
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.state).toBe("running");
      expect(yield* run.told()).toEqual([ON]);
      // The second click, or a coordinator that says so late.
      yield* second.skipQuestions(run.ref);
      yield* second.report(run.initiativeId, { report: "no-questions" });
    }),
  ),
);

it.effect("the coordinator is asked once for more work, and then the run ends", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      yield* run.propose([proposal("Yours"), proposal("After", { waitsFor: ["Yours"] })]);
      const worker = yield* run.busy("Built");
      yield* TestClock.adjust("10 minutes");
      expect(yield* run.told()).toEqual([ON]);

      yield* kit.endTurn(worker);
      yield* kit.decide(worker);
      yield* TestClock.adjust("90 seconds");
      expect(yield* run.told()).toEqual([ON, IDLE]);
      // It starts another worker, so the question was worth it and can be asked again.
      const next = yield* run.busy("Next");
      yield* kit.decide(next);
      yield* kit.endTurn(run.initiativeId);
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.state).toBe("running");
      yield* kit.endTurn(next);
      yield* TestClock.adjust("90 seconds");
      expect(yield* run.told()).toEqual([ON, IDLE, IDLE]);
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.state).toBe("running");
      yield* kit.endTurn(run.initiativeId);
      yield* TestClock.adjust("90 seconds");
      expect(yield* run.told()).toEqual([ON, IDLE, IDLE, ENDED]);
      const { reason, detail } = yield* run.ended;
      expect(reason).toBe("nothing-left");
      expect(detail).toContain('"Yours": it waits for the user\'s approval');
      expect(detail).not.toContain("Built");
    }),
  ),
);

it.effect("a worker that waits for the user doesn't keep the run open", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      const worker = yield* run.busy("Blocked");
      const _answer = yield* kit.ask(worker, {
        type: "live",
        providerSessionId: ProviderSessionId.make("session"),
      });
      // The coordinator's own record of it, which stays open as long as the worker waits.
      const item = makeTurnItem(run.initiativeId, TurnItemId.make("worker"), yield* DateTime.now, {
        type: "subagent",
        subagentId: NodeId.make("task:Blocked-worker"),
        origin: "app_owned",
        driver: codex.driver,
        providerInstanceId: codex.instanceId,
        childThreadId: worker,
        prompt: "Blocked",
        result: null,
        status: "running",
      });
      yield* kit.eventSink.write({ events: [turnItemUpdatedEvent("worker-item", item)] });
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.told()).toEqual([ON, IDLE]);
      yield* kit.endTurn(run.initiativeId);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.ended).toMatchObject({
        reason: "nothing-left",
        detail: expect.stringContaining('"Blocked": its worker waits for the user'),
      });
    }),
  ),
);

it.effect("a supervised run starts work at once, and stays on while a question is open", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.start({ supervised: true });
      expect(yield* run.state).toBe("running");
      yield* TICK;
      expect(yield* run.told()).toEqual([ON]);
      yield* run.propose([proposal("Free", inside), proposal("Other")]);
      const asking = yield* run.busy("Asking");
      const answer = yield* kit.ask(asking, {
        type: "live",
        providerSessionId: ProviderSessionId.make("session"),
      });
      yield* TICK;
      expect(yield* run.approvals).toMatchObject({ Free: "approved", Other: "proposed" });
      yield* run.update("Free", { resolution: "canceled" });
      yield* run.update("Other", { resolution: "canceled" });
      yield* kit.endTurn(run.initiativeId);

      yield* TestClock.adjust("20 minutes");
      expect(yield* run.told()).toEqual([ON]);
      expect(yield* run.state).toBe("running");
      const goalReached = server.report(run.initiativeId, { report: "goal-reached" });
      expect(yield* refusal(goalReached)).toMatchObject({
        reason: "wrong-status",
        message: expect.stringContaining("still waits for the user"),
      });
      const problem = {
        question: "Which?",
        context: "Shops and schools need different pages.",
        options: [],
        reason: "Unclear",
        tasks: [],
      };
      expect(
        yield* refusal(
          server.report(run.initiativeId, { report: "fundamental-problem", ...problem }),
        ),
      ).toMatchObject({ reason: "wrong-status" });

      yield* answer;
      yield* TestClock.adjust("20 minutes");
      expect(yield* run.state).toBe("running");
      yield* goalReached;
      expect(yield* run.ended).toMatchObject({ reason: "goal-reached" });

      // An older app doesn't say, so the questions stay the user's.
      yield* run.start();
      expect(yield* run.run).toMatchObject({ state: "running", supervised: true });
      yield* server.stop(run.ref);
      yield* run.start({ supervised: false });
      expect(yield* run.run).toMatchObject({ state: "running", supervised: false });
    }),
  ),
);

it.effect(
  "a supervised run stays on for a proposed task, unless the user kept it at the start",
  () =>
    withRunService((kit) =>
      Effect.gen(function* () {
        const server = yield* kit.serve;
        const run = yield* kit.create(server);
        yield* run.propose([proposal("Kept")]);
        yield* run.start({ supervised: true, leave: [taskId("Kept")] });
        yield* TICK;
        yield* run.propose([proposal("Outside")]);
        yield* kit.endTurn(run.initiativeId);
        yield* TestClock.adjust("2 minutes");
        expect(yield* run.told()).toEqual([ON, IDLE]);
        yield* kit.endTurn(run.initiativeId);
        yield* TestClock.adjust("20 minutes");
        expect(yield* run.told()).toEqual([ON, IDLE]);
        expect(yield* run.state).toBe("running");

        yield* run.update("Outside", { resolution: "canceled" });
        yield* TestClock.adjust("2 minutes");
        expect(yield* run.ended).toMatchObject({ reason: "nothing-left" });
      }),
    ),
);

it.effect("a coordinator that the user stopped is left alone until they write to it", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      yield* kit.beginTurn(run.initiativeId);
      yield* TestClock.adjust("1 second");
      yield* kit.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: run.initiativeId,
      });
      yield* kit.endTurn(run.initiativeId, "interrupted");
      yield* TestClock.adjust("1 hour");
      expect(yield* run.told()).toEqual([ON]);
      expect(yield* run.state).toBe("running");
      // A worker's result wakes it, which isn't the user.
      yield* kit.beginTurn(run.initiativeId);
      yield* kit.endTurn(run.initiativeId);
      yield* TestClock.adjust("1 hour");
      expect(yield* run.told()).toEqual([ON]);
      yield* kit.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("go-on"),
        threadId: run.initiativeId,
        messageId: MessageId.make("go-on"),
        text: "Go on.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* kit.endTurn(run.initiativeId);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.told()).toEqual([ON, IDLE]);
    }),
  ),
);

it.effect("a run doesn't end while a check, a pause or the user's own limit holds it", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      const thinking = yield* Deferred.make<void>();
      kit.outside.thinking = thinking;
      kit.outside.verdicts.set("Fits", { inside: true, reason: "Yes." });
      yield* run.setWorkerLimit(0);
      yield* run.running({ goalCheck: { enabled: true, modelSelection: HAIKU } });
      yield* run.propose([proposal("Fits", inside)]);
      yield* TestClock.adjust("50 seconds");
      expect(kit.asked).toEqual(["Fits | Clean up | haiku"]);
      expect(
        yield* refusal(server.report(run.initiativeId, { report: "goal-reached" })),
      ).toMatchObject({ reason: "wrong-status" });
      yield* run.pause;
      yield* Deferred.succeed(thinking, undefined);
      yield* TestClock.adjust("1 hour");
      expect(yield* run.approvals).toEqual({ Fits: "proposed" });
      yield* run.resume;
      yield* TestClock.adjust("1 hour");
      expect(yield* run.approvals).toEqual({ Fits: "approved" });
      expect(yield* run.told()).toEqual([ON]);
      expect(yield* run.state).toBe("running");
      expect(kit.asked).toHaveLength(1);
    }),
  ),
);

it.effect("T3 approves only what is inside the goal and was left to it", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.propose([proposal("Earlier"), proposal("Ticked"), proposal("Unticked")]);
      const { tasks } = yield* run.planned;
      const { fingerprint } = tasks.find(({ id }) => id === "Ticked")!.plan!;
      yield* run.running({
        approve: [{ id: taskId("Ticked"), fingerprint: fingerprint! }],
        leave: [taskId("Unticked")],
      });
      yield* run.propose([
        proposal("Inside", inside),
        proposal("Outside", { insideGoal: false }),
        proposal("Unmarked"),
        proposal("Unticked", inside),
        proposal("Returned", inside),
        proposal("Withdrawn", inside),
        proposal("Canceled", { insideGoal: false }),
      ]);
      yield* run.update("Canceled", { resolution: "canceled" }, "user");
      yield* run.update("Canceled", { resolution: null }, "agent");
      yield* run.propose([proposal("Canceled", inside)]);
      yield* run.sendBack(["Returned"], "Not now");
      yield* TICK;
      yield* run.withdraw("Withdrawn");
      yield* run.propose([proposal("Returned", inside), proposal("Withdrawn", inside)]);
      yield* TICK;
      const before = {
        Earlier: "proposed",
        Ticked: "approved",
        Unticked: "proposed",
        Inside: "approved",
        Outside: "proposed",
        Unmarked: "proposed",
        Returned: "proposed",
        Withdrawn: "proposed",
        Canceled: "proposed",
      };
      expect(yield* run.approvals).toEqual(before);

      // The mark was for the old text.
      yield* run.update("Inside", { description: "Also delete the database." }, "agent");
      yield* TICK;
      expect((yield* run.approvals).Inside).toBe("changed");
      yield* run.propose([proposal("Inside", inside)]);
      yield* TICK;
      expect((yield* run.approvals).Inside).toBe("approved");
      expect(kit.asked).toEqual([]);

      // What hasn't started waits for the user again, also what they approved themselves.
      yield* server.stop(run.ref);
      expect(Object.values(yield* run.approvals)).not.toContain("approved");
      expect((yield* run.told()).at(-1)).not.toBe(ENDED);
      yield* TestClock.adjust("5 minutes");
      expect((yield* run.told()).filter((text) => text === ENDED)).toHaveLength(1);
      expect(Object.values(yield* run.approvals)).not.toContain("approved");
    }),
  ),
);

it.effect("a second model that disagrees or fails leaves the task to the user", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      kit.outside.verdicts
        .set("Fits", { inside: true, reason: "Yes." })
        .set("Extra", { inside: false, reason: "The goal is only about cleaning." });
      yield* run.running({ goalCheck: { enabled: true, modelSelection: HAIKU } });
      yield* run.propose([
        proposal("Fits", inside),
        proposal("Extra", inside),
        proposal("Broken", inside),
      ]);
      yield* TestClock.adjust("5 minutes");
      expect(kit.asked.toSorted()).toEqual([
        "Broken | Clean up | haiku",
        "Broken | Clean up | haiku",
        "Extra | Clean up | haiku",
        "Fits | Clean up | haiku",
      ]);
      expect(yield* run.approvals).toEqual({
        Fits: "approved",
        Extra: "proposed",
        Broken: "proposed",
      });
      const { tasks } = yield* run.planned;
      expect(tasks.map(({ plan }) => plan!.run)).toMatchObject([
        { check: "agreed" },
        { check: "outside", checkNote: "The goal is only about cleaning." },
        { check: "failed" },
      ]);

      // Another goal or model is another question, once the coordinator has judged by that goal.
      kit.asked.length = 0;
      yield* server.stop(run.ref);
      yield* run.start({
        goal: "Clean up and extend",
        goalCheck: { enabled: true, modelSelection: OPUS },
      });
      yield* TICK;
      expect(kit.asked).toEqual([]);
      kit.outside.verdicts.set("Extra", { inside: true, reason: "Now it is." });
      yield* run.propose([proposal("Extra", inside)]);
      yield* TICK;
      expect(kit.asked).toEqual(["Extra | Clean up and extend | opus"]);
      expect((yield* run.approvals).Extra).toBe("approved");
    }),
  ),
);

it.effect("the second model learns from T3 what was on the board when the run started", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      const check = { goalCheck: { enabled: true, modelSelection: HAIKU } };
      const yes = { inside: true, reason: "It was on the board." };
      for (const title of ["Same", "Behind", "Rewritten", "Left", "Returned"]) {
        yield* run.create(title);
        kit.outside.verdicts.set(title, yes);
      }
      kit.outside.verdicts.set("Later", { inside: false, reason: "It came later." });
      yield* run.propose([proposal("Left"), proposal("Returned")]);
      yield* run.sendBack(["Returned"], "Not now");
      yield* run.running({ ...check, leave: [taskId("Left")] });
      yield* run.busy("Busy");
      yield* run.propose([
        proposal("Same", inside),
        proposal("Behind", { ...inside, waitsFor: ["Busy"] }),
        proposal("Rewritten", { ...inside, description: "And more" }),
        proposal("Later", inside),
        proposal("Left", inside),
        proposal("Returned", inside),
      ]);
      yield* TICK;
      expect(Object.fromEntries(kit.boards)).toEqual({
        Same: { state: "unchanged" },
        Behind: { state: "unchanged" },
        Rewritten: { state: "changed", title: "Rewritten", description: "" },
        Later: { state: "added-later" },
      });
      expect(yield* run.approvals).toMatchObject({
        Same: "approved",
        Behind: "approved",
        Later: "proposed",
        Left: "proposed",
        Returned: "proposed",
      });
      const behind = (yield* run.planned).tasks.find(({ id }) => id === "Behind")!;
      expect(behind).toMatchObject({
        worker: null,
        plan: { waiting: { kind: "tasks", taskIds: [taskId("Busy")] } },
      });

      // Going on with the run keeps the board from its start, also with another goal.
      kit.boards.clear();
      yield* server.stop(run.ref);
      yield* run.start({ ...check, goal: "Clean up, but only with Codex" });
      yield* run.propose([proposal("Same", inside), proposal("Later", inside)]);
      yield* TICK;
      expect(Object.fromEntries(kit.boards)).toEqual({
        Same: { state: "unchanged" },
        Later: { state: "added-later" },
      });
      expect((yield* run.approvals).Later).toBe("proposed");
    }),
  ),
);

it.effect("a refusal isn't reused once the task was on the board at the start of a new run", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      const check = { goalCheck: { enabled: true, modelSelection: HAIKU } };
      kit.outside.verdicts.set("Later", { inside: false, reason: "It came later." });
      yield* run.running(check);
      yield* run.propose([proposal("Later", inside)]);
      yield* TICK;
      expect((yield* run.approvals).Later).toBe("proposed");
      yield* server.stop(run.ref);
      yield* TestClock.adjust("1 minute");
      yield* kit.sql`UPDATE initiative_runs SET state = 'finished' WHERE run_id = ${run.ref.runId}`;
      kit.outside.verdicts.set("Later", { inside: true, reason: "It was on the board." });
      yield* run.running({ ...check, runId: runId("second") });
      yield* TICK;
      expect(kit.boards.get("Later")).toEqual({ state: "unchanged" });
      expect((yield* run.approvals).Later).toBe("approved");

      // A run from before T3 saved boards: it can't tell for a task that is older than the run.
      yield* server.stop({ ...run.ref, runId: runId("second") });
      yield* kit.sql`DELETE FROM initiative_run_board_tasks`;
      yield* run.start({ ...check, runId: runId("second"), goal: "Finish the board" });
      yield* run.propose([proposal("Later", inside), proposal("New", inside)]);
      yield* TICK;
      expect(kit.boards.get("Later")).toBeNull();
      expect(kit.boards.get("New")).toEqual({ state: "added-later" });
    }),
  ),
);

it.effect("a run starts with all that the user chose, or not at all", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.propose([proposal("A")]);
      const { fingerprint } = (yield* run.planned).tasks[0]!.plan!;
      const approve = [{ id: taskId("A"), fingerprint: fingerprint! }];
      expect(yield* refusal(run.start({ goal: " " }))).toMatchObject({ reason: "invalid" });
      expect(yield* refusal(run.start({ endsAt: "1969-12-31T00:00:00.000Z" }))).toMatchObject({
        reason: "invalid",
      });
      expect(
        yield* refusal(run.start({ goalCheck: { enabled: true, modelSelection: null } })),
      ).toMatchObject({ reason: "invalid" });
      yield* run.update("A", { title: "A and more" });
      expect(yield* refusal(run.start({ approve }))).toMatchObject({ reason: "changed" });
      expect(yield* kit.runs.current(run.initiativeId)).toBeNull();
      expect(yield* run.told()).toEqual([]);

      yield* kit.hosted(7);
      yield* kit.orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("link"),
        threadId: run.initiativeId,
        host: kit.host.host,
        repository: REPOSITORY,
        number: 7,
        url: kit.host.pullRequests.get(7)!.url,
        source: "created",
      });
      kit.host.down = true;
      expect(yield* refusal(run.start())).toMatchObject({
        reason: "failed",
        message: expect.stringContaining("#7"),
      });
      expect(yield* kit.runs.current(run.initiativeId)).toBeNull();
      kit.host.down = false;
      yield* run.start();
      // The answer to the first click was lost.
      yield* run.start({ goal: "Another" });
      expect((yield* run.run).goal).toBe("Clean up");
      expect(yield* kit.row(runId("first"), 7)).toMatchObject({ state: "before" });
      expect(yield* refusal(run.start({ runId: runId("second") }))).toMatchObject({
        reason: "changed",
      });
      const firstClick = {
        initiativeId: run.initiativeId,
        runId: run.ref.runId,
        goal: "Clean up",
        endsAt: null,
        goalCheck: { enabled: false, modelSelection: null },
        approve: [],
        leave: [],
      };
      // The first click arrives once more, after the user has stopped the run.
      yield* server.stop(run.ref);
      const { endedAt } = yield* run.run;
      for (const again of [
        server.start(firstClick),
        run.start({ continues: "1969-12-31T00:00:00.000Z" }),
      ]) {
        expect(yield* refusal(again)).toMatchObject({ reason: "changed" });
      }
      expect(yield* run.run).toMatchObject({ state: "ended", endedAt });
      yield* run.start();
      expect(yield* run.state).toBe("running");
    }),
  ),
);

it.effect("a run starts by what the host says now of the pull requests that are there", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* kit.hosted(7, { state: "closed" });
      yield* kit.orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("link"),
        threadId: run.initiativeId,
        host: kit.host.host,
        repository: REPOSITORY,
        number: 7,
        url: kit.host.pullRequests.get(7)!.url,
        source: "created",
      });
      // T3 has just read it, and then somebody opens it again.
      yield* kit.pullRequests.detail({ ...kit.ref(7), allowStale: false });
      kit.host.set(7, { state: "open" });

      yield* run.start();
      const statesOf = (id: InitiativeRunId) =>
        Effect.map(kit.runs.pullRequests(id), (rows) =>
          rows.map(({ number, state }) => [number, state]),
        );
      expect(yield* statesOf(run.ref.runId)).toEqual([[7, "before"]]);

      // One that the user unlinked doesn't keep a run from starting when it can't be read.
      const other = yield* kit.create(server, "other");
      const url = `https://${kit.host.host}/${REPOSITORY}/pull/8`;
      yield* kit.saveThread("thread.metadata-updated", {
        ...(yield* kit.worker("earlier", other.initiativeId)),
        branch: "feature-8",
        branchPullRequest: { projectId: kit.project.id, repository: REPOSITORY, number: 8, url },
        pullRequests: [
          {
            host: kit.host.host,
            repository: REPOSITORY,
            number: 8,
            url,
            source: "stack-dismissed",
            linkedAt: "1970-01-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
      });
      kit.host.down = true;
      yield* other.start({ runId: runId("other") });
      expect(yield* statesOf(runId("other"))).toEqual([[8, "before"]]);
    }),
  ),
);

it.effect("going on with a run doesn't take up an approval whose start failed after its end", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.setWorkerLimit(0);
      yield* run.running();
      yield* run.propose([proposal("Claimed", inside)]);
      yield* TICK;
      expect(yield* run.approvals).toEqual({ Claimed: "approved" });
      const starting = (id: string | null) =>
        kit.sql`UPDATE initiative_task_plans SET start_command_id = ${id}`;
      yield* starting("start");
      yield* server.stop(run.ref);
      yield* TICK;
      yield* starting(null);
      yield* run.start();
      expect(yield* run.approvals).toEqual({ Claimed: "proposed" });
    }),
  ),
);

it.effect("a new run waits until the last one's pull requests are ready", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      const worker = yield* run.busy("Built");
      yield* kit.hosted(1);
      yield* kit.join(worker, 1);
      yield* server.stop(run.ref);
      const next = run.start({ runId: runId("second") });
      expect(yield* refusal(next)).toMatchObject({ reason: "changed" });
      yield* kit.runs.move({ runId: run.ref.runId, from: ["ended"], to: "finished" });
      yield* kit.sql`UPDATE initiative_run_pull_requests SET state = 'released'`;
      expect(yield* refusal(next)).toMatchObject({
        reason: "wrong-status",
        message: expect.stringContaining("#1 couldn't be marked ready yet"),
      });
      yield* kit.sql`UPDATE initiative_run_pull_requests SET ready_at = ${"1970-01-01T00:00:00.000Z"}`;
      yield* next;
      expect(yield* run.run).toMatchObject({ runId: "second", state: "first-questions" });
    }),
  ),
);

it.effect("marking a held draft ready again ends the continued run again", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      const worker = yield* run.busy("Building");
      kit.host.summaryHidesAutoMerge = true;
      yield* kit.hosted(1);
      yield* kit.join(worker, 1);
      const { runId } = run.ref;
      const problems = Effect.map(kit.runs.decisions(runId), (rows) =>
        rows.filter(({ kind }) => kind === "problem"),
      );
      const ready = Effect.gen(function* () {
        kit.host.set(1, { isDraft: false });
        yield* server.watch.check(runId);
        yield* TICK;
      });
      yield* ready;
      expect(yield* run.ended).toMatchObject({ state: "ended", reason: "bypassed" });
      kit.host.set(1, { isDraft: true });
      yield* server.watch.check(runId);
      yield* run.start();
      yield* TICK;
      expect(yield* run.state).toBe("running");
      yield* ready;
      expect(yield* run.ended).toMatchObject({ state: "ended", reason: "bypassed" });
      expect(yield* problems).toHaveLength(2);

      yield* run.start();
      yield* server.crash;
      const restarted = yield* kit.serve;
      yield* restarted.watch.check(runId);
      yield* TICK;
      expect(yield* run.state).toBe("running");
      expect(yield* problems).toHaveLength(2);
    }),
  ),
);

it.effect("each thing that ends a run ends it once, and it can go on after that", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running({ endsAt: "1970-01-01T00:30:00.000Z" });
      // Something is going on all the time, so no run ends because nothing is left.
      const worker = yield* run.busy("Building");
      yield* TestClock.adjust("40 minutes");
      expect(yield* run.ended).toEqual({ state: "ended", reason: "end-time", detail: null });
      yield* run.start();
      yield* TICK;
      expect(yield* run.told()).toEqual([ON, ENDED, ON]);
      yield* kit.endTurn(run.initiativeId);

      yield* kit.runs.record({
        threadId: worker,
        source: "t3",
        kind: "problem",
        important: true,
        key: "merged:1",
        question: "#1 was merged",
      });
      yield* TICK;
      expect(yield* run.ended).toMatchObject({ reason: "bypassed", detail: "#1 was merged" });
      yield* TICK;
      yield* run.start();
      yield* TICK;
      expect(yield* run.state).toBe("running");

      const stopped = `${InitiativeQueueService.TWO_FAILURES}: "A" and "B".`;
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* kit.sql`
        INSERT INTO initiative_queues ${kit.sql.insert({
          coordinator_thread_id: run.initiativeId,
          stopped_at: at,
          stopped_reason: stopped,
          created_at: at,
          updated_at: at,
        })}
      `;
      yield* TestClock.adjust("70 seconds");
      expect(yield* run.ended).toMatchObject({ reason: "workers-failed", detail: stopped });
      yield* run.start();
      yield* TestClock.adjust("70 seconds");
      expect(yield* run.state).toBe("running");

      const before = yield* run.told();
      yield* server.report(run.initiativeId, { report: "goal-reached" });
      expect(yield* run.ended).toMatchObject({ reason: "goal-reached" });
      yield* TICK;
      expect(yield* run.told()).toEqual(before);
      expect(
        yield* refusal(server.report(run.initiativeId, { report: "goal-reached" })),
      ).toMatchObject({ reason: "wrong-status" });
      yield* run.start();
      yield* run.archive;
      yield* TICK;
      expect(yield* run.ended).toMatchObject({ reason: "archived" });
      expect(yield* refusal(run.start())).toMatchObject({ reason: "wrong-status" });
    }),
  ),
);

it.effect("a fundamental question ends the run and stops only the workers it names", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const first = yield* kit.serve;
      const run = yield* kit.create(first);
      yield* run.running();
      const named = yield* run.busy("Named");
      const other = yield* run.busy("Other");
      const problem = {
        report: "fundamental-problem",
        question: "Which customers?",
        context: "Shops and schools need different pages.",
        options: [],
        reason: "The work differs.",
        tasks: [taskId("Named")],
      } as const;
      expect(yield* refusal(first.report(named, problem))).toMatchObject({ reason: "invalid" });
      yield* first.report(run.initiativeId, problem);
      expect(yield* run.ended).toEqual({
        state: "ended",
        reason: "fundamental",
        detail: "Which customers?",
      });
      const stops = Effect.map(
        kit.sql<{ readonly threadId: string }>`
          SELECT aggregate_id AS "threadId" FROM orchestration_command_receipts
          WHERE command_id LIKE 'initiative-run-stop:%'
        `,
        (rows) => rows.map(({ threadId }) => threadId),
      );
      // T3 stopped before it stopped the worker.
      yield* first.crash;
      expect(yield* stops).toEqual([]);
      const second = yield* kit.serve;
      // The user goes on before T3 got to it.
      const { endedAt } = yield* run.run;
      yield* second.start({
        initiativeId: run.initiativeId,
        runId: run.ref.runId,
        continues: endedAt!,
        goal: "Clean up",
        endsAt: null,
        goalCheck: { enabled: false, modelSelection: null },
        approve: [],
        leave: [],
      });
      expect(yield* stops).toEqual([named]);
      yield* TestClock.adjust("2 minutes");
      expect(yield* stops).toEqual([named]);
      expect(other).not.toBe(named);
      expect(yield* kit.runs.decisions(run.ref.runId)).toMatchObject([
        {
          kind: "fundamental",
          question: "Which customers?",
          evidence: "What this is about: Shops and schools need different pages.",
          taskIds: ["Named"],
        },
      ]);
    }),
  ),
);

it.effect("a worker that the user starts after a fundamental question isn't stopped", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      yield* run.create("Named");
      yield* server.report(run.initiativeId, {
        report: "fundamental-problem",
        question: "Which customers?",
        context: "Shops and schools need different pages.",
        options: [],
        reason: "The work differs.",
        tasks: [taskId("Named")],
      });
      yield* TestClock.adjust("1 minute");
      const worker = yield* kit.startWorker("later", run.initiativeId);
      yield* run.update("Named", { worker }, "user");
      yield* TestClock.adjust("2 minutes");
      const stops = yield* kit.sql`
        SELECT 1 FROM orchestration_command_receipts WHERE command_id LIKE 'initiative-run-stop:%'
      `;
      expect(stops).toEqual([]);
    }),
  ),
);

it.effect(
  "what the goal no longer covers goes back to the user, and a report approves nothing",
  () =>
    withRunService((kit) =>
      Effect.gen(function* () {
        const server = yield* kit.serve;
        const run = yield* kit.create(server);
        yield* run.setWorkerLimit(0);
        yield* run.running();
        const outside = { insideGoal: false, goalReason: "" };
        yield* run.propose([proposal("Ours", inside), proposal("Theirs", outside)]);
        yield* TICK;
        const theirs = (yield* run.planned).tasks.find(({ id }) => id === "Theirs")!.plan!;
        yield* run.approve([{ id: taskId("Theirs"), fingerprint: theirs.fingerprint! }]);
        expect(yield* run.approvals).toEqual({ Ours: "approved", Theirs: "approved" });
        yield* run.propose([proposal("Ours", outside), proposal("Theirs", outside)]);
        expect(yield* run.approvals).toEqual({ Ours: "proposed", Theirs: "approved" });

        yield* run.propose([proposal("Last", inside)]);
        const versions = Effect.map(run.planned, ({ tasks }) =>
          tasks.flatMap(({ id, plan }) => (id === "Last" ? [plan!.fingerprint] : [])),
        );
        const before = yield* versions;
        yield* server.report(run.initiativeId, { report: "goal-reached" });
        // An approval that ended would have made it another version.
        expect(yield* versions).toEqual(before);
      }),
    ),
);

it.effect("a worker that saved no decision is asked for them once", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const first = yield* kit.serve;
      const run = yield* kit.create(first);
      yield* run.running();
      const [silent, saved, broken] = [
        yield* run.busy("Silent"),
        yield* run.busy("Saved"),
        yield* run.busy("Broken"),
      ];
      yield* kit.decide(saved);
      yield* TICK;
      expect(yield* run.told(silent)).toEqual([]);
      yield* kit.endTurn(silent);
      yield* kit.endTurn(saved);
      yield* kit.endTurn(broken, "failed");
      yield* TICK;
      expect(yield* run.told(silent)).toEqual([REMINDER]);
      yield* kit.endTurn(silent);
      yield* first.crash;
      yield* kit.serve;
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.told(silent)).toEqual([REMINDER]);
      expect(yield* run.told(saved)).toEqual([]);
      expect(yield* run.told(broken)).toEqual([]);
    }),
  ),
);

/** A run that ended with one held pull request, whose worker saved its decision. */
const endedRun = Effect.fn("endedRun")(function* (kit: ServiceKit, server: Server) {
  const run = yield* kit.create(server);
  yield* run.running();
  const worker = yield* run.busy("Built");
  yield* kit.hosted(1, { headSha: "1".repeat(40) });
  yield* kit.join(worker, 1);
  const { decision } = yield* kit.decide(worker, { important: true });
  yield* server.stop(run.ref);
  const review = Effect.map(run.run, ({ reviewState, reviewTries, reviewThreadId }) => ({
    state: reviewState,
    tries: reviewTries,
    threadId: reviewThreadId,
  }));
  return { ...run, worker, decision, review };
});

it.effect("an agent of its own checks the finished work, once for each version of it", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const first = yield* kit.serve;
      const run = yield* endedRun(kit, first);
      yield* TICK;
      expect(kit.reviews).toEqual([]);
      yield* kit.endTurn(run.worker);
      // Run the next pass before the queued reviewer fiber can start.
      yield* Effect.andThen(first.sweep, first.sweep).pipe(
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
      );
      yield* TestClock.adjust("1 minute");
      expect(kit.reviews).toHaveLength(1);
      expect(kit.reviews[0]!.brief).toContain("https://github.com/acme/web/pull/1");
      expect(kit.reviews[0]!.brief).toContain("Which library parses dates?");
      const { threadId } = yield* run.review;
      yield* kit.decide(threadId!, { question: "Why no tests?" });
      expect((yield* kit.runs.decisions(run.ref.runId)).at(-1)).toMatchObject({
        source: "reviewer",
      });
      yield* first.crash;
      yield* kit.serve;
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toMatchObject({ state: "running", tries: 1 });
      yield* kit.endTurn(threadId!);
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toMatchObject({ state: "done" });
      expect(kit.reviews).toHaveLength(1);

      const row = (yield* kit.row(run.ref.runId, 1))!;
      yield* kit.runs.updatePullRequest(row, { headSha: "2".repeat(40) });
      yield* TestClock.adjust("20 minutes");
      expect(kit.reviews).toHaveLength(2);
      expect(yield* run.review).toMatchObject({ state: "running", tries: 1 });
    }),
  ),
);

it.effect("an action awaiting permission is checked also when the run has no pull request", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.running();
      const worker = yield* run.busy("Built");
      yield* kit.decide(worker, {
        kind: "permission",
        question: "Install the skill",
        choice: "link.sh",
        undoable: true,
      });
      yield* server.stop(run.ref);
      yield* kit.endTurn(worker);
      yield* TestClock.adjust("2 minutes");
      expect(kit.reviews).toHaveLength(1);
      expect(kit.reviews[0]!.brief).toContain("Prepared: link.sh");
      expect((yield* run.run).reviewState).toBe("running");
    }),
  ),
);

it.effect("a check that corrects the only new action of the rework still goes on to its end", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { runId } = run.ref;
      const values = { round: 2, reviewState: "done" } as const;
      yield* kit.runs.move({ runId, from: ["ended"], to: "rework", values });
      yield* kit.runs.updateDecision(runId, run.decision.decisionId, {
        answer: "change",
        answerText: "Luxon",
        reworkState: "waiting",
      });
      const { decision } = yield* kit.decide(run.worker, {
        kind: "permission",
        question: "Sync the skill",
        choice: "sync.sh",
        undoable: true,
      });
      yield* kit.endTurn(run.worker);
      yield* TestClock.adjust("2 minutes");
      expect(kit.reviews).toHaveLength(1);
      const { threadId } = yield* run.review;
      yield* kit.runs.record({
        threadId: threadId!,
        source: "agent",
        id: decision.decisionId,
        kind: "decision",
        undoable: false,
        consequence: "Others get it.",
        confidence: "high",
      });
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.review).toMatchObject({ state: "running" });
      yield* kit.endTurn(threadId!);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.review).toMatchObject({ state: "done" });
      expect(kit.reviews).toHaveLength(1);
    }),
  ),
);

it.effect.each([false, true])(
  "a check whose thread was deleted is followed by another, corrected an action first: %s",
  (corrected) =>
    withRunService((kit) =>
      Effect.gen(function* () {
        const server = yield* kit.serve;
        const run = yield* endedRun(kit, server);
        const { decision } = yield* kit.decide(run.worker, {
          kind: "permission",
          question: "Sync the skill",
          choice: "sync.sh",
          undoable: true,
        });
        yield* kit.endTurn(run.worker);
        yield* TestClock.adjust("2 minutes");
        const first = (yield* run.review).threadId!;
        if (corrected) {
          yield* kit.runs.record({
            threadId: first,
            source: "agent",
            id: decision.decisionId,
            kind: "decision",
            undoable: false,
            consequence: "Others get it.",
            confidence: "high",
          });
        }
        yield* kit.orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-check"),
          threadId: first,
        });
        yield* TestClock.adjust("3 minutes");
        const next = yield* run.review;
        expect(next).toMatchObject({ state: "running", tries: 2 });
        expect(next.threadId).not.toBe(first);
        expect(kit.reviews).toHaveLength(2);
        yield* kit.endTurn(next.threadId!);
        yield* TestClock.adjust("2 minutes");
        expect(yield* run.review).toMatchObject({ state: "done" });
      }),
    ),
);

it.effect("the check is given up after three tries", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      kit.outside.reviewerFails = true;
      yield* kit.endTurn(run.worker);
      yield* TestClock.adjust("2 minutes");
      expect(kit.reviews).toHaveLength(2);
      kit.outside.reviewerFails = false;
      yield* TestClock.adjust("3 minutes");
      expect(kit.reviews).toHaveLength(3);
      yield* kit.endTurn((yield* run.review).threadId!, "failed");
      yield* TestClock.adjust("10 minutes");
      expect(yield* run.review).toMatchObject({ state: "failed", tries: 3 });
      expect(new Set(kit.reviews.map(({ commandId }) => commandId)).size).toBe(3);
    }),
  ),
);

/** The same after T3 has given its check up, with a way to ask for one more try. */
const failedCheck = Effect.fn("failedCheck")(function* (
  kit: ServiceKit,
  server: Effect.Success<ServiceKit["serve"]>,
) {
  const run = yield* endedRun(kit, server);
  yield* kit.endTurn(run.worker);
  const fail = Effect.gen(function* () {
    for (let tries = 1; tries <= 3; tries++) {
      yield* TestClock.adjust("2 minutes");
      yield* kit.endTurn((yield* run.review).threadId!, "failed");
    }
    yield* TestClock.adjust("5 minutes");
    return yield* run.review;
  });
  const { threadId } = yield* fail;
  const retryOn = (on: Pick<typeof server, "interview">, target: string = threadId!) =>
    on.interview.recover({ ...run.ref, action: "retry-check", target });
  return { ...run, fail, failed: threadId!, retryOn };
});

it.effect("a check tried once more starts one agent, also after a lost reply and a crash", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const first = yield* kit.serve;
      const run = yield* failedCheck(kit, first);
      expect(yield* run.review).toMatchObject({ state: "failed", tries: 3 });
      expect(kit.reviews).toHaveLength(3);
      const answers = yield* kit.runs.decisions(run.ref.runId);
      yield* run.retryOn(first);
      yield* first.crash;
      const second = yield* kit.serve;
      expect((yield* refusal(run.retryOn(second))).message).toContain("already under way");
      yield* TestClock.adjust("3 minutes");
      expect(kit.reviews).toHaveLength(4);
      expect(new Set(kit.reviews.map(({ commandId }) => commandId)).size).toBe(4);
      const { threadId } = yield* run.review;
      expect(threadId).toBe(initiativeWorkerThreadId(kit.reviews[3]!.commandId));
      expect((yield* refusal(run.retryOn(second))).message).toContain("already under way");
      yield* kit.endTurn(threadId!, "failed");
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toEqual({ state: "failed", tries: 4, threadId });
      for (const target of [run.failed, threadId!]) yield* refusal(run.retryOn(second, target));
      yield* TestClock.adjust("5 minutes");
      expect(kit.reviews).toHaveLength(4);
      expect(yield* kit.runs.decisions(run.ref.runId)).toEqual(answers);
      const found = (yield* second.interview.diagnose(run.initiativeId))!;
      expect(found.blockers).toEqual([]);

      // New commits are another version, which T3 checks itself before one more try of it.
      const row = (yield* kit.row(run.ref.runId, 1))!;
      kit.host.set(1, { headSha: "2".repeat(40) });
      yield* kit.runs.updatePullRequest(row, { headSha: "2".repeat(40) });
      const next = yield* run.fail;
      expect(next).toMatchObject({ state: "failed", tries: 3 });
      expect((yield* refusal(run.retryOn(second))).reason).toBe("changed");
      yield* run.retryOn(second, next.threadId!);
      yield* TestClock.adjust("2 minutes");
      yield* kit.endTurn((yield* run.review).threadId!);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.review).toMatchObject({ state: "done" });
      expect(kit.reviews).toHaveLength(8);
    }),
  ),
);

it.effect.each([
  "closed",
  "closed while it starts",
  "pushed while it starts",
  "paused",
  "allowed",
  "allowed while it starts",
] as const)(
  "a check tried once more never runs when the user acts before it has started: %s",
  (act) =>
    withRunService((kit) =>
      Effect.gen(function* () {
        const server = yield* kit.serve;
        const { interview } = server;
        const run = yield* endedRun(kit, server);
        const { decision } = yield* kit.decide(run.worker, {
          kind: "permission",
          question: "Install the skill",
          choice: "link.sh",
          undoable: true,
        });
        yield* kit.endTurn(run.worker);
        for (let tries = 1; tries <= 3; tries++) {
          yield* TestClock.adjust("2 minutes");
          yield* kit.endTurn((yield* run.review).threadId!, "failed");
        }
        yield* TestClock.adjust("5 minutes");
        const target = (yield* run.review).threadId!;
        const permission = Effect.map(kit.runs.decisions(run.ref.runId), (saved) =>
          saved.find(({ decisionId }) => decisionId === decision.decisionId)!,
        );
        const allow = Effect.gen(function* () {
          const { decisionId, round, choice, answeredAt, ...saved } = yield* permission;
          yield* interview.answer({
            ...run.ref,
            decisionId,
            answer: "keep",
            round,
            choice,
            answeredAt,
            version: decisionVersion({ ...saved, round, choice }),
          });
        }).pipe(Effect.orDie);
        const push = Effect.gen(function* () {
          // Only what the coordinator asked for. The new commits get a check of their own.
          kit.outside.beforeReviewerIsSaved = Effect.void;
          const row = (yield* kit.row(run.ref.runId, 1))!;
          kit.host.set(1, { headSha: "2".repeat(40) });
          yield* kit.runs.updatePullRequest(row, { headSha: "2".repeat(40) });
        }).pipe(Effect.orDie);
        if (act.endsWith("while it starts")) {
          kit.outside.beforeReviewerIsSaved = {
            "closed while it starts": Effect.orDie(interview.close(run.ref)),
            "pushed while it starts": push,
            "allowed while it starts": allow,
          }[act as "closed while it starts"];
        }
        yield* interview.recover({ ...run.ref, action: "retry-check", target });
        const asked = (yield* run.review).threadId!;
        if (act === "closed") yield* interview.close(run.ref);
        if (act === "paused") yield* run.pause;
        if (act === "allowed") yield* allow;
        yield* TestClock.adjust("5 minutes");
        expect(asked).not.toBe(target);
        const started = kit.sql`
          SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${asked}
        `;
        expect(yield* started).toEqual([]);
        if (act === "closed while it starts" || act === "pushed while it starts") {
          // It had got as far as saving its thread.
          expect(asked).toBe(initiativeWorkerThreadId(kit.reviews[3]!.commandId));
          return;
        }
        expect((yield* run.review).threadId).toBe(asked);
        if (act === "closed" || act === "paused") {
          expect(kit.reviews).toHaveLength(3);
          return;
        }
        // The answer stands, and the user can go on without the check.
        expect(yield* permission).toMatchObject({ kind: "left-for-you", answer: "keep" });
        expect(yield* run.review).toMatchObject({ state: "failed", tries: 4 });
        const found = (yield* interview.diagnose(run.initiativeId))!;
        expect(found.blockers).toEqual([]);
      }),
    ),
);

it.effect.each([
  "allowed",
  "allowed, then T3 restarts",
  "allowed while it starts",
  "closed and opened again",
  "closed and opened again while it starts",
] as const)("a try that is no longer wanted is dropped at once, for good: %s", (act) =>
  withRunService((kit) =>
    Effect.gen(function* () {
      let server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { decision } = yield* kit.decide(run.worker, {
        kind: "permission",
        question: "Install the skill",
        choice: "link.sh",
        undoable: true,
      });
      yield* kit.endTurn(run.worker);
      for (let tries = 1; tries <= 3; tries++) {
        yield* TestClock.adjust("2 minutes");
        yield* kit.endTurn((yield* run.review).threadId!, "failed");
      }
      yield* TestClock.adjust("5 minutes");
      const target = (yield* run.review).threadId!;
      const { interview } = server;
      const change = Effect.gen(function* () {
        if (act.startsWith("closed")) {
          yield* interview.close(run.ref);
          yield* interview.reopen(run.ref);
          return;
        }
        const saved = (yield* kit.runs.decisions(run.ref.runId)).find(
          ({ decisionId }) => decisionId === decision.decisionId,
        )!;
        yield* interview.answer({
          ...run.ref,
          decisionId: saved.decisionId,
          answer: "keep",
          round: saved.round,
          choice: saved.choice,
          answeredAt: saved.answeredAt,
          version: decisionVersion(saved),
        });
      }).pipe(Effect.orDie);
      const whileItStarts = act.endsWith("while it starts");
      const gate = yield* Deferred.make<void>();
      if (whileItStarts) {
        kit.outside.beforeReviewerIsSaved = Effect.andThen(change, Deferred.await(gate));
      }
      yield* interview.recover({ ...run.ref, action: "retry-check", target });
      if (!whileItStarts) yield* change;
      if (act === "allowed, then T3 restarts") {
        yield* server.crash;
        server = yield* kit.serve;
      }
      // Also while its start still fetches, which can take minutes.
      yield* TestClock.adjust("20 seconds");
      const dropped = { state: "failed", tries: 4 };
      expect(yield* run.review).toMatchObject(dropped);
      const found = (yield* server.interview.diagnose(run.initiativeId))!;
      expect(found).toMatchObject({ blockers: [], recoveries: [] });
      expect(found.check.note).toContain("never started");
      expect(kit.reviews).toHaveLength(whileItStarts ? 4 : 3);

      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("5 minutes");
      yield* server.crash;
      yield* kit.serve;
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toMatchObject(dropped);
      expect(kit.reviews).toHaveLength(whileItStarts ? 4 : 3);
      const started = kit.sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${(yield* run.review).threadId}
      `;
      expect(yield* started).toEqual([]);
    }),
  ),
);

it.effect.each([
  "not paused",
  "paused",
  "paused, then T3 restarts",
  "the check has started",
  "the check has started, then a pause",
] as const)("allowing an action drops a try that can't start any more, and no other: %s", (when) =>
  withRunService((kit) =>
    Effect.gen(function* () {
      let server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { decision } = yield* kit.decide(run.worker, {
        kind: "permission",
        question: "Install the skill",
        choice: "link.sh",
        undoable: true,
      });
      yield* kit.endTurn(run.worker);
      for (let tries = 1; tries <= 3; tries++) {
        yield* TestClock.adjust("2 minutes");
        yield* kit.endTurn((yield* run.review).threadId!, "failed");
      }
      yield* TestClock.adjust("5 minutes");
      const target = (yield* run.review).threadId!;
      yield* server.interview.recover({ ...run.ref, action: "retry-check", target });
      const hasStarted = when.startsWith("the check has started");
      if (hasStarted) yield* TestClock.adjust("2 minutes");
      const isPaused = when.includes("pause") && when !== "not paused";
      if (isPaused) yield* run.pause;
      const asked = yield* run.review;
      expect(asked).toMatchObject({ state: "running", tries: 4 });
      const permission = Effect.map(kit.runs.decisions(run.ref.runId), (saved) =>
        saved.find(({ decisionId }) => decisionId === decision.decisionId)!,
      );
      const saved = yield* permission;
      yield* server.interview.answer({
        ...run.ref,
        decisionId: saved.decisionId,
        answer: "keep",
        round: saved.round,
        choice: saved.choice,
        answeredAt: saved.answeredAt,
        version: decisionVersion(saved),
      });
      const expected = hasStarted ? asked : { ...asked, state: "failed" };
      // At once, as the user can go on to Finish right away.
      expect(yield* run.review).toEqual(expected);
      if (when === "paused, then T3 restarts") {
        yield* server.crash;
        server = yield* kit.serve;
      }
      if (when !== "not paused") yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toEqual(expected);
      expect(yield* permission).toMatchObject({ kind: "left-for-you", answer: "keep" });
      const halt = Effect.map(kit.store.membershipOf(run.initiativeId), (found) => found?.halt);
      expect(yield* halt).toBe(isPaused ? "paused" : null);
      expect(kit.reviews).toHaveLength(hasStarted ? 4 : 3);

      const page = yield* follow(server.interview.subscribe(run.initiativeId));
      const { fingerprint } = (yield* page.next)!;
      const finish = server.interview.finish({ ...run.ref, fingerprint });
      if (hasStarted) {
        expect((yield* refusal(finish)).message).toContain("still running");
        return;
      }
      yield* finish;
      expect(yield* halt).toBe(isPaused ? "paused" : null);
    }),
  ),
);

it.effect("a try that never started isn't started later when the user lets the run go on", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* failedCheck(kit, server);
      yield* run.retryOn(server);
      yield* run.running();
      expect(yield* run.review).toMatchObject({ state: "failed", tries: 4 });
      yield* server.stop(run.ref);
      yield* TestClock.adjust("5 minutes");
      expect(yield* run.review).toMatchObject({ state: "failed", tries: 4 });
      expect(kit.reviews).toHaveLength(3);
    }),
  ),
);

it.effect("dropping a try that is no longer wanted leaves the check of newer commits alone", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* failedCheck(kit, server);
      const gate = yield* Deferred.make<void>();
      kit.outside.beforeReviewerIsSaved = Deferred.await(gate);
      yield* run.retryOn(server);
      yield* TestClock.adjust("5 seconds");
      const asked = (yield* run.review).threadId;
      kit.outside.beforeReviewerIsSaved = Effect.void;
      const row = (yield* kit.row(run.ref.runId, 1))!;
      kit.host.set(1, { headSha: "2".repeat(40) });
      yield* kit.runs.updatePullRequest(row, { headSha: "2".repeat(40) });
      yield* TestClock.adjust("2 minutes");
      const newer = yield* run.review;
      expect(newer).toMatchObject({ state: "running", tries: 1 });
      expect(newer.threadId).not.toBe(asked);
      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.review).toEqual(newer);
      yield* kit.endTurn(newer.threadId!);
      yield* TestClock.adjust("2 minutes");
      expect(yield* run.review).toMatchObject({ state: "done", threadId: newer.threadId });
      expect(kit.reviews).toHaveLength(5);
    }),
  ),
);

it.effect("rework is never approved by T3, and is only reported once all of it is built", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { decisionId } = run.decision;
      yield* kit.endTurn(run.worker);
      yield* kit.runs.move({ runId: run.ref.runId, from: ["ended"], to: "rework" });
      yield* kit.runs.updateDecision(run.ref.runId, decisionId, {
        answer: "change",
        answerText: "Luxon",
        reworkState: "waiting",
      });
      const report = server.report(run.initiativeId, {
        report: "rework-reviewed",
        decision: decisionId,
      });
      const refused = Effect.map(refusal(report), ({ message }) => message);
      expect(yield* refused).toContain("No rework was proposed");

      // Writing to the old worker doesn't start it either, but the user and T3 still can.
      const write = (by: "agent" | "user") =>
        kit.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`write:${by}`),
          threadId: run.worker,
          messageId: MessageId.make(`write:${by}`),
          text: "Use Luxon now.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: by,
          creationSource: by === "agent" ? "mcp" : "web",
        });
      const isRefused = { _tag: "OrchestratorNeedsApprovalError", isRework: true };
      expect(yield* Effect.flip(write("agent"))).toMatchObject(isRefused);

      yield* run.start({ goal: "Clean up" });
      yield* run.propose([
        proposal("Use Luxon", { ...inside, reworks: decisionId }),
        proposal("Sneaky", inside),
      ]);
      yield* TICK;
      expect(yield* run.approvals).toMatchObject({
        "Use Luxon": "proposed",
        Sneaky: "proposed",
      });
      yield* server.stop(run.ref);
      expect(yield* refused).toContain("hasn't started");

      const reworker = yield* kit.startWorker("reworker", run.initiativeId);
      for (const change of [{ worker: reworker }, { resolution: "done" as const }]) {
        const byAgent = yield* Effect.flip(run.update("Use Luxon", change));
        expect(byAgent).toMatchObject({ reason: "wrong-status" });
      }
      yield* run.update("Use Luxon", { worker: reworker }, "user");
      expect(yield* refused).toContain("isn't finished");
      yield* kit.endTurn(reworker);
      expect(yield* refused).toContain("No rework task covers #1");
      yield* kit.sql`
        UPDATE initiative_task_plans
        SET rework_pr_json = '{"host":"github.com","repository":"acme/web","number":1}'
        WHERE task_id = 'Use Luxon'
      `;
      // The same request goes through now, since its refusal wasn't kept.
      yield* write("agent");
      yield* write("user");
      // Autonomous mode can be on again by now.
      yield* run.start();
      expect(yield* run.state).toBe("running");
      // What the rework opened itself needs no other rework.
      yield* kit.hosted(2);
      yield* kit.join(reworker, 2);
      // One on top of another counts only with what the host says of both now.
      const top = "4".repeat(40);
      yield* kit.hosted(4, { baseBranch: "feature-1", headSha: top });
      yield* kit.join(reworker, 4, { headSha: top });
      kit.host.set(1, { headSha: "5".repeat(40) });
      expect(yield* refused).toContain("couldn't check whether #4");
      kit.host.set(1, { headSha: "1".repeat(40) });
      const lower = (yield* kit.row(run.ref.runId, 1))!;
      yield* kit.runs.updatePullRequest(lower, { headSha: "1".repeat(40) });
      yield* report;
      yield* server.stop(run.ref);
      expect(yield* run.state).toBe("rework");
      expect(yield* kit.runs.decisions(run.ref.runId)).toMatchObject([
        { reworkState: "ready", answer: null },
      ]);
    }),
  ),
);

it.effect("a changed answer can be settled although its pull request came out before", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { decisionId } = run.decision;
      yield* kit.endTurn(run.worker);
      yield* kit.runs.move({ runId: run.ref.runId, from: ["ended"], to: "rework" });
      yield* kit.runs.updateDecision(run.ref.runId, decisionId, {
        answer: "change",
        answerText: "Luxon",
        reworkState: "waiting",
      });
      const [released] = yield* kit.runs.pullRequests(run.ref.runId);
      yield* kit.runs.updatePullRequest(released!, { state: "released" });
      yield* run.start({ goal: "Clean up" });
      yield* run.propose([proposal("Use Luxon", { ...inside, reworks: decisionId })]);
      yield* server.stop(run.ref);
      const reworker = yield* kit.startWorker("reworker", run.initiativeId);
      yield* run.update("Use Luxon", { worker: reworker }, "user");
      const write = (threadId: ThreadId) =>
        kit.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`write:${threadId}`),
          threadId,
          messageId: MessageId.make(`write:${threadId}`),
          text: "Use Luxon now.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      // The approved task opens a new one, which is no leave to change the one that is out.
      expect(yield* Effect.flip(write(run.worker))).toMatchObject({ isRework: true });
      yield* kit.hosted(2);
      yield* kit.join(reworker, 2);
      yield* kit.endTurn(reworker);
      yield* write(reworker);
      yield* kit.endTurn(reworker);
      yield* server.report(run.initiativeId, { report: "rework-reviewed", decision: decisionId });
      expect(yield* kit.runs.decisions(run.ref.runId)).toMatchObject([{ reworkState: "ready" }]);
    }),
  ),
);

it.effect("rework given to the worker of a pull request covers it only once it names it", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* endedRun(kit, server);
      const { decisionId } = run.decision;
      yield* kit.endTurn(run.worker);
      yield* kit.runs.move({ runId: run.ref.runId, from: ["ended"], to: "rework" });
      yield* kit.runs.updateDecision(run.ref.runId, decisionId, {
        answer: "change",
        answerText: "Luxon",
        reworkState: "waiting",
      });
      yield* run.propose([proposal("Use Luxon", { ...inside, reworks: decisionId })]);
      // Until the user approves that, no second model looks at other work, so nothing waits for it.
      yield* run.start({ goalCheck: { enabled: true, modelSelection: HAIKU } });
      yield* run.propose([proposal("Other", inside)]);
      yield* server.report(run.initiativeId, { report: "goal-reached" });
      expect(kit.asked).toEqual([]);
      yield* run.update("Use Luxon", { worker: run.worker }, "user");
      const write = kit.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("write"),
        threadId: run.worker,
        messageId: MessageId.make("write"),
        text: "Use Luxon now.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const report = server.report(run.initiativeId, {
        report: "rework-reviewed",
        decision: decisionId,
      });
      expect(yield* refusal(report)).toMatchObject({
        message: expect.stringContaining("No rework task covers #1"),
      });
      expect(yield* Effect.flip(write)).toMatchObject({ isRework: true });
      yield* kit.sql`
        UPDATE initiative_task_plans
        SET rework_pr_json = '{"host":"github.com","repository":"acme/web","number":1}'
        WHERE task_id = 'Use Luxon'
      `;
      yield* report;
      yield* write;
    }),
  ),
);

it.effect("the coordinator's tool says what is missing, and passes on what T3 answers", () =>
  withRunService((kit) =>
    Effect.gen(function* () {
      const server = yield* kit.serve;
      const run = yield* kit.create(server);
      yield* run.start();
      yield* TICK;
      const call = (threadId: ThreadId, input: object) =>
        McpToolServer.handleAs(
          InitiativeRunReportToolkit,
          InitiativeRunHandlers.layerReport,
          McpToolServer.threadCaller(threadId),
          "initiative_run_report",
          input,
        ).pipe(Effect.provideService(InitiativeRunService.InitiativeRunService, server));
      const invalid = { code: "invalid_request" };
      const problem = { report: "fundamental-problem", question: "Which customers?" };
      expect(yield* call(run.initiativeId, { report: "rework-reviewed" })).toMatchObject(invalid);
      expect(yield* call(run.initiativeId, problem)).toMatchObject(invalid);
      const asked = { ...problem, reason: "The work differs.", tasks: [] };
      for (const [input, message] of [
        [asked, /question, context, reason and tasks/],
        [
          { ...asked, context: "Two markets.", options: [judged("Shops")] },
          /2-4 options.*exactly one/,
        ],
      ] as const) {
        expect(yield* call(run.initiativeId, input)).toMatchObject({
          ...invalid,
          message: expect.stringMatching(message),
        });
      }
      expect(yield* call(run.initiativeId, { report: "no-questions" })).toEqual({
        note: expect.stringContaining("goes on without the user"),
      });
      expect(yield* run.state).toBe("running");
      const worker = yield* run.busy("Built");
      expect(yield* call(worker, { report: "goal-reached" })).toMatchObject(invalid);
      expect(yield* call(run.initiativeId, { report: "goal-reached" })).toEqual({
        note: expect.stringContaining("has ended"),
      });
      expect(yield* run.ended).toMatchObject({ reason: "goal-reached" });
    }),
  ),
);
