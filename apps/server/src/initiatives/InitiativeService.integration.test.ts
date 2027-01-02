import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError, TextGenerationError } from "@t3tools/contracts/git";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { InitiativeError, type InitiativeChangeStatusInput } from "@t3tools/contracts/initiative";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import {
  InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskListResult,
} from "@t3tools/contracts/initiativeTask";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeUtil from "node:util";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { initiativeWorkerPlacement } from "../../../../packages/client-runtime/src/initiativeOverview.ts";
import { initiativeTaskStage } from "../../../../packages/client-runtime/src/initiativeTaskStage.ts";
import { makeFakeHost } from "../../testkit/HeldPullRequestHarness.ts";
import { decisionRow } from "../../testkit/InitiativeRunRows.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as InitiativeHandlers from "../mcp/toolkits/initiative/handlers.ts";
import { InitiativeToolkit } from "../mcp/toolkits/initiative/tools.ts";
import * as InitiativeWorkerHandlers from "../mcp/toolkits/initiativeWorkers/handlers.ts";
import { InitiativeWorkerToolkit } from "../mcp/toolkits/initiativeWorkers/tools.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { InitiativeWorkerStartDispatch } from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  plainTextQuestionClearId,
  plainTextQuestionIds,
} from "../orchestration-v2/plainTextQuestion.ts";
import * as PlainTextQuestionReactor from "../orchestration-v2/PlainTextQuestionReactor.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { SaveWithCommand } from "../orchestration-v2/SaveWithCommand.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { InitiativePlanApproval } from "./InitiativePlanApproval.ts";
import * as InitiativePlanService from "./InitiativePlanService.ts";
import * as InitiativeQueueService from "./InitiativeQueueService.ts";
import * as InitiativeInterviewService from "./InitiativeInterviewService.ts";
import * as InitiativeRunFeed from "./InitiativeRunFeed.ts";
import * as InitiativeRunService from "./InitiativeRunService.ts";
import { InitiativeRuns } from "./InitiativeRuns.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as InitiativeSentBackNotifier from "./InitiativeSentBackNotifier.ts";
import * as InitiativeService from "./InitiativeService.ts";
import * as InitiativeStackBase from "./InitiativeStackBase.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { reviewCovers } from "./runInterview.ts";
import * as RunMessages from "./runMessages.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";
import * as RunQuestionReactor from "./RunQuestionReactor.ts";
import * as RunReworkGate from "./RunReworkGate.ts";
import * as WorkerSetupRetry from "./WorkerSetupRetry.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const cursor = ProviderDriverKind.make("cursor");
const drivers = [codex, claude, cursor];
const modelOf = (driver: ProviderDriverKind) => ({
  instanceId: ProviderInstanceId.make(driver),
  model: `${driver}-test`,
});
const serverProvider = (driver: ProviderDriverKind): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver,
  ...(driver === codex ? { displayName: "Codex (work)" } : {}),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [{ slug: `${driver}-test`, name: `${driver}-test`, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
/** Codex with an option that would give a worker full access. */
const codexWithModes: ServerProvider = {
  ...serverProvider(codex),
  models: [
    {
      ...serverProvider(codex).models[0]!,
      capabilities: {
        optionDescriptors: [
          { id: "skip-approvals", label: "Skip approvals", type: "boolean", role: "mode" },
        ],
      },
    },
  ],
};
const projectId = ProjectId.make("project:todo-cli");

type StartedTurn = McpToolkitSupport.ScriptedStartedTurn;

const endTurn = Effect.fn("endTurn")(function* (
  { turn, events }: StartedTurn,
  status: "completed" | "interrupted",
  answer?: string,
) {
  const now = yield* DateTime.now;
  const driver = turn.providerThread.driver;
  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  const scope = { threadId: turn.threadId, runId: turn.runId, nodeId: turn.rootNodeId };
  const messageId = MessageId.make(`answer:${turn.attemptId}`);
  const answerEvents = [
    {
      type: "message.updated",
      driver,
      message: {
        id: messageId,
        ...scope,
        role: "assistant",
        text: answer ?? "",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: TurnItemId.make(`item:${messageId}`),
        ...scope,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turn.runOrdinal * 100 + 1,
        type: "assistant_message",
        status: "completed",
        title: null,
        messageId,
        text: answer ?? "",
        streaming: false,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    },
  ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
  yield* Queue.offerAll(events, [
    ...(answer === undefined ? [] : answerEvents),
    {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThread.id,
      providerTurnId,
      runOrdinal: turn.runOrdinal,
      status,
      failure: null,
      threadDisposition: "reusable",
    },
  ]);
});

/** Reports a command the agent leaves running to be woken by, or another task it waits for. */
const reportAwaitedCommand = (
  { turn, events }: StartedTurn,
  task: {
    readonly taskId: string;
    readonly kind: "command" | "monitor";
    readonly needsUserAction?: true;
  } = {
    taskId: "slow-tests",
    kind: "command",
  },
) =>
  Queue.offer(events, {
    type: "provider_thread.updated",
    driver: turn.providerThread.driver,
    providerThread: {
      ...turn.providerThread,
      pendingBackgroundTasks: [{ ...task, awaited: true }],
    },
  });

/** Ends a turn the way a provider does when the account runs out of usage for a minute. */
const hitUsageLimit = Effect.fn("hitUsageLimit")(function* (
  { turn, events }: StartedTurn,
  failure: "usage_limit" | "provider_error" = "usage_limit",
  ending: { readonly promptDropped?: true } = {},
) {
  const now = yield* DateTime.now;
  yield* Queue.offer(events, {
    type: "turn.terminal",
    driver: turn.providerThread.driver,
    providerThreadId: turn.providerThread.id,
    providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
    runOrdinal: turn.runOrdinal,
    failureItemOrdinal: 1,
    status: "failed",
    failure: {
      class: failure,
      message: "Usage limit reached.",
      code: null,
      retryable: null,
      ...(failure === "usage_limit"
        ? { resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })) }
        : {}),
    },
    threadDisposition: "reusable",
    ...ending,
  });
});

/** A scheduler that hands back the sweep it is given, to run when the test says so. */
const heldSweep = Effect.gen(function* () {
  const registered = yield* Queue.unbounded<Effect.Effect<void>>();
  const scheduler = Layer.succeed(Scheduler.Scheduler, {
    register: <E, R>(_name: string, sweep: Effect.Effect<void, E, R>) =>
      Effect.flatMap(Effect.context<R>(), (context) =>
        Queue.offer(registered, sweep.pipe(Effect.provideContext(context), Effect.orDie)),
      ),
  });
  return { scheduler, sweep: Queue.take(registered) };
});
/** Starts the usage-limit recovery worker and returns its sweep. */
const startUsageLimitRecovery = Effect.gen(function* () {
  const { scheduler, sweep } = yield* heldSweep;
  yield* Layer.build(UsageLimitRecoveryWorker.layer.pipe(Layer.provide(scheduler)));
  return yield* sweep;
});

type InterceptedRead =
  | "getCheckpointCaptureContext"
  | "canStartQueuedRun"
  | "getRunProviderRecords"
  | "getThreadAttachmentIds"
  | "getThreadSubagents"
  | "listLiveNestedThreads";

/** What runs before each read of a thread's records that the effect it is provided to makes. */
const BeforeOwnRead = Context.Reference<
  (threadId: ThreadId) => Effect.Effect<void, ProjectionStore.ProjectionStoreReadError>
>("InitiativeServiceTest/BeforeOwnRead", { defaultValue: () => () => Effect.void });

/** One T3 Code data folder and repository. Each `server` build is a server started on them. */
const makeInstall = Effect.fn("makeInstall")(function* (
  options: {
    readonly git?: false;
    /** Whether the user can approve plans here, and T3 Code starts what is approved. */
    readonly planApproval?: true;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* fs.realPath(
    options.git === false
      ? yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-folder-" })
      : yield* checkpointWorkspace("initiative"),
  );
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-state-" }),
  );
  const turns: Array<StartedTurn> = [];
  /** What the server knows about each provider. Change it in place. */
  const providers = drivers.map(serverProvider);
  /** Threads whose provider answers a stop only once the deferred is done. */
  const heldStops = new Map<ThreadId, Deferred.Deferred<void>>();
  /** Threads whose provider confirms a stop and then never reports that the turn ended. */
  const silentStops = new Set<ThreadId>();
  /** Threads whose agent never reads a message sent during its turn, though its provider took it. */
  const unreadSteers = new Set<ThreadId>();
  /** Threads whose provider takes no message during a turn, as when that turn is just ending. */
  const declinedSteers = new Set<ThreadId>();
  /** Threads whose provider doesn't answer a message for its turn. The deferred says it got one. */
  const unansweredSteers = new Map<ThreadId, Deferred.Deferred<void>>();
  /** When such a provider declines the message after all. Without this it never answers. */
  const lateDeclines = new Map<ThreadId, Deferred.Deferred<void>>();
  /** Threads whose provider can't open a session, as when its sign-in ran out. */
  const closedSessions = new Set<ThreadId>();
  /** What runs before one of these reads, to hold or fail the command that makes it. */
  const beforeRead = new Map<
    string,
    Effect.Effect<unknown, ProjectionStore.ProjectionStoreReadError>
  >();
  const intercept = (read: InterceptedRead, threadId: ThreadId) =>
    Effect.suspend(() => beforeRead.get(`${read}:${threadId}`) ?? Effect.void);
  const adapters = drivers.map((driver) => {
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: ProviderInstanceId.make(driver),
      driver,
      model: `${driver}-test`,
      cwd: checkout,
      capabilities: driver === codex ? CodexProviderCapabilities : ClaudeProviderCapabilities,
      turns,
      onInterrupt: Effect.fnUntraced(function* ({ providerTurnId }) {
        const stopped = turns.find(
          ({ turn }) => `provider-turn:${turn.attemptId}` === providerTurnId,
        )!;
        const held = heldStops.get(stopped.turn.threadId);
        if (held !== undefined) yield* Deferred.await(held);
        if (!silentStops.has(stopped.turn.threadId)) yield* endTurn(stopped, "interrupted");
      }),
    });
    return {
      ...adapter,
      openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
        Effect.map(
          closedSessions.has(input.threadId)
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  requiresSignIn: true,
                }),
              )
            : adapter.openSession(input),
          (session) => ({
            ...session,
            // Like a provider that takes a message for its running turn and hasn't read it yet.
            steerTurn: (input: Parameters<typeof session.steerTurn>[0]) => {
              const { turn, events } = turns.find(({ turn }) => turn.runId === input.runId)!;
              const declined = new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: input.providerThread.id,
                providerTurnId: input.providerTurnId,
              });
              if (declinedSteers.has(turn.threadId)) return declined;
              const unanswered = unansweredSteers.get(turn.threadId);
              if (unanswered !== undefined) {
                const declines = lateDeclines.get(turn.threadId);
                return Deferred.succeed(unanswered, undefined).pipe(
                  Effect.andThen(declines === undefined ? Effect.never : Deferred.await(declines)),
                  Effect.andThen(declined),
                );
              }
              if (!unreadSteers.has(turn.threadId)) return session.steerTurn(input);
              return Queue.offer(events, {
                type: "steer.updated",
                driver,
                threadId: turn.threadId,
                runId: input.runId,
                messageId: input.message.messageId,
                status: "pending",
              });
            },
          }),
        ),
    };
  });
  const databaseLayer = SqlitePersistence.layerFromPath(path.join(baseDir, "state.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );
  // Migrate the file first, as an existing install's database already is.
  yield* Effect.provide(Effect.void, databaseLayer);
  const serverConfig = ServerConfig.layerTest(checkout, baseDir).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );
  /** The deleted threads whose saved initiative data the server has finished removing. */
  const cleanedUp = yield* Queue.unbounded<ThreadId>();
  const resourceCleanup = Layer.effect(
    ResourceCleanupService.ResourceCleanupService,
    Effect.gen(function* () {
      const store = yield* InitiativeStore.InitiativeStore;
      return {
        ...(yield* ResourceCleanupService.ResourceCleanupService),
        cleanupInitiative: (threadId) =>
          store.deleteForThread(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new ResourceCleanupService.ResourceCleanupError({
                  operation: "initiative",
                  threadId,
                  cause,
                }),
            ),
            Effect.ensuring(Queue.offer(cleanedUp, threadId)),
          ),
      };
    }),
  ).pipe(
    Layer.provide(InitiativeStore.layer),
    Layer.provide(
      Layer.mergeAll(databaseLayer, serverConfig, NodeServices.layer, NodeCrypto.layer),
    ),
  );
  /**
   * `stalled` takes commands but does none of their work, like a server about to die. `activated`
   * holds back what a server starts by itself once it is up.
   */
  const server = (start: {
    readonly restarted: boolean;
    readonly stalled?: true;
    readonly managedPolicy?: ManagedPolicyDocument;
    readonly activated?: Effect.Effect<void>;
    readonly planApproval?: true;
  }) =>
    Layer.mergeAll(
      InitiativeSentBackNotifier.layer,
      InitiativePlanService.layer,
      InitiativeStackBase.layer,
      RunMessages.layer,
      WorkerSetupRetry.layer.pipe(Layer.provide(RunReworkGate.layer)),
    ).pipe(
      Layer.provideMerge(InitiativeRunStore.layer),
      Layer.provideMerge(InitiativeTaskService.layer),
      Layer.provideMerge(Layer.merge(InitiativeService.layer, InitiativeWorkerStart.layer)),
      Layer.provideMerge(OrchestratorMcpService.layer),
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "initiative",
          databaseLayer,
          serverConfig,
          runtimePolicyOverlay: RuntimePolicy.layerWithInitiatives.pipe(
            Layer.provide(InitiativeStore.layer),
          ),
          ...(start.restarted
            ? { recoverOnStartup: true }
            : { runEffectWorker: start.stalled !== true }),
          ...(start.managedPolicy === undefined ? {} : { managedPolicy: start.managedPolicy }),
          wrapProjectionStore: (store) => ({
            ...store,
            canStartQueuedRun: (threadId) =>
              Effect.andThen(
                intercept("canStartQueuedRun", threadId),
                store.canStartQueuedRun(threadId),
              ),
            getRunProviderRecords: (threadId, ...rest) =>
              Effect.andThen(
                intercept("getRunProviderRecords", threadId),
                store.getRunProviderRecords(threadId, ...rest),
              ),
            getCheckpointCaptureContext: (threadId, ...rest) =>
              Effect.andThen(
                intercept("getCheckpointCaptureContext", threadId),
                store.getCheckpointCaptureContext(threadId, ...rest),
              ),
            getThreadAttachmentIds: (threadId) =>
              Effect.andThen(
                intercept("getThreadAttachmentIds", threadId),
                store.getThreadAttachmentIds(threadId),
              ),
            getThreadRecords: (threadId, fields, filter) =>
              BeforeOwnRead.pipe(
                Effect.flatMap((before) => before(threadId)),
                Effect.andThen(
                  fields.length === 1 && fields[0] === "subagents"
                    ? intercept("getThreadSubagents", threadId)
                    : Effect.void,
                ),
                Effect.andThen(store.getThreadRecords(threadId, fields, filter)),
              ),
            listLiveNestedThreads: (threadId) =>
              Effect.andThen(
                intercept("listLiveNestedThreads", threadId),
                store.listLiveNestedThreads(threadId),
              ),
          }),
          deliverContinuations: true,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(adapters),
          providerRegistry: ProviderRegistryMock.layer(providers),
          settings: {
            providerInstances: Object.fromEntries(
              drivers.map((driver) => [driver, { driver, enabled: true }]),
            ),
            ...options.settings,
          },
        }),
      ),
      Layer.provide(resourceCleanup),
      Layer.provide(Layer.succeed(ServerActivation, start.activated)),
      Layer.provide(
        Layer.succeed(InitiativePlanApproval, start.planApproval ?? options.planApproval ?? false),
      ),
      Layer.fresh,
    );
  const memoryFile = (id: ThreadId) =>
    path.join(baseDir, "userdata", "initiatives", encodeURIComponent(id), "MEMORY.md");
  /** Stops the command that makes this read partway, keeping the locks it took. */
  const holdAt = Effect.fn("holdAt")(function* (read: InterceptedRead, threadId: ThreadId) {
    const reached = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    beforeRead.set(
      `${read}:${threadId}`,
      Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released))),
    );
    return {
      reached: Deferred.await(reached),
      release: Deferred.succeed(released, undefined),
    };
  });
  const holdStopOf = Effect.fn("holdStopOf")(function* (
    threadId: ThreadId,
    options: { readonly silent?: true } = {},
  ) {
    const released = yield* Deferred.make<void>();
    heldStops.set(threadId, released);
    if (options.silent === true) silentStops.add(threadId);
    return { release: Deferred.succeed(released, undefined) };
  });
  return {
    checkout,
    stateDir: path.join(baseDir, "userdata"),
    turns,
    providers,
    server,
    memoryFile,
    cleanedUp,
    beforeRead,
    holdAt,
    holdStopOf,
    silentStops,
    unreadSteers,
    declinedSteers,
    unansweredSteers,
    lateDeclines,
    closedSessions,
    databaseLayer,
  };
});

const scopeOf = (started: StartedTurn): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: `session:${started.turn.threadId}`,
  thread: {
    threadId: started.turn.threadId,
    providerSessionId: `session:${started.turn.threadId}`,
    providerInstanceId: started.turn.modelSelection.instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

/**
 * The turn starts a command that keeps going after the turn ends: a dev server, or with `awaited`
 * one the agent waits for.
 */
const leaveCommandRunning = Effect.fn("leaveCommandRunning")(function* (
  { turn, events }: StartedTurn,
  input: string,
  awaited = false,
) {
  const now = yield* DateTime.now;
  const driver = turn.providerThread.driver;
  const nativeId = `command:${turn.attemptId}`;
  yield* Queue.offer(events, {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: TurnItemId.make(nativeId),
      threadId: turn.threadId,
      runId: turn.runId,
      nodeId: turn.rootNodeId,
      providerThreadId: turn.providerThread.id,
      providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
      nativeItemRef: { driver, nativeId, strength: "strong" },
      parentItemId: null,
      ordinal: turn.runOrdinal * 100 + 2,
      type: "command_execution",
      status: "running",
      title: null,
      input,
      output: "",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    },
  });
  yield* Queue.offer(events, {
    type: "provider_thread.updated",
    driver,
    providerThread: {
      ...turn.providerThread,
      status: "active",
      pendingBackgroundTasks: [
        { kind: "command", taskId: nativeId, command: input, ...(awaited ? { awaited } : {}) },
      ],
      updatedAt: now,
    },
    pendingBackgroundWork: true,
  });
});

/** What a person and the agents do against one running server. */
const useServer = Effect.fn("useServer")(function* (turns: ReadonlyArray<StartedTurn>) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const agents = yield* OrchestratorMcpService.OrchestratorMcpService;
  const projects = yield* ProjectService.ProjectService;
  const initiatives = yield* InitiativeService.InitiativeService;
  const workerStart = yield* InitiativeWorkerStart.InitiativeWorkerStart;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const threadLocks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const recorded = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    eventSink.stream({ afterSequence: 0 }).pipe(
      Stream.filter((stored) => predicate(stored.event)),
      Stream.take(1),
      Stream.runDrain,
    );
  const runEnds = ({ turn }: StartedTurn, status: OrchestrationV2Run["status"]) =>
    recorded(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        event.payload.status === status,
    );
  const turnOf = (threadId: ThreadId, ordinal: number) =>
    recorded(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.threadId === threadId &&
        event.payload.ordinal === ordinal &&
        event.payload.status === "running",
    ).pipe(
      Effect.map(() =>
        turns.find(
          ({ turn }) => turn.threadId === threadId && turn.providerTurnOrdinal === ordinal,
        )!,
      ),
    );
  type Sender = "user" | "agent" | "schedule";
  const send = (
    threadId: ThreadId,
    text: string,
    sender: Sender = "user",
    dispatchMode: "start_immediately" | "queue_after_active" = "start_immediately",
    commandId = `send:${threadId}:${text}`,
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(commandId),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: dispatchMode },
      createdBy: sender === "agent" ? "agent" : "user",
      creationSource: sender === "agent" ? "mcp" : "web",
      ...(sender === "schedule" ? { scheduledTaskId: ScheduledTaskId.make("daily") } : {}),
    });
  /** Sends a message that waits for the running turn, and returns the run that waits. */
  const queue = Effect.fn("queue")(function* ({ turn }: StartedTurn, text: string) {
    const { threadId } = turn;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`queue:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`queued:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    return runs.findLast((run) => run.status === "queued")!.id;
  });
  /** T3 Code's own compaction before a message the user returns with. */
  const compact = Effect.fn("compact")(function* (threadId: ThreadId) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`compact:${threadId}`),
      threadId,
      messageId: MessageId.make(`compact:${threadId}`),
      text: "/compact",
      idleCompaction: "onReturn",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    return yield* turnOf(threadId, 2);
  });
  let stops = 0;
  /** Stops the thread itself, whether or not anything is running in it. */
  const stop = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop:${threadId}:${++stops}`),
      threadId,
    });
  /** Removes the message queued last, as a person can. */
  const cancelQueued = Effect.fn("cancelQueued")(function* (threadId: ThreadId) {
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const runId = runs.findLast((run) => run.status === "queued")!.id;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`cancel:${runId}`),
      threadId,
      runId,
    });
  });
  const queueAndCancel = Effect.fn("queueAndCancel")(function* (started: StartedTurn) {
    yield* queue(started, "Also update the docs");
    yield* cancelQueued(started.turn.threadId);
  });
  /** A delegation the server takes as is, unlike `delegate`, which first makes a worktree. */
  const requestWorker = (
    { turn }: StartedTurn,
    task: string,
    workspaceStrategy?: OrchestrationV2ThreadLaunchWorkspaceStrategy,
    commandId = `delegate:${turn.threadId}:${task}`,
    role?: "review",
  ) =>
    orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(commandId),
      parentThreadId: turn.threadId,
      parentRunId: turn.runId,
      parentNodeId: turn.rootNodeId,
      task,
      modelSelection: modelOf(claude),
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
      ...(role === undefined ? {} : { role }),
      createdBy: "agent",
      creationSource: "mcp",
    });
  /** What each stop recorded as ended after this turn, sorted. */
  const stopsAfter = ({ threadId, runId }: Pick<StartedTurn["turn"], "threadId" | "runId">) =>
    Effect.map(orchestrator.getThreadProjection(threadId), ({ turnItems }) =>
      turnItems
        .flatMap((item) =>
          item.type === "run_interrupt_request" && item.afterTurn?.runId === runId
            ? [item.afterTurn.ended]
            : [],
        )
        .toSorted(),
    );
  /** The thread's runs that nobody has stopped yet. */
  const runningIn = (threadId: ThreadId) =>
    Effect.map(orchestrator.getThreadProjection(threadId), ({ runs, turnItems }) =>
      runs.filter(
        ({ id, status }) =>
          (status === "preparing" || status === "starting" || status === "running") &&
          !turnItems.some((item) => item.type === "run_interrupt_request" && item.runId === id),
      ),
    );
  /**
   * Runs `change` while a command is held partway. Lets that command go on once `change` is done,
   * or waits for a lock the command has. Returns how `change` and then the command ended.
   */
  const overtake = Effect.fn("overtake")(function* <A, E, B, E2>(
    held: { readonly reached: Effect.Effect<void>; readonly release: Effect.Effect<unknown> },
    command: Effect.Effect<A, E>,
    change: Effect.Effect<B, E2>,
  ) {
    const commanding = yield* Effect.forkScoped(command);
    yield* held.reached;
    const locked = new Set(yield* threadLocks.activeKeys);
    const waiting = yield* Deferred.make<void>();
    const { withLock } = threadLocks;
    using _locks = vi
      .spyOn(threadLocks, "withLock")
      .mockImplementation(<X, E3, R>(key: ThreadId, effect: Effect.Effect<X, E3, R>) =>
        locked.has(key)
          ? Effect.andThen(Deferred.succeed(waiting, undefined), withLock(key, effect))
          : withLock(key, effect),
      );
    const changing = yield* Effect.forkScoped(change);
    yield* Effect.raceFirst(Deferred.await(waiting), Fiber.await(changing));
    yield* held.release;
    return [yield* Fiber.join(changing), yield* Fiber.await(commanding)] as const;
  });
  const isDeleted = (threadId: ThreadId) =>
    Effect.map(
      orchestrator.getThreadShell(threadId),
      (shell) => shell === null || shell.deletedAt !== null,
    );
  const finish = (started: StartedTurn, answer?: string) =>
    endTurn(started, "completed", answer).pipe(Effect.andThen(runEnds(started, "completed")));
  const list = initiatives.subscribeList().pipe(
    Stream.runHead,
    Effect.map((head) =>
      [...Option.getOrThrow(head).initiatives].sort((a, b) => a.name.localeCompare(b.name)),
    ),
  );
  const details = (id: ThreadId) =>
    initiatives.subscribeDetails(id).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
  const create = (
    name: string,
    input: {
      readonly goal?: string;
      readonly driver?: ProviderDriverKind;
      readonly projectId?: ProjectId;
    } = {},
  ) =>
    initiatives.create({
      id: ThreadId.make(`thread:${name}`),
      commandId: CommandId.make(`create:${name}`),
      projectId: input.projectId ?? projectId,
      name,
      goal: input.goal ?? "",
      modelSelection: modelOf(input.driver ?? claude),
    });
  /** Starts a worker without saying where it should work, and returns its first turn. */
  const delegate = Effect.fn("delegate")(function* (
    from: StartedTurn,
    task: string,
    driver?: ProviderDriverKind,
  ) {
    const { childThreadId } = yield* agents.delegateTask(scopeOf(from), {
      task,
      mode: "async",
      ...(driver === undefined
        ? {}
        : { target: { providerInstanceId: ProviderInstanceId.make(driver) } }),
    });
    return yield* turnOf(childThreadId!, 1);
  });
  /** The turn asks the user something, or gets the answer. It goes on meanwhile if not `blocking`. */
  const updateRequest = Effect.fn("updateRequest")(function* (
    { turn, events }: StartedTurn,
    kind: "user_input" | "command",
    status: "pending" | "resolved",
    blocking = true,
  ) {
    const now = yield* DateTime.now;
    const id = RuntimeRequestId.make(`request:${turn.attemptId}`);
    const providerSessionId = turn.providerThread.providerSessionId!;
    yield* Queue.offer(events, {
      type: "runtime_request.updated",
      driver: turn.providerThread.driver,
      threadId: turn.threadId,
      runtimeRequest: {
        id,
        nodeId: turn.rootNodeId,
        providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
        nativeRequestRef: null,
        kind,
        status,
        responseCapability: blocking ? { type: "live", providerSessionId } : { type: "message" },
        createdAt: now,
        resolvedAt: status === "resolved" ? now : null,
      },
    });
    yield* recorded(
      ({ type, payload }) =>
        type === "runtime-request.updated" && payload.id === id && payload.status === status,
    );
  });
  /** Starts a worker as T3 Code does by itself, without a coordinator's turn asking for it. */
  const startWorker = (
    coordinatorThreadId: ThreadId,
    title: string,
    input: Partial<Parameters<typeof workerStart.start>[0]> = {},
  ) =>
    workerStart.start({
      coordinatorThreadId,
      commandId: CommandId.make(`start:${title}`),
      title,
      brief: title,
      ...input,
    });
  /** Runs the coordinator's first turn and leaves it idle. */
  const createIdle = Effect.fn("createIdle")(function* (
    name: string,
    input?: Parameters<typeof create>[1],
  ) {
    const { id } = yield* create(name, input);
    yield* send(id, "Go");
    const coordinator = yield* turnOf(id, 1);
    yield* finish(coordinator);
    yield* effects.drain();
    return coordinator;
  });
  /** Archives while something keeps the workers from ending, until the archive gives up. */
  const archiveUntilRefused = Effect.fn("archiveUntilRefused")(function* (
    install: Effect.Success<ReturnType<typeof makeInstall>>,
    id: ThreadId,
    stopped: ReadonlyArray<StartedTurn>,
  ) {
    const waiting = yield* Deferred.make<void>();
    const { stopDelegatedTasks } = threads;
    using _stops = vi
      .spyOn(threads, "stopDelegatedTasks")
      .mockImplementationOnce((input) =>
        stopDelegatedTasks(input).pipe(
          Effect.tap(() =>
            Effect.sync(() =>
              install.beforeRead.set(
                `getThreadSubagents:${id}`,
                Deferred.succeed(waiting, undefined),
              ),
            ),
          ),
        ),
      );
    const archiving = yield* Effect.forkScoped(
      initiatives.changeStatus({ id, action: "archive" }).pipe(Effect.flip),
    );
    yield* Deferred.await(waiting);
    yield* Effect.forEach(stopped, (started) => runEnds(started, "interrupted"));
    yield* TestClock.adjust("30 seconds");
    const refused = yield* Fiber.join(archiving);
    install.beforeRead.clear();
    return refused;
  });
  /** How each of the coordinator's tasks stands, in the order they were started. */
  const tasks = (id: ThreadId) =>
    Effect.map(orchestrator.getThreadProjection(id), ({ subagents }) =>
      subagents.map(({ childThreadId, status, completionDelivery }) => ({
        childThreadId,
        status,
        delivery: completionDelivery?.state,
      })),
    );
  /** The worker's result is saved, and it is settled whether the coordinator will hear it. */
  const resultSaved = (workerThreadId: ThreadId, answer: string) =>
    recorded(
      ({ type, payload }) =>
        type === "subagent.updated" &&
        payload.childThreadId === workerThreadId &&
        payload.result === answer &&
        payload.completionDelivery !== undefined,
    );
  /** T3 Code has recorded that the parent got the result, which it does after the turn that told it. */
  const resultDelivered = (workerThreadId: ThreadId, answer?: string) =>
    recorded(
      ({ type, payload }) =>
        type === "subagent.updated" &&
        payload.childThreadId === workerThreadId &&
        (answer === undefined || payload.result === answer) &&
        payload.completionDelivery?.state === "delivered",
    );
  /** The turn's checkpoint is saved, which `effects.drain` does not wait for once it has begun. */
  const checkpointSaved = ({ turn }: StartedTurn) =>
    recorded(
      ({ type, payload }) =>
        type === "run.updated" && payload.id === turn.runId && payload.checkpointId !== null,
    );
  const workers = (id: ThreadId) =>
    Effect.map(orchestrator.getThreadProjection(id), ({ subagents }) =>
      subagents.map(({ childThreadId, prompt }) => ({ childThreadId, prompt })),
    );
  return {
    recorded,
    orchestrator,
    effects,
    agents,
    initiatives,
    threads,
    archiveUntilRefused,
    readBranchBase: gitDriver.readBranchBase,
    git: (cwd: string, ...args: ReadonlyArray<string>) =>
      Effect.map(gitDriver.execute({ operation: "initiative-test", cwd, args }), ({ stdout }) =>
        stdout.trim(),
      ),
    runEnds,
    turnOf,
    runStatuses: (threadId: ThreadId) =>
      Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.map(({ status }) => status),
      ),
    turnCounts: (...threadIds: ReadonlyArray<ThreadId>) =>
      threadIds.map((id) => turns.filter(({ turn }) => turn.threadId === id).length),
    startWorker,
    updateRequest,
    countRunning: workerStart.countRunning,
    createIdle,
    send,
    queue,
    cancelQueued,
    queueAndCancel,
    compact,
    stop,
    requestWorker,
    runningIn,
    stopsAfter,
    overtake,
    isDeleted,
    finish,
    list,
    details,
    create,
    delegate,
    tasks,
    resultSaved,
    resultDelivered,
    checkpointSaved,
    workers,
    eventSink,
    threadLocks,
    addProject: (workspaceRoot: string) =>
      projects.create({
        commandId: CommandId.make("create-project"),
        projectId,
        title: "todo-cli",
        workspaceRoot,
      }),
    createOrdinaryThread: (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title: "Ordinary",
        modelSelection: modelOf(claude),
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      }),
  };
});

/** Some of an initiative's tools, called over HTTP with each thread's own credential. */
const serveMemoryTools = Effect.gen(function* () {
  const removals: ThreadId[] = [];
  const registryContext = yield* Layer.build(
    Layer.merge(McpSessionRegistry.layer, McpProviderSessions.layer),
  );
  const registry = yield* Effect.provide(McpSessionRegistry.McpSessionRegistry, registryContext);
  const sessions = yield* Effect.provide(McpProviderSessions.McpProviderSessions, registryContext);
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      Layer.merge(
        McpHttpServer.toolkitRegistration(InitiativeToolkit, InitiativeHandlers.layer),
        McpHttpServer.toolkitRegistration(
          InitiativeWorkerToolkit,
          InitiativeWorkerHandlers.layer,
        ).pipe(
          Layer.provide(
            Layer.succeed(
              StorageCleanup.StorageCleanup,
              StorageCleanup.StorageCleanup.of({
                runNow: Effect.die("Unexpected sweep"),
                latestReport: Effect.succeed(null),
                reports: Stream.empty,
                drain: Effect.void,
                workerStorage: (worker, _coordinator, approval) =>
                  Effect.gen(function* () {
                    const allowed = approval && (yield* approval.recheck);
                    if (allowed) removals.push(worker);
                    return {
                      status: allowed ? ("removed" as const) : ("preview" as const),
                      action: "generated" as const,
                      bytes: 123,
                      preview: "0".repeat(64),
                      reason: "Reinstall packages.",
                      branch: "fixture",
                      folders: ["node_modules"],
                    };
                  }),
              }),
            ),
          ),
        ),
      ),
    ).pipe(Layer.provide(Layer.succeedContext(registryContext))),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = yield* HttpClient.HttpClient;
  return Effect.fn("agentOf")(function* ({ turn }: StartedTurn) {
    const { config } = yield* registry.issue({
      threadId: turn.threadId,
      providerInstanceId: turn.modelSelection.instanceId,
      capabilities: new Set(["orchestration"]),
    });
    const request = (
      method: string,
      params: {
        readonly name?: string;
        readonly arguments?: object;
        readonly requestState?: string;
        readonly inputResponses?: object;
      },
    ) =>
      http
        .post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: config.authorizationHeader,
            "mcp-method": method,
            ...(params.name === undefined ? {} : { "mcp-name": params.name }),
            "mcp-protocol-version": "2026-07-28",
          },
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
                "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
              },
            },
          }),
        })
        .pipe(
          Effect.flatMap((response) => response.json),
          Effect.map(
            (body) =>
              body as {
                readonly result?: {
                  readonly tools?: ReadonlyArray<{ readonly name: string }>;
                  readonly requestState?: string;
                  readonly inputRequests?: Record<string, { params: { message: string } }>;
                  readonly structuredContent?: unknown;
                  readonly content?: ReadonlyArray<{ readonly text?: string }>;
                  readonly isError?: boolean;
                };
                readonly error?: { readonly code: number; readonly message: string };
              },
          ),
        );
    const call = (name: string, input: object) => request("tools/call", { name, arguments: input });
    return {
      call,
      sessions,
      removals,
      request,
      tools: Effect.map(request("tools/list", {}), (body) =>
        body.result?.tools?.map(({ name }) => name),
      ),
      read: (input: { readonly offset?: number } = {}) => call("initiative_memory_read", input),
      write: (input: { readonly text: string; readonly replaces?: string }) =>
        call("initiative_memory_write", input),
    };
  });
});

const initiativeText = ({ turn }: StartedTurn) => turn.runtimePolicy.initiative!.text;

/** The lines a session is given under one heading of its initiative text. */
const section = (started: StartedTurn, heading: string) => {
  const lines = initiativeText(started).split("\n");
  const start = lines.indexOf(`## ${heading}`);
  expect(start, `no "## ${heading}" in:\n${initiativeText(started)}`).toBeGreaterThan(-1);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## ") || line === "</initiative>");
  return rest.slice(0, end).join("\n").trimEnd();
};
const INSTRUCTIONS = "Instructions for this initiative";
/** Whether a coordinator is told to start workers right away, and whether to propose new work. */
const startsOrProposes = (started: StartedTurn) =>
  ["start them right away", "`initiative_task_propose`"].map((rule) =>
    initiativeText(started).includes(rule),
  );

const scenario = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, NodeHttpServer.layerTest)),
  );

it.effect("a new initiative opens an empty chat that knows its goal from the first message", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const page = yield* t3.initiatives.subscribeList().pipe(
          Stream.map(({ initiatives }) => initiatives.map(({ name, status }) => [name, status])),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );

        const created = yield* t3.create("Todo cleanup", {
          goal: "Make the CLI reliable enough to publish",
        });
        const expected = {
          id: ThreadId.make("thread:Todo cleanup"),
          projectId,
          name: "Todo cleanup",
          goal: "Make the CLI reliable enough to publish",
          status: "active",
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        };
        expect(created).toEqual(expected);
        expect(yield* t3.list).toEqual([expected]);
        // A page that was already open shows it too.
        expect([...(yield* Fiber.join(page))]).toEqual([[], [["Todo cleanup", "active"]]]);

        yield* t3.effects.drain();
        const chat = yield* t3.orchestrator.getThreadProjection(created.id);
        expect(chat.thread).toMatchObject({
          projectId,
          title: "Todo cleanup",
          modelSelection: modelOf(claude),
          worktreePath: null,
        });
        expect([chat.messages, chat.runs, install.turns]).toEqual([[], [], []]);

        yield* t3.send(created.id, "Where do we start?");
        const first = yield* t3.turnOf(created.id, 1);
        expect(first.turn.message.text).toBe("Where do we start?");
        expect(first.turn.runtimePolicy.initiative?.role).toBe("coordinator");
        expect(initiativeText(first).split("\n")).toContain(
          "Goal: Make the CLI reliable enough to publish",
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

const cloneOf = (
  phase: ProjectCloneSnapshot["phase"],
  change: Partial<ProjectCloneSnapshot> = {},
): ProjectCloneSnapshot => ({
  projectId,
  remoteUrl: "https://github.com/acme/todo-cli.git",
  destinationPath: "/code/todo-cli",
  repository: null,
  phase,
  stage: "receiving",
  percent: 40,
  detail: null,
  stalled: false,
  error: null,
  startedAt: "2026-06-17T00:00:00.000Z",
  endedAt: phase === "running" ? null : "2026-06-17T00:01:00.000Z",
  sequence: 1,
  ...change,
});

/** What the store fails with when SQLite answers one of its statements with this result code. */
const databaseFailure = (errcode: number) =>
  new InitiativeError({
    reason: "failed",
    message: "Could not save the initiative.",
    cause: new SqlError.SqlError({
      reason: SqlError.classifySqliteError(
        Object.assign(new Error("private statement"), { errcode }),
      ),
    }),
  });

const DISK_FULL =
  "The T3 Code server could not save this change because its database or disk is full (SQLITE_FULL). Free space on the machine running the server, then retry. If space is available, check the server logs for a database size limit.";
const DATABASE_BUSY =
  "The T3 Code server database is busy (SQLITE_BUSY). Wait a moment, then retry. If this keeps happening, check for another T3 Code process using the same data directory on the server.";

it.effect("an initiative that cannot be created says why and leaves nothing behind", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({
        settings: {
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [codex]: { enabled: false } } },
          },
        },
      });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const store = yield* InitiativeStore.InitiativeStore;
        const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* t3.addProject(install.checkout);
        const failure = Effect.fn("failure")(function* (
          name: string,
          input?: Parameters<typeof t3.create>[1],
        ) {
          const error = yield* t3.create(name, input).pipe(Effect.flip);
          const id = ThreadId.make(`thread:${name}`);
          expect(yield* t3.orchestrator.getThreadShell(id)).toBeNull();
          expect(yield* store.membershipOf(id)).toBeNull();
          return error;
        });
        /** A refusal T3 Code can explain, so it has no cause to report. */
        const refused = Effect.fn("refused")(function* (...input: Parameters<typeof failure>) {
          const { reason, message, cause } = yield* failure(...input);
          expect(cause).toBeUndefined();
          return [reason, message];
        });
        expect(yield* refused("   ")).toEqual(["invalid", "Enter a name for the initiative."]);
        expect(yield* refused("n".repeat(201))).toEqual([
          "too-long",
          "The name can be at most 200 characters.",
        ]);
        expect(yield* refused("Long goal", { goal: "g".repeat(4_001) })).toEqual([
          "too-long",
          "The goal can be at most 4,000 characters.",
        ]);
        expect(yield* refused("On Cursor", { driver: cursor })).toEqual([
          "invalid",
          "Choose a Claude or Codex model for the coordinator.",
        ]);
        expect(
          yield* refused("Gone project", { projectId: ProjectId.make("project:missing") }),
        ).toEqual(["invalid", "This project no longer exists. Choose another project."]);
        expect(yield* refused("Codex is off", { driver: codex })).toEqual([
          "invalid",
          "Codex (work) is disabled for this project. Choose another model, or enable it in the project's settings.",
        ]);

        const stillCloning =
          "This project's repo is still being cloned. Wait for it to finish, then create the initiative.";
        const notCloned =
          "This project's repo wasn't cloned. Retry the clone, then create the initiative.";
        for (const [name, clone, message] of [
          ["Running", cloneOf("running"), stillCloning],
          ["Stalled", cloneOf("running", { stalled: true }), stillCloning],
          ["Failed", cloneOf("failed", { error: "Repository not found." }), notCloned],
          ["Cancelled", cloneOf("cancelled"), notCloned],
        ] as const) {
          using _clone = vi.spyOn(cloneTracker, "get").mockReturnValue(Effect.succeed(clone));
          expect(yield* refused(`${name} clone`)).toEqual(["invalid", message]);
        }

        for (const [errcode, message] of [
          [13, DISK_FULL],
          [5, DATABASE_BUSY],
          [
            11,
            "The T3 Code server database appears damaged (SQLITE_CORRUPT). Preserve the server data directory and check the server logs before restoring a database backup.",
          ],
        ] as const) {
          vi.spyOn(store, "insert").mockImplementationOnce(() =>
            Effect.fail(databaseFailure(errcode)),
          );
          expect(yield* refused(`Database error ${errcode}`)).toEqual(["failed", message]);
        }
        // SQLITE_ERROR has no explanation of its own, so the cause goes along to be reported.
        vi.spyOn(store, "insert").mockImplementationOnce(() => Effect.fail(databaseFailure(1)));
        const unexplained = yield* failure("Database error 1");
        expect([unexplained.reason, unexplained.message]).toEqual([
          "failed",
          "Could not create the initiative. Try again.",
        ]);
        expect(unexplained.cause).toBeDefined();
        vi.spyOn(t3.threads, "dispatch").mockImplementationOnce((command) =>
          Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "The chat was not saved.",
            }),
          ),
        );
        const noChat = yield* failure("No chat");
        expect([noChat.reason, noChat.message]).toEqual([
          "failed",
          "Could not create the initiative. Try again.",
        ]);
        expect(noChat.cause).toBeDefined();

        const ordinary = ThreadId.make("thread:Ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        const taken = yield* t3.create("Ordinary").pipe(Effect.flip);
        expect([taken.reason, taken.message, taken.cause]).toEqual([
          "failed",
          "Could not create the initiative. Close this dialog and start again.",
          undefined,
        ]);
        expect(yield* store.membershipOf(ordinary)).toBeNull();
        expect(yield* t3.list).toEqual([]);

        // The dialog keeps its id, so a refused create can still go ahead later.
        using _done = vi
          .spyOn(cloneTracker, "get")
          .mockReturnValue(Effect.succeed(cloneOf("done")));
        yield* t3.create("Running clone");
        yield* t3.create("n".repeat(200), { goal: "g".repeat(4_000) });
        expect((yield* t3.list).map(({ name, goal }) => [name.length, goal.length])).toEqual([
          [200, 4_000],
          ["Running clone".length, 0],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

const CREATE_FAILED = "Could not create the initiative. Try again.";
const CREATED_BUT_NOT_OPENED =
  "The initiative was created, but T3 Code could not open it. Select Create initiative again to open it.";

it.effect.each<{
  readonly step: string;
  readonly fails: "making the chat" | "reading the new chat" | "reading the initiative";
  readonly lookupFails?: true;
  /** T3 Code can explain the failure, so there is no cause to report. */
  readonly explained?: true;
  readonly message: string;
  /** The goal sent the second time, which only an initiative without a chat yet takes over. */
  readonly secondGoal: string;
}>([
  {
    step: "reading the new chat",
    fails: "reading the new chat",
    message: CREATED_BUT_NOT_OPENED,
    secondGoal: "Publish the CLI",
  },
  {
    step: "reading the new initiative",
    fails: "reading the initiative",
    message: CREATED_BUT_NOT_OPENED,
    secondGoal: "Publish the CLI",
  },
  {
    step: "reading the new initiative from a busy database",
    fails: "reading the initiative",
    explained: true,
    message: `${CREATED_BUT_NOT_OPENED} ${DATABASE_BUSY}`,
    secondGoal: "Publish the CLI",
  },
  {
    step: "reading the new chat and then looking for it",
    fails: "reading the new chat",
    lookupFails: true,
    message: CREATE_FAILED,
    secondGoal: "Publish the CLI",
  },
  {
    step: "making the chat and then looking for it",
    fails: "making the chat",
    lookupFails: true,
    message: CREATE_FAILED,
    secondGoal: "Publish the CLI in June",
  },
])(
  "creating again after $step failed opens the one initiative",
  ({ fails, lookupFails, explained, message, secondGoal }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const { threads } = t3;
          yield* t3.addProject(install.checkout);
          const id = ThreadId.make("thread:Todo cleanup");
          const create = (attempt: number, goal: string) =>
            t3.initiatives.create({
              id,
              commandId: CommandId.make(`create:${attempt}`),
              projectId,
              name: "Todo cleanup",
              goal,
              modelSelection: modelOf(claude),
            });
          const lost = () =>
            Effect.fail(
              new Orchestrator.OrchestratorProjectionError({ threadId: id, cause: "Lost" }),
            );
          const store = yield* InitiativeStore.InitiativeStore;
          if (fails === "reading the initiative") {
            readingBackFails("active", explained && databaseFailure(5))({ id, store, threads });
          } else if (fails === "reading the new chat") {
            // The launch reads the chat it has just saved.
            vi.spyOn(threads, "getThreadProjection").mockImplementationOnce(lost);
          } else {
            vi.spyOn(threads, "dispatch").mockImplementationOnce((command) =>
              Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "The chat was not saved.",
                }),
              ),
            );
          }
          const { getThreadShell } = threads;
          let lookups = 0;
          const lookup = vi.spyOn(threads, "getThreadShell").mockImplementation((threadId) => {
            lookups += 1;
            // The first one, before anything is saved, checks that the id is free.
            return lookupFails && lookups > 1 ? lost() : getThreadShell(threadId);
          });
          const failed = yield* create(1, "Publish the CLI").pipe(Effect.flip);
          lookup.mockRestore();
          expect([failed.reason, failed.message]).toEqual(["failed", message]);
          expect(failed.cause === undefined).toBe(explained === true);
          expect((yield* t3.orchestrator.getThreadShell(id)) !== null).toBe(
            fails !== "making the chat",
          );

          const created = yield* create(2, secondGoal);
          expect(created).toMatchObject({
            id,
            projectId,
            name: "Todo cleanup",
            goal: secondGoal,
            status: "active",
          });
          expect(yield* t3.list).toEqual([created]);
          const chats = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
          expect(chats.map((chat) => chat.id)).toEqual([id]);
          yield* t3.send(id, "Where do we start?");
          expect((yield* t3.turnOf(id, 1)).turn.runtimePolicy.initiative?.role).toBe("coordinator");
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  { id: "..", launches: false },
  { id: "..", launches: true },
  { id: ".", launches: false },
  { id: ".", launches: true },
])(
  "an initiative with the id $id touches nothing outside itself (launches: $launches)",
  ({ id: chosen, launches }) =>
    scenario(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id: other } = yield* t3.create("Release notes");
          const { memoryRevision } = yield* t3.details(other);
          yield* t3.initiatives.saveMemory({
            id: other,
            text: "Keep me",
            expectedRevision: memoryRevision,
          });
          // Spelled out: another folder here would lose the memory of existing initiatives.
          const otherMemory = `${install.stateDir}/initiatives/thread%3ARelease%20notes/MEMORY.md`;
          const unrelated = `${install.stateDir}/unrelated.txt`;
          yield* fs.writeFileString(unrelated, "Not an initiative's");

          const id = ThreadId.make(chosen);
          const creating = yield* Effect.exit(
            t3.initiatives.create({
              id,
              commandId: CommandId.make(`create:${chosen}`),
              projectId: launches ? projectId : ProjectId.make("project:missing"),
              name: "Outside",
              goal: "",
              modelSelection: modelOf(claude),
            }),
          );
          if (!launches) expect(creating._tag).toBe("Failure");
          const files = { strays: [] as ReadonlyArray<string> };
          // Refusing the id is as good as keeping it inside its own folder.
          if (creating._tag === "Success") {
            yield* t3.initiatives
              .saveMemory({
                id,
                text: "Mine",
                expectedRevision: (yield* t3.details(id)).memoryRevision,
              })
              .pipe(Effect.exit);
            files.strays = yield* Effect.filter(
              [`${install.stateDir}/MEMORY.md`, `${install.stateDir}/initiatives/MEMORY.md`],
              (file) => fs.exists(file),
            );
            yield* t3.initiatives.delete(id);
            expect(yield* Queue.take(install.cleanedUp)).toBe(id);
          }
          const read = (file: string) =>
            fs.readFileString(file).pipe(Effect.orElseSucceed(() => "gone"));
          expect({
            ...files,
            otherMemory: yield* read(otherMemory),
            unrelated: yield* read(unrelated),
          }).toEqual({ strays: [], otherMemory: "Keep me", unrelated: "Not an initiative's" });
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([{ driver: claude }, { driver: codex }])(
  "a $driver coordinator's workers get their own worktrees and report back to it",
  ({ driver }) =>
    scenario(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const branch = yield* t3.git(install.checkout, "branch", "--show-current");
          const { id } = yield* t3.create("Todo cleanup", { driver });
          yield* t3.send(id, "Fix time zones, and add --json");
          const coordinator = yield* t3.turnOf(id, 1);
          const first = yield* t3.delegate(coordinator, "Fix time zones");
          const second = yield* t3.delegate(coordinator, "Add --json");

          const places = yield* Effect.forEach([first, second], ({ turn }) =>
            Effect.gen(function* () {
              const { thread } = yield* t3.orchestrator.getThreadProjection(turn.threadId);
              const worktree = yield* fs.realPath(thread.worktreePath!);
              yield* fs.writeFileString(`${worktree}/change.txt`, turn.message.text);
              return {
                worktree,
                branch: thread.branch,
                checkedOut: yield* t3.git(worktree, "branch", "--show-current"),
                runsIn: yield* fs.realPath(turn.runtimePolicy.cwd!),
              };
            }),
          );
          expect(new Set([install.checkout, ...places.map(({ worktree }) => worktree)]).size).toBe(
            3,
          );
          expect(new Set([branch, ...places.map((place) => place.branch)]).size).toBe(3);
          for (const place of places) {
            expect(place.checkedOut).toBe(place.branch);
            expect(place.runsIn).toBe(place.worktree);
          }
          expect(yield* t3.git(install.checkout, "status", "--porcelain")).toBe("");
          expect(yield* t3.git(install.checkout, "branch", "--show-current")).toBe(branch);

          const elsewhere = yield* t3.agents
            .delegateTask(scopeOf(coordinator), {
              task: "Cover store.js",
              mode: "async",
              target: { environmentId: EnvironmentId.make("env-laptop") },
            })
            .pipe(Effect.flip);
          expect(elsewhere.message).toBe(
            "Workers of an initiative run in this environment. Remove the environment and try again.",
          );

          yield* t3.finish(coordinator, "Started two workers.");
          yield* t3.finish(first, "Due dates now use UTC.");
          const woken = yield* t3.turnOf(id, 2);
          expect(woken.turn.message.text.split("\n").at(-1)).toBe("Due dates now use UTC.");
          expect(woken.turn.runtimePolicy.initiative?.role).toBe("coordinator");
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("workers share the folder when the project is not a Git repository", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ git: false });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Fix time zones");
        const worker = yield* t3.delegate(yield* t3.turnOf(id, 1), "Fix time zones");
        const { thread } = yield* t3.orchestrator.getThreadProjection(worker.turn.threadId);
        expect([thread.worktreePath, thread.branch]).toEqual([null, null]);
        const { workerThreadId, commitsLeftOut } = yield* t3.startWorker(id, "Add --json");
        const started = yield* t3.turnOf(workerThreadId, 1);
        const { thread: shared } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
        expect([commitsLeftOut, shared.worktreePath, started.turn.runtimePolicy.cwd]).toEqual([
          0,
          null,
          worker.turn.runtimePolicy.cwd,
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker never gets more access than its coordinator", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { defaultRuntimeMode: "approval-required" } });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Fix time zones");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        expect([coordinator, worker].map(({ turn }) => turn.runtimePolicy.runtimeMode)).toEqual([
          "approval-required",
          "approval-required",
        ]);
        yield* t3.agents
          .delegateTask(scopeOf(coordinator), {
            task: "Fix it without asking",
            mode: "async",
            runtimeMode: "full-access",
          })
          .pipe(Effect.flip);
        expect(yield* t3.workers(id)).toHaveLength(1);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("new instructions reach later workers while earlier ones keep theirs", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const before = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup", { goal: "Publish the CLI" });
        yield* t3.initiatives.setInstructions({
          id,
          instructions: "Never add runtime dependencies",
        });
        yield* t3.send(id, "Fix time zones");
        const coordinator = yield* t3.turnOf(id, 1);
        const early = yield* t3.delegate(coordinator, "Fix time zones");
        expect(early.turn.runtimePolicy.initiative?.role).toBe("worker");
        expect(initiativeText(early).split("\n")).toContain("Goal: Publish the CLI");
        expect(section(early, INSTRUCTIONS)).toBe("Never add runtime dependencies");

        const saved = yield* t3.initiatives.setInstructions({
          id,
          instructions: "Dependencies are fine.\n  Ask before adding a big one.",
        });
        expect(saved.instructions).toBe("Dependencies are fine.\n  Ask before adding a big one.");
        const late = yield* t3.delegate(coordinator, "Add --json");
        expect(section(late, INSTRUCTIONS)).toBe(
          "Dependencies are fine.\n  Ask before adding a big one.",
        );
        yield* t3.finish(early, "Done.");
        return { id, early };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.send(before.early.turn.threadId, "Check the tests too");
        const followUp = yield* t3.turnOf(before.early.turn.threadId, 2);
        expect(initiativeText(followUp)).toBe(initiativeText(before.early));
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("instructions of exactly 16,000 characters save and one more is refused", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        // Two bytes each, so a limit counted in bytes would refuse them.
        const longest = "é".repeat(16_000);
        yield* t3.initiatives.setInstructions({ id, instructions: longest });
        const { reason, message } = yield* t3.initiatives
          .setInstructions({ id, instructions: `${longest}!` })
          .pipe(Effect.flip);
        expect([reason, message]).toEqual([
          "too-long",
          "Instructions can be at most 16,000 characters.",
        ]);
        expect((yield* t3.details(id)).instructions).toBe(longest);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a coordinator, its workers and the user share one MEMORY.md", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        const notes = Effect.gen(function* () {
          const { memory } = yield* t3.details(id);
          expect(yield* fs.readFileString(install.memoryFile(id))).toBe(memory);
          return memory.split("\n").filter((line) => line !== "");
        });
        yield* t3.send(id, "remember: every change needs a test");
        const coordinator = yield* t3.turnOf(id, 1);
        const agentOf = yield* serveMemoryTools;
        const lead = yield* agentOf(coordinator);
        yield* lead.write({ text: "Every change needs a test." });
        expect(yield* notes).toEqual(["Every change needs a test."]);

        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        expect(section(worker, "MEMORY.md")).toBe("Every change needs a test.");
        const helper = yield* agentOf(worker);
        const added = yield* helper.write({ text: "CI runs on Node 22." });
        expect(yield* notes).toEqual(["Every change needs a test.", "CI runs on Node 22."]);
        const { memory } = yield* t3.details(id);
        expect(added.result?.structuredContent).toEqual({ characters: memory.length });
        expect((yield* lead.read()).result?.structuredContent).toEqual({
          text: memory,
          totalCharacters: memory.length,
        });

        yield* lead.write({ text: "CI runs on Node 24.", replaces: "CI runs on Node 22." });
        expect(yield* notes).toEqual(["Every change needs a test.", "CI runs on Node 24."]);
        // Found nowhere, then found twice: neither says which passage to change.
        const missing = yield* lead.write({ text: "Bun", replaces: "Node 18" });
        const ambiguous = yield* lead.write({ text: "?", replaces: "." });
        expect([missing.result?.isError, ambiguous.result?.isError]).toEqual([true, true]);
        expect(yield* notes).toEqual(["Every change needs a test.", "CI runs on Node 24."]);
        yield* lead.write({ text: "", replaces: "Every change needs a test." });
        expect(yield* notes).toEqual(["CI runs on Node 24."]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("the user's memory edit never replaces a note added since they opened it", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        const opened = yield* t3.details(id);
        expect(opened.memory).toBe("");
        const edited = yield* t3.initiatives.saveMemory({
          id,
          text: "  Use tabs.\n",
          expectedRevision: opened.memoryRevision,
        });
        expect(edited.memory).toBe("  Use tabs.\n");
        const { reason, message } = yield* t3.initiatives
          .saveMemory({ id, text: "Use spaces.", expectedRevision: opened.memoryRevision })
          .pipe(Effect.flip);
        expect([reason, message]).toEqual([
          "memory-changed",
          "MEMORY.md changed since you opened it. Reload it and try again.",
        ]);
        expect(yield* fs.readFileString(install.memoryFile(id))).toBe("  Use tabs.\n");
        const tooLong = yield* t3.initiatives
          .saveMemory({
            id,
            text: "m".repeat(100_001),
            expectedRevision: edited.memoryRevision,
          })
          .pipe(Effect.flip);
        expect([tooLong.reason, tooLong.message]).toEqual([
          "too-long",
          "MEMORY.md can be at most 100,000 characters.",
        ]);
        expect(yield* t3.details(id)).toEqual(edited);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("sessions start with the first 8,000 characters of a longer memory", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Fix time zones");
        const coordinator = yield* t3.turnOf(id, 1);
        const agentOf = yield* serveMemoryTools;
        const lead = yield* agentOf(coordinator);
        const memoryOfNewWorker = Effect.fn("memoryOfNewWorker")(function* (text: string) {
          const { memoryRevision } = yield* t3.details(id);
          yield* t3.initiatives.saveMemory({ id, text, expectedRevision: memoryRevision });
          return section(
            yield* t3.delegate(coordinator, `With ${text.length} characters`),
            "MEMORY.md",
          );
        });
        const whole = `${"a".repeat(7_999)}Y`;
        expect(yield* memoryOfNewWorker(whole)).toBe(whole);
        expect(yield* memoryOfNewWorker(`${whole}Z`)).toBe(
          `${whole}\nMEMORY.md is longer than this. Read the rest with \`initiative_memory_read\` from offset 8000.`,
        );
        expect((yield* lead.read({ offset: 8_000 })).result?.structuredContent).toEqual({
          text: "Z",
          totalCharacters: 8_001,
        });
        // An emoji is two characters; half of one is not text.
        expect(yield* memoryOfNewWorker(`${"a".repeat(7_999)}😀tail`)).toBe(
          `${"a".repeat(7_999)}\nMEMORY.md is longer than this. Read the rest with \`initiative_memory_read\` from offset 7999.`,
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("two initiatives in one project never see each other, nor does an ordinary thread", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const start = Effect.fn("start")(function* (name: string) {
          const { id } = yield* t3.create(name);
          yield* t3.initiatives.setInstructions({ id, instructions: `Rules of ${name}` });
          yield* t3.send(id, `Begin ${name}`);
          const coordinator = yield* t3.turnOf(id, 1);
          return { id, coordinator, worker: yield* t3.delegate(coordinator, `Work on ${name}`) };
        });
        const cleanup = yield* start("Cleanup");
        const release = yield* start("Release");
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        yield* t3.send(ordinary, "Hello");
        const outsider = yield* t3.turnOf(ordinary, 1);
        const releaseView = Effect.all([t3.details(release.id), t3.workers(release.id)]);
        const before = yield* releaseView;

        const agentOf = yield* serveMemoryTools;
        const stranger = yield* agentOf(outsider);
        const memoryTools = ["initiative_memory_read", "initiative_memory_write"];
        expect({
          coordinator: yield* (yield* agentOf(release.coordinator)).tools,
          worker: yield* (yield* agentOf(release.worker)).tools,
          ordinary: yield* stranger.tools,
        }).toEqual({
          coordinator: [
            ...memoryTools,
            "initiative_worker_retry_setup",
            "initiative_worker_storage",
            "initiative_worker_cleanup",
          ],
          worker: [...memoryTools, "initiative_phase"],
          ordinary: [],
        });

        const coordinator = yield* agentOf(release.coordinator);
        expect(
          (yield* coordinator.call("initiative_worker_storage", {
            worker: cleanup.worker.turn.threadId,
          })).result?.isError,
        ).toBe(true);
        expect(
          (yield* coordinator.call("initiative_worker_storage", {
            worker: release.worker.turn.threadId,
          })).result?.structuredContent,
        ).toMatchObject({ status: "preview", bytes: 123 });
        const input = {
          worker: release.worker.turn.threadId,
          preview: "0".repeat(64),
          reason: "Reclaim unused packages.",
        };
        const denied = yield* coordinator.call("initiative_worker_cleanup", input);
        expect(denied.result?.structuredContent).toMatchObject({
          status: "kept",
          reason: expect.stringContaining("approval"),
        });
        yield* coordinator.sessions.showsApprovalRequests(
          release.coordinator.turn.modelSelection.instanceId,
        );
        const request = { name: "initiative_worker_cleanup", arguments: input };
        const ask = coordinator.request("tools/call", request);
        const accept = (requestState: string) =>
          coordinator.request("tools/call", {
            ...request,
            requestState,
            inputResponses: { "worker-cleanup": { action: "accept" } },
          });
        const first = (yield* ask).result!;
        expect(first.inputRequests?.["worker-cleanup"]?.params.message).toContain(
          "Reinstall packages",
        );
        expect((yield* accept(first.requestState!)).result?.structuredContent).toMatchObject({
          status: "kept",
        });
        const second = (yield* ask).result!;
        yield* coordinator.sessions.answerApprovalRequests(
          release.id,
          second.inputRequests!["worker-cleanup"]!.params.message,
          true,
        );
        expect((yield* accept(second.requestState!)).result?.structuredContent).toMatchObject({
          status: "removed",
        });
        expect((yield* accept(second.requestState!)).result?.structuredContent).toMatchObject({
          status: "kept",
        });
        expect(coordinator.removals).toEqual([release.worker.turn.threadId]);
        yield* (yield* agentOf(cleanup.worker)).write({ text: "Only for Cleanup" });
        expect((yield* t3.details(cleanup.id)).memory.trimEnd()).toBe("Only for Cleanup");
        expect(yield* releaseView).toEqual(before);
        expect(before[0]).toMatchObject({ instructions: "Rules of Release", memory: "" });
        expect((yield* (yield* agentOf(release.worker)).read()).result?.structuredContent).toEqual({
          text: "",
          totalCharacters: 0,
        });
        const next = yield* t3.delegate(release.coordinator, "More on Release");
        expect([section(next, INSTRUCTIONS), section(next, "MEMORY.md")]).toEqual([
          "Rules of Release",
          "No notes yet.",
        ]);

        expect(outsider.turn.runtimePolicy.initiative).toBeUndefined();
        expect((yield* stranger.read()).error?.message).toBe(
          "Tool 'initiative_memory_read' not found",
        );
        expect((yield* stranger.write({ text: "Hi" })).error?.message).toBe(
          "Tool 'initiative_memory_write' not found",
        );
        const pending = (yield* ask).result!;
        yield* coordinator.sessions.answerApprovalRequests(
          release.id,
          pending.inputRequests!["worker-cleanup"]!.params.message,
          true,
        );
        const store = yield* InitiativeStore.InitiativeStore;
        yield* store.setPaused(release.id, true);
        expect((yield* accept(pending.requestState!)).result?.structuredContent).toMatchObject({
          status: "kept",
        });
        yield* store.setPaused(release.id, false);
        expect((yield* accept(pending.requestState!)).result?.structuredContent).toMatchObject({
          status: "kept",
        });
        const runs = yield* InitiativeRunStore.InitiativeRunStore;
        yield* runs.open({
          runId: InitiativeRunId.make("unattended"),
          initiativeId: release.id,
          goal: "Reclaim unused packages",
          supervised: false,
        });
        expect((yield* ask).result?.structuredContent).toMatchObject({
          status: "kept",
          reason: expect.stringContaining("unattended"),
        });
        expect(coordinator.removals).toEqual([release.worker.turn.threadId]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a finished worker is not settled for the user, unlike an ordinary delegated task", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        const finishedChildOf = Effect.fn("finishedChildOf")(function* (threadId: ThreadId) {
          yield* t3.send(threadId, "Go");
          const parent = yield* t3.turnOf(threadId, 1);
          const child = yield* t3.delegate(parent, "Fix time zones");
          yield* t3.finish(parent);
          yield* t3.finish(child, "Fixed.");
          yield* t3.finish(yield* t3.turnOf(threadId, 2));
          yield* t3.resultDelivered(child.turn.threadId);
          return child.turn.threadId;
        });
        const worker = yield* finishedChildOf(id);
        const child = yield* finishedChildOf(ordinary);
        const settles = (yield* projections.getSettlementCandidates()).map((thread) => thread.id);
        expect([settles.includes(worker), settles.includes(child)]).toEqual([false, true]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("pausing stops everyone and refuses new work until resumed", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const refusal = "This initiative is paused. Resume it to continue.";
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const first = yield* t3.delegate(coordinator, "Fix time zones");
        const second = yield* t3.delegate(coordinator, "Add --json");

        expect((yield* t3.initiatives.changeStatus({ id, action: "pause" })).status).toBe("paused");
        yield* Effect.forEach([coordinator, first, second], (started) =>
          t3.runEnds(started, "interrupted"),
        );
        expect((yield* t3.initiatives.changeStatus({ id, action: "pause" })).status).toBe("paused");
        expect((yield* t3.list).map(({ status }) => status)).toEqual(["paused"]);

        const toCoordinator = yield* t3.send(id, "Carry on").pipe(Effect.flip);
        const toWorker = yield* t3.send(first.turn.threadId, "Carry on").pipe(Effect.flip);
        const newWorker = yield* t3.requestWorker(coordinator, "Cover store.js").pipe(Effect.flip);
        expect([toCoordinator.message, toWorker.message, newWorker.message]).toEqual([
          refusal,
          refusal,
          refusal,
        ]);

        expect((yield* t3.initiatives.changeStatus({ id, action: "resume" })).status).toBe(
          "active",
        );
        yield* t3.effects.drain();
        expect(install.turns).toHaveLength(3);
        // The client retries a refused message under the same command.
        yield* t3.send(id, "Carry on");
        const resumed = yield* t3.turnOf(id, 2);
        // Stop's own note about the workers it stopped comes first.
        expect(resumed.turn.message.text.split("\n").at(-1)).toBe("Carry on");
        yield* t3.send(first.turn.threadId, "Carry on");
        expect((yield* t3.turnOf(first.turn.threadId, 2)).turn.message.text).toBe("Carry on");
        expect(install.turns).toHaveLength(5);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect(
  "a task says whether a stop cut short what its worker was doing, until that one runs again",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const startWorker = Effect.fn("startWorker")(function* (name: string) {
            const started = yield* t3.delegate(coordinator, name);
            const worker = started.turn.threadId;
            yield* tasks.create({
              initiativeId: id,
              id: InitiativeTaskId.make(name),
              title: name,
              worker,
            });
            return started;
          });
          const delegating = yield* startWorker("delegating");
          const awaiting = yield* startWorker("awaiting");
          const serving = yield* startWorker("serving");
          const unsaved = yield* startWorker("serving, checkpoint not saved");
          const working = yield* startWorker("working");
          const awaitingAlone = yield* startWorker("awaiting, follow-up cancelled");
          const servingAlone = yield* startWorker("serving, follow-up cancelled");
          const crashed = yield* startWorker("crashed, follow-up cancelled");
          const queued = yield* startWorker("delegating, one of two follow-ups cancelled");
          const live = yield* Queue.unbounded<InitiativeTaskListResult>();
          yield* tasks.subscribeList(id).pipe(
            Stream.runForEach((result) => Queue.offer(live, result)),
            Effect.forkScoped,
          );
          const unfinished = (result: InitiativeTaskListResult) =>
            result.tasks.map((task) => task.worker?.unfinished);
          const sees = (delegatingValue: boolean) =>
            Queue.take(live).pipe(
              Effect.repeat({ until: (result) => unfinished(result)[0] === delegatingValue }),
            );

          const helper = yield* t3.delegate(delegating, "Cover DST");
          const otherHelper = yield* t3.delegate(queued, "Cover leap years");
          const dropped = yield* t3.delegate(serving, "Try YAML");
          const [droppedTask] = (yield* t3.orchestrator.getThreadProjection(serving.turn.threadId))
            .subagents;
          yield* t3.agents.cancelTask(scopeOf(serving), { taskId: droppedTask!.id });
          yield* t3.runEnds(dropped, "interrupted");
          yield* leaveCommandRunning(awaiting, "npm run test:slow", true);
          yield* leaveCommandRunning(serving, "npm run dev");
          yield* leaveCommandRunning(unsaved, "npm run dev");
          yield* leaveCommandRunning(awaitingAlone, "npm run test:slow", true);
          yield* leaveCommandRunning(servingAlone, "npm run dev");
          yield* leaveCommandRunning(crashed, "npm run dev");
          yield* t3.queue(queued, "Finish the tests");
          yield* Effect.forEach([awaitingAlone, servingAlone, crashed, queued], t3.queueAndCancel);
          const checkpoints = yield* Effect.forEach([unsaved, queued], ({ turn }) =>
            install.holdAt("getCheckpointCaptureContext", turn.threadId),
          );
          const saved = [serving, awaitingAlone, servingAlone];
          yield* Effect.forEach(
            [delegating, awaiting, unsaved, queued, ...saved, coordinator],
            (started) => t3.finish(started),
          );
          yield* endTurn(crashed, "interrupted");
          yield* Effect.forEach(checkpoints, ({ reached }) => reached);
          yield* Effect.forEach([...saved, crashed], ({ turn }) =>
            t3.recorded(
              ({ type, payload }) =>
                type === "run.updated" &&
                payload.id === turn.runId &&
                payload.checkpointId !== null,
            ),
          );
          const beforePause = [false, false, false, false, false, false, false, true, false];
          expect(unfinished(yield* tasks.list(id))).toEqual(beforePause);

          yield* t3.initiatives.changeStatus({ id, action: "pause" });
          yield* Effect.forEach(checkpoints, ({ release }) => release);
          yield* Effect.forEach([helper, otherHelper, unsaved, working], (started) =>
            t3.runEnds(started, "interrupted"),
          );
          yield* sees(true);
          yield* t3.effects.drain();
          const statuses = yield* Effect.forEach([serving, unsaved], ({ turn }) =>
            Effect.map(t3.orchestrator.getThreadShell(turn.threadId), (shell) => shell?.status),
          );
          expect(statuses).toEqual(["completed", "interrupted"]);
          const afterPause = [true, true, false, false, true, true, false, true, true];
          expect(unfinished(yield* tasks.list(id))).toEqual(afterPause);
          const workers = [
            delegating,
            awaiting,
            serving,
            unsaved,
            working,
            awaitingAlone,
            servingAlone,
            crashed,
            queued,
          ];
          const stops = Effect.forEach(workers, ({ turn }) => t3.stopsAfter(turn));
          const recordedStops = [
            ["waiting"],
            ["waiting"],
            ["leftover"],
            ["leftover"],
            [],
            ["waiting"],
            ["leftover"],
            [],
            ["waiting"],
          ];
          expect(yield* stops).toEqual(recordedStops);

          yield* t3.initiatives.changeStatus({ id, action: "resume" });
          yield* t3.initiatives.changeStatus({ id, action: "pause" });
          yield* t3.effects.drain();
          expect(unfinished(yield* tasks.list(id))).toEqual(afterPause);
          // The second pause ended less, and says so next to what the first one recorded.
          expect(yield* stops).toEqual([
            ...recordedStops.slice(0, 5),
            ["leftover", "waiting"],
            ["leftover", "leftover"],
            [],
            ["leftover", "waiting"],
          ]);

          yield* t3.initiatives.changeStatus({ id, action: "resume" });
          yield* t3.send(delegating.turn.threadId, "Carry on");
          yield* t3.orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-queue"),
            threadId: queued.turn.threadId,
          });
          yield* Effect.forEach([delegating, queued], ({ turn }) =>
            Effect.flatMap(t3.turnOf(turn.threadId, 2), (started) => t3.finish(started)),
          );
          yield* t3.effects.drain();
          yield* sees(false);
          expect(unfinished(yield* tasks.list(id))).toEqual([
            false,
            ...afterPause.slice(1, -1),
            false,
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("pausing again while a pause is still ending keeps what the first one stopped", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const startWorker = Effect.fn("startWorker")(function* (name: string) {
          const started = yield* t3.delegate(coordinator, name);
          const worker = started.turn.threadId;
          yield* tasks.create({
            initiativeId: id,
            id: InitiativeTaskId.make(name),
            title: name,
            worker,
          });
          yield* leaveCommandRunning(started, "npm run dev");
          const stopping = yield* install.holdStopOf(worker);
          const checkpoint = yield* install.holdAt("getCheckpointCaptureContext", worker);
          return { ...started, stopping, checkpoint };
        });
        const delegating = yield* startWorker("delegating");
        const serving = yield* startWorker("serving");
        const working = yield* startWorker("working");
        const workingAlone = yield* startWorker("working, follow-up cancelled");
        const delegatingAlone = yield* startWorker("delegating, follow-up cancelled");
        yield* Effect.forEach([workingAlone, delegatingAlone], t3.queueAndCancel);
        const unfinished = Effect.map(tasks.list(id), (result) =>
          result.tasks.map((task) => task.worker?.unfinished),
        );
        const parents = [delegating, delegatingAlone];
        const helpers = yield* Effect.forEach(parents, (parent) =>
          t3.delegate(parent, "Cover DST"),
        );
        yield* Effect.forEach([...parents, serving, coordinator], (started) => t3.finish(started));
        yield* Effect.forEach(parents, ({ checkpoint }) => checkpoint.release);
        yield* Effect.forEach(parents, ({ turn }) =>
          t3.recorded(
            ({ type, payload }) =>
              type === "run.updated" && payload.id === turn.runId && payload.checkpointId !== null,
          ),
        );

        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        const workers = [delegating, serving, working, workingAlone, delegatingAlone];
        const stops = Effect.forEach(workers, ({ turn }) => t3.stopsAfter(turn));
        const recordedStops = [["waiting"], ["leftover"], [], [], ["waiting"]];
        expect(yield* unfinished).toEqual([true, false, false, false, true]);
        expect(yield* stops).toEqual(recordedStops);
        // Until the provider confirms the stop, only the dev servers are left open.
        yield* Effect.forEach(helpers, (helper) => t3.runEnds(helper, "interrupted"));
        yield* Effect.forEach(helpers, ({ turn }) =>
          t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === turn.threadId &&
              payload.status === "interrupted",
          ),
        );
        yield* serving.checkpoint.release;
        yield* t3.runEnds(serving, "interrupted");
        yield* Effect.forEach([working, workingAlone], (started) => t3.finish(started));

        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        expect(yield* unfinished).toEqual([true, false, false, false, true]);
        expect(yield* stops).toEqual(recordedStops);
        yield* Effect.forEach([working, workingAlone], ({ checkpoint }) => checkpoint.release);
        yield* Effect.forEach(workers, ({ stopping }) => stopping.release);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker stopped by itself tells its task what each stop ended", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const addTask = (title: string, worker: ThreadId) =>
          tasks.create({ initiativeId: id, id: InitiativeTaskId.make(title), title, worker });
        const unfinished = Effect.map(tasks.list(id), (result) =>
          result.tasks.map((task) => task.worker?.unfinished),
        );
        const idle = yield* t3.delegate(coordinator, "idle");
        const awaiting = yield* t3.delegate(coordinator, "awaiting, follow-up cancelled");
        yield* t3.requestWorker(coordinator, "stopped in setup", {
          type: "worktree",
          baseRef: "HEAD",
        });
        const inSetup = (yield* t3.workers(id)).at(-1)!.childThreadId!;
        yield* addTask("idle", idle.turn.threadId);
        yield* addTask("awaiting", awaiting.turn.threadId);
        yield* addTask("stopped in setup", inSetup);
        yield* leaveCommandRunning(awaiting, "npm run test:slow", true);
        yield* t3.queueAndCancel(awaiting);
        yield* Effect.forEach([idle, awaiting], (started) => t3.finish(started));
        yield* t3.effects.drain();

        yield* Effect.forEach([idle.turn.threadId, awaiting.turn.threadId, inSetup], t3.stop);
        expect(yield* unfinished).toEqual([false, true, true]);
        yield* t3.effects.drain();
        yield* t3.stop(awaiting.turn.threadId);
        expect(yield* unfinished).toEqual([false, true, true]);
        const [run] = (yield* t3.orchestrator.getThreadProjection(inSetup)).runs;
        const stops = Effect.forEach(
          [idle.turn, awaiting.turn, { threadId: inSetup, runId: run!.id }],
          t3.stopsAfter,
        );
        expect(yield* stops).toEqual([["leftover"], ["leftover", "waiting"], []]);

        for (const type of ["prepared-run.retry", "prepared-run.release"] as const) {
          yield* t3.orchestrator.dispatch({
            type,
            commandId: CommandId.make(type),
            threadId: inSetup,
            runId: run!.id,
          });
        }
        yield* t3.send(idle.turn.threadId, "Carry on");
        const carriedOn = [yield* t3.turnOf(idle.turn.threadId, 2), yield* t3.turnOf(inSetup, 1)];
        for (const started of carriedOn) {
          yield* t3.delegate(started, "Cover DST");
          yield* t3.finish(started);
        }
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        expect(yield* unfinished).toEqual([true, true, true]);
        const recorded = yield* Effect.forEach(carriedOn, ({ turn }) => t3.stopsAfter(turn));
        expect(recorded).toEqual([["waiting"], ["waiting"]]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { by: "the user", restarts: 1 },
  { by: "the user", restarts: 2 },
  { by: "a workflow", restarts: 1 },
] as const)(
  "a worker stopped by $by before restart $restarts could continue it was waiting",
  ({ by, restarts }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({
          settings: { continueThreadsAfterServerUpdate: true },
        });
        const { id, threadId, runId } = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          const { threadId, runId } = worker.turn;
          yield* tasks.create({
            initiativeId: id,
            id: InitiativeTaskId.make("time-zones"),
            title: "Fix time zones",
            worker: threadId,
          });
          yield* leaveCommandRunning(worker, "npm run test:slow", true);
          yield* t3.finish(worker);
          yield* t3.finish(coordinator);
          yield* t3.effects.drain();
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const { withLock } = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          const locked = yield* Deferred.make<void>();
          // Keeps the continuation, which is meant for the next start, from beginning on this server.
          yield* withLock(
            threadId,
            Effect.andThen(Deferred.succeed(locked, undefined), Effect.never),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(locked);
          yield* recovery.prepareForShutdown;
          return { id, threadId, runId };
        }).pipe(Effect.provide(install.server({ restarted: false })));

        // This server continues the worker, and dies before the continuation reaches the provider.
        if (restarts === 2) {
          yield* Effect.gen(function* () {
            const t3 = yield* useServer(install.turns);
            const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
            yield* recovery.recover;
            // The worker's checkpoint may still be pending, and its continuation waits behind that.
            yield* t3.effects
              .runOnce({ lane: "housekeeping" })
              .pipe(Effect.repeat({ while: (worked) => worked }));
            yield* t3.effects.runOnce({ lane: "turns" });
            const { runs } = yield* t3.orchestrator.getThreadProjection(threadId);
            expect(runs.map(({ status }) => status)).toEqual(["completed", "starting"]);
          }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
        }

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          // Recovery names its command after the time, so a second one needs a later start.
          yield* TestClock.adjust("1 second");
          yield* recovery.recover;
          if (by === "the user") {
            yield* t3.stop(threadId);
          } else {
            // What cancelling a workflow does to the thread it had sent this turn to.
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const stopped = yield* threads.interruptThread({
              projectId,
              threadId,
              commandId: CommandId.make("cancel-workflow"),
              runId,
              followRestart: true,
            });
            expect(stopped.type).toBe("interrupt_requested");
          }
          expect((yield* tasks.list(id)).tasks.map((task) => task.worker?.unfinished)).toEqual([
            true,
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
      }),
    ),
);

it.effect("a stop around T3 Code's own compaction is about the turn before it", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        /** Finishes with `left` still going, then comes back to a message that compacts first. */
        const startWorker = Effect.fn("startWorker")(function* <A, E>(
          name: string,
          left: (started: StartedTurn) => Effect.Effect<A, E>,
        ) {
          const started = yield* t3.delegate(coordinator, name);
          const { threadId } = started.turn;
          yield* tasks.create({
            initiativeId: id,
            id: InitiativeTaskId.make(name),
            title: name,
            worker: threadId,
          });
          yield* left(started);
          yield* t3.finish(started);
          yield* t3.effects.drain();
          yield* t3.checkpointSaved(started);
          const compacting = yield* t3.compact(threadId);
          return { ...started, compacting };
        });
        const delegate = (started: StartedTurn) => t3.delegate(started, "Cover DST");
        const during = yield* startWorker("delegating, stopped during it", delegate);
        const after = yield* startWorker("delegating, stopped after it", delegate);
        const serving = yield* startWorker("serving, stopped during it", (started) =>
          leaveCommandRunning(started, "npm run dev"),
        );
        yield* t3.queue(during.compacting, "Also update the docs");
        yield* t3.queueAndCancel(after.compacting);
        yield* t3.finish(after.compacting);
        yield* t3.finish(coordinator);
        yield* t3.effects.drain();

        const workers = [during, after, serving];
        const seen = Effect.all([
          Effect.map(tasks.list(id), (list) => list.tasks.map((task) => task.worker?.unfinished)),
          Effect.forEach(workers, ({ turn }) =>
            Effect.map(t3.stopsAfter(turn), (stops) => stops.at(-1)),
          ),
        ]);
        const cutShort = [
          [true, true, false],
          ["waiting", "waiting", "leftover"],
        ];
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* t3.effects.drain();
        expect(yield* seen).toEqual(cutShort);
        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* t3.effects.drain();
        expect(yield* seen).toEqual(cutShort);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a compaction cut by a restart leaves a finished worker finished", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { continueThreadsAfterServerUpdate: true } });
      const { id, threadId } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        const { threadId } = worker.turn;
        yield* tasks.create({
          initiativeId: id,
          id: InitiativeTaskId.make("time-zones"),
          title: "Fix time zones",
          worker: threadId,
        });
        yield* t3.finish(worker);
        yield* t3.finish(coordinator);
        yield* t3.effects.drain();
        yield* t3.checkpointSaved(worker);
        yield* t3.compact(threadId);
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        return { id, threadId };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* TestClock.adjust("1 second");
        yield* recovery.recover;
        const { runs } = yield* t3.orchestrator.getThreadProjection(threadId);
        expect(yield* t3.orchestrator.restartContinuationPending(runs[1]!)).toBe(true);
        yield* t3.stop(threadId);
        expect((yield* tasks.list(id)).tasks[0]?.worker?.unfinished).toBe(false);
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
    }),
  ),
);

it.effect("a finished worker stays in review when what was queued after it is cancelled", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const startWorker = Effect.fn("startWorker")(function* (name: string) {
          const started = yield* t3.delegate(coordinator, name);
          const worker = started.turn.threadId;
          yield* tasks.create({
            initiativeId: id,
            id: InitiativeTaskId.make(name),
            title: name,
            worker,
          });
          // The queue waits for the checkpoint, so nothing starts before it is cancelled.
          const checkpoint = yield* install.holdAt("getCheckpointCaptureContext", worker);
          return { ...started, checkpoint };
        });
        const idle = yield* startWorker("cancelled without a pause");
        const serving = yield* startWorker("cancelled before the pause");
        const held = yield* startWorker("cancelled after the pause");
        const notified = yield* startWorker("a notice the pause cancels");
        const awaiting = yield* startWorker("waiting when paused, cancelled after it");
        const workers = [serving, held, notified, awaiting];
        const stages = Effect.flatMap(tasks.list(id), (list) =>
          Effect.forEach(list.tasks, (task) =>
            Effect.map(t3.orchestrator.getThreadShell(task.worker!.threadId), (shell) =>
              initiativeTaskStage(task, shell),
            ),
          ),
        );
        const cancel = ({ turn: { threadId } }: StartedTurn, runId: RunId) =>
          t3.orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`cancel:${runId}`),
            threadId,
            runId,
          });

        const idleNext = yield* t3.queue(idle, "Also update the docs");
        yield* t3.finish(idle);
        yield* idle.checkpoint.reached;
        // A run cancelled the moment the turn ends is never shown, so let time pass first.
        yield* TestClock.adjust("1 second");
        yield* cancel(idle, idleNext);
        yield* idle.checkpoint.release;
        yield* t3.recorded(
          ({ type, payload }) =>
            type === "run.updated" &&
            payload.id === idle.turn.runId &&
            payload.checkpointId !== null,
        );
        expect((yield* stages)[0]).toBe("in-review");

        yield* Effect.forEach([serving, held, notified], (started) =>
          leaveCommandRunning(started, "npm run dev"),
        );
        yield* leaveCommandRunning(awaiting, "npm run test:slow", true);
        const servingNext = yield* t3.queue(serving, "Also update the docs");
        const heldNext = yield* t3.queue(held, "Also update the docs");
        const awaitingNext = yield* t3.queue(awaiting, "Also update the docs");
        const summary = "Background activity updated";
        yield* t3.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("notice"),
          threadId: notified.turn.threadId,
          messageId: MessageId.make("notice"),
          text: summary,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "provider",
          notification: { source: { kind: "background_task" }, outcome: "updated", summary },
        });
        yield* Effect.forEach(workers, (started) => t3.finish(started));
        yield* Effect.forEach(workers, ({ checkpoint }) => checkpoint.reached);
        yield* t3.finish(coordinator);
        yield* TestClock.adjust("1 second");
        yield* cancel(serving, servingNext);

        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        const finished = Array(4).fill("in-review");
        expect((yield* stages).slice(0, 4)).toEqual(finished);
        yield* Effect.forEach(workers, ({ checkpoint }) => checkpoint.release);
        yield* t3.recorded(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.threadId === awaiting.turn.threadId &&
            event.payload.lastRunOrdinal === 1 &&
            event.payload.status === "idle" &&
            event.payload.pendingBackgroundTasks?.length === 0,
        );
        yield* t3.effects.drain();
        const paused = [...finished, "needs-you"];
        expect(yield* stages).toEqual(paused);

        yield* TestClock.adjust("1 second");
        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* cancel(held, heldNext);
        yield* cancel(awaiting, awaitingNext);
        yield* t3.effects.drain();
        expect(yield* stages).toEqual(paused);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a stop that was still ending when resumed leaves new work alone", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        const stopping = yield* install.holdStopOf(id);

        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* t3.runEnds(worker, "interrupted");
        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* t3.send(worker.turn.threadId, "Carry on");
        const resumed = yield* t3.turnOf(worker.turn.threadId, 2);

        yield* stopping.release;
        yield* t3.runEnds(coordinator, "interrupted");
        // A thread's effects run in order, so whatever the pause left behind ran before this turn.
        yield* t3.send(id, "Carry on");
        yield* t3.turnOf(id, 2);
        expect((yield* t3.runningIn(worker.turn.threadId)).map((run) => run.id)).toEqual([
          resumed.turn.runId,
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([{ action: "pause" }, { action: "archive" }] as const)(
  "a scheduled message an idle worker was just taking does not outlive the $action",
  ({ action }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          yield* t3.finish(coordinator);
          yield* t3.finish(worker, "Fixed.");
          yield* t3.turnOf(id, 2);
          yield* t3.effects.drain();
          // Keeps the coordinator's stop open, so nothing it sets off later covers for the halt.
          yield* install.holdStopOf(id);

          const { threadId } = worker.turn;
          const taking = yield* install.holdAt("canStartQueuedRun", threadId);
          yield* t3.overtake(
            taking,
            t3.send(threadId, "Check the tests too", "schedule"),
            t3.initiatives.changeStatus({ id, action }),
          );
          expect(yield* t3.runningIn(threadId)).toEqual([]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  { action: "pause", during: "paused", afterResume: "active" },
  { action: "archive", during: "active", afterResume: "archived" },
] as const)(
  "$action finishes, ahead of a resume, when the client disconnects partway",
  ({ action, during, afterResume }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const first = yield* t3.delegate(coordinator, "Fix time zones");
          const second = yield* t3.delegate(coordinator, "Add --json");

          // The halt is saved and the coordinator told to stop, but no worker yet.
          const stopping = yield* install.holdAt("listLiveNestedThreads", id);
          const request = yield* Effect.forkScoped(t3.initiatives.changeStatus({ id, action }));
          yield* stopping.reached;
          yield* Fiber.interrupt(request);
          expect((yield* t3.list).map(({ status }) => status)).toEqual([during]);

          const resuming = yield* Effect.forkScoped(
            t3.initiatives.changeStatus({ id, action: "resume" }),
            { startImmediately: true },
          );
          yield* stopping.release;
          // An archived initiative refuses the resume.
          yield* Fiber.await(resuming);
          const running = yield* Effect.forEach([coordinator, first, second], ({ turn }) =>
            t3.runningIn(turn.threadId),
          );
          expect(running.map((runs) => runs.length)).toEqual([0, 0, 0]);
          expect((yield* t3.list).map(({ status }) => status)).toEqual([afterResume]);
          yield* Effect.forEach([coordinator, first, second], (started) =>
            t3.runEnds(started, "interrupted"),
          );
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

type StatusFaults = {
  readonly id: ThreadId;
  readonly store: InitiativeStore.InitiativeStore["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
};
const storeFailure = (message: string) =>
  Effect.fail(
    new InitiativeError({ reason: "failed", message, cause: new Error("disk I/O error") }),
  );
const savingPauseFails = ({ store }: StatusFaults) => {
  vi.spyOn(store, "setPaused").mockImplementationOnce(() =>
    storeFailure("Could not save the initiative."),
  );
};
const diskFull = () => Effect.fail(databaseFailure(13));
const diskFullOnPause = ({ store }: StatusFaults) => {
  vi.spyOn(store, "setPaused").mockImplementationOnce(diskFull);
};
const diskFullOnArchive = ({ store }: StatusFaults) => {
  vi.spyOn(store, "setArchiving").mockImplementationOnce(diskFull);
};
const firstReadFails = ({ store }: StatusFaults) => {
  vi.spyOn(store, "list").mockImplementationOnce(() =>
    storeFailure("Could not read the initiative."),
  );
};
const readingMarkFails = ({ store }: StatusFaults) => {
  vi.spyOn(store, "membershipOf").mockImplementationOnce(() =>
    storeFailure("Could not read the initiative."),
  );
};
const markingFails = ({ store }: StatusFaults) => {
  vi.spyOn(store, "setArchiving").mockImplementationOnce(() =>
    storeFailure("Could not save the initiative."),
  );
};
const stoppingFails = ({ threads }: StatusFaults) => {
  vi.spyOn(threads, "stopDelegatedTasks").mockImplementationOnce(({ threadId }) =>
    Effect.fail(
      new Orchestrator.OrchestratorProjectionError({
        threadId,
        cause: new Error("disk I/O error"),
      }),
    ),
  );
};
const archivingChatFails = ({ threads }: StatusFaults) => {
  const { dispatch } = threads;
  let failed = false;
  vi.spyOn(threads, "dispatch").mockImplementation((command) => {
    if (failed || command.type !== "thread.archive") return dispatch(command);
    failed = true;
    return Effect.fail(
      new Orchestrator.OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "disk I/O error",
      }),
    );
  });
};
/** Fails the first read that shows the initiative with this status. */
const readingBackFails =
  (status: "active" | "paused" | "archived", error?: InitiativeError) =>
  ({ id, store }: StatusFaults) => {
    const { list } = store;
    let failed = false;
    vi.spyOn(store, "list").mockImplementation(() =>
      Effect.flatMap(list(), (result) => {
        if (failed || !result.initiatives.some((one) => one.id === id && one.status === status)) {
          return Effect.succeed(result);
        }
        failed = true;
        return error === undefined
          ? storeFailure("Could not read the initiative.")
          : Effect.fail(error);
      }),
    );
  };

const NOT_CHECKED = "T3 Code could not check the initiative, so nothing changed. Try again.";
const PAUSED_BUT_MAY_RUN =
  "The initiative is paused and no new work will start, but some work may still be running. Try again to stop it.";

it.effect.each<{
  readonly step: string;
  readonly action: InitiativeChangeStatusInput["action"];
  readonly from: "active" | "paused" | "archived";
  readonly fails: (faults: StatusFaults) => void;
  readonly message: string;
  readonly status: "active" | "paused" | "archived";
  /** Whether the coordinator and its worker still run. */
  readonly running: readonly [boolean, boolean];
  readonly namesWorker?: true;
  /** The worker still runs, as the pause before could not stop it. */
  readonly halfPaused?: true;
  /** The pause before stopped the worker, but its busy coordinator has not heard of it yet. */
  readonly stopUnheard?: true;
  /** T3 Code can explain the failure, so there is no cause to report. */
  readonly explained?: true;
  readonly afterRetry: "active" | "paused" | "archived";
}>([
  {
    step: "reading it",
    action: "pause",
    from: "active",
    fails: firstReadFails,
    message: NOT_CHECKED,
    status: "active",
    running: [true, true],
    afterRetry: "paused",
  },
  {
    step: "reading it after an earlier pause stopped only part of the work",
    action: "pause",
    from: "paused",
    halfPaused: true,
    fails: firstReadFails,
    message: NOT_CHECKED,
    status: "paused",
    running: [false, true],
    afterRetry: "paused",
  },
  {
    step: "reading it",
    action: "archive",
    from: "active",
    fails: firstReadFails,
    message: NOT_CHECKED,
    status: "active",
    running: [true, true],
    afterRetry: "archived",
  },
  {
    step: "reading it",
    action: "archive",
    from: "paused",
    fails: firstReadFails,
    message: NOT_CHECKED,
    status: "paused",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "reading it",
    action: "archive",
    from: "archived",
    fails: firstReadFails,
    message: NOT_CHECKED,
    status: "archived",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "looking for an earlier archive",
    action: "archive",
    from: "active",
    fails: readingMarkFails,
    message: NOT_CHECKED,
    status: "active",
    running: [true, true],
    afterRetry: "archived",
  },
  {
    step: "saving the pause",
    action: "pause",
    from: "active",
    fails: savingPauseFails,
    message: "The initiative was not paused. Nothing changed. Try again.",
    status: "active",
    running: [true, true],
    afterRetry: "paused",
  },
  {
    step: "saving the pause",
    action: "pause",
    from: "paused",
    fails: savingPauseFails,
    message: PAUSED_BUT_MAY_RUN,
    status: "paused",
    running: [false, false],
    afterRetry: "paused",
  },
  {
    step: "saving the pause after an earlier one stopped only part of the work",
    action: "pause",
    from: "paused",
    halfPaused: true,
    fails: savingPauseFails,
    message: PAUSED_BUT_MAY_RUN,
    status: "paused",
    running: [false, true],
    namesWorker: true,
    afterRetry: "paused",
  },
  {
    step: "saving the pause before the coordinator has heard that its worker stopped",
    action: "pause",
    from: "paused",
    stopUnheard: true,
    fails: savingPauseFails,
    message: PAUSED_BUT_MAY_RUN,
    status: "paused",
    running: [false, false],
    afterRetry: "paused",
  },
  {
    step: "saving the pause to a full disk",
    action: "pause",
    from: "active",
    fails: diskFullOnPause,
    message: `The initiative was not paused. Nothing changed. ${DISK_FULL}`,
    explained: true,
    status: "active",
    running: [true, true],
    afterRetry: "paused",
  },
  {
    step: "refusing new work on a full disk",
    action: "archive",
    from: "active",
    fails: diskFullOnArchive,
    message: `The initiative was not archived. It is still active and nothing changed. ${DISK_FULL}`,
    explained: true,
    status: "active",
    running: [true, true],
    afterRetry: "archived",
  },
  {
    step: "stopping the work",
    action: "pause",
    from: "active",
    fails: stoppingFails,
    message: PAUSED_BUT_MAY_RUN,
    status: "paused",
    running: [false, true],
    namesWorker: true,
    afterRetry: "paused",
  },
  {
    step: "refusing new work",
    action: "archive",
    from: "active",
    fails: markingFails,
    message: "The initiative was not archived. It is still active and nothing changed. Try again.",
    status: "active",
    running: [true, true],
    afterRetry: "archived",
  },
  {
    step: "refusing new work",
    action: "archive",
    from: "paused",
    fails: markingFails,
    message: "The initiative was not archived. It is still paused and nothing changed. Try again.",
    status: "paused",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "stopping the work",
    action: "archive",
    from: "active",
    fails: stoppingFails,
    message:
      "The initiative was not archived. It is still active, but some of its work may have been stopped. Try again.",
    status: "active",
    running: [false, true],
    afterRetry: "archived",
  },
  {
    step: "stopping the work",
    action: "archive",
    from: "paused",
    fails: stoppingFails,
    message:
      "The initiative was not archived. It is still paused, but some of its work may have been stopped. Try again.",
    status: "paused",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "archiving the chat",
    action: "archive",
    from: "active",
    fails: archivingChatFails,
    message:
      "The initiative was not archived. It is still active, but its work was stopped. Try again.",
    status: "active",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "archiving the chat",
    action: "archive",
    from: "paused",
    fails: archivingChatFails,
    message:
      "The initiative was not archived. It is still paused, but its work was stopped. Try again.",
    status: "paused",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "reading it back",
    action: "pause",
    from: "active",
    fails: readingBackFails("paused"),
    message: "The initiative was paused, but T3 Code could not load its latest state.",
    status: "paused",
    running: [false, false],
    afterRetry: "paused",
  },
  {
    step: "reading it back",
    action: "resume",
    from: "paused",
    fails: readingBackFails("active"),
    message: "The initiative was resumed, but T3 Code could not load its latest state.",
    status: "active",
    running: [false, false],
    afterRetry: "active",
  },
  {
    step: "reading it back",
    action: "archive",
    from: "active",
    fails: readingBackFails("archived"),
    message: "The initiative was archived, but T3 Code could not load its latest state.",
    status: "archived",
    running: [false, false],
    afterRetry: "archived",
  },
  {
    step: "reading it back",
    action: "unarchive",
    from: "archived",
    fails: readingBackFails("active"),
    message: "The initiative was unarchived, but T3 Code could not load its latest state.",
    status: "active",
    running: [false, false],
    afterRetry: "active",
  },
])(
  "$action while $from that fails at $step says how it left things",
  ({
    action,
    from,
    fails,
    message,
    status,
    running,
    namesWorker,
    halfPaused,
    stopUnheard,
    explained,
    afterRetry,
  }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          const faults = {
            id,
            threads: t3.threads,
            store: yield* InitiativeStore.InitiativeStore,
          };
          if (halfPaused) stoppingFails(faults);
          if (stopUnheard) yield* install.holdStopOf(id);
          if (from !== "active") {
            const earlier = t3.initiatives.changeStatus({
              id,
              action: from === "paused" ? "pause" : "archive",
            });
            yield* halfPaused ? Effect.asVoid(Effect.flip(earlier)) : Effect.asVoid(earlier);
          }
          if (stopUnheard) yield* t3.runEnds(worker, "interrupted");

          fails(faults);
          const error = yield* t3.initiatives.changeStatus({ id, action }).pipe(Effect.flip);
          expect([error.reason, error.message]).toEqual(["failed", message]);
          expect(error.cause === undefined).toBe(explained === true);
          if (namesWorker) {
            expect(error.workers).toEqual([
              { id: worker.turn.threadId, title: "Fix time zones", hasQueuedMessage: false },
            ]);
          }
          if (stopUnheard) expect(error.workers ?? []).toEqual([]);
          expect((yield* t3.list).map((initiative) => initiative.status)).toEqual([status]);
          const stillRunning = yield* Effect.forEach([coordinator, worker], ({ turn }) =>
            t3.runningIn(turn.threadId),
          );
          expect(stillRunning.map((runs) => runs.length > 0)).toEqual(running);

          expect((yield* t3.initiatives.changeStatus({ id, action })).status).toBe(afterRetry);
          if (afterRetry !== "active") {
            expect(yield* t3.runningIn(worker.turn.threadId)).toEqual([]);
          }
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("an initiative a failed archive left refusing messages says so and can be archived", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const store = yield* InitiativeStore.InitiativeStore;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        archivingChatFails({ id, store, threads: t3.threads });
        const { setArchiving } = store;
        const clearing = vi
          .spyOn(store, "setArchiving")
          .mockImplementation((threadId, archiving) =>
            archiving
              ? setArchiving(threadId, archiving)
              : storeFailure("Could not save the initiative."),
          );
        const refused = Effect.fn("refused")(function* () {
          const { reason, message, cause } = yield* t3.initiatives
            .changeStatus({ id, action: "archive" })
            .pipe(Effect.flip);
          expect([reason, message]).toEqual([
            "failed",
            "The initiative was not archived, and it can't take messages until you try archiving again.",
          ]);
          expect(cause).toBeDefined();
          expect((yield* t3.list).map(({ status }) => status)).toEqual(["active"]);
          yield* t3.send(id, "Are you there?").pipe(Effect.flip);
        });
        yield* refused();
        clearing.mockRestore();
        // The archive tried again fails before it has done anything itself.
        markingFails({ id, store, threads: t3.threads });
        yield* refused();

        expect((yield* t3.initiatives.changeStatus({ id, action: "archive" })).status).toBe(
          "archived",
        );
        yield* t3.initiatives.changeStatus({ id, action: "unarchive" });
        yield* t3.send(id, "Carry on");
        expect((yield* t3.turnOf(id, 1)).turn.message.text).toBe("Carry on");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("unarchiving takes messages again although the archive could not tidy up", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const store = yield* InitiativeStore.InitiativeStore;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        const { setArchiving } = store;
        const clearing = vi
          .spyOn(store, "setArchiving")
          .mockImplementation((threadId, archiving) =>
            archiving
              ? setArchiving(threadId, archiving)
              : storeFailure("Could not save the initiative."),
          );
        expect((yield* t3.initiatives.changeStatus({ id, action: "archive" })).status).toBe(
          "archived",
        );
        const stillMarked = yield* t3.initiatives
          .changeStatus({ id, action: "unarchive" })
          .pipe(Effect.flip);
        expect([stillMarked.reason, stillMarked.message]).toEqual([
          "failed",
          "Could not unarchive the initiative.",
        ]);
        expect((yield* t3.list).map(({ status }) => status)).toEqual(["archived"]);
        clearing.mockRestore();
        expect((yield* t3.initiatives.changeStatus({ id, action: "unarchive" })).status).toBe(
          "active",
        );
        yield* t3.send(id, "Carry on");
        expect((yield* t3.turnOf(id, 1)).turn.message.text).toBe("Carry on");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { blockers: "running workers", from: "active" },
  { blockers: "running workers", from: "paused" },
  { blockers: "a stopped worker its coordinator has not heard of", from: "active" },
  { blockers: "a queued message", from: "active" },
  { blockers: "a queued message", from: "paused" },
  { blockers: "running workers and a queued message", from: "active" },
  { blockers: "running workers and a queued message", from: "paused" },
] as const)(
  "an archive while $from held up by $blockers names what to clear",
  ({ blockers, from }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const expected: Array<{
            readonly id: ThreadId;
            readonly title: string;
            readonly hasQueuedMessage: boolean;
          }> = [];
          const stopped: Array<StartedTurn> = [];

          const onlyStopped = blockers === "a stopped worker its coordinator has not heard of";
          if (onlyStopped) {
            const worker = yield* t3.delegate(coordinator, "Fix time zones");
            stopped.push(worker);
            yield* install.holdStopOf(id);
          } else if (blockers !== "a queued message") {
            const worker = yield* t3.delegate(coordinator, "Fix time zones");
            const helper = yield* t3.delegate(worker, "List the time zones");
            // Stops when told to, though its busy parent has not heard of it yet.
            stopped.push(yield* t3.delegate(worker, "Find the clocks"));
            yield* install.holdStopOf(worker.turn.threadId);
            yield* install.holdStopOf(helper.turn.threadId);
            expected.push(
              { id: worker.turn.threadId, title: "Fix time zones", hasQueuedMessage: false },
              { id: helper.turn.threadId, title: "List the time zones", hasQueuedMessage: false },
            );
          }
          const waiting =
            onlyStopped || blockers === "running workers"
              ? null
              : yield* t3.delegate(coordinator, "Write the release notes");
          if (waiting !== null) {
            const { threadId } = waiting.turn;
            yield* t3.send(threadId, "Check the tests too", "user", "queue_after_active");
            stopped.push(waiting);
            expected.push({
              id: threadId,
              title: "Write the release notes",
              hasQueuedMessage: true,
            });
          }
          if (from === "paused") yield* t3.initiatives.changeStatus({ id, action: "pause" });

          const error = yield* t3.archiveUntilRefused(install, id, stopped);
          const clear = {
            "running workers": "Some workers are still running. Stop them, then archive again.",
            "a stopped worker its coordinator has not heard of":
              "Its work is still stopping. Try again in a moment.",
            "a queued message":
              "Some workers have a queued message. Remove it, then archive again.",
            "running workers and a queued message":
              "Some workers are still running or have a queued message. Stop them and remove the queued messages, then archive again.",
          }[blockers];
          expect([error.reason, error.message, error.cause]).toEqual([
            "failed",
            `The initiative was not archived. It is still ${from}, but some of its work may have been stopped. ${clear}`,
            undefined,
          ]);
          expect([...(error.workers ?? [])].sort((a, b) => a.title.localeCompare(b.title))).toEqual(
            expected,
          );
          expect((yield* t3.list).map(({ status }) => status)).toEqual([from]);

          if (waiting === null) return;
          const { threadId } = waiting.turn;
          const { runs, messages } = yield* t3.orchestrator.getThreadProjection(threadId);
          const kept = runs.find(({ status }) => status === "queued")!;
          expect(messages.find((message) => message.id === kept.userMessageId)?.text).toBe(
            "Check the tests too",
          );
          if (blockers !== "a queued message") return;
          yield* t3.orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("remove-queued"),
            threadId,
            runId: kept.id,
          });
          expect((yield* t3.initiatives.changeStatus({ id, action: "archive" })).status).toBe(
            "archived",
          );
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect(
  "a refused archive names a worker busy after its task, not one that only holds a message",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const busy = yield* t3.delegate(coordinator, "Fix time zones");
          const holding = yield* t3.delegate(coordinator, "Write the release notes");
          yield* t3.finish(coordinator);
          yield* t3.finish(busy, "Fixed.");
          yield* t3.finish(yield* t3.turnOf(id, 2));
          yield* t3.finish(holding, "Written.");
          yield* t3.finish(yield* t3.turnOf(id, 3));
          yield* t3.send(busy.turn.threadId, "Check the tests too", "schedule");
          yield* t3.turnOf(busy.turn.threadId, 2);
          yield* install.holdStopOf(busy.turn.threadId);
          yield* t3.send(holding.turn.threadId, "Check the links too", "schedule");
          const followUp = yield* t3.turnOf(holding.turn.threadId, 2);
          yield* t3.send(holding.turn.threadId, "Then translate it", "user", "queue_after_active");

          const error = yield* t3.archiveUntilRefused(install, id, [followUp]);
          expect(error.message).toBe(
            "The initiative was not archived. It is still active, but some of its work may have been stopped. Some workers are still running. Stop them, then archive again.",
          );
          expect(error.workers).toEqual([
            { id: busy.turn.threadId, title: "Fix time zones", hasQueuedMessage: false },
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("a paused initiative starts nothing when the server comes back from a crash", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { continueThreadsAfterServerUpdate: true } });
      const { paused, untouched } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const start = Effect.fn("start")(function* (name: string) {
          const { id } = yield* t3.create(name);
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          yield* t3.finish(coordinator);
          yield* t3.finish(worker, "Fixed.");
          const told = yield* t3.turnOf(id, 2);
          yield* t3.finish(told);
          // Until these are saved, the next server queues new messages instead of starting them.
          yield* Effect.forEach([worker, told], t3.checkpointSaved);
          yield* t3.resultDelivered(worker.turn.threadId);
          return [id, worker.turn.threadId] as const;
        });
        return { paused: yield* start("Paused"), untouched: yield* start("Untouched") };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      const lastRuns = (
        t3: Effect.Success<ReturnType<typeof useServer>>,
        threadIds: ReadonlyArray<ThreadId>,
      ) =>
        Effect.forEach(threadIds, (threadId) =>
          Effect.map(t3.orchestrator.getThreadProjection(threadId), ({ runs }) => runs.at(-1)!),
        );

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        for (const threadIds of [paused, untouched]) {
          yield* t3.send(threadIds[0], "Summarize", "agent");
          yield* t3.send(threadIds[1], "Check the tests too", "schedule");
          expect((yield* lastRuns(t3, threadIds)).map(({ status }) => status)).toEqual([
            "starting",
            "starting",
          ]);
        }
        // The pause was saved, and the server died before it stopped anything.
        const store = yield* InitiativeStore.InitiativeStore;
        yield* store.setPaused(paused[0], true);
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

      const before = install.turns.length;
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        // The initiative that is not paused proves that a restart sends these again.
        yield* t3.turnOf(untouched[0], 3);
        yield* t3.turnOf(untouched[1], 2);
        yield* t3.effects.drain();
        const startedFor = install.turns.slice(before).map(({ turn }) => turn.threadId);
        expect(new Set(startedFor)).toEqual(new Set(untouched));
        for (const { status } of yield* lastRuns(t3, paused)) {
          expect(["interrupted", "cancelled"]).toContain(status);
        }

        yield* t3.initiatives.changeStatus({ id: paused[0], action: "resume" });
        yield* t3.send(paused[0], "Carry on");
        const resumed = yield* t3.turnOf(paused[0], 3);
        expect(resumed.turn.message.text.split("\n").at(-1)).toBe("Carry on");
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("work waiting on a usage limit when paused does not start itself after resuming", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const sweep = yield* startUsageLimitRecovery;
        yield* t3.addProject(install.checkout);
        const start = Effect.fn("start")(function* (name: string) {
          const { id } = yield* t3.create(name);
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          yield* t3.finish(coordinator, "Started a worker.");
          return { id, worker };
        });
        const paused = yield* start("Paused");
        const untouched = yield* start("Untouched");
        // Both workers are running by now, since a known limit holds back new ones.
        for (const { id, worker } of [paused, untouched]) {
          yield* hitUsageLimit(worker);
          yield* t3.runEnds(worker, "failed");
          // The worker's failure wakes its coordinator, which runs into the same limit.
          const woken = yield* t3.turnOf(id, 2);
          yield* hitUsageLimit(woken);
          yield* t3.runEnds(woken, "failed");
        }
        yield* t3.effects.drain();
        yield* sweep;
        const threads = Effect.forEach(
          [paused, untouched].flatMap(({ id, worker }) => [id, worker.turn.threadId]),
          (threadId) => t3.orchestrator.getThreadProjection(threadId),
        );
        const waiting = yield* threads;
        expect(
          waiting.map(({ thread, runs }) => [thread.limitRecovery?.autoResume, runs.length]),
        ).toEqual([
          [true, 2],
          [true, 1],
          [true, 2],
          [true, 1],
        ]);

        yield* t3.initiatives.changeStatus({ id: paused.id, action: "pause" });
        yield* TestClock.adjust("1 minute");
        yield* t3.initiatives.changeStatus({ id: paused.id, action: "resume" });
        yield* sweep;
        // The initiative that was never paused proves the limit is over and the sweep resumes work.
        const resumed = [
          yield* t3.turnOf(untouched.id, 3),
          yield* t3.turnOf(untouched.worker.turn.threadId, 2),
        ];
        expect(resumed.map(({ turn }) => turn.message.text)).toEqual([
          "Continue where you left off.",
          "Continue where you left off.",
        ]);
        yield* t3.effects.drain();
        expect((yield* threads).map(({ runs }) => runs.length)).toEqual([2, 1, 3, 2]);
        expect(install.turns).toHaveLength(8);

        yield* t3.send(paused.id, "Carry on");
        yield* t3.send(paused.worker.turn.threadId, "Carry on");
        const carriedOn = [
          yield* t3.turnOf(paused.id, 3),
          yield* t3.turnOf(paused.worker.turn.threadId, 2),
        ];
        // Stop's own note about the worker it stopped can come first.
        expect(carriedOn.map(({ turn }) => turn.message.text.split("\n").at(-1))).toEqual([
          "Carry on",
          "Carry on",
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

type WaitingQuestionsInput = Parameters<
  TextGeneration.TextGeneration["Service"]["findWaitingQuestions"]
>[0];
type WaitingQuestions = Effect.Success<
  ReturnType<TextGeneration.TextGeneration["Service"]["findWaitingQuestions"]>
>;
/** Settles no shown question unless it says so. */
type FindWaitingQuestions = (
  input: WaitingQuestionsInput,
) => Effect.Effect<
  Pick<WaitingQuestions, "questions"> & Partial<WaitingQuestions>,
  TextGenerationError
>;
type TestServer = Effect.Success<ReturnType<typeof useServer>>;

const NOTHING_FOUND: FindWaitingQuestions = () => Effect.succeed({ questions: [] });
const CHOICES =
  "Old files can be read in three ways:\n\nA. Keep both formats\nB. Drop the old one\nC. Ask on every import\n\nWhich one do you want: A, B or C?";
const FORMAT_QUESTION = {
  header: "Old files",
  question: "Which one do you want: A, B or C?",
  context: "The import waits for this. Unsure? The agent would keep both.",
  options: [
    { label: "A: Keep both formats", description: "Reads old and new files." },
    { label: "B: Drop the old one", description: "B: Drop the old one" },
    { label: "C: Ask on every import", description: "The person importing decides." },
  ],
};
const FORMAT_FOUND: FindWaitingQuestions = () => Effect.succeed({ questions: [FORMAT_QUESTION] });

/**
 * Looks for questions with a text model that answers like this. It was given `asked`, `open` and
 * `shown`.
 */
const lookForQuestions = Effect.fn("lookForQuestions")(function* (answer: FindWaitingQuestions) {
  const asked: Array<Pick<WaitingQuestionsInput, "finalReply" | "earlierReplies">> = [];
  const open: Array<ReadonlyArray<string>> = [];
  const shown: Array<ReadonlyArray<string>> = [];
  const approvesTasksInApp: Array<boolean> = [];
  const textGeneration = TextGeneration.TextGeneration.of({
    ...(yield* TextGeneration.TextGeneration),
    findWaitingQuestions: (input) =>
      Effect.suspend(() => {
        asked.push({ finalReply: input.finalReply, earlierReplies: input.earlierReplies });
        open.push(input.openQuestions.map(({ question }) => question));
        shown.push(input.shownQuestions.map(({ question }) => question));
        approvesTasksInApp.push(input.approvesTasksInApp);
        return Effect.map(answer(input), (found) => ({ settled: [], ...found }));
      }),
  });
  const context = yield* Layer.build(
    PlainTextQuestionReactor.layer.pipe(
      Layer.provide(Layer.succeed(TextGeneration.TextGeneration, textGeneration)),
    ),
  );
  return {
    asked,
    open,
    shown,
    approvesTasksInApp,
    ...Context.get(context, PlainTextQuestionReactor.PlainTextQuestionReactor),
  };
});

/** A model that is still reading. `reading` ends once it has started. */
const slowModel = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const answer: FindWaitingQuestions = (input) =>
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(released)),
      Effect.andThen(FORMAT_FOUND(input)),
    );
  return {
    answer,
    reading: Deferred.await(started),
    release: Deferred.succeed(released, undefined),
  };
});

/** An initiative whose coordinator stays in its turn while its workers share the project folder. */
const startTeam = Effect.fn("startTeam")(function* (t3: TestServer) {
  const { id } = yield* t3.create("Todo cleanup");
  yield* t3.send(id, "Go");
  const coordinator = yield* t3.turnOf(id, 1);
  const start = Effect.fn("start")(function* (task: string, from = coordinator) {
    yield* t3.requestWorker(from, task);
    const workers = yield* t3.workers(from.turn.threadId);
    return yield* t3.turnOf(workers.find(({ prompt }) => prompt === task)!.childThreadId!, 1);
  });
  return {
    id,
    coordinator,
    start,
    /** A worker whose turn has ended with this reply, down to its checkpoint. */
    finished: Effect.fn("finished")(function* (task: string, reply = CHOICES) {
      const started = yield* start(task);
      yield* t3.finish(started, reply);
      yield* t3.recorded(
        ({ type, payload }) =>
          type === "run.updated" &&
          payload.id === started.turn.runId &&
          payload.checkpointId !== null,
      );
      return started.turn;
    }),
  };
});

const requestStatuses = (t3: TestServer, threadId: ThreadId) =>
  Effect.map(t3.orchestrator.getThreadProjection(threadId), ({ runtimeRequests }) =>
    runtimeRequests.map(({ id, status, decision }) => [id, decision ?? status]),
  );
const answerQuestion = (t3: TestServer, { threadId, runId }: StartedTurn["turn"], answer: string) =>
  t3.orchestrator.dispatch({
    type: "runtime-request.respond",
    commandId: CommandId.make(`answer:${runId}`),
    threadId,
    requestId: plainTextQuestionIds(runId).requestId,
    answers: { "question-1": answer },
    createdBy: "user",
    creationSource: "web",
  });
const dismissQuestion = (t3: TestServer, threadId: ThreadId, runId: RunId) =>
  t3.orchestrator.dispatch({
    type: "thread.user-input.dismiss",
    commandId: CommandId.make(`dismiss:${runId}`),
    threadId,
    requestId: plainTextQuestionIds(runId).requestId,
  });

it.effect(
  "a question a worker asks in plain text waits for the user, and the answer starts its turn",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const { workerThreadId } = yield* t3.startWorker(id, "Import old files");
          const worker = yield* t3.turnOf(workerThreadId, 1);
          yield* tasks.create({
            initiativeId: id,
            id: InitiativeTaskId.make("import"),
            title: "Import old files",
            worker: workerThreadId,
          });
          const seen = Effect.gen(function* () {
            const [task] = (yield* tasks.list(id)).tasks;
            const shell = yield* t3.orchestrator.getThreadShell(workerThreadId);
            return [
              initiativeWorkerPlacement(shell!),
              initiativeTaskStage(task!, shell),
              yield* t3.countRunning(id),
            ];
          });
          const questions = yield* lookForQuestions(FORMAT_FOUND);
          yield* questions.start();

          yield* t3.finish(worker, CHOICES);
          const asking = yield* eventSink.stream({ afterSequence: 0 }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "runtime-request.updated" && event.threadId === workerThreadId,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(questions.asked).toEqual([{ finalReply: CHOICES, earlierReplies: [] }]);
          const { runId, rootNodeId, providerThread } = worker.turn;
          const { requestId, nodeId, turnItemId } = plainTextQuestionIds(runId);
          const saved = yield* t3.orchestrator.getThreadProjection(workerThreadId);
          expect(saved.runtimeRequests).toMatchObject([
            {
              id: requestId,
              nodeId,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              resolvedAt: null,
            },
          ]);
          expect(saved.nodes.filter((node) => node.id === nodeId)).toMatchObject([
            {
              runId,
              parentNodeId: rootNodeId,
              rootNodeId,
              kind: "user_input_request",
              status: "waiting",
              countsForRun: false,
              runtimeRequestId: requestId,
            },
          ]);
          const items = saved.turnItems.filter((item) => item.type === "user_input_request");
          expect(items).toMatchObject([
            {
              id: turnItemId,
              nodeId,
              requestId,
              runId,
              providerThreadId: providerThread.id,
              status: "waiting",
              responseMode: "message",
            },
          ]);
          expect(items[0]!.questions).toEqual([
            { id: "question-1", ...FORMAT_QUESTION, allowCustomAnswer: true },
          ]);
          expect(yield* seen).toEqual([{ group: "waiting", reason: "answer" }, "needs-you", 0]);

          const wakes = Context.get(
            yield* Layer.build(DelegatedTaskQuestionReactor.layer),
            DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor,
          );
          yield* wakes.handle(asking.event);
          const told = yield* t3.turnOf(id, 2);
          expect(lastLine(told)).toBe("Which one do you want: A, B or C?");
          yield* t3.finish(told);
          yield* t3.effects.drain();
          expect(t3.turnCounts(id, workerThreadId)).toEqual([2, 1]);

          yield* answerQuestion(t3, worker.turn, "B: Drop the old one");
          const answered = yield* t3.turnOf(workerThreadId, 2);
          expect(answered.turn.message.text).toBe(
            `${FORMAT_QUESTION.context} ${FORMAT_QUESTION.question}\nB: Drop the old one`,
          );
          expect(yield* requestStatuses(t3, workerThreadId)).toEqual([[requestId, "resolved"]]);
          expect(yield* seen).toEqual([{ group: "working", reason: null }, "working", 1]);
          expect(t3.turnCounts(id)).toEqual([2]);

          yield* t3.finish(answered, "Dropped it.");
          const toldAgain = yield* t3.turnOf(id, 3);
          expect(lastLine(toldAgain)).toBe("Dropped it.");
          yield* t3.finish(toldAgain);
          yield* t3.effects.drain();
          expect(t3.turnCounts(id, workerThreadId)).toEqual([3, 2]);
        }).pipe(Effect.scoped, Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect(
  "a coordinator's question shows while its workers run, and stays until it is settled",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const question = "Do you want a PR opened?";
          const found = { header: "PR", question, options: [] };
          const answers: Array<FindWaitingQuestions> = [
            () => Effect.succeed({ questions: [found] }),
            NOTHING_FOUND,
            () => Effect.succeed({ questions: [], settled: [0] }),
          ];
          const questions = yield* lookForQuestions((input) => answers.shift()!(input));
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const first = yield* t3.turnOf(id, 1);
          const workers = [
            yield* t3.delegate(first, "Fix time zones"),
            yield* t3.delegate(first, "Add --json"),
          ];
          yield* t3.finish(first, question);
          yield* t3.effects.drain();
          yield* questions.sweep;
          const { requestId } = plainTextQuestionIds(first.turn.runId);
          const open = [[requestId, "pending"]];
          expect(yield* t3.countRunning(id)).toBe(2);
          expect(yield* requestStatuses(t3, id), "while both workers run").toEqual(open);

          yield* t3.finish(workers[0]!, "Fixed.");
          const second = yield* t3.turnOf(id, 2);
          yield* questions.sweep;
          expect(yield* requestStatuses(t3, id), "during a report").toEqual(open);
          yield* t3.finish(second, "The time zones are fixed.");
          yield* t3.effects.drain();
          yield* questions.sweep;
          expect(yield* requestStatuses(t3, id), "after a report").toEqual(open);

          yield* t3.finish(workers[1]!, "Added.");
          const last = yield* t3.turnOf(id, 3);
          const watching = { taskId: "pull-request-watch:github.com/acme/todo#1", kind: "monitor" };
          yield* reportAwaitedCommand(last, { ...watching, kind: "monitor" });
          yield* t3.finish(last, "I opened the PR myself.");
          // Until this is saved, the coordinator counts as about to be told.
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.result === "Added." &&
              payload.completionDelivery?.state === "delivered",
          );
          yield* questions.sweep;
          expect(questions.asked, "while it watches a pull request").toHaveLength(2);

          yield* Queue.offer(last.events, {
            type: "provider_thread.updated",
            driver: last.turn.providerThread.driver,
            providerThread: { ...last.turn.providerThread, pendingBackgroundTasks: [] },
          });
          // It had no such work before the watch either.
          let hasWatched = false;
          yield* t3.recorded(({ type, payload }) => {
            if (type !== "provider-thread.updated" || payload.id !== last.turn.providerThread.id)
              return false;
            const isWatching = (payload.pendingBackgroundTasks?.length ?? 0) > 0;
            hasWatched ||= isWatching;
            return hasWatched && !isWatching;
          });
          yield* questions.sweep;
          yield* questions.sweep;
          expect(questions.asked).toEqual([
            { finalReply: question, earlierReplies: [] },
            { finalReply: "The time zones are fixed.", earlierReplies: [] },
            { finalReply: "I opened the PR myself.", earlierReplies: [] },
          ]);
          expect(questions.shown).toEqual([[], [question], [question]]);
          expect(yield* requestStatuses(t3, id)).toEqual([[requestId, "decline"]]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  { what: "another agent writes", expected: "stays" },
  { what: "a schedule's turn fails", expected: "stays" },
  { what: "a schedule's turn is stopped", expected: "stays" },
  { what: "a schedule's turn asks it again", expected: "stays" },
  { what: "a schedule's turn asks something else", expected: "is joined" },
  { what: "a schedule's turn settles one of two", expected: "loses the settled part" },
  { what: "the user writes", expected: "goes" },
  { what: "the user dismisses it during the next check", expected: "is left out" },
] as const)("a coordinator's open question $expected when $what", ({ what, expected }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const first = yield* t3.turnOf(id, 1);
        yield* TestClock.adjust("1 second");
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        const version = { header: "Version", question: "Is it 2.0 or 1.9?", options: [] };
        const dismiss = dismissQuestion(t3, id, first.turn.runId).pipe(Effect.orDie);
        const next = {
          "another agent writes": NOTHING_FOUND,
          "a schedule's turn fails": NOTHING_FOUND,
          "a schedule's turn is stopped": NOTHING_FOUND,
          "a schedule's turn asks it again": FORMAT_FOUND,
          "a schedule's turn asks something else": () => Effect.succeed({ questions: [version] }),
          "a schedule's turn settles one of two": () =>
            Effect.succeed({ questions: [], settled: [0] }),
          "the user writes": NOTHING_FOUND,
          "the user dismisses it during the next check": () =>
            Effect.as(dismiss, { questions: [version] }),
        }[what];
        const isOneOfTwo = what === "a schedule's turn settles one of two";
        const questions = yield* lookForQuestions((input) =>
          input.finalReply !== CHOICES
            ? next(input)
            : Effect.succeed({
                questions: isOneOfTwo ? [FORMAT_QUESTION, version] : [FORMAT_QUESTION],
              }),
        );
        yield* questions.sweep;
        const requestOf = ({ turn }: StartedTurn) => plainTextQuestionIds(turn.runId).requestId;
        expect(yield* requestStatuses(t3, id)).toEqual([[requestOf(first), "pending"]]);

        const byAgent = what === "another agent writes";
        const byUser = what === "the user writes";
        yield* t3.send(id, "Go on", byAgent ? "agent" : byUser ? "user" : "schedule");
        const second = yield* t3.turnOf(id, 2);
        yield* questions.react(id);
        expect(yield* requestStatuses(t3, id), "during the turn").toEqual([
          [requestOf(first), byUser ? "cancel" : "pending"],
        ]);
        if (what === "a schedule's turn is stopped") yield* t3.stop(id);
        else if (what === "a schedule's turn fails") {
          yield* hitUsageLimit(second, "provider_error");
          yield* t3.runEnds(second, "failed");
        } else {
          yield* t3.finish(second, "Noted. Shall I go on?");
          yield* t3.checkpointSaved(second);
        }
        yield* t3.effects.drain();
        yield* questions.sweep;
        yield* questions.sweep;

        expect(yield* requestStatuses(t3, id)).toEqual(
          {
            stays: [[requestOf(first), "pending"]],
            "is joined": [
              [requestOf(first), "decline"],
              [requestOf(second), "pending"],
            ],
            "loses the settled part": [[requestOf(first), "pending"]],
            "is left out": [
              [requestOf(first), "cancel"],
              [requestOf(second), "pending"],
            ],
            goes: [[requestOf(first), "cancel"]],
          }[expected],
        );
        if (expected === "is left out") {
          expect(questions.shown.at(-1), "dismissed, so not to be found again").toEqual([
            FORMAT_QUESTION.question,
          ]);
        }
        const { turnItems } = yield* t3.orchestrator.getThreadProjection(id);
        const latest = turnItems.findLast((item) => item.type === "user_input_request");
        expect(latest?.questions.map(({ id, question }) => [id, question])).toEqual(
          (expected === "is joined"
            ? [FORMAT_QUESTION, version]
            : isOneOfTwo || expected === "is left out"
              ? [version]
              : [FORMAT_QUESTION]
          ).map(({ question }, index) => [`question-${index + (isOneOfTwo ? 2 : 1)}`, question]),
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("the user's message closes an open question while a later reply is still read", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const first = yield* t3.turnOf(id, 1);
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        const slow = yield* slowModel;
        const questions = yield* lookForQuestions((input) =>
          input.finalReply === CHOICES ? FORMAT_FOUND(input) : slow.answer(input),
        );
        yield* questions.sweep;
        yield* t3.send(id, "Run the nightly check", "schedule");
        const second = yield* t3.turnOf(id, 2);
        yield* t3.finish(second, "It passed.");
        yield* t3.checkpointSaved(second);
        const checking = yield* Effect.forkScoped(questions.react(id));
        yield* slow.reading;
        yield* t3.send(id, "B, please");
        yield* t3.turnOf(id, 3);
        const reacting = yield* Effect.forkScoped(questions.react(id));
        const { requestId } = plainTextQuestionIds(first.turn.runId);
        yield* t3.recorded(
          ({ type, payload }) =>
            type === "runtime-request.updated" &&
            payload.id === requestId &&
            payload.status === "resolved",
        );
        yield* slow.release;
        yield* Fiber.join(checking);
        yield* Fiber.join(reacting);
        expect(yield* requestStatuses(t3, id)).toEqual([[requestId, "cancel"]]);
      }).pipe(Effect.scoped, Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a message sent into a running turn closes the coordinator's open question at once", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const first = yield* t3.turnOf(id, 1);
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.sweep;
        yield* t3.send(id, "Run the nightly check", "schedule");
        const second = yield* t3.turnOf(id, 2);
        yield* t3.effects.drain();
        yield* questions.start();
        yield* questions.react(id);
        const { requestId } = plainTextQuestionIds(first.turn.runId);
        expect(yield* requestStatuses(t3, id)).toEqual([[requestId, "pending"]]);
        yield* t3.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId: id,
          messageId: MessageId.make("steer"),
          text: "B, please",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: second.turn.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* t3.recorded(
          ({ type, payload }) =>
            type === "runtime-request.updated" &&
            payload.id === requestId &&
            payload.status === "resolved",
        );
      }).pipe(Effect.scoped, Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a coordinator resumes after its usage limit although its question is still open", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const resumeLimited = yield* startUsageLimitRecovery;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const first = yield* t3.turnOf(id, 1);
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.sweep;

        yield* t3.send(id, "Run the nightly check", "schedule");
        const limited = yield* t3.turnOf(id, 2);
        yield* hitUsageLimit(limited);
        yield* t3.runEnds(limited, "failed");
        yield* t3.effects.drain();
        yield* resumeLimited;
        yield* TestClock.adjust("1 minute");
        yield* resumeLimited;
        const resumed = yield* t3.turnOf(id, 3);
        expect(resumed.turn.message.text).toBe("Continue where you left off.");
        yield* questions.sweep;
        expect(yield* requestStatuses(t3, id)).toEqual([
          [plainTextQuestionIds(first.turn.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("the model is asked only about an initiative's own stopped threads", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const questions = yield* lookForQuestions(NOTHING_FOUND);
        type Case = (
          started: StartedTurn,
          end: Effect.Effect<void, Error>,
        ) => Effect.Effect<unknown, Error>;
        const change = (
          { turn: { threadId } }: StartedTurn,
          command: { readonly type: string; readonly [field: string]: unknown },
        ) =>
          t3.orchestrator.dispatch({
            commandId: CommandId.make(`${command.type}:${threadId}:${JSON.stringify(command)}`),
            threadId,
            ...command,
          } as Parameters<typeof t3.orchestrator.dispatch>[0]);
        const after =
          (...commands: ReadonlyArray<Parameters<typeof change>[1]>): Case =>
          (started, end) =>
            Effect.andThen(
              end,
              Effect.forEach(commands, (command) => change(started, command)),
            );
        /** Saves a state that no agent or person in this test can bring about. */
        const save = Effect.fn("save")(function* (
          { turn: { threadId, runId } }: StartedTurn,
          build: (
            run: OrchestrationV2Run,
            now: DateTime.Utc,
          ) => Pick<OrchestrationV2DomainEvent, "type" | "payload">,
        ) {
          const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make(`saved:${runId}`),
            threadId,
            occurredAt: now,
            ...build(run, now),
          } as OrchestrationV2DomainEvent);
        });
        const run =
          (changes: Partial<OrchestrationV2Run>): Case =>
          (started, end) =>
            Effect.andThen(
              end,
              save(started, (last) => ({ type: "run.updated", payload: { ...last, ...changes } })),
            );
        const request =
          (kind: "user_input" | "command" | "auth_refresh"): Case =>
          (started, end) =>
            Effect.andThen(
              end,
              save(started, (_, now) => ({
                type: "runtime-request.updated",
                payload: {
                  id: RuntimeRequestId.make(`request:${started.turn.runId}`),
                  nodeId: started.turn.rootNodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind,
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              })),
            );
        const plan: Case = (started, end) =>
          Effect.andThen(
            end,
            save(started, ({ id: runId, threadId }) => ({
              type: "plan.updated",
              payload: {
                id: PlanId.make(`plan:${runId}`),
                threadId,
                runId,
                nodeId: started.turn.rootNodeId,
                status: "active",
                kind: "proposed_plan",
                markdown: "1. Read the file",
              },
            })),
          );
        const handoff = {
          handoffId: "handoff",
          environmentId: EnvironmentId.make("env-laptop"),
          label: "Laptop",
        };
        const shareId = GuestShareId.make("share");
        const helped =
          (left: (helper: StartedTurn) => Effect.Effect<unknown, Error>): Case =>
          (started, end) =>
            team
              .start(`Help ${started.turn.threadId}`, started)
              .pipe(Effect.flatMap(left), Effect.andThen(end));

        const checked: Record<string, Case> = {
          "just ended": (_, end) => end,
          pinned: after({ type: "thread.pin" }),
          snoozed: after({ type: "thread.snooze", snoozedUntil: "2030-01-01T00:00:00.000Z" }),
          "left a server running": (started, end) =>
            Effect.andThen(leaveCommandRunning(started, "npm run dev"), end),
          "watches a pull request": (started, end) =>
            Effect.andThen(
              reportAwaitedCommand(started, {
                taskId: "pull-request-watch:github.com/acme/todo#1",
                kind: "monitor",
              }),
              end,
            ),
          "refreshes its sign-in": request("auth_refresh"),
          "has a plan outside plan mode": plan,
          "its helper is done": (started, end) =>
            helped((helper) => t3.finish(helper))(started, end).pipe(
              Effect.andThen(t3.turnOf(started.turn.threadId, 2)),
              Effect.flatMap((woken) => t3.finish(woken)),
              Effect.andThen(
                t3.recorded(
                  ({ type, threadId, payload }) =>
                    type === "subagent.updated" &&
                    threadId === started.turn.threadId &&
                    payload.completionDelivery?.state === "delivered",
                ),
              ),
            ),
        };
        const unchecked: Record<string, Case> = {
          settled: after({ type: "thread.settle" }),
          archived: after({ type: "thread.archive" }),
          deleted: after({ type: "thread.delete" }),
          "moving away": after({
            type: "thread.handoff.update",
            expected: null,
            handoff: { state: "departing", ...handoff },
          }),
          failed: run({ status: "failed" }),
          stopped: run({ status: "interrupted" }),
          "rolled back": run({ status: "rolled_back" }),
          "running again": (started, end) =>
            Effect.andThen(end, t3.send(started.turn.threadId, "Check it", "schedule")),
          "holds a message": (started, end) =>
            Effect.andThen(
              end,
              save(started, (last) => ({
                type: "run.created",
                payload: {
                  ...last,
                  id: RunId.make(`held:${last.id}`),
                  ordinal: last.ordinal + 1,
                  userMessageId: MessageId.make(`held:${last.id}`),
                  status: "queued",
                  queueHeld: true,
                  startedAt: null,
                  completedAt: null,
                },
              })),
            ),
          "its helper runs": helped(() => Effect.void),
          "its helper waits for approval": helped((helper) =>
            t3.updateRequest(helper, "command", "pending"),
          ),
          "waits for its command": (started, end) =>
            Effect.andThen(leaveCommandRunning(started, "npm run test:slow", true), end),
          "waits for a sign-in": (started, end) =>
            Effect.andThen(
              reportAwaitedCommand(started, {
                taskId: "sign-in",
                kind: "command",
                needsUserAction: true,
              }),
              end,
            ),
          "asked with the question tool": request("user_input"),
          "waits for approval": request("command"),
          "waits for its plan's approval": (started, end) =>
            Effect.andThen(
              plan(started, end),
              change(started, { type: "thread.interaction-mode.set", interactionMode: "plan" }),
            ),
          "has a guest's message": after(
            {
              type: "thread.guest-share.open",
              shareId,
              host: "env.t3.test",
              expiresAt: "1970-01-02T00:00:00.000Z",
            },
            { type: "thread.guest-share.redeem", shareId, guestName: "Sam" },
            {
              type: "thread.guest-message.submit",
              shareId,
              guestMessageId: GuestMessageId.make("guest-message"),
              text: "Why?",
            },
          ),
          "the provider's own helper": (started, end) =>
            Effect.andThen(
              end,
              Effect.gen(function* () {
                yield* t3.resultSaved(
                  started.turn.threadId,
                  "the provider's own helper. Should I go on?",
                );
                const sql = yield* SqlClient.SqlClient;
                yield* sql`UPDATE orchestration_v2_projection_subagents
                  SET origin = 'provider_native',
                    payload_json = json_set(payload_json, '$.origin', 'provider_native')
                  WHERE child_thread_id = ${started.turn.threadId}`;
              }).pipe(Effect.provide(install.databaseLayer)),
            ),
        };
        const threadIds: Array<ThreadId> = [team.id];
        for (const [state, arrange] of Object.entries({ ...checked, ...unchecked })) {
          const started = yield* team.start(state);
          threadIds.push(started.turn.threadId);
          yield* arrange(started, t3.finish(started, `${state}. Should I go on?`));
        }
        const parent = yield* team.start("Has a worker");
        const nested = yield* team.start("Is a worker's worker", parent);
        yield* t3.finish(nested, "a worker's worker. Should I go on?");
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        yield* t3.send(ordinary, "Go");
        yield* t3.finish(yield* t3.turnOf(ordinary, 1), "ordinary. Should I go on?");
        const idle = (yield* t3.createIdle("Idle")).turn.threadId;
        const sideChat = ThreadId.make("thread:side-chat");
        yield* t3.orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("side-chat"),
          sourceThreadId: idle,
          targetThreadId: sideChat,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });
        // Another provider starts from a summary, which needs no fork of the provider's own thread.
        yield* t3.orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("side-chat-model"),
          threadId: sideChat,
          modelSelection: modelOf(codex),
        });
        yield* t3.send(sideChat, "Explain");
        yield* t3.finish(yield* t3.turnOf(sideChat, 1), "side chat. Should I go on?");
        const { id: owed } = yield* t3.create("Owed a result");
        yield* t3.send(owed, "Go");
        const telling = yield* t3.turnOf(owed, 1);
        yield* run({
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: {
              messageId: MessageId.make("result"),
              generation: 1,
              taskIds: [NodeId.make("task")],
            },
          },
        })(telling, t3.finish(telling, "a coordinator owed a result. Should I go on?"));
        threadIds.push(parent.turn.threadId, nested.turn.threadId, ordinary, idle, sideChat, owed);

        yield* questions.sweep;
        yield* Effect.forEach(threadIds, questions.react);
        expect(
          questions.asked.map(({ finalReply }) => finalReply.split(".")[0]).toSorted(),
        ).toEqual([...Object.keys(checked), "a worker's worker"].toSorted());
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect(
  "a finished worker's turn is read at most once, and not without a possible question",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const team = yield* startTeam(t3);
          const questions = yield* lookForQuestions(NOTHING_FOUND);
          const polite = "All 42 tests pass. Want me to also tidy the tests?";
          const offers = yield* team.finished("Offers more", polite);
          const reports = yield* team.finished(
            "Reports",
            "Fixed `ports?.main`. All 42 tests pass.",
          );
          const silent = yield* team.finished("Says nothing", "");
          const threadIds = [offers, reports, silent].map(({ threadId }) => threadId);
          yield* questions.sweep;
          yield* t3.finish(yield* t3.compact(offers.threadId), "Compacted. Go on?");
          yield* t3.effects.drain();
          yield* questions.sweep;
          yield* Effect.forEach(threadIds, questions.react);
          expect(questions.asked).toEqual([{ finalReply: polite, earlierReplies: [] }]);
          expect(yield* Effect.forEach(threadIds, (id) => requestStatuses(t3, id))).toEqual([
            [],
            [],
            [],
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("only the coordinator ignores a helper's duplicate before the worker settles", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const worker = yield* team.start("Import");
        const helper = yield* team.start("Check", worker);
        yield* t3.finish(team.coordinator);
        yield* t3.finish(worker);
        yield* t3.finish(helper, CHOICES);
        yield* t3.finish(yield* t3.turnOf(worker.turn.threadId, 2), CHOICES);
        yield* t3.resultDelivered(helper.turn.threadId);
        const questions = yield* lookForQuestions((input) =>
          input.openQuestions.some(({ question }) => question === FORMAT_QUESTION.question)
            ? NOTHING_FOUND(input)
            : FORMAT_FOUND(input),
        );
        yield* questions.react(helper.turn.threadId);
        yield* questions.react(worker.turn.threadId);
        const reply = yield* t3.turnOf(team.id, 2);
        yield* t3.finish(reply, CHOICES);
        yield* t3.checkpointSaved(reply);
        yield* t3.resultDelivered(worker.turn.threadId);
        yield* t3.effects.drain();
        yield* questions.react(team.id);
        expect(questions.open).toEqual([[], [FORMAT_QUESTION.question], []]);
        yield* t3.orchestrator.dispatch({
          type: "thread.settle",
          threadId: worker.turn.threadId,
          commandId: CommandId.make("close"),
        });
        yield* questions.sweep;
        expect(yield* requestStatuses(t3, team.id)).toEqual([
          [plainTextQuestionIds(reply.turn.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("an old user message protects later helper questions after the worker settles", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const worker = yield* team.start("Import");
        const helper = yield* t3.delegate(worker, "Check", codex);
        const { threadId } = helper.turn;
        const parent = worker.turn.threadId;
        yield* t3.finish(worker);
        yield* t3.finish(helper, "Checked.");
        yield* t3.finish(yield* t3.turnOf(parent, 2), "Noted.");
        yield* t3.resultDelivered(threadId);
        yield* t3.send(threadId, "Also check exports.");
        yield* t3.finish(yield* t3.turnOf(threadId, 2), "Exported.");
        yield* t3.finish(yield* t3.turnOf(parent, 3), "Noted.");
        yield* t3.resultDelivered(threadId, "Exported.");
        yield* t3.orchestrator.dispatch({
          type: "thread.settle",
          threadId: parent,
          commandId: CommandId.make("close"),
        });
        yield* TestClock.adjust("1 hour");
        yield* t3.send(threadId, "Check imports again.", "agent");
        const reply = yield* t3.turnOf(threadId, 3);
        yield* t3.finish(reply, CHOICES);
        yield* t3.checkpointSaved(reply);
        yield* t3.effects.drain();
        yield* t3.resultSaved(threadId, CHOICES);
        expect(t3.turnCounts(parent)).toEqual([3]);
        expect((yield* t3.orchestrator.getThreadShell(parent))?.settledOverride).toBe("settled");
        expect((yield* t3.tasks(parent)).map(({ delivery }) => delivery)).toEqual([
          "delivered",
          "delivered",
          "disposed",
        ]);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.react(threadId);
        yield* questions.sweep;
        expect(yield* requestStatuses(t3, threadId)).toEqual([
          [plainTextQuestionIds(reply.turn.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a restarted helper still answers the user who steered its first turn", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { continueThreadsAfterServerUpdate: true } });
      const { parent, threadId } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const worker = yield* team.start("Import files");
        const helper = yield* t3.delegate(worker, "Check files", codex);
        const { threadId, runId } = helper.turn;
        yield* t3.finish(worker);
        yield* t3.checkpointSaved(worker);
        install.unreadSteers.add(threadId);
        yield* t3.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("steer"),
          text: "What about old files?",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* t3.effects.drain();
        yield* Queue.offer(helper.events, {
          type: "steer.updated",
          driver: helper.turn.providerThread.driver,
          threadId,
          runId,
          messageId: MessageId.make("steer"),
          status: "completed",
        });
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        return { parent: worker.turn.threadId, threadId };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const resumed = yield* t3.turnOf(threadId, 2);
        yield* t3.finish(resumed, CHOICES);
        yield* t3.checkpointSaved(resumed);
        yield* t3.finish(yield* t3.turnOf(parent, 2), "Noted.");
        yield* t3.resultDelivered(threadId, CHOICES);
        yield* t3.orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle"),
          threadId: parent,
        });
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.react(threadId);
        expect(yield* requestStatuses(t3, threadId)).toEqual([
          [plainTextQuestionIds(resumed.turn.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a stopped worker leaves its helper's question open until the worker is closed", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        for (const type of ["thread.settle", "thread.archive", "thread.delete"] as const) {
          const worker = yield* team.start(type);
          const helper = yield* team.start("Check files", worker);
          const { threadId } = worker.turn;
          yield* t3.finish(worker);
          yield* t3.finish(helper, CHOICES);
          const delivery = yield* t3.turnOf(threadId, 2);
          yield* questions.react(helper.turn.threadId);
          const requestId = plainTextQuestionIds(helper.turn.runId).requestId;
          const statuses = requestStatuses(t3, helper.turn.threadId);
          expect(yield* statuses).toEqual([[requestId, "pending"]]);
          yield* t3.finish(delivery, "Noted.");
          yield* t3.resultDelivered(helper.turn.threadId);
          yield* questions.react(threadId);
          yield* questions.react(helper.turn.threadId);
          expect(yield* statuses).toEqual([[requestId, "pending"]]);
          if (type === "thread.settle") {
            yield* t3.orchestrator.dispatch({ type, commandId: CommandId.make("brief"), threadId });
            yield* t3.orchestrator.dispatch({
              type: "thread.unsettle",
              reason: "user",
              commandId: CommandId.make("reopen"),
              threadId,
            });
            yield* questions.sweep;
            expect(yield* statuses).toEqual([[requestId, "pending"]]);
          }
          yield* t3.orchestrator.dispatch({ type, commandId: CommandId.make(type), threadId });
          yield* questions.sweep;
          expect(yield* statuses).toEqual([
            [requestId, type === "thread.delete" ? "cancelled" : "cancel"],
          ]);
        }

        const worker = yield* team.start("Real requests");
        const asking = yield* team.start("Question", worker);
        const approving = yield* team.start("Approval", worker);
        yield* t3.updateRequest(asking, "user_input", "pending");
        yield* t3.updateRequest(approving, "command", "pending");
        yield* t3.finish(worker);
        yield* t3.orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-with-requests"),
          threadId: worker.turn.threadId,
        });
        yield* questions.sweep;
        for (const { turn } of [asking, approving]) {
          yield* questions.react(turn.threadId);
          expect(yield* requestStatuses(t3, turn.threadId)).toEqual([
            [`request:${turn.attemptId}`, "pending"],
          ]);
        }
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a restart skips old helper reports only while their workers are closed", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const helpers = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const worker = yield* team.start("Import files");
        const shown = yield* team.start("Check old files", worker);
        yield* t3.finish(worker);
        yield* t3.finish(shown, CHOICES);
        yield* t3.checkpointSaved(shown);
        yield* t3.resultSaved(shown.turn.threadId, CHOICES);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.react(shown.turn.threadId);
        expect(yield* requestStatuses(t3, shown.turn.threadId)).toEqual([
          [plainTextQuestionIds(shown.turn.runId).requestId, "pending"],
        ]);
        yield* t3.finish(yield* t3.turnOf(worker.turn.threadId, 2), CHOICES);
        yield* t3.resultDelivered(shown.turn.threadId);

        yield* t3.orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("close"),
          threadId: worker.turn.threadId,
        });
        const unseen = yield* Effect.forEach(
          ["thread.settle", "thread.archive", "thread.delete"] as const,
          (type) =>
            Effect.gen(function* () {
              const parent = yield* team.start(type);
              const helper = yield* team.start("Check new files", parent);
              yield* t3.finish(parent);
              yield* t3.finish(helper, CHOICES);
              yield* t3.finish(yield* t3.turnOf(parent.turn.threadId, 2), "Noted.");
              yield* t3.resultDelivered(helper.turn.threadId);
              yield* t3.orchestrator.dispatch({
                type,
                commandId: CommandId.make(type),
                threadId: parent.turn.threadId,
              });
              yield* questions.react(helper.turn.threadId);
              expect(yield* requestStatuses(t3, helper.turn.threadId)).toEqual([]);
              return { turn: helper.turn, parent: parent.turn.threadId };
            }),
        );
        yield* t3.effects.drain();
        return { shown: shown.turn, unseen };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* TestClock.adjust("18 hours");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const { shown } = helpers;
        const { turn: unseen, parent } = helpers.unseen[0]!;
        const turns = install.turns.length;
        yield* questions.sweep;
        yield* t3.effects.drain();
        expect(questions.asked).toEqual([]);
        expect(yield* requestStatuses(t3, unseen.threadId)).toEqual([]);
        expect(yield* t3.threads.hasReceipt(plainTextQuestionIds(unseen.runId).commandId)).toBe(
          false,
        );
        expect(yield* requestStatuses(t3, shown.threadId)).toEqual([
          [plainTextQuestionIds(shown.runId).requestId, "cancel"],
        ]);
        expect(install.turns).toHaveLength(turns);
        yield* t3.orchestrator.dispatch({
          type: "thread.unsettle",
          reason: "user",
          commandId: CommandId.make("reopen"),
          threadId: parent,
        });
        yield* questions.react(unseen.threadId);
        expect(yield* requestStatuses(t3, unseen.threadId)).toEqual([
          [plainTextQuestionIds(unseen.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a dismissed plain text question stays gone and an open one survives a restart", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const before = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const old = yield* team.finished("Ended 25 hours before the restart", "Old. Go on?");
        yield* TestClock.adjust("2 hours");
        const open = yield* team.finished("Stays open");
        const dismissed = yield* team.finished("Is dismissed");
        const cut = yield* team.finished("Is cut off", "Cut off. Go on?");
        yield* t3.effects.drain();
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.react(open.threadId);
        yield* questions.react(dismissed.threadId);
        const turns = install.turns.length;
        yield* dismissQuestion(t3, dismissed.threadId, dismissed.runId);
        yield* questions.react(dismissed.threadId);
        yield* t3.effects.drain();
        expect(questions.asked).toHaveLength(2);
        expect(install.turns).toHaveLength(turns);

        const slow = yield* slowModel;
        const interrupted = yield* lookForQuestions(slow.answer);
        const checking = yield* Effect.forkScoped(interrupted.react(cut.threadId));
        yield* slow.reading;
        yield* Fiber.interrupt(checking);
        return { old, open, dismissed, cut };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* TestClock.adjust("23 hours");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const { old, open, dismissed, cut } = before;
        const requestOf = ({ runId }: StartedTurn["turn"]) => plainTextQuestionIds(runId).requestId;
        yield* questions.start();
        yield* t3.recorded(
          ({ type, payload }) =>
            type === "runtime-request.updated" && payload.id === requestOf(cut),
        );
        yield* Effect.forEach([old, open, dismissed], ({ threadId }) => questions.react(threadId));
        expect(questions.asked).toEqual([{ finalReply: "Cut off. Go on?", earlierReplies: [] }]);
        const statuses = Effect.forEach([old, open, dismissed, cut], ({ threadId }) =>
          requestStatuses(t3, threadId),
        );
        expect(yield* statuses).toEqual([
          [],
          [[requestOf(open), "pending"]],
          [[requestOf(dismissed), "cancel"]],
          [[requestOf(cut), "pending"]],
        ]);

        yield* answerQuestion(t3, open, "A: Keep both formats");
        const answered = yield* t3.turnOf(open.threadId, 2);
        expect(lastLine(answered)).toBe("A: Keep both formats");
        yield* t3.send(dismissed.threadId, "Run the nightly check", "schedule");
        const nightly = yield* t3.turnOf(dismissed.threadId, 2);
        yield* t3.finish(nightly, "The nightly check passed. Go on?");
        yield* t3.recorded(
          ({ type, payload }) =>
            type === "runtime-request.updated" && payload.id === requestOf(nightly.turn),
        );
        expect(questions.asked.at(-1)).toEqual({
          finalReply: "The nightly check passed. Go on?",
          earlierReplies: [],
        });
      }).pipe(Effect.scoped, Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a refused or failed check can be repeated", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const checked = yield* team.finished("Import old files");
        const { threadId, runId } = checked;
        yield* t3.effects.drain();
        const { commandId, requestId } = plainTextQuestionIds(runId);
        const receipts = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`SELECT command_id AS "id", status
            FROM orchestration_command_receipts
            WHERE command_type IN ('plain_text_question.record', 'thread.user-input.dismiss')
            ORDER BY rowid`;
        }).pipe(Effect.provide(install.databaseLayer));
        const record = (
          expectedLatestRunId: RunId,
          { threadId, runId } = checked,
          openRequestIds: ReadonlyArray<RuntimeRequestId> = [],
        ) =>
          t3.orchestrator.dispatch({
            type: "plain_text_question.record",
            commandId: plainTextQuestionIds(runId).commandId,
            threadId,
            runId,
            expectedLatestRunId,
            whileWorkersRun: false,
            openRequestIds,
            closesOpenRequests: false,
            questions: [{ id: "question-1", ...FORMAT_QUESTION, allowCustomAnswer: true }],
          });
        const clearId = plainTextQuestionClearId(requestId);
        const clear = t3.orchestrator.dispatch({
          type: "thread.user-input.dismiss",
          commandId: clearId,
          threadId,
          requestId,
        });

        yield* Effect.flip(record(RunId.make("run:newer")));
        yield* Effect.flip(record(runId, checked, [RuntimeRequestId.make("dismissed")]));
        yield* Effect.flip(clear);
        const asking = yield* team.start("Asks with the question tool");
        yield* t3.updateRequest(asking, "user_input", "pending", false);
        yield* t3.finish(asking, CHOICES);
        const helped = yield* team.start("Has a helper");
        yield* team.start("Helps", helped);
        yield* t3.finish(helped, CHOICES);
        const queued = yield* team.finished("Has a queued message");
        const [last] = (yield* t3.orchestrator.getThreadProjection(queued.threadId)).runs;
        const next = {
          ...last!,
          id: RunId.make("run:queued"),
          ordinal: 2,
          userMessageId: MessageId.make("message:queued"),
          status: "queued",
          queueHeld: true,
          startedAt: null,
          completedAt: null,
        } as const;
        yield* projections.apply({
          id: EventId.make("queued"),
          type: "run.created",
          threadId: queued.threadId,
          runId: next.id,
          occurredAt: yield* DateTime.now,
          payload: next,
        });
        const refusal = (turn: typeof checked, latestRunId = turn.runId) =>
          Effect.match(record(latestRunId, turn), {
            onFailure: ({ _tag }) => _tag,
            onSuccess: () => "saved",
          });
        const refusals = {
          request: yield* refusal(asking.turn),
          helper: yield* refusal(helped.turn),
          queued: yield* refusal(queued, next.id),
          paused: yield* t3.initiatives
            .changeStatus({ id: team.id, action: "pause" })
            .pipe(Effect.andThen(refusal(checked))),
        };
        expect(refusals).toEqual({
          request: "OrchestratorDispatchError",
          helper: "OrchestratorDispatchError",
          queued: "OrchestratorDispatchError",
          paused: "OrchestratorInitiativeHaltedError",
        });
        for (const turn of [checked, asking.turn, helped.turn, queued]) {
          expect((yield* requestStatuses(t3, turn.threadId)).map(([id]) => id)).not.toContain(
            plainTextQuestionIds(turn.runId).requestId,
          );
        }
        yield* t3.initiatives.changeStatus({ id: team.id, action: "resume" });
        expect(yield* receipts).toEqual([]);

        // Fails each of the command's own reads in turn, until it makes no further one.
        let failures = 0;
        const recorded = yield* Effect.gen(function* () {
          let reads = 0;
          return yield* record(runId).pipe(
            Effect.provideService(BeforeOwnRead, () =>
              Effect.suspend(() =>
                ++reads === failures + 1
                  ? new ProjectionStore.ProjectionStoreReadError({
                      threadId,
                      cause: "The disk is busy.",
                    })
                  : Effect.void,
              ),
            ),
          );
        }).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              failures += 1;
              expect(yield* receipts).toEqual([]);
            }),
          ),
          Effect.retry({ times: 20 }),
        );
        expect(failures).toBeGreaterThan(0);
        expect(recorded.storedEvents.map(({ event }) => event.type).toSorted()).toEqual([
          "node.updated",
          "runtime-request.updated",
          "turn-item.updated",
        ]);
        yield* clear;
        expect(yield* requestStatuses(t3, threadId)).toEqual([[requestId, "cancel"]]);
        // The user's own dismissal is refused for good, as for any question.
        yield* Effect.flip(dismissQuestion(t3, threadId, runId));
        expect(yield* receipts).toEqual([
          { id: commandId, status: "accepted" },
          { id: clearId, status: "accepted" },
          { id: `dismiss:${runId}`, status: "rejected" },
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a new message clears a plain text question but not one from the question tool", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const byUser = yield* team.finished("Hears from the user");
        const byAgent = yield* team.finished("Hears from an agent");
        const bySchedule = yield* team.finished("Runs by itself");
        const rolledBack = yield* team.finished("Is rolled back");
        const compacted = yield* team.finished("Is compacted");
        const snoozed = yield* team.finished("Is snoozed");
        const asking = yield* team.start("Asks with the question tool");
        yield* t3.updateRequest(asking, "user_input", "pending", false);
        yield* t3.finish(asking, CHOICES);
        const plain = [byUser, byAgent, bySchedule, rolledBack, compacted, snoozed];
        yield* t3.effects.drain();
        yield* Effect.forEach(plain, ({ threadId }) => questions.react(threadId));
        const tool = asking.turn;
        const statuses = Effect.map(
          Effect.forEach([...plain, tool], ({ threadId }) => requestStatuses(t3, threadId)),
          (all) => all.map((requests) => requests.map(([, status]) => status).join()),
        );
        expect(yield* statuses).toEqual(Array.from({ length: 7 }, () => "pending"));

        yield* t3.send(byUser.threadId, "Leave it");
        yield* t3.send(byAgent.threadId, "Leave it", "agent");
        yield* t3.send(bySchedule.threadId, "Run the nightly check", "schedule");
        yield* t3.send(tool.threadId, "Leave it");
        const { runs } = yield* t3.orchestrator.getThreadProjection(rolledBack.threadId);
        yield* projections.apply({
          id: EventId.make("rolled-back"),
          type: "run.updated",
          threadId: rolledBack.threadId,
          runId: rolledBack.runId,
          occurredAt: yield* DateTime.now,
          payload: { ...runs[0]!, status: "rolled_back" },
        });
        const compacting = yield* t3.compact(compacted.threadId);
        yield* t3.queue(compacting, "Never mind");
        yield* questions.react(compacted.threadId);
        yield* t3.cancelQueued(compacted.threadId);
        yield* t3.finish(compacting);
        yield* t3.orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("snooze"),
          threadId: snoozed.threadId,
          snoozedUntil: "2030-01-01T00:00:00.000Z",
        });
        yield* t3.effects.drain();
        yield* questions.sweep;
        yield* questions.react(tool.threadId);
        const settled = ["cancel", "cancel", "cancel", "cancel", "pending", "pending", "pending"];
        expect(yield* statuses).toEqual(settled);

        yield* t3.initiatives.changeStatus({ id: team.id, action: "pause" });
        yield* questions.sweep;
        yield* Effect.flip(answerQuestion(t3, snoozed, "A: Keep both formats"));
        expect(yield* statuses).toEqual(settled);
        yield* dismissQuestion(t3, snoozed.threadId, snoozed.runId);
        expect((yield* statuses).at(-2)).toBe("cancel");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { overtaking: "the user writes", again: null },
  { overtaking: "the initiative is paused", again: "resume" },
  { overtaking: "the initiative is archived", again: null },
  { overtaking: "the user writes just before it is saved", again: null },
  { overtaking: "it is paused just before the save", again: "resume" },
] as const)("a check is thrown away when $overtaking meanwhile", ({ overtaking, again }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        yield* t3.finish(coordinator, CHOICES);
        yield* t3.effects.drain();
        const slow = yield* slowModel;
        const questions = yield* lookForQuestions(slow.answer);
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const checking = yield* questions
          .react(id)
          .pipe(Effect.provide(Logger.layer([logger])), Effect.forkScoped);
        const write = t3.send(id, "Never mind").pipe(Effect.andThen(t3.turnOf(id, 2)));
        const pause = t3.initiatives.changeStatus({ id, action: "pause" });
        const justBeforeTheSave = <A, E>(overtake: Effect.Effect<A, E>) =>
          Effect.sync(() => {
            const { dispatch } = t3.orchestrator;
            vi.spyOn(t3.orchestrator, "dispatch").mockImplementationOnce((command) =>
              overtake.pipe(Effect.orDie, Effect.andThen(dispatch(command))),
            );
          });
        yield* slow.reading;
        yield* {
          "the user writes": write,
          "the user writes just before it is saved": justBeforeTheSave(write),
          "the initiative is paused": pause,
          "it is paused just before the save": justBeforeTheSave(pause),
          "the initiative is archived": t3.initiatives.changeStatus({ id, action: "archive" }),
        }[overtaking];
        yield* slow.release;
        yield* Fiber.join(checking);
        expect(yield* requestStatuses(t3, id)).toEqual([]);
        expect(warnings).toEqual([]);

        if (again !== null) yield* t3.initiatives.changeStatus({ id, action: again });
        yield* questions.sweep;
        const { requestId } = plainTextQuestionIds(coordinator.turn.runId);
        expect(questions.asked).toHaveLength(again === null ? 1 : 2);
        expect(yield* requestStatuses(t3, id)).toEqual(
          again === null ? [] : [[requestId, "pending"]],
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a failed check leaves the thread as it was", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const { threadId, runId } = yield* team.finished("Import old files");
        yield* t3.effects.drain();
        const reason = "The model is not available.";
        const reading = yield* Deferred.make<void>();
        const answers: Array<FindWaitingQuestions> = [
          () => Effect.fail(new TextGenerationError({ operation: "test", detail: reason })),
          () => Effect.andThen(Deferred.succeed(reading, undefined), Effect.never),
          FORMAT_FOUND,
        ];
        const models: Array<unknown> = [];
        const questions = yield* lookForQuestions((input) => {
          models.push([input.modelSelection.instanceId, input.modelSelection.model]);
          return answers.shift()!(input);
        });
        const logs: Array<string> = [];
        const state = t3.orchestrator.getThreadProjection(threadId);
        const before = yield* state;
        const use = (model: string) =>
          settings.updateSettings({
            textGenerationModelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          });
        yield* use("codex-small");

        yield* Effect.gen(function* () {
          yield* questions.react(threadId);
          expect(logs.filter((log) => log.includes(reason))).toHaveLength(1);
          yield* TestClock.adjust("4 minutes");
          yield* questions.sweep;
          expect(models).toHaveLength(1);
          yield* TestClock.adjust("1 minute");
          const second = yield* Effect.forkScoped(questions.sweep);
          yield* Deferred.await(reading);
          yield* TestClock.adjust("45 seconds");
          yield* Fiber.join(second);
          expect(models).toHaveLength(2);
          yield* TestClock.adjust("1 hour");
          yield* questions.sweep;
        }).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") logs.push(NodeUtil.inspect(message, { depth: null }));
              }),
            ]),
          ),
        );
        expect(yield* state).toEqual(before);
        expect(logs.join()).not.toContain("Which one do you want");
        yield* use("codex-other");
        yield* questions.sweep;
        expect(models).toEqual([
          ["codex", "codex-small"],
          ["codex", "codex-small"],
          ["codex", "codex-other"],
        ]);
        expect(yield* requestStatuses(t3, threadId)).toEqual([
          [plainTextQuestionIds(runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker's question goes away once its pull requests finished after it", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const pullRequest = (number: number) =>
          ({ host: "github.com", repository: "acme/todo", number }) as const;
        const link = (
          { turn: { threadId } }: StartedTurn,
          number: number,
          source: "agent" | "stack-dismissed" = "agent",
        ) =>
          t3.orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`link:${threadId}:${number}`),
            threadId,
            ...pullRequest(number),
            url: `https://github.com/acme/todo/pull/${number}`,
            source,
          });
        const become = Effect.fn("become")(function* (
          { turn: { threadId } }: StartedTurn,
          number: number,
          state: "open" | "merged" | "closed",
        ) {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* t3.orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`sync:${threadId}:${number}:${state}`),
            threadId,
            ...pullRequest(number),
            snapshot: {
              state,
              title: "Import old files",
              headBranch: "import",
              baseBranch: "main",
              isDraft: false,
              updatedAt: now,
              syncedAt: now,
              mergedAt: state === "merged" ? now : null,
              closedAt: state === "open" ? null : now,
            },
            stack: null,
          });
        });
        const { id } = yield* t3.create("Asks itself");
        yield* t3.send(id, "Go");
        const threads = {
          merged: yield* team.start("Merged after"),
          closed: yield* team.start("One merged before, one closed after"),
          before: yield* team.start("Merged before"),
          half: yield* team.start("One merged after, one open"),
          unknown: yield* team.start("One merged after, one never read"),
          tool: yield* team.start("Asks with the question tool"),
          coordinator: yield* t3.turnOf(id, 1),
          unchecked: yield* team.start("Merged before the first check"),
        };
        for (const started of Object.values(threads)) yield* link(started, 1);
        yield* link(threads.merged, 2, "stack-dismissed");
        for (const name of ["closed", "half", "unknown"] as const) yield* link(threads[name], 2);
        yield* become(threads.half, 2, "open");
        yield* become(threads.closed, 1, "merged");
        yield* become(threads.before, 1, "merged");
        yield* t3.updateRequest(threads.tool, "user_input", "pending", false);
        yield* TestClock.adjust("1 minute");
        const { unchecked, ...asking } = threads;
        for (const started of Object.values(asking)) {
          yield* t3.finish(started, CHOICES);
          yield* questions.react(started.turn.threadId);
        }
        yield* t3.finish(unchecked, "Not checked yet. Merge it?");
        const statuses = Effect.all(
          Record.map(threads, ({ turn }) =>
            Effect.map(requestStatuses(t3, turn.threadId), (all) =>
              all.map(([, status]) => status).join(),
            ),
          ),
        );
        const open = Record.map(threads, (_, name) => (name === "unchecked" ? "" : "pending"));
        expect(yield* statuses).toEqual(open);

        yield* TestClock.adjust("1 minute");
        yield* become(threads.closed, 2, "closed");
        const { closed: _closed, before: _before, ...rest } = threads;
        for (const started of Object.values(rest)) yield* become(started, 1, "merged");
        yield* questions.sweep;
        // Checked for good, whatever becomes of its pull request.
        yield* become(unchecked, 1, "open");
        yield* questions.sweep;
        expect(yield* statuses).toEqual({ ...open, merged: "cancel", closed: "cancel" });
        expect(questions.asked.map(({ finalReply }) => finalReply)).toEqual(
          Array.from({ length: 6 }, () => CHOICES),
        );
        const { threadId } = threads.merged.turn;
        yield* t3.orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("auto-settle"),
          threadId,
          snapshotAt: yield* DateTime.now,
        });
        expect((yield* t3.orchestrator.getThreadShell(threadId))!.settledOverride).toBe("settled");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

const failedCheck = (detail: string, cause?: Error): ReturnType<FindWaitingQuestions> =>
  Effect.fail(new TextGenerationError({ operation: "test", detail, cause }));

it.effect.each<{
  readonly reason: string;
  readonly failure: ReturnType<FindWaitingQuestions>;
  readonly logged: ReadonlyArray<string>;
  readonly isSaveRefused?: true;
}>([
  {
    reason: "one short line",
    failure: failedCheck("The model is not available."),
    logged: ["The model is not available."],
  },
  {
    reason: "one long line",
    failure: failedCheck("a".repeat(250)),
    logged: ["a".repeat(190)],
  },
  {
    reason: "a command's whole output",
    failure: failedCheck(`Codex failed: reading prompt\n${CHOICES}\n\nERROR: No access\n \n`),
    logged: ["Codex failed: reading prompt", "ERROR: No access"],
  },
  {
    reason: "output in brackets",
    failure: failedCheck(`{\nCodex failed\n${CHOICES}\nERROR: No access\n}`),
    logged: ["Codex failed", "ERROR: No access"],
  },
  {
    reason: "output that starts and ends with a long line",
    failure: failedCheck(`${"a".repeat(250)}\n${CHOICES}\n${"b".repeat(250)}`),
    logged: ["a".repeat(190), "b".repeat(190)],
  },
  {
    reason: "a crash",
    failure: Effect.die(new Error(`The answer is broken:\n${CHOICES}\nUnexpected end`)),
    logged: ["The answer is broken:", "Unexpected end"],
  },
  {
    reason: "one line with a longer cause",
    failure: failedCheck("Codex exited", new Error(CHOICES, { cause: new Error(CHOICES) })),
    logged: ["Codex exited"],
  },
  {
    reason: "a refused save",
    failure: Effect.succeed({ questions: [FORMAT_QUESTION] }),
    logged: ["constraint failed"],
    isSaveRefused: true,
  },
])(
  "a failed check never logs what the agent wrote: $reason",
  ({ failure, logged, isSaveRefused }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId } = yield* (yield* startTeam(t3)).finished("Import old files");
          const questions = yield* lookForQuestions(() => failure);
          const logs: Array<string> = [];
          const warnings: Array<string> = [];
          const logger = Logger.make(({ logLevel, message }) => {
            const log = NodeUtil.inspect(message, { depth: null });
            logs.push(log);
            if (logLevel === "Warn") warnings.push(log);
          });
          if (isSaveRefused) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TRIGGER refuse_save BEFORE INSERT ON orchestration_command_receipts
              WHEN NEW.command_type = 'plain_text_question.record'
              BEGIN SELECT RAISE(ABORT, 'refused'); END`;
            }).pipe(Effect.provide(install.databaseLayer));
          }
          yield* questions.react(threadId).pipe(Effect.provide(Logger.layer([logger])));
          const tooLong = ["a", "b"].map((letter) => letter.repeat(201));
          const found = (parts: ReadonlyArray<string>, among: ReadonlyArray<string>) =>
            parts.filter((part) => part !== "" && among.join("\n").includes(part));
          expect(found(logged, warnings)).toEqual(logged);
          expect(found([...CHOICES.split("\n"), ...tooLong], logs)).toEqual([]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect(
  "two slow checks hold up a third one and a second look, but not clearing an old question",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const team = yield* startTeam(t3);
          const found = yield* team.finished("Import old files");
          yield* (yield* lookForQuestions(FORMAT_FOUND)).react(found.threadId);
          const [first, second] = [yield* slowModel, yield* slowModel];
          const answers = [first.answer, second.answer];
          const questions = yield* lookForQuestions((input) =>
            (answers.shift() ?? NOTHING_FOUND)(input),
          );
          const waiting = [
            yield* team.finished("Asks first", "The first one?"),
            yield* team.finished("Asks second", "The second one?"),
            yield* team.finished("Asks third", "The third one?"),
            yield* team.finished("Hears from the user", "The fourth one?"),
          ];
          const check = Effect.forEach(({ threadId }: (typeof waiting)[number]) =>
            Effect.forkScoped(questions.react(threadId)),
          );
          const reading = yield* check(waiting.slice(0, 2));
          yield* first.reading;
          yield* second.reading;
          const held = yield* check(waiting.slice(2));
          const again = yield* Effect.forkScoped(questions.sweep);
          yield* t3.send(found.threadId, "Leave it");
          yield* t3.turnOf(found.threadId, 2);
          yield* questions.react(found.threadId);
          expect(yield* requestStatuses(t3, found.threadId)).toEqual([
            [plainTextQuestionIds(found.runId).requestId, "cancel"],
          ]);
          const overtaken = waiting[3]!.threadId;
          yield* t3.send(overtaken, "Never mind");
          yield* t3.turnOf(overtaken, 2);
          expect(questions.asked).toHaveLength(2);
          yield* first.release;
          yield* second.release;
          yield* Effect.forEach([...reading, ...held, again], Fiber.join);
          expect(questions.asked.map(({ finalReply }) => finalReply).toSorted()).toEqual([
            "The first one?",
            "The second one?",
            "The third one?",
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([true, false])(
  "a worker's plain text question outlasts turns the user didn't start, supervised=%s",
  (supervised) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const team = yield* startTeam(t3);
          const runs = yield* InitiativeRunStore.InitiativeRunStore;
          const runId = InitiativeRunId.make("run");
          yield* runs.open({ runId, initiativeId: team.id, goal: "Clean up", supervised });
          const questions = yield* lookForQuestions(FORMAT_FOUND);
          const notify = (threadId: ThreadId) =>
            t3.orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`notice:${threadId}`),
              threadId,
              messageId: MessageId.make(`notice:${threadId}`),
              text: "Checks passed",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "monitor" },
                outcome: "updated",
                summary: "Checks passed",
              },
            });
          for (const [task, startTurn] of [
            ["Told by T3", notify],
            ["Told by an agent", (id: ThreadId) => t3.send(id, "Checks passed", "agent")],
            ["Told by a schedule", (id: ThreadId) => t3.send(id, "Checks passed", "schedule")],
          ] as const) {
            const { threadId, runId: asking } = yield* team.finished(task);
            yield* questions.react(threadId);
            const { requestId } = plainTextQuestionIds(asking);
            expect(yield* requestStatuses(t3, threadId)).toEqual([[requestId, "pending"]]);
            yield* startTurn(threadId);
            const next = yield* t3.turnOf(threadId, 2);
            yield* questions.react(threadId);
            expect(yield* requestStatuses(t3, threadId)).toEqual([
              [requestId, supervised ? "pending" : "cancel"],
            ]);
            if (!supervised) continue;
            yield* t3.finish(next, "Noted.");
            yield* t3.send(threadId, "Use CSV");
            yield* t3.turnOf(threadId, 3);
            yield* questions.react(threadId);
            expect(yield* requestStatuses(t3, threadId)).toEqual([[requestId, "cancel"]]);
          }
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

/** Asks through the provider's question tool, without waiting for the answer. */
const askWithTool = Effect.fn("askWithTool")(function* (
  t3: TestServer,
  { turn, events }: StartedTurn,
  question: string,
) {
  const now = yield* DateTime.now;
  const driver = turn.providerThread.driver;
  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  const id = RuntimeRequestId.make(`question:${turn.attemptId}`);
  yield* Queue.offerAll(events, [
    {
      type: "runtime_request.updated",
      driver,
      threadId: turn.threadId,
      runtimeRequest: {
        id,
        nodeId: turn.rootNodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    },
    {
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: TurnItemId.make(`item:${id}`),
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turn.runOrdinal * 100 + 3,
        type: "user_input_request",
        status: "waiting",
        title: null,
        requestId: id,
        questions: [{ id: "tool-question", header: "Files", question, options: [] }],
        responseMode: "message",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
  ]);
  yield* t3.recorded(
    ({ type, payload }) =>
      type === "turn-item.updated" &&
      payload.type === "user_input_request" &&
      payload.requestId === id,
  );
});

/** A coordinator that has heard its worker's question and ended its turn with this reply. */
const heardQuestion = Effect.fn("heardQuestion")(function* (t3: TestServer, reply: string) {
  const { id } = yield* t3.create("Todo cleanup");
  yield* t3.send(id, "Go");
  const first = yield* t3.turnOf(id, 1);
  const worker = yield* t3.delegate(first, "Import old files");
  yield* t3.finish(first);
  yield* t3.finish(worker, CHOICES);
  const told = yield* t3.turnOf(id, 2);
  yield* t3.finish(told, reply);
  yield* Effect.forEach([worker, told], t3.checkpointSaved);
  yield* t3.resultDelivered(worker.turn.threadId);
  return { id, worker: worker.turn, told: told.turn };
});

it.effect("a coordinator that repeats its worker's question doesn't ask the user again", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const slow = yield* slowModel;
        const repeated = "The worker needs you to choose: A, B or C?";
        const unrelated = "Is this one unrelated?";
        const repeatRead = yield* Deferred.make<void>();
        const unrelatedRead = yield* Deferred.make<void>();
        const questions = yield* lookForQuestions((input) =>
          input.finalReply === CHOICES
            ? slow.answer(input)
            : Effect.andThen(
                Deferred.succeed(
                  input.finalReply === repeated ? repeatRead : unrelatedRead,
                  undefined,
                ),
                NOTHING_FOUND(input),
              ),
        );
        yield* questions.start();
        const { id, worker } = yield* heardQuestion(t3, repeated);
        yield* slow.reading;
        // Once a turn that ended later is read, the coordinator's was passed over.
        const { id: other } = yield* t3.create("Unrelated");
        yield* t3.send(other, "Go");
        yield* t3.finish(yield* t3.turnOf(other, 1), unrelated);
        yield* Deferred.await(unrelatedRead);
        const replies = () => questions.asked.map(({ finalReply }) => finalReply);
        expect(replies(), "while the worker's check runs").toEqual([CHOICES, unrelated]);

        yield* slow.release;
        yield* Deferred.await(repeatRead).pipe(
          Effect.timeoutOption("20 seconds"),
          TestClock.withLive,
        );
        expect(replies(), "without a sweep").toEqual([CHOICES, unrelated, repeated]);
        expect(questions.open).toEqual([[], [], [FORMAT_QUESTION.question]]);
        yield* questions.react(id);
        yield* questions.sweep;
        expect(questions.asked).toHaveLength(3);
        expect(yield* requestStatuses(t3, id)).toEqual([]);
        expect(yield* requestStatuses(t3, worker.threadId)).toEqual([
          [plainTextQuestionIds(worker.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.scoped, Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a coordinator's question shows when its worker's check failed", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const question = "Should I drop the old format?";
        const answers: Array<FindWaitingQuestions> = [
          () => Effect.fail(new TextGenerationError({ operation: "test", detail: "Offline" })),
          () => Effect.succeed({ questions: [{ header: "Format", question, options: [] }] }),
          NOTHING_FOUND,
        ];
        const questions = yield* lookForQuestions((input) => answers.shift()!(input));
        const { id, worker, told } = yield* heardQuestion(t3, question);
        yield* questions.react(worker.threadId);
        yield* questions.react(id);
        yield* TestClock.adjust("5 minutes");
        yield* questions.sweep;
        expect(questions.asked.map(({ finalReply }) => finalReply)).toEqual([
          CHOICES,
          question,
          CHOICES,
        ]);
        expect(questions.open).toEqual([[], [], [question]]);
        expect(yield* requestStatuses(t3, id)).toEqual([
          [plainTextQuestionIds(told.runId).requestId, "pending"],
        ]);
        expect(yield* requestStatuses(t3, worker.threadId)).toEqual([]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { finds: "nothing new", saved: 0 },
  { finds: "a question while another one opens", saved: 1 },
])("a check that a question overtook is repeated once and finds $finds", ({ saved }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const parent = yield* team.start("Import old files");
        const [sibling, checked] = [
          yield* team.start("Read the dates", parent),
          yield* team.start("Read the names", parent),
        ];
        yield* t3.finish(sibling, CHOICES);
        yield* (yield* lookForQuestions(FORMAT_FOUND)).react(sibling.turn.threadId);
        yield* t3.updateRequest(parent, "command", "pending");
        yield* t3.finish(checked, CHOICES);
        const slow = yield* slowModel;
        const answers: Array<FindWaitingQuestions> = [
          slow.answer,
          saved === 0
            ? NOTHING_FOUND
            : (input) =>
                askWithTool(t3, parent, "And empty files?").pipe(
                  Effect.orDie,
                  Effect.andThen(FORMAT_FOUND(input)),
                ),
        ];
        const questions = yield* lookForQuestions((input) =>
          (answers.shift() ?? NOTHING_FOUND)(input),
        );
        const { threadId, runId } = checked.turn;
        const checking = yield* Effect.forkScoped(questions.react(threadId));
        yield* slow.reading;
        yield* askWithTool(t3, team.coordinator, "Which files may I drop?");
        yield* slow.release;
        yield* Fiber.join(checking);
        yield* questions.react(threadId);
        // Neither its sibling's question nor its parent's approval counts.
        expect(questions.open).toEqual([[], ["Which files may I drop?"]]);
        expect(yield* requestStatuses(t3, threadId)).toEqual(
          saved === 0 ? [] : [[plainTextQuestionIds(runId).requestId, "pending"]],
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("archiving stops the work and unarchiving brings everything back", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.initiatives.setInstructions({ id, instructions: "No new dependencies" });
        const { memoryRevision } = yield* t3.details(id);
        yield* t3.initiatives.saveMemory({ id, text: "Use UTC", expectedRevision: memoryRevision });
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        const saved = Effect.all({
          details: t3.details(id),
          workers: t3.workers(id),
          chat: Effect.map(t3.orchestrator.getThreadProjection(id), ({ messages }) =>
            messages.map(({ text }) => text),
          ),
        });
        const before = yield* saved;

        expect((yield* t3.initiatives.changeStatus({ id, action: "archive" })).status).toBe(
          "archived",
        );
        const runs = yield* Effect.forEach([coordinator, worker], ({ turn }) =>
          Effect.map(t3.orchestrator.getThreadProjection(turn.threadId), (projection) =>
            projection.runs.map(({ status }) => status),
          ),
        );
        expect(runs).toEqual([["interrupted"], ["interrupted"]]);
        expect((yield* t3.list).map(({ status }) => status)).toEqual(["archived"]);
        // The worker's own thread is not archived, so only the initiative refuses this.
        expect((yield* t3.send(worker.turn.threadId, "Carry on").pipe(Effect.flip)).message).toBe(
          "This initiative is archived. Unarchive it to continue.",
        );

        expect((yield* t3.initiatives.changeStatus({ id, action: "unarchive" })).status).toBe(
          "active",
        );
        yield* t3.effects.drain();
        expect(install.turns).toHaveLength(2);
        expect(yield* saved).toEqual(before);
        yield* t3.send(worker.turn.threadId, "Carry on");
        expect((yield* t3.turnOf(worker.turn.threadId, 2)).turn.message.text).toBe("Carry on");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { busy: "a worker on its task", onTask: true, nested: false, helperDone: false },
  { busy: "a worker on a scheduled message", nested: false, helperDone: false },
  { busy: "a worker's own worker", nested: true, helperDone: false },
  { busy: "an idle worker's own busy worker", nested: true, helperDone: true },
  { busy: "a worker's awaited command", nested: false, helperDone: false, awaitsCommand: true },
])(
  "the coordinator cannot be archived as a thread over $busy",
  ({ onTask, nested, helperDone, awaitsCommand }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          /** Leaves the thread idle with its delegated task done, and work running below it. */
          const leaveBusy = Effect.fn("leaveBusy")(function* (threadId: ThreadId) {
            yield* t3.send(threadId, "Go");
            const parent = yield* t3.turnOf(threadId, 1);
            const worker = yield* t3.delegate(parent, "Fix time zones");
            yield* t3.finish(parent);
            if (onTask) return worker;
            yield* t3.finish(worker, "Fixed.");
            yield* t3.finish(yield* t3.turnOf(threadId, 2));
            yield* t3.send(worker.turn.threadId, "Check the tests too", "schedule");
            const again = yield* t3.turnOf(worker.turn.threadId, 2);
            if (awaitsCommand) {
              yield* reportAwaitedCommand(again);
              yield* t3.finish(again);
            }
            if (!nested) return again;
            const helper = yield* t3.delegate(again, "Check the slow tests");
            yield* t3.finish(again);
            if (!helperDone) return helper;
            yield* t3.finish(helper, "They pass.");
            yield* t3.finish(yield* t3.turnOf(worker.turn.threadId, 3));
            yield* t3.send(helper.turn.threadId, "Check them again", "schedule");
            return yield* t3.turnOf(helper.turn.threadId, 2);
          });
          const archiveThread = (threadId: ThreadId) =>
            t3.orchestrator.dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`archive:${threadId}`),
              threadId,
            });
          const ordinary = ThreadId.make("thread:ordinary");
          yield* t3.createOrdinaryThread(ordinary);
          yield* leaveBusy(ordinary);
          const refusalOf = (threadId: ThreadId) =>
            archiveThread(threadId).pipe(
              Effect.flip,
              Effect.map((refused) => ("cause" in refused ? refused.cause : refused)),
            );
          // An ordinary chat waits only for the tasks it delegated itself.
          if (onTask) {
            expect(yield* refusalOf(ordinary)).toBe(
              "Thread thread:ordinary has running delegated tasks. Wait for them or cancel them before archiving.",
            );
          } else {
            yield* archiveThread(ordinary);
          }

          const { id } = yield* t3.create("Todo cleanup");
          const running = yield* leaveBusy(id);

          expect(yield* refusalOf(id)).toBe(
            "This chat runs an initiative with active workers. Archive it from the initiative's Overview, which stops them first.",
          );
          expect((yield* t3.list).map(({ status }) => status)).toEqual(["active"]);

          expect((yield* t3.initiatives.changeStatus({ id, action: "archive" })).status).toBe(
            "archived",
          );
          expect(yield* t3.runningIn(running.turn.threadId)).toEqual([]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect(
  "the coordinator cannot be archived as a thread over a worker's message that is yet to start",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          yield* t3.finish(coordinator);
          yield* t3.finish(worker, "Fixed.");
          yield* t3.finish(yield* t3.turnOf(id, 2));

          const { threadId } = worker.turn;
          yield* t3.send(threadId, "Check the tests too", "schedule");
          const again = yield* t3.turnOf(threadId, 2);
          yield* t3.send(threadId, "Update the changelog", "schedule", "queue_after_active");
          // The message stays queued, though nobody holds it back.
          const failedToStart = yield* Deferred.make<void>();
          install.beforeRead.set(
            `canStartQueuedRun:${threadId}`,
            Deferred.succeed(failedToStart, undefined).pipe(
              Effect.andThen(Effect.die("disk I/O error")),
            ),
          );
          yield* t3.finish(again);
          yield* Deferred.await(failedToStart);
          const { runs } = yield* t3.orchestrator.getThreadProjection(threadId);
          expect(runs.map(({ status }) => status)).toEqual(["completed", "completed", "queued"]);
          const refused = yield* t3.orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make("archive-coordinator"),
              threadId: id,
            })
            .pipe(Effect.flip);
          expect("cause" in refused ? refused.cause : refused).toBe(
            "This chat runs an initiative with active workers. Archive it from the initiative's Overview, which stops them first.",
          );
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("deleting an initiative keeps its workers' branches and worktrees", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const kept = yield* t3.create("Release");
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        const { thread } = yield* t3.orchestrator.getThreadProjection(worker.turn.threadId);
        yield* t3.finish(coordinator);
        yield* t3.finish(worker, "Fixed.");
        yield* t3.finish(yield* t3.turnOf(id, 2));

        yield* t3.initiatives.delete(id);
        yield* t3.effects.drain();
        expect(yield* t3.list).toEqual([kept]);
        const deleted = yield* Effect.forEach([id, worker.turn.threadId], t3.isDeleted);
        expect(deleted).toEqual([true, true]);
        expect(yield* fs.exists(`${thread.worktreePath}/README.md`)).toBe(true);
        expect(
          yield* t3.git(
            install.checkout,
            "branch",
            "--list",
            "--format=%(refname:short)",
            thread.branch!,
          ),
        ).toBe(thread.branch);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker added while its initiative is being deleted is deleted too", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const worker = yield* t3.delegate(yield* t3.turnOf(id, 1), "Fix time zones");
        const { threadId } = worker.turn;

        install.beforeRead.set(
          `getThreadAttachmentIds:${id}`,
          new ProjectionStore.ProjectionStoreReadError({ threadId: id }),
        );
        yield* t3.initiatives.delete(id).pipe(Effect.flip);
        install.beforeRead.clear();
        // The delete that failed left the initiative working.
        yield* t3.requestWorker(worker, "Find the dates");

        const adding = yield* install.holdAt("getRunProviderRecords", threadId);
        const [, added] = yield* t3.overtake(
          adding,
          t3.requestWorker(worker, "Find the clocks"),
          t3.initiatives.delete(id),
        );
        // Refused, or accepted and then deleted with the rest.
        const accepted =
          added._tag === "Failure"
            ? []
            : added.value.storedEvents.flatMap(({ event }) =>
                event.type === "thread.created" ? [event.threadId] : [],
              );
        const helpers = (yield* t3.workers(threadId)).flatMap(({ childThreadId }) =>
          childThreadId === null ? [] : [childThreadId],
        );
        const all = new Set([id, threadId, ...helpers, ...accepted]);
        expect(
          yield* Effect.filter(all, (one) => Effect.map(t3.isDeleted(one), (gone) => !gone)),
        ).toEqual([]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("every initiative is back after a restart, and paused stays under archived", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const everything = Effect.fn("everything")(function* (
        t3: Effect.Success<ReturnType<typeof useServer>>,
      ) {
        const list = yield* t3.list;
        return {
          list,
          details: yield* Effect.forEach(list, ({ id }) => t3.details(id)),
          workers: yield* Effect.forEach(list, ({ id }) => t3.workers(id)),
        };
      });
      const before = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        for (const name of ["A active", "B paused", "C archived while paused"]) {
          const { id } = yield* t3.create(name, { goal: `Goal of ${name}` });
          yield* t3.initiatives.setInstructions({ id, instructions: `Rules of ${name}` });
          const { memoryRevision } = yield* t3.details(id);
          yield* t3.initiatives.saveMemory({
            id,
            text: `Notes of ${name}\n`,
            expectedRevision: memoryRevision,
          });
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, `Work on ${name}`);
          yield* t3.finish(coordinator);
          yield* t3.finish(worker, "Done.");
          yield* t3.finish(yield* t3.turnOf(id, 2));
          if (name !== "A active") yield* t3.initiatives.changeStatus({ id, action: "pause" });
          if (name.startsWith("C")) yield* t3.initiatives.changeStatus({ id, action: "archive" });
        }
        return yield* everything(t3);
      }).pipe(Effect.provide(install.server({ restarted: false })));
      expect(before.list.map(({ name, status }) => [name, status])).toEqual([
        ["A active", "active"],
        ["B paused", "paused"],
        ["C archived while paused", "archived"],
      ]);
      expect(before.workers.map((workers) => workers.map(({ prompt }) => prompt))).toEqual([
        ["Work on A active"],
        ["Work on B paused"],
        ["Work on C archived while paused"],
      ]);

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        expect(yield* everything(t3)).toEqual(before);
        const archived = before.list[2]!.id;
        expect(
          (yield* t3.initiatives.changeStatus({ id: archived, action: "unarchive" })).status,
        ).toBe("paused");
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

const lastLine = ({ turn }: StartedTurn) => turn.message.text.split("\n").at(-1);

it.effect("T3 Code starts a worker for a coordinator that is idle, and for one in a turn", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const coordinator = yield* t3.createIdle("Todo cleanup");
        const { threadId: id, runId } = coordinator.turn;
        /** What the coordinator's agent and a client are told when they delegate in that turn. */
        const delegateIn = Effect.fn("delegateIn")(function* (started: StartedTurn, task: string) {
          const byAgent = yield* t3.agents
            .delegateTask(scopeOf(started), { task, mode: "async" })
            .pipe(
              Effect.match({ onSuccess: () => "started", onFailure: ({ message }) => message }),
            );
          const byClient = yield* t3.requestWorker(started, task).pipe(
            Effect.match({
              onSuccess: () => "started",
              onFailure: (error) => ("cause" in error ? error.cause : error),
            }),
          );
          return [byAgent, byClient];
        });
        const refused = [
          "Delegated tasks require an active run owned by this MCP provider session.",
          `Parent run ${runId} is not active.`,
        ];
        expect(yield* delegateIn(coordinator, "Fix time zones")).toEqual(refused);
        expect(yield* t3.workers(id)).toEqual([]);

        const brief = "Due dates are a day off.\n\nhttps://linear.app/acme/issue/TODO-1";
        const first = yield* t3.startWorker(id, "Fix time zones", { brief });
        const worker = yield* t3.turnOf(first.workerThreadId, 1);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, first.workerThreadId)).toEqual([1, 1]);
        expect(yield* t3.workers(id)).toEqual([
          { childThreadId: first.workerThreadId, prompt: brief },
        ]);
        const { thread } = yield* t3.orchestrator.getThreadProjection(first.workerThreadId);
        expect(thread.title).toBe("Fix time zones");
        // Two lines above every delegated brief say which thread it comes from.
        expect(worker.turn.message.text.split("\n").slice(2).join("\n")).toBe(brief);
        expect(worker.turn.runtimePolicy.initiative?.role).toBe("worker");
        // The coordinator's own agent is still not at work.
        expect(yield* delegateIn(coordinator, "Update the docs")).toEqual(refused);

        yield* t3.finish(worker, "Due dates now use UTC.");
        const woken = yield* t3.turnOf(id, 2);
        expect(lastLine(woken)).toBe("Due dates now use UTC.");

        const second = yield* t3.startWorker(id, "Add --json");
        const other = yield* t3.turnOf(second.workerThreadId, 1);
        const places = yield* Effect.forEach([worker, other], ({ turn }) =>
          fs.realPath(turn.runtimePolicy.cwd!),
        );
        expect(new Set([install.checkout, ...places]).size).toBe(3);
        yield* t3.finish(woken);
        yield* t3.finish(other, "Added.");
        const wokenAgain = yield* t3.turnOf(id, 3);
        expect(lastLine(wokenAgain)).toBe("Added.");
        // Such a worker would be taken for one that T3 Code started.
        const withOwnId = yield* t3
          .requestWorker(wokenAgain, "Fix links", undefined, "initiative-worker-start:mine")
          .pipe(Effect.match({ onSuccess: () => "started", onFailure: () => "refused" }));
        expect([withOwnId, (yield* t3.workers(id)).length]).toEqual(["refused", 2]);
        const byCoordinator = yield* t3.delegate(wokenAgain, "Update the changelog");
        yield* t3.finish(wokenAgain);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, first.workerThreadId, second.workerThreadId)).toEqual([3, 1, 1]);
        expect(yield* t3.runningIn(byCoordinator.turn.threadId)).toHaveLength(1);
        expect(yield* delegateIn(wokenAgain, "Update the changelog")).toEqual([
          "started",
          "started",
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { halt: "pause", lift: "resume", reason: "paused", advice: "Resume" },
  { halt: "archive", lift: "unarchive", reason: "archived", advice: "Unarchive" },
] as const)(
  "T3 Code starts no worker after an idle $halt, and the same start works after $lift",
  ({ halt, lift, reason, advice }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const earlier = yield* t3.delegate(coordinator, "Write the release notes");
          yield* t3.finish(coordinator);
          yield* t3.effects.drain();
          const results = Effect.map(t3.orchestrator.getThreadProjection(id), ({ subagents }) =>
            subagents.map(({ childThreadId, completionDelivery }) => ({
              childThreadId,
              delivery: completionDelivery?.state,
            })),
          );
          yield* t3.initiatives.changeStatus({ id, action: halt });
          yield* t3.runEnds(earlier, "interrupted");
          const refused = yield* t3.startWorker(id, "Fix time zones").pipe(Effect.flip);
          const message = `This initiative is ${reason}. ${advice} it to continue.`;
          expect(refused).toMatchObject({ reason, message, commandIdSpent: false });
          const disposed = { childThreadId: earlier.turn.threadId, delivery: "disposed" };
          expect(yield* results).toEqual([disposed]);

          yield* t3.initiatives.changeStatus({ id, action: lift });
          // The user's click comes in after the checks, while the start still fetches.
          const { dispatch } = t3.threads;
          using _dispatch = vi
            .spyOn(t3.threads, "dispatch")
            .mockImplementationOnce((command) =>
              t3.initiatives
                .changeStatus({ id, action: halt })
                .pipe(Effect.orDie, Effect.andThen(dispatch(command))),
            );
          const late = yield* t3.startWorker(id, "Fix time zones").pipe(Effect.flip);
          expect(late).toMatchObject({ reason, message, commandIdSpent: false });
          expect(yield* results).toEqual([disposed]);
          yield* t3.initiatives.changeStatus({ id, action: lift });
          const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones");
          yield* t3.finish(yield* t3.turnOf(workerThreadId, 1), "Fixed.");
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === workerThreadId &&
              payload.completionDelivery !== undefined,
          );
          expect(yield* results).not.toContainEqual({
            childThreadId: workerThreadId,
            delivery: "disposed",
          });
          const woken = yield* t3.turnOf(id, 2);
          expect(lastLine(woken)).toBe("Fixed.");
          expect(woken.turn.message.text).not.toContain("Write the release notes");
          yield* t3.finish(woken);
          yield* t3.effects.drain();
          expect(yield* results).toContainEqual(disposed);
          expect(t3.turnCounts(id, earlier.turn.threadId, workerThreadId)).toEqual([2, 1, 1]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each(
  [
    { halt: "pause", lift: "resume", startedBy: "Written.", toldOfStop: true },
    { halt: "archive", lift: "unarchive", startedBy: "What is next?", toldOfStop: false },
  ].flatMap((row) => [
    { ...row, start: false, when: "alone" },
    { ...row, start: true, when: "beside a worker T3 Code started" },
    {
      ...row,
      start: false,
      when: "with a command ID like T3 Code's own",
      commandId: "initiative-worker-start:carry-on",
    },
  ]) as ReadonlyArray<{
    readonly halt: "pause" | "archive";
    readonly lift: "resume" | "unarchive";
    readonly startedBy: string;
    readonly toldOfStop: boolean;
    readonly start: boolean;
    readonly when: string;
    readonly commandId?: string;
  }>,
)(
  "a message to an ordinary worker after $halt and $lift ends the same $when",
  ({ halt, lift, startedBy, toldOfStop, start, commandId }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const ordinary = yield* t3.delegate(coordinator, "Write the release notes");
          const { threadId } = ordinary.turn;
          const quiet = yield* t3.delegate(coordinator, "Check the links");
          yield* t3.finish(coordinator);
          yield* t3.initiatives.changeStatus({ id, action: halt });
          for (const { turn } of [ordinary, quiet]) {
            yield* t3.recorded(
              ({ type, payload }) =>
                type === "subagent.updated" &&
                payload.childThreadId === turn.threadId &&
                payload.status === "interrupted",
            );
          }
          yield* t3.initiatives.changeStatus({ id, action: lift });
          yield* t3.send(threadId, "Carry on", "user", "start_immediately", commandId);
          const followUp = yield* t3.turnOf(threadId, 2);
          const started = start ? yield* t3.startWorker(id, "Fix time zones") : null;
          yield* t3.finish(followUp, "Written.");
          yield* t3.resultSaved(threadId, "Written.");
          const wakes = (yield* t3.tasks(id)).some(
            ({ status, delivery }) => status === "completed" && delivery !== "disposed",
          );
          if (!wakes) yield* t3.send(id, "What is next?");
          const next = yield* t3.turnOf(id, 2);
          expect({
            startedBy: lastLine(next),
            toldOfStop: next.turn.message.text.includes("Stop on this thread also stopped"),
          }).toEqual({ startedBy, toldOfStop });
          yield* t3.finish(next);
          if (started !== null) {
            yield* t3.finish(yield* t3.turnOf(started.workerThreadId, 1), "Fixed.");
            const woken = yield* t3.turnOf(id, 3);
            expect(lastLine(woken)).toBe("Fixed.");
            yield* t3.finish(woken);
          }
          yield* t3.effects.drain();
          expect(t3.turnCounts(id)).toEqual([start ? 3 : 2]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("a start after a pause leaves a worker the user stopped before it alone", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const stopped = yield* t3.delegate(coordinator, "Fix time zones");
        yield* t3.stop(stopped.turn.threadId);
        yield* t3.runEnds(stopped, "interrupted");
        // The coordinator is still in its turn, so nobody has told it about the stop yet.
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* t3.runEnds(coordinator, "interrupted");
        yield* t3.initiatives.changeStatus({ id, action: "resume" });

        const { workerThreadId } = yield* t3.startWorker(id, "Add --json");
        const worker = yield* t3.turnOf(workerThreadId, 1);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, stopped.turn.threadId, workerThreadId)).toEqual([1, 1, 1]);
        yield* t3.finish(worker, "Added.");
        const woken = yield* t3.turnOf(id, 2);
        expect(lastLine(woken)).toBe("Added.");
        yield* t3.finish(woken);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, stopped.turn.threadId, workerThreadId)).toEqual([2, 1, 1]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a Stop ends only the workers that were started before it", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const before = yield* t3.delegate(coordinator, "Fix time zones");
        // The coordinator's own stop has to end before its workers are stopped.
        const stopping = yield* install.holdStopOf(id);
        yield* t3.stop(id);
        const { workerThreadId } = yield* t3.startWorker(id, "Add --json");
        const after = yield* t3.turnOf(workerThreadId, 1);
        yield* stopping.release;
        yield* t3.runEnds(coordinator, "interrupted");
        yield* t3.runEnds(before, "interrupted");
        // A thread's effects run in order, so the Stop is done with every worker before this turn.
        yield* t3.send(id, "Carry on");
        const next = yield* t3.turnOf(id, 2);
        expect((yield* t3.runningIn(workerThreadId)).map((run) => run.id)).toEqual([
          after.turn.runId,
        ]);
        yield* t3.finish(next);
        yield* t3.effects.drain();
        const { turnItems } = yield* t3.orchestrator.getThreadProjection(id);
        const cards = turnItems.flatMap((item) =>
          item.type === "subagent" ? [`${item.childThreadId}: ${item.status}`] : [],
        );
        expect(cards).toEqual([
          `${before.turn.threadId}: interrupted`,
          `${workerThreadId}: running`,
        ]);
        const shell = yield* t3.threads.getThreadShell(id);
        expect(
          shell?.pendingBackgroundTasks?.map((task) =>
            task.kind === "subagent" ? task.childThreadId : task.kind,
          ),
        ).toEqual([workerThreadId]);

        yield* t3.stop(id);
        yield* t3.runEnds(after, "interrupted");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker that finishes while its coordinator is still stopping is reported", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const initiative = yield* t3.create("Todo cleanup");
        yield* t3.send(initiative.id, "Go");
        const coordinator = yield* t3.turnOf(initiative.id, 1);
        const stopping = yield* install.holdStopOf(initiative.id, { silent: true });
        yield* t3.stop(initiative.id);
        const { workerThreadId } = yield* t3.startWorker(initiative.id, "Add --json");
        yield* t3.finish(yield* t3.turnOf(workerThreadId, 1), "Added.");
        yield* t3.resultSaved(workerThreadId, "Added.");
        yield* stopping.release;
        yield* t3.runEnds(coordinator, "interrupted");
        const { runs } = yield* t3.orchestrator.getThreadProjection(initiative.id);
        // Without it, the wait for the coordinator's next turn below would only time out.
        expect(runs.map((run) => run.delegatedCompletion?.delivery?.taskIds.length)).toEqual([1]);
        return initiative.id;
      }).pipe(
        // The wake is saved, but not sent before the stop has ended.
        Effect.provide(install.server({ restarted: false, activated: Effect.never })),
      );

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        expect(lastLine(yield* t3.turnOf(id, 2))).toBe("Added.");
      }).pipe(Effect.provide(install.server({ restarted: true })));
      // The real clock, because the stop gives a silent provider two seconds.
    }).pipe(TestClock.withLive),
  ),
);

it.effect.each([
  { how: "a wake is interrupted", unread: false },
  { how: "a turn takes it and ends without reading it", unread: true },
])("the result of a worker T3 Code started isn't lost when $how", ({ unread }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup", { driver: codex });
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        // With a worker of its own, the pause ends what this turn's workers may still wake.
        const ordinary = yield* t3.delegate(coordinator, "Write the release notes");
        yield* t3.finish(coordinator);
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* t3.runEnds(ordinary, "interrupted");
        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        const start = (title: string) =>
          t3
            .startWorker(id, title)
            .pipe(Effect.flatMap(({ workerThreadId }) => t3.turnOf(workerThreadId, 1)));
        const worker = yield* start("Add --json");
        const { threadId } = worker.turn;
        if (!unread) {
          yield* t3.finish(yield* start("Fix time zones"), "Fixed.");
          const wake = yield* t3.turnOf(id, 2);
          expect(lastLine(wake)).toBe("Fixed.");
          yield* t3.finish(worker, "Added.");
          yield* t3.resultSaved(threadId, "Added.");
          // As another agent interrupts a turn, which holds nothing back.
          yield* t3.orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("interrupt-wake"),
            threadId: id,
            runId: wake.turn.runId,
          });
          yield* t3.runEnds(wake, "interrupted");
        } else {
          install.unreadSteers.add(id);
          yield* t3.send(id, "How is it going?");
          const asked = yield* t3.turnOf(id, 2);
          yield* t3.finish(worker, "Added.");
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === threadId &&
              payload.completionDelivery?.state === "delivered",
          );
          yield* t3.finish(asked);
        }
        const next = yield* t3.turnOf(id, 3);
        expect(lastLine(next)).toBe("Added.");
        yield* t3.finish(next);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id)).toEqual([3]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect(
  "a Stop carried out after a restart ends only the workers that were started before it",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({
          settings: { continueThreadsAfterServerUpdate: true },
        });
        const { stoppedFirst, startedFirst, before, followedUp } = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Stopped, then started");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const worker = yield* t3.delegate(coordinator, "Fix time zones");
          yield* t3.finish(coordinator);
          yield* t3.finish(worker, "Fixed.");
          yield* t3.finish(yield* t3.turnOf(id, 2));
          const other = yield* t3.createIdle("Started, then stopped");
          const third = yield* t3.create("Stopped, then its worker told to go on");
          yield* t3.send(third.id, "Go");
          const ordinary = yield* t3.delegate(yield* t3.turnOf(third.id, 1), "Fix the links");
          yield* t3.stop(third.id);
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === ordinary.turn.threadId &&
              payload.status === "interrupted",
          );
          yield* t3.effects.drain();
          return {
            followedUp: ordinary.turn.threadId,
            stoppedFirst: id,
            startedFirst: other.turn.threadId,
            before: worker.turn.threadId,
          };
        }).pipe(Effect.provide(install.server({ restarted: false })));

        const [kept, ended] = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const start = Effect.fn("start")(function* (id: ThreadId, title: string) {
            const { workerThreadId } = yield* t3.startWorker(id, title);
            yield* t3.recorded(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === workerThreadId &&
                event.payload.status === "starting",
            );
            return workerThreadId;
          });
          yield* t3.send(before, "Check the tests too", "schedule");
          yield* t3.send(followedUp, "Carry on", "agent");
          yield* t3.stop(stoppedFirst);
          const later = yield* start(stoppedFirst, "Add --json");
          const earlier = yield* start(startedFirst, "Add --csv");
          yield* t3.stop(startedFirst);
          return [later, earlier] as const;
        }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          // The coordinator's last turn was stopped, so its ordinary worker's follow-up isn't resent.
          expect(yield* t3.runStatuses(followedUp)).toEqual(["interrupted", "cancelled"]);
          // Each Stop is done with every worker before the coordinator's next turn.
          yield* t3.send(stoppedFirst, "Carry on");
          yield* t3.turnOf(stoppedFirst, 3);
          yield* t3.send(startedFirst, "Carry on");
          yield* t3.turnOf(startedFirst, 2);
          const stopped = expect.stringMatching(/^(interrupted|cancelled)$/);
          expect(yield* Effect.forEach([before, kept, ended], t3.runStatuses)).toEqual([
            ["completed", stopped],
            [expect.stringMatching(/^(starting|running)$/)],
            [stopped],
          ]);
          const worker = yield* t3.turnOf(kept, 1);
          yield* t3.effects.drain();
          expect((yield* t3.runningIn(kept)).map((run) => run.id)).toEqual([worker.turn.runId]);
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }),
    ),
);

it.effect("a worker that cannot be started says why, and nothing starts", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({
        settings: {
          defaultRuntimeMode: "approval-required",
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [ProviderInstanceId.make(cursor)]: { enabled: false } },
            },
          },
        },
      });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup", { driver: codex });
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Write the release notes");
        const { id: unused } = yield* t3.create("Not started");
        const { id: deleted } = yield* t3.create("Deleted");
        yield* t3.initiatives.delete(deleted);
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);

        const modes = codexWithModes.models[0]!;
        type Codex = Partial<ServerProvider> | "missing";
        const provider = (when: string, codexIs: Codex, message: string) =>
          ({ when, codexIs, reason: "provider-unavailable", message }) as const;
        const notFound = (when: string, threadId: ThreadId, message: string) =>
          ({ when, threadId, reason: "not-found", message }) as const;
        const notCoordinator =
          "This thread isn't an initiative's coordinator, so it can't be given workers.";
        const noLongerExists = "This coordinator no longer exists.";
        const options = (when: string, optionId: string, value: string | boolean) => ({
          when,
          codexIs: { models: [modes] },
          target: { options: [{ id: optionId, value }] },
          reason: "invalid-options" as const,
          message:
            "The chosen options don't fit this model or would give the worker more access than its coordinator, so no worker was started. Choose other options.",
        });
        const rows: ReadonlyArray<{
          readonly when: string;
          readonly threadId?: ThreadId;
          readonly codexIs?: Codex;
          readonly target?: Parameters<
            InitiativeWorkerStart.InitiativeWorkerStart["Service"]["start"]
          >[0]["target"];
          readonly reason: InitiativeWorkerStart.InitiativeWorkerStartError["reason"];
          readonly message: string;
        }> = [
          {
            when: "never ran",
            threadId: unused,
            reason: "never-ran",
            message: "Queued work starts after the coordinator has run at least once.",
          },
          notFound("ordinary thread", ordinary, notCoordinator),
          notFound("worker", worker.turn.threadId, notCoordinator),
          notFound("deleted", deleted, noLongerExists),
          notFound("no such thread", ThreadId.make("thread:x"), noLongerExists),
          provider(
            "off",
            { enabled: false },
            "Codex (work) is turned off, so no worker was started. Turn it on in Settings, or choose another provider.",
          ),
          {
            when: "off for this project",
            target: { providerInstanceId: ProviderInstanceId.make(cursor) },
            reason: "provider-unavailable",
            message:
              "Cursor (work) is turned off, so no worker was started. Turn it on in Settings, or choose another provider.",
          },
          provider(
            "missing",
            "missing",
            "The provider for this worker is no longer set up, so no worker was started. Add it in Settings, or choose another provider.",
          ),
          provider(
            "not installed",
            { installed: false },
            "Codex (work) isn't installed, so no worker was started. Install it, or choose another provider.",
          ),
          provider(
            "signed out",
            { auth: { status: "unauthenticated" } },
            "Codex (work) is signed out, so no worker was started. Sign in to it in Settings, then try again.",
          ),
          provider(
            "broken",
            { status: "error", message: "Codex app-server exited with code 1." },
            "Codex (work) can't start a worker right now. Check it in Settings, then try again.",
          ),
          {
            when: "the coordinator's model is gone",
            codexIs: { models: [{ ...modes, slug: "codex-next" }] },
            reason: "model-unavailable",
            message:
              "The model codex-test isn't available from Codex (work), so no worker was started. Choose another model.",
          },
          {
            when: "no such model",
            target: { model: "codex-old" },
            reason: "model-unavailable",
            message:
              "The model codex-old isn't available from Codex (work), so no worker was started. Choose another model.",
          },
          {
            when: "another provider without that model",
            target: { providerInstanceId: ProviderInstanceId.make(claude) },
            reason: "model-unavailable",
            message:
              "The model codex-test isn't available from Claude (work), so no worker was started. Choose another model.",
          },
          options("no such option", "speed", "fast"),
          options("more access than the coordinator", "skip-approvals", true),
        ];
        const setProviders = (codexIs: Codex | undefined) =>
          install.providers.splice(
            0,
            install.providers.length,
            ...(codexIs === "missing" ? [] : [{ ...serverProvider(codex), ...codexIs }]),
            { ...serverProvider(claude), displayName: "Claude (work)" },
            { ...serverProvider(cursor), displayName: "Cursor (work)" },
          );
        const refusals = yield* Effect.forEach(rows, ({ when, threadId, target, codexIs }) => {
          setProviders(codexIs);
          return t3
            .startWorker(threadId ?? id, when, target === undefined ? {} : { target })
            .pipe(Effect.flip);
        });
        expect(
          refusals.map(({ reason, message, commandIdSpent }, index) => ({
            when: rows[index]!.when,
            reason,
            message,
            commandIdSpent,
          })),
        ).toEqual(
          rows.map(({ when, reason, message }) => ({
            when,
            reason,
            message,
            commandIdSpent: false,
          })),
        );
        expect(
          refusals.filter(
            ({ reason, cause }) =>
              /^(provider-unavailable|model-unavailable|invalid-options)$/.test(reason) &&
              cause === undefined,
          ),
        ).toEqual([]);
        const started = yield* Effect.forEach([id, unused, ordinary, worker.turn.threadId], (one) =>
          Effect.map(t3.workers(one), (workers) => workers.length),
        );
        expect(started).toEqual([1, 0, 0, 0]);

        setProviders({});
        const { workerThreadId } = yield* t3.startWorker(id, "signed out");
        const { turn } = yield* t3.turnOf(workerThreadId, 1);
        expect([turn.modelSelection, turn.runtimePolicy.runtimeMode]).toEqual([
          coordinator.turn.modelSelection,
          "approval-required",
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker gets the access its coordinator has once it is saved, not what it had", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        install.providers.splice(0, 1, codexWithModes);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup", { driver: codex })).turn;
        const { dispatch } = t3.threads;
        let changes = 0;
        const setModes = (
          runtimeMode: "full-access" | "approval-required",
          interactionMode: "default" | "plan",
        ) =>
          Effect.andThen(
            dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make(`runtime-mode:${++changes}`),
              threadId: id,
              runtimeMode,
            }),
            dispatch({
              type: "thread.interaction-mode.set",
              commandId: CommandId.make(`interaction-mode:${changes}`),
              threadId: id,
              interactionMode,
            }),
          );
        /** The user takes access away after the checks, just before the worker is saved. */
        const startWhileLowering = Effect.fn("startWhileLowering")(function* (
          ...[title, input]: [string, Parameters<typeof t3.startWorker>[2]?]
        ) {
          yield* setModes("full-access", "default");
          let lowered = false;
          using _dispatch = vi.spyOn(t3.threads, "dispatch").mockImplementation((command) => {
            if (command.type !== "delegated_task.request" || lowered) return dispatch(command);
            lowered = true;
            return Effect.andThen(setModes("approval-required", "plan"), dispatch(command));
          });
          return yield* t3
            .startWorker(id, title, input)
            .pipe(Effect.match({ onSuccess: () => "started", onFailure: (error) => error }));
        });
        const modes = Effect.flatMap(t3.workers(id), (workers) =>
          Effect.forEach(workers, ({ childThreadId }) =>
            Effect.map(
              t3.orchestrator.getThreadProjection(childThreadId!),
              ({ thread }) => `${thread.runtimeMode}, ${thread.interactionMode}`,
            ),
          ),
        );

        const first = yield* startWhileLowering("Fix time zones");
        // It may check again by itself, or leave that to the next call with this ID.
        if (first !== "started") expect(first).toMatchObject({ commandIdSpent: false });
        expect(yield* modes).toEqual(first === "started" ? ["approval-required, plan"] : []);
        const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones");
        expect(yield* modes).toEqual(["approval-required, plan"]);
        const { turn } = yield* t3.turnOf(workerThreadId, 1);
        expect(turn.runtimePolicy.runtimeMode).toBe("approval-required");

        const target = { options: [{ id: "skip-approvals", value: true }] };
        const refused = [
          yield* startWhileLowering("Add --json", { target }),
          yield* t3.startWorker(id, "Add --json", { target }).pipe(Effect.flip),
        ];
        expect(refused).toMatchObject([
          { commandIdSpent: false },
          { reason: "invalid-options", commandIdSpent: false },
        ]);
        expect(yield* modes).toEqual(["approval-required, plan"]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect(
  "a coordinator above the administrator's limit is given no worker until it is lowered",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        const id = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          return (yield* t3.createIdle("Todo cleanup")).turn.threadId;
        }).pipe(Effect.provide(install.server({ restarted: false })));

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const refused = yield* t3.startWorker(id, "Fix time zones").pipe(Effect.flip);
          expect(refused).toMatchObject({
            reason: "invalid-options",
            message:
              "Example Corp limits threads to Auto-accept edits. No worker was started. Lower the coordinator's access, then try again.",
            commandIdSpent: false,
          });
          expect(yield* t3.workers(id)).toEqual([]);

          yield* t3.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("lower"),
            threadId: id,
            runtimeMode: "auto-accept-edits",
          });
          const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones");
          const { turn } = yield* t3.turnOf(workerThreadId, 1);
          expect(turn.runtimePolicy.runtimeMode).toBe("auto-accept-edits");
        }).pipe(
          Effect.provide(
            install.server({
              restarted: true,
              managedPolicy: {
                schemaVersion: 1,
                organization: "Example Corp",
                limits: { maxRuntimeMode: "auto-accept-edits" },
              },
            }),
          ),
        );
      }),
    ),
);

it.effect.each([
  { when: "is marked deleted", cleanedUp: false },
  { when: "is deleted and cleaned up", cleanedUp: true },
])("no worker starts when its coordinator $when after the checks", ({ cleanedUp }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        return (yield* t3.createIdle("Todo cleanup")).turn.threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const { dispatch } = t3.threads;
        using _dispatch = vi.spyOn(t3.threads, "dispatch").mockImplementationOnce((command) =>
          t3.orchestrator
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make("delete"),
              threadId: id,
            })
            .pipe(
              Effect.andThen(cleanedUp ? Queue.take(install.cleanedUp) : Effect.void),
              Effect.andThen(dispatch(command)),
            ),
        );
        const start = t3
          .startWorker(id, "Fix time zones")
          .pipe(Effect.match({ onSuccess: () => "started", onFailure: (error) => error }));
        const refused = {
          reason: "not-found",
          message: "This coordinator no longer exists.",
          commandIdSpent: false,
        };
        // The same ID would give the worker, or say that it is spent, if anything had been saved.
        expect([yield* start, yield* start]).toMatchObject([refused, refused]);
      }).pipe(
        Effect.provide(
          // A stalled server never gets to the cleanup.
          install.server({ restarted: false, ...(cleanedUp ? {} : { stalled: true }) }),
        ),
      );
    }),
  ),
);

it.effect("one command ID starts one worker, and says when it can start none", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const start = t3.startWorker(id, "Fix time zones");
        const [one, two] = yield* Effect.all([start, start], { concurrency: "unbounded" });
        expect(two.workerThreadId).toBe(one.workerThreadId);
        expect(new Set([one.commitsLeftOut, two.commitsLeftOut])).toEqual(new Set([0, null]));
        const worker = yield* t3.turnOf(one.workerThreadId, 1);
        yield* t3.effects.drain();
        expect(yield* t3.workers(id)).toHaveLength(1);
        expect(t3.turnCounts(id, one.workerThreadId)).toEqual([1, 1]);
        const worktrees = yield* t3.git(install.checkout, "worktree", "list", "--porcelain");
        expect(worktrees.match(/^worktree /gm)).toHaveLength(2);

        yield* t3.finish(worker, "Fixed.");
        yield* t3.finish(yield* t3.turnOf(id, 2));
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        expect(yield* start).toEqual({
          workerThreadId: one.workerThreadId,
          commitsLeftOut: null,
        });

        const { threadId: other } = (yield* t3.createIdle("Release")).turn;
        const spent = { reason: "failed", commandIdSpent: true };
        expect(yield* t3.startWorker(other, "Fix time zones").pipe(Effect.flip)).toMatchObject(
          spent,
        );
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        // Under an ordinary thread the server turns this request down for good.
        const { dispatch } = t3.threads;
        using _dispatch = vi
          .spyOn(t3.threads, "dispatch")
          .mockImplementationOnce((command) =>
            dispatch(
              command.type === "delegated_task.request"
                ? { ...command, parentThreadId: ordinary }
                : command,
            ),
          );
        const refused = t3.startWorker(other, "Write the release notes").pipe(Effect.flip);
        expect([yield* refused, yield* refused]).toMatchObject([spent, spent]);
        expect(yield* t3.workers(other)).toEqual([]);
        const { workerThreadId } = yield* t3.startWorker(other, "Write the release notes again");
        yield* t3.turnOf(workerThreadId, 1);

        // Another coordinator uses the same ID after this one's checks, and is saved first.
        const { threadId: winner } = (yield* t3.createIdle("Website")).turn;
        _dispatch.mockImplementationOnce((command) =>
          Effect.andThen(
            t3.startWorker(winner, "Update the changelog").pipe(Effect.orDie),
            dispatch(command),
          ),
        );
        const loser = yield* t3
          .startWorker(other, "Update the changelog")
          .pipe(Effect.match({ onSuccess: (started) => started, onFailure: (error) => error }));
        expect(loser).toMatchObject({
          ...spent,
          message: "This start was already used for another coordinator. Start the worker again.",
        });
        const counts = yield* Effect.forEach([winner, other], (one) =>
          Effect.map(t3.workers(one), (workers) => workers.length),
        );
        expect(counts).toEqual([1, 1]);

        // The caller goes away once the worker is saved, before its setup is scheduled.
        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        using prepareRun = vi.spyOn(launch, "prepareRun");
        const saved = yield* Deferred.make<void>();
        const leaving = yield* Deferred.make<void>();
        _dispatch.mockImplementationOnce((command) =>
          dispatch(command).pipe(
            Effect.tap(() =>
              Deferred.succeed(saved, undefined).pipe(Effect.andThen(Deferred.await(leaving))),
            ),
          ),
        );
        const caller = yield* Effect.forkScoped(t3.startWorker(winner, "Write the docs"));
        yield* Deferred.await(saved);
        const left = yield* Effect.forkScoped(Fiber.interrupt(caller), { startImmediately: true });
        yield* Deferred.succeed(leaving, undefined);
        yield* Fiber.join(left);
        expect(prepareRun).toHaveBeenCalledTimes(1);
        const abandoned = (yield* t3.workers(winner)).at(-1)!.childThreadId!;
        const { turn } = yield* t3.turnOf(abandoned, 1);
        expect(turn.runtimePolicy.cwd).not.toBe(install.checkout);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { when: "it was recorded", cut: "recorded", quit: false },
  { when: "its worktree was made", cut: "worktree", quit: true },
  { when: "its setup script began", cut: "script", quit: true },
  { when: "its setup finished", cut: "released", quit: false },
] as const)(
  "a worker T3 Code started runs once when the server stops after $when",
  ({ cut, quit }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({
          settings: { continueThreadsAfterServerUpdate: false },
        });
        const id = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId } = (yield* t3.createIdle("Todo cleanup")).turn;
          yield* t3.initiatives.changeStatus({ id: threadId, action: "pause" });
          yield* t3.initiatives.changeStatus({ id: threadId, action: "resume" });
          yield* t3.effects.drain();
          return threadId;
        }).pipe(Effect.provide(install.server({ restarted: false })));

        const workerThreadId = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const launch = yield* ThreadLaunchService.ThreadLaunchService;
          const git = yield* GitWorkflow.GitWorkflowService;
          const scripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const reached = yield* Deferred.make<void>();
          const hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
          const { createWorktree } = git;
          if (cut === "recorded") {
            vi.spyOn(launch, "prepareRun").mockReturnValue(
              Effect.asVoid(Deferred.succeed(reached, undefined)),
            );
          } else if (cut === "worktree") {
            vi.spyOn(git, "createWorktree").mockImplementation((...input) =>
              createWorktree(...input).pipe(Effect.andThen(hold)),
            );
          } else if (cut === "script") {
            vi.spyOn(scripts, "runForThread").mockReturnValue(hold);
          }
          const started = yield* t3.startWorker(id, "Fix time zones");
          yield* cut === "released"
            ? t3.recorded(
                (event) =>
                  event.type === "run.updated" &&
                  event.threadId === started.workerThreadId &&
                  event.payload.status === "starting",
              )
            : Deferred.await(reached);
          if (quit) yield* recovery.reconcile("shutdown");
          return started.workerThreadId;
        }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
        expect(install.turns).toHaveLength(1);

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          // The restart has settled by now which runs it gives up.
          expect(yield* t3.runStatuses(workerThreadId)).toEqual([
            expect.stringMatching(/^(preparing|starting|running)$/),
          ]);
          const worker = yield* t3.turnOf(workerThreadId, 1);
          expect(yield* t3.startWorker(id, "Fix time zones")).toEqual({
            workerThreadId,
            commitsLeftOut: null,
          });
          const worktrees = yield* t3.git(install.checkout, "worktree", "list", "--porcelain");
          expect(worktrees.match(/^worktree /gm)).toHaveLength(2);
          expect(worktrees).toContain(`worktree ${worker.turn.runtimePolicy.cwd}\n`);
          yield* t3.finish(worker, "Fixed.");
          const woken = yield* t3.turnOf(id, 2);
          expect(lastLine(woken)).toBe("Fixed.");
          yield* t3.finish(woken);
          yield* t3.effects.drain();
          expect(yield* t3.workers(id)).toHaveLength(1);
          expect(t3.turnCounts(id, workerThreadId)).toEqual([2, 1]);
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }),
    ),
);

it.effect("a worker started while a restart still carries on older setups is set up once", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        return (yield* t3.createIdle("Todo cleanup")).turn.threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));
      const { workerThreadId: older } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        vi.spyOn(launch, "prepareRun").mockReturnValue(Effect.void);
        return yield* t3.startWorker(id, "Fix time zones");
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

      const activation = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        const git = yield* GitWorkflow.GitWorkflowService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { createWorktree } = git;
        const making = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        vi.spyOn(git, "createWorktree").mockImplementation((...input) =>
          Deferred.succeed(making, undefined).pipe(
            Effect.andThen(Deferred.await(goOn)),
            Effect.andThen(createWorktree(...input)),
          ),
        );
        const setups: Array<ThreadId> = [];
        const passed = yield* Deferred.make<void>();
        const { prepareRun } = launch;
        vi.spyOn(launch, "prepareRun").mockImplementation((input) => {
          setups.push(input.threadId);
          return prepareRun(input).pipe(
            Effect.tap(() =>
              input.threadId === older ? Deferred.succeed(passed, undefined) : Effect.void,
            ),
          );
        });
        // The older one comes last, so its setup shows that the pass went by the newer one.
        const { getRecoveryThreadIds } = projections;
        vi.spyOn(projections, "getRecoveryThreadIds").mockImplementation((scope) =>
          Effect.map(getRecoveryThreadIds(scope), (ids) =>
            ids.toSorted((a, b) => Number(a === older) - Number(b === older)),
          ),
        );
        const { workerThreadId } = yield* t3.startWorker(id, "Add --json");
        yield* Deferred.await(making);
        expect(yield* projections.getRecoveryThreadIds("runtime")).toContain(workerThreadId);
        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(passed);
        expect(setups).toEqual([workerThreadId, older]);
        yield* Deferred.succeed(goOn, undefined);
        yield* Effect.forEach([workerThreadId, older], (threadId) => t3.turnOf(threadId, 1));
        yield* t3.effects.drain();
        const worktrees = yield* t3.git(install.checkout, "worktree", "list", "--porcelain");
        expect(worktrees.match(/^worktree /gm)).toHaveLength(3);
        expect(t3.turnCounts(id, workerThreadId, older)).toEqual([1, 1, 1]);
      }).pipe(
        Effect.provide(install.server({ restarted: true, activated: Deferred.await(activation) })),
      );
    }),
  ),
);

it.effect("a restart gives up the workers that were stopped, paused or in a later turn", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { continueThreadsAfterServerUpdate: false } });
      const names = [
        "Stopped",
        "Paused",
        "Untouched",
        "Coordinator stopped",
        "Stopped in a later turn",
        "Stopped again",
      ] as const;
      const { ids, later } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const createIdle = (name: string) =>
          Effect.map(t3.createIdle(name), ({ turn }) => turn.threadId);
        const idle = yield* Effect.forEach(names.slice(0, 3), createIdle);
        const { workerThreadId } = yield* t3.startWorker(idle[2]!, "Write the release notes");
        yield* t3.finish(yield* t3.turnOf(workerThreadId, 1), "Written.");
        yield* t3.finish(yield* t3.turnOf(idle[2]!, 2));
        const { id } = yield* t3.create(names[3]);
        yield* t3.send(id, "Go");
        yield* t3.turnOf(id, 1);
        yield* t3.effects.drain();
        const others = yield* Effect.forEach(names.slice(4), createIdle);
        return { ids: [...idle, id, ...others], later: workerThreadId };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      const workers = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        vi.spyOn(launch, "prepareRun").mockReturnValue(Effect.void);
        yield* t3.stop(ids[5]!);
        const started = yield* Effect.forEach(ids, (id, index) =>
          Effect.map(t3.startWorker(id, names[index]!), ({ workerThreadId }) => workerThreadId),
        );
        yield* t3.stop(started[0]!);
        // The pause was saved, and the server died before it stopped anything.
        const store = yield* InitiativeStore.InitiativeStore;
        yield* store.setPaused(ids[1]!, true);
        yield* t3.stop(ids[3]!);
        yield* t3.send(ids[4]!, "Go on");
        yield* t3.stop(ids[4]!);
        yield* t3.stop(ids[5]!);
        yield* t3.send(later, "Check the links too", "schedule");
        return started;
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

      const ended = expect.stringMatching(/^(interrupted|cancelled)$/);
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        // Without its other work, so that the saved Stop can't end the worker in its place.
        yield* recovery.recover;
        expect(yield* Effect.forEach(workers.slice(3), t3.runStatuses)).toEqual([
          [ended],
          [ended],
          [ended],
        ]);
      }).pipe(
        Effect.provide(
          install.server({ restarted: false, stalled: true, activated: Effect.never }),
        ),
      );

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const statuses = yield* Effect.forEach([...workers, later], t3.runStatuses);
        // The initiative nobody touched proves that a restart carries a setup on.
        const goesOn = expect.stringMatching(/^(preparing|starting|running)$/);
        expect(statuses).toEqual([
          [ended],
          [ended],
          [goesOn],
          [ended],
          [ended],
          [ended],
          ["completed", ended],
        ]);
        yield* t3.turnOf(workers[2]!, 1);
        yield* t3.initiatives.changeStatus({ id: ids[1]!, action: "resume" });
        yield* t3.effects.drain();
        expect(t3.turnCounts(...workers, later)).toEqual([0, 0, 1, 0, 0, 0, 1]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a worker starts from the newer of the local branch and origin", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall();
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-origin-" });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const inCheckout = (...args: ReadonlyArray<string>) => t3.git(install.checkout, ...args);
        const commit = (cwd: string, message: string, parent: string) =>
          t3.git(
            cwd,
            ..."-c user.name=Test -c user.email=test@example.com commit-tree".split(" "),
            "-m",
            message,
            "-p",
            parent,
            `${parent}^{tree}`,
          );
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        yield* t3.turnOf(id, 1);
        yield* inCheckout("branch", "-M", "main");
        const base = yield* inCheckout("rev-parse", "HEAD");
        yield* t3.git(origin, "clone", install.checkout, ".");
        const ahead = yield* commit(install.checkout, "Local 1", base);
        const local = yield* commit(install.checkout, "Local 2", ahead);
        // Only the host has this one until something fetches it.
        const merged = yield* commit(origin, "Merged on the host", base);
        yield* fs.writeFileString(`${install.checkout}/README.md`, "Not committed\n");
        const userCheckout = Effect.all([
          inCheckout("rev-parse", "HEAD"),
          inCheckout("branch", "--show-current"),
          inCheckout("status", "--porcelain"),
          inCheckout("diff"),
        ]);

        const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const start = Effect.fn("start")(function* (when: string) {
          const before = yield* userCheckout;
          const { workerThreadId, commitsLeftOut } = yield* t3.startWorker(id, when);
          const worker = yield* t3.turnOf(workerThreadId, 1);
          const { cwd } = worker.turn.runtimePolicy;
          const { thread } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
          const place = {
            when,
            startsFrom: yield* t3.git(cwd!, "rev-parse", "HEAD"),
            commitsLeftOut,
            baseName: yield* t3.readBranchBase(install.checkout, thread.branch!),
            shownBase: (yield* setups.get(workerThreadId))?.baseRef,
            uncommitted: yield* t3.git(cwd!, "status", "--porcelain"),
            // A plain `git push` from the worker must not reach the project's own branch.
            upstream: yield* inCheckout(
              "for-each-ref",
              "--format=%(upstream)",
              `refs/heads/${thread.branch}`,
            ),
          };
          expect(yield* userCheckout, when).toEqual(before);
          yield* t3.finish(worker);
          return place;
        });
        const setMain = (at: string) => inCheckout("update-ref", "refs/heads/main", at);
        const setOrigin = (at: string) => t3.git(origin, "update-ref", "refs/heads/main", at);
        const follow = Effect.andThen(
          inCheckout("switch", "--create", "wip"),
          inCheckout("branch", "--set-upstream-to=origin/main"),
        );
        const addOrigin = inCheckout("remote", "add", "origin", origin);
        const rows = [
          ["no remote", setMain(local), local, 0],
          ["same commit", Effect.andThen(addOrigin, setMain(base)), base, 0],
          ["only the local branch has more", setMain(local), local, 0],
          ["only origin has more", Effect.andThen(setMain(base), setOrigin(merged)), merged, 0],
          ["each has commits the other lacks", setMain(local), merged, 2],
          [
            "not on origin, but following its main",
            Effect.andThen(setMain(base), follow),
            base,
            0,
            "wip",
          ],
          ["no branch checked out", inCheckout("switch", "--detach"), base, 0, null],
        ] satisfies ReadonlyArray<
          readonly [string, Effect.Effect<unknown, unknown>, string, number, (string | null)?]
        >;
        const places = yield* Effect.forEach(rows, ([when, arrange]) =>
          Effect.andThen(arrange, start(when)),
        );
        expect(places).toEqual(
          rows.map(([when, , startsFrom, commitsLeftOut, baseName = "main"]) => ({
            when,
            startsFrom,
            commitsLeftOut,
            baseName,
            shownBase: startsFrom === merged ? "origin/main" : (baseName ?? startsFrom),
            uncommitted: "",
            upstream: "",
          })),
        );

        yield* inCheckout("switch", "main");
        yield* inCheckout("remote", "set-url", "origin", `${origin}-gone`);
        const refused = yield* t3.startWorker(id, "offline").pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "fetch-failed", commandIdSpent: false });
        expect(refused.message).not.toContain(origin);
        expect(yield* t3.workers(id)).toHaveLength(rows.length);
        yield* inCheckout("remote", "set-url", "origin", origin);
        expect((yield* start("offline")).startsFrom).toBe(merged);

        // The user switches branches between the two reads of what is checked out.
        yield* inCheckout("remote", "remove", "origin");
        yield* setMain(local);
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const { resolveCommit, readCurrentBranch } = gitDriver;
        let isSwitched = false;
        const switchOnce = Effect.suspend(() => {
          if (isSwitched) return Effect.void;
          isSwitched = true;
          return Effect.orDie(inCheckout("switch", "wip"));
        });
        using _commit = vi
          .spyOn(gitDriver, "resolveCommit")
          .mockImplementation((input) => Effect.tap(resolveCommit(input), switchOnce));
        using _branch = vi
          .spyOn(gitDriver, "readCurrentBranch")
          .mockImplementation((cwd) => Effect.tap(readCurrentBranch(cwd), switchOnce));
        const { workerThreadId } = yield* t3.startWorker(id, "during a switch");
        const { turn } = yield* t3.turnOf(workerThreadId, 1);
        const { thread } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
        const baseName = yield* t3.readBranchBase(install.checkout, thread.branch!);
        expect([
          ["main", local],
          ["wip", base],
        ]).toContainEqual([baseName, yield* t3.git(turn.runtimePolicy.cwd!, "rev-parse", "HEAD")]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect(
  "a worker keeps the commit it was given, whatever happens to the branch before setup",
  () =>
    scenario(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const install = yield* makeInstall();
        const origin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-origin-" });
        const id = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          return (yield* t3.createIdle("Todo cleanup")).turn.threadId;
        }).pipe(Effect.provide(install.server({ restarted: false })));

        const saved = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const launch = yield* ThreadLaunchService.ThreadLaunchService;
          const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const { prepareRun } = launch;
          const { stageStatus } = setups;
          const worktreeMade = yield* Deferred.make<void>();
          vi.spyOn(setups, "stageStatus").mockImplementation((...stage) =>
            stage[1] === "setup-script"
              ? Effect.andThen(Deferred.succeed(worktreeMade, undefined), Effect.never)
              : stageStatus(...stage),
          );
          vi.spyOn(launch, "prepareRun")
            .mockReturnValue(Effect.void)
            .mockImplementationOnce(prepareRun);
          const inCheckout = (...args: ReadonlyArray<string>) => t3.git(install.checkout, ...args);
          const commit = (cwd: string, message: string, parent: string) =>
            t3.git(
              cwd,
              ..."-c user.name=Test -c user.email=test@example.com commit-tree".split(" "),
              "-m",
              message,
              "-p",
              parent,
              `${parent}^{tree}`,
            );
          const setMain = (at: string) => inCheckout("update-ref", "refs/heads/main", at);
          const start = (title: string) =>
            Effect.map(t3.startWorker(id, title), ({ workerThreadId }) => workerThreadId);
          yield* inCheckout("branch", "-M", "main");
          const base = yield* inCheckout("rev-parse", "HEAD");
          yield* t3.git(origin, "clone", install.checkout, ".");
          const fromMade = yield* start("With its worktree already made");
          yield* Deferred.await(worktreeMade);
          yield* inCheckout("remote", "add", "origin", origin);

          const merged = yield* commit(origin, "Merged on the host", base);
          yield* t3.git(origin, "update-ref", "refs/heads/main", merged);
          const fromOrigin = yield* start("From origin");
          yield* t3.git(origin, "update-ref", "refs/heads/main", base);
          const local = yield* commit(install.checkout, "Local", base);
          yield* setMain(local);
          const fromLocal = yield* start("From the local branch");
          const lost = yield* commit(install.checkout, "Lost", local);
          yield* setMain(lost);
          const fromLost = yield* start("From a commit that is gone");

          // Both branches move on, one gets a new name, a commit goes, and the network is down.
          yield* setMain(base);
          yield* inCheckout("branch", "-m", "main", "trunk");
          yield* fs.remove(`${install.checkout}/.git/objects/${lost.slice(0, 2)}/${lost.slice(2)}`);
          yield* inCheckout("remote", "set-url", "origin", `${origin}-gone`);
          return { base, merged, local, fromMade, fromOrigin, fromLocal, fromLost };
        }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const inCheckout = (...args: ReadonlyArray<string>) => t3.git(install.checkout, ...args);
          const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          expect(yield* inCheckout("rev-parse", "refs/remotes/origin/main")).toBe(saved.base);
          const placeOf = Effect.fn("placeOf")(function* (threadId: ThreadId) {
            yield* t3.recorded(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                /^(starting|running|failed)$/.test(event.payload.status),
            );
            const { thread, runs } = yield* t3.orchestrator.getThreadProjection(threadId);
            if (runs[0]?.status === "failed") return "failed";
            return {
              startsFrom: yield* t3.git(thread.worktreePath!, "rev-parse", "HEAD"),
              upstream: yield* inCheckout(
                "for-each-ref",
                "--format=%(upstream)",
                `refs/heads/${thread.branch}`,
              ),
              baseName: yield* t3.readBranchBase(install.checkout, thread.branch!),
              shownBase: (yield* setups.get(threadId))?.baseRef,
            };
          });
          expect({
            fromMade: yield* placeOf(saved.fromMade),
            fromOrigin: yield* placeOf(saved.fromOrigin),
            fromLocal: yield* placeOf(saved.fromLocal),
            fromLost: yield* placeOf(saved.fromLost),
          }).toEqual({
            fromMade: {
              startsFrom: saved.base,
              upstream: "",
              baseName: "main",
              shownBase: "main",
            },
            fromOrigin: {
              startsFrom: saved.merged,
              upstream: "",
              baseName: "main",
              shownBase: "origin/main",
            },
            fromLocal: {
              startsFrom: saved.local,
              upstream: "",
              baseName: null,
              shownBase: "main",
            },
            fromLost: "failed",
          });
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }),
    ),
);

it.effect("the count of running workers follows what each one is doing", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const sweep = yield* startUsageLimitRecovery;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        // The coordinator stays in this turn, so no worker's result starts another.
        const coordinator = yield* t3.turnOf(id, 1);
        const steps: Array<{ readonly when: string; readonly running: number }> = [];
        const expected: typeof steps = [];
        const count = (when: string, slots: number) =>
          Effect.map(t3.countRunning(id), (running) => {
            steps.push({ when, running });
            expected.push({ when, running: slots });
          });
        const change = (
          type: "thread.archive" | "thread.delete",
          { turn: { threadId } }: StartedTurn,
        ) =>
          t3.orchestrator.dispatch({
            type,
            commandId: CommandId.make(`${type}:${threadId}`),
            threadId,
          });

        yield* count("nothing started", 0);
        yield* t3.requestWorker(coordinator, "Not set up", { type: "worktree", baseRef: "HEAD" });
        yield* count("setting up", 1);
        yield* TestClock.adjust("1 hour");
        yield* count("still setting up an hour later", 1);
        yield* t3.stop((yield* t3.workers(id))[0]!.childThreadId!);
        yield* count("stopped in its setup", 0);
        const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones");
        const first = yield* t3.turnOf(workerThreadId, 1);
        yield* count("running", 1);
        yield* t3.updateRequest(first, "user_input", "pending");
        yield* count("waiting for an answer", 0);
        yield* t3.updateRequest(first, "user_input", "resolved");
        yield* t3.updateRequest(first, "user_input", "pending", false);
        yield* count("working on while its question is open", 1);
        yield* t3.updateRequest(first, "user_input", "resolved", false);
        const helper = yield* t3.delegate(first, "Find the dates");
        yield* count("running with a helper", 1);
        const second = yield* t3.delegate(coordinator, "Add --json");
        yield* count("two running, one with a helper", 2);
        yield* t3.updateRequest(second, "command", "pending");
        yield* count("one of two waiting for approval", 1);
        yield* t3.updateRequest(second, "command", "resolved");
        yield* leaveCommandRunning(second, "npm run test:slow", true);
        yield* t3.finish(second);
        yield* t3.finish(first);
        yield* count("one on its helper, one on its awaited command", 2);
        yield* TestClock.adjust("1 hour");
        yield* count("both still are an hour later", 2);
        yield* change("thread.delete", second);
        yield* count("the one with the command deleted", 1);
        yield* t3.updateRequest(helper, "command", "pending");
        yield* count("its only helper waits for approval", 0);
        yield* t3.updateRequest(helper, "command", "resolved");
        yield* count("its helper runs again", 1);
        yield* t3.updateRequest(helper, "user_input", "pending", false);
        yield* count("its helper works on while its question is open", 1);
        yield* t3.updateRequest(helper, "user_input", "resolved", false);
        yield* t3.finish(helper, "Found.");
        const woken = yield* t3.turnOf(workerThreadId, 2);
        yield* count("woken by its helper", 1);
        const another = yield* t3.delegate(woken, "Find the clocks");
        yield* t3.updateRequest(woken, "user_input", "pending");
        yield* count("waiting for an answer while its helper runs", 0);
        yield* t3.stop(workerThreadId);
        yield* t3.runEnds(woken, "interrupted");
        yield* t3.runEnds(another, "interrupted");
        yield* t3.effects.drain();
        yield* count("stopped", 0);

        const watching = yield* t3.delegate(coordinator, "Open the pull request");
        yield* reportAwaitedCommand(watching, {
          taskId: "pull-request-watch:github.com/acme/todo#1",
          kind: "monitor",
        });
        yield* t3.finish(watching);
        yield* t3.effects.drain();
        yield* count("only watching a pull request", 0);

        const signIn = { taskId: "sign-in", kind: "command", needsUserAction: true } as const;
        const signingIn = yield* t3.delegate(coordinator, "Publish the package");
        yield* reportAwaitedCommand(signingIn, signIn);
        yield* t3.finish(signingIn);
        yield* t3.effects.drain();
        yield* count("only waiting for the user to sign in", 0);
        yield* change("thread.delete", signingIn);
        const without = yield* t3.delegate(coordinator, "Translate the docs");
        const archived = yield* t3.delegate(without, "Translate the README");
        yield* t3.finish(without);
        // Its task stays open until its provider has stopped.
        const stopping = yield* install.holdStopOf(archived.turn.threadId);
        yield* change("thread.archive", archived);
        yield* count("its only helper archived, but still stopping", 0);
        yield* stopping.release;
        yield* change("thread.delete", without);
        const parent = yield* t3.delegate(coordinator, "Publish the docs");
        const publisher = yield* t3.delegate(parent, "Upload the docs");
        yield* t3.finish(parent);
        yield* count("on its helper", 1);
        yield* reportAwaitedCommand(publisher, signIn);
        yield* t3.finish(publisher);
        yield* t3.effects.drain();
        yield* count("its only helper waits for the user to sign in", 0);
        yield* change("thread.delete", parent);

        const failing = yield* t3.delegate(coordinator, "Cover store.js");
        yield* hitUsageLimit(failing, "provider_error");
        yield* t3.runEnds(failing, "failed");
        yield* count("failed", 0);

        const limited = yield* t3.delegate(coordinator, "Update the changelog");
        yield* hitUsageLimit(limited);
        yield* t3.runEnds(limited, "failed");
        yield* count("has just hit a usage limit", 1);
        yield* t3.effects.drain();
        yield* sweep;
        yield* count("waiting for a usage limit to reset", 1);
        yield* change("thread.archive", limited);
        yield* count("archived", 0);

        expect(steps).toEqual(expected);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([{ who: "worker" }, { who: "worker's helper" }])(
  "a $who that hit a usage limit takes a slot until it is done, if it resumes",
  ({ who }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const sweep = yield* startUsageLimitRecovery;
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const coordinator = yield* t3.turnOf(id, 1);
          const counts: Array<readonly [when: string, running: number]> = [];
          const count = (when: string) =>
            Effect.map(t3.countRunning(id), (running) => counts.push([when, running]));

          // On another provider, so that the limit doesn't hold back its own turns.
          const above =
            who === "worker" ? null : yield* t3.delegate(coordinator, "Check the docs", codex);
          const limited = yield* t3.delegate(above ?? coordinator, "Sort the changelog", claude);
          if (above !== null) yield* t3.finish(above);
          yield* hitUsageLimit(limited);
          yield* t3.runEnds(limited, "failed");
          if (above !== null) yield* t3.finish(yield* t3.turnOf(above.turn.threadId, 2));
          yield* count("just hit it");
          yield* t3.effects.drain();
          yield* sweep;
          yield* count("waits for the reset");
          yield* TestClock.adjust("1 hour");
          yield* count("still waits an hour later");
          const settings = yield* ServerSettings.ServerSettingsService;
          const switchClaude = (enabled: boolean) =>
            settings.updateSettings({
              providerInstances: Object.fromEntries(
                drivers.map((driver) => [
                  driver,
                  { driver, enabled: enabled || driver !== claude },
                ]),
              ),
            });
          yield* switchClaude(false);
          yield* count("its provider switched off");
          const inFolder = yield* t3.countRunning(id, { countSwitchedOff: true });
          counts.push(["the same, counted anyway", inFolder]);
          yield* switchClaude(true);
          yield* count("switched on again");
          // The resume starts after the count's first look at the worker and before its second.
          const reached = yield* Deferred.make<void>();
          const isResumed = yield* Deferred.make<void>();
          let looks = 0;
          const counting = yield* count("resumes meanwhile").pipe(
            Effect.provideService(BeforeOwnRead, (threadId) =>
              threadId === limited.turn.threadId && ++looks === 2
                ? Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(Deferred.await(isResumed)),
                    // A count that keeps the resume waiting until it is done is right too.
                    Effect.timeoutOption("5 seconds"),
                    TestClock.withLive,
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* Effect.raceFirst(Deferred.await(reached), Fiber.await(counting));
          yield* sweep;
          const resumed = yield* t3.turnOf(limited.turn.threadId, 2);
          yield* Deferred.succeed(isResumed, undefined);
          yield* Fiber.join(counting);
          yield* count("resumed");
          yield* t3.finish(resumed, "Sorted.");
          if (above !== null) {
            yield* t3.finish(yield* t3.turnOf(above.turn.threadId, 3));
            // Until then the worker still owes its helper's result a turn, and keeps its slot.
            yield* t3.resultDelivered(limited.turn.threadId, "Sorted.");
          }
          yield* t3.effects.drain();
          yield* count("done");

          yield* settings.updateSettings({ autoResumeLimitedThreads: false });
          const waiting = yield* t3.delegate(coordinator, "Announce the release", cursor);
          yield* hitUsageLimit(waiting);
          yield* t3.runEnds(waiting, "failed");
          yield* count("another one hit it and won't resume by itself");
          expect(counts).toEqual([
            ["just hit it", 1],
            ["waits for the reset", 1],
            ["still waits an hour later", 1],
            ["its provider switched off", 0],
            ["the same, counted anyway", 1],
            ["switched on again", 1],
            ["resumes meanwhile", 1],
            ["resumed", 1],
            ["done", 0],
            ["another one hit it and won't resume by itself", 0],
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  { left: "a message", end: "its turn ended", running: 1 },
  { left: "its helper's result", end: "its turn ended", running: 1 },
  { left: "a message", end: "it was stopped", running: 0 },
  { left: "its helper's result", end: "it was stopped", running: 0 },
  { left: "a message", end: "it was archived for a while", running: 0 },
])("a worker that didn't read $left before $end counts $running", ({ left, end, running }) =>
  scenario(
    Effect.gen(function* () {
      const isStopped = end === "it was stopped";
      const isArchived = end === "it was archived for a while";
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones", codex);
        const { threadId, runId } = worker.turn;
        const helper = left === "a message" ? null : yield* t3.delegate(worker, "Find the dates");
        install.unreadSteers.add(threadId);
        if (helper === null) {
          yield* t3.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("steer"),
            text: "Also cover DST",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "turn-item.updated" &&
              payload.threadId === threadId &&
              payload.type === "user_message" &&
              payload.status === "pending",
          );
        } else {
          yield* t3.finish(helper, "Found.");
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === helper.turn.threadId &&
              payload.completionDelivery?.state === "delivered",
          );
        }
        // The message is sent again only once the ended turn's files are saved.
        const saving = yield* install.holdAt("getCheckpointCaptureContext", threadId);
        if (isStopped) {
          yield* t3.stop(threadId);
          yield* t3.runEnds(worker, "interrupted");
        } else {
          yield* t3.finish(worker);
        }
        yield* saving.reached;
        const change = (type: "thread.archive" | "thread.unarchive") =>
          t3.orchestrator.dispatch({ type, commandId: CommandId.make(type), threadId });
        if (isArchived) yield* change("thread.archive");
        const counts = [yield* t3.countRunning(id)];
        yield* saving.release;
        if (end === "its turn ended") yield* t3.turnOf(threadId, 2);
        yield* t3.effects.drain();
        yield* TestClock.adjust("1 hour");
        yield* t3.effects.drain();
        if (isArchived) {
          yield* change("thread.unarchive");
          yield* TestClock.adjust("1 hour");
          yield* t3.effects.drain();
        }
        counts.push(yield* t3.countRunning(id));
        // In this order, so that a turn that did start isn't mistaken for a wrong count.
        expect(t3.turnCounts(threadId)).toEqual([running === 1 ? 2 : 1]);
        expect(counts).toEqual([running, running]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { when: "it won't resume", resumes: false, running: 0 },
  { when: "it resumes", resumes: true, running: 1 },
  { when: "the user then picks another provider", resumes: false, picks: codex, running: 0 },
])(
  "a worker with a message queued behind its usage limit counts $running if $when",
  ({ resumes, picks, running }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: resumes } });
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const sweep = yield* startUsageLimitRecovery;
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const worker = yield* t3.delegate(yield* t3.turnOf(id, 1), "Fix time zones");
          yield* t3.queue(worker, "Then add --csv");
          yield* hitUsageLimit(worker);
          yield* t3.runEnds(worker, "failed");
          yield* t3.effects.drain();
          yield* sweep;
          const counts = [yield* t3.countRunning(id)];
          if (picks !== undefined) {
            yield* t3.orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("pick-another-provider"),
              threadId: worker.turn.threadId,
              modelSelection: modelOf(picks),
            });
          }
          yield* TestClock.adjust("1 hour");
          yield* sweep;
          if (resumes) yield* t3.turnOf(worker.turn.threadId, 2);
          yield* t3.effects.drain();
          counts.push(yield* t3.countRunning(id));
          expect(t3.turnCounts(worker.turn.threadId)).toEqual([running === 1 ? 2 : 1]);
          expect(counts).toEqual([running, running]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  { sender: "agent", running: 1 },
  { sender: "user", running: 0 },
] as const)(
  "a worker whose turn ended counts $running if a held message from the $sender waits",
  ({ sender, running }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { id } = yield* t3.create("Todo cleanup");
          yield* t3.send(id, "Go");
          const worker = yield* t3.delegate(yield* t3.turnOf(id, 1), "Fix time zones");
          const { threadId } = worker.turn;
          yield* t3.send(threadId, "Then add --csv", sender, "queue_after_active");
          yield* t3.stop(threadId);
          yield* t3.runEnds(worker, "interrupted");
          // An agent's message starts a turn and leaves the ones that Stop held as they are.
          yield* t3.send(threadId, "Carry on", "agent");
          const next = yield* t3.turnOf(threadId, 2);
          // The server releases an agent's message only once the ended turn's files are saved.
          const saving = yield* install.holdAt("getCheckpointCaptureContext", threadId);
          yield* t3.finish(next);
          yield* saving.reached;
          const counts = [yield* t3.countRunning(id)];
          yield* saving.release;
          if (sender === "agent") yield* t3.turnOf(threadId, 3);
          yield* t3.effects.drain();
          counts.push(yield* t3.countRunning(id));
          expect(counts).toEqual([running, running]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("a worker whose helper's result is held behind a failed turn takes no slot", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const worker = yield* t3.delegate(yield* t3.turnOf(id, 1), "Fix time zones", codex);
        const { threadId } = worker.turn;
        const helper = yield* t3.delegate(worker, "Find the dates");
        // The result can't join the turn any more, so it waits for the next one.
        install.declinedSteers.add(threadId);
        yield* t3.finish(helper, "Found.");
        const waits = (isHeld: boolean) =>
          t3.recorded(
            ({ type, payload }) =>
              (type === "run.created" || type === "run.updated") &&
              payload.threadId === threadId &&
              payload.status === "queued" &&
              (payload.queueHeld === true) === isHeld,
          );
        yield* waits(false);
        const counts = [yield* t3.countRunning(id)];
        yield* hitUsageLimit(worker, "provider_error");
        yield* waits(true);
        yield* t3.effects.drain();
        counts.push(yield* t3.countRunning(id));
        expect(counts).toEqual([1, 0]);
        expect(t3.turnCounts(threadId)).toEqual([1]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker its helper is about to wake takes a slot", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const worker = yield* t3.delegate(coordinator, "Fix time zones");
        const helper = yield* t3.delegate(worker, "Find the dates");
        yield* t3.finish(worker);
        yield* t3.finish(helper, "Found.");
        yield* t3.resultSaved(helper.turn.threadId, "Found.");
        const counts = [yield* t3.countRunning(id)];
        for (const type of ["thread.archive", "thread.delete"] as const) {
          const { threadId } = helper.turn;
          yield* t3.orchestrator.dispatch({ type, commandId: CommandId.make(type), threadId });
          counts.push(yield* t3.countRunning(id));
        }
        yield* TestClock.adjust("1 hour");
        counts.push(yield* t3.countRunning(id));
        expect(counts).toEqual([1, 1, 1, 1]);
        expect(t3.turnCounts(worker.turn.threadId)).toEqual([1]);
      }).pipe(
        // Wakes are sent only once the server is up, which this one never is.
        Effect.provide(install.server({ restarted: false, activated: Effect.never })),
      );
    }),
  ),
);

it.effect.each([
  { continues: true, running: 4 },
  { continues: false, running: 0 },
])(
  "an hour after a restart, $running of four cut workers take a slot when continuing is $continues",
  ({ continues, running }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({
          settings: { continueThreadsAfterServerUpdate: continues },
        });
        const id = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const coordinator = yield* t3.createIdle("Todo cleanup");
          const { threadId } = coordinator.turn;
          for (const title of ["Fix time zones", "Add --json"]) {
            const { workerThreadId } = yield* t3.startWorker(threadId, title);
            const worker = yield* t3.turnOf(workerThreadId, 1);
            // What the user sends a busy worker is held after a restart.
            if (title === "Add --json") yield* t3.queue(worker, "Then add --csv");
          }
          const { workerThreadId } = yield* t3.startWorker(threadId, "Run the slow tests");
          const waiting = yield* t3.turnOf(workerThreadId, 1);
          yield* leaveCommandRunning(waiting, "npm run test:slow", true);
          yield* t3.finish(waiting);
          yield* t3.effects.drain();
          // It is cut before it reads its helper's result, though its provider took that.
          const { workerThreadId: unread } = yield* t3.startWorker(
            threadId,
            "Find the slow tests",
            { target: { providerInstanceId: ProviderInstanceId.make(codex), model: "codex-test" } },
          );
          const reading = yield* t3.turnOf(unread, 1);
          const helper = yield* t3.delegate(reading, "Time the tests");
          install.unreadSteers.add(unread);
          yield* t3.finish(helper, "Timed.");
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "subagent.updated" &&
              payload.childThreadId === helper.turn.threadId &&
              payload.completionDelivery?.state === "delivered",
          );
          yield* t3.effects.drain();
          expect(yield* t3.countRunning(threadId)).toBe(4);
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.prepareForShutdown;
          return threadId;
        }).pipe(Effect.provide(install.server({ restarted: false })));

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.recover;
          yield* TestClock.adjust("1 hour");
          const counted = Effect.match(t3.countRunning(id), {
            onSuccess: (count) => count,
            onFailure: (error) => error._tag,
          });
          const before = yield* counted;
          // What to continue can't be read, so a count without it could be too low.
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json = '{'
              WHERE effect_type = 'provider-runtime.continue'`;
          }).pipe(Effect.provide(install.databaseLayer));
          expect([before, yield* counted]).toEqual([
            running,
            continues ? "InitiativeWorkerCountError" : running,
          ]);
        }).pipe(
          // It has saved what to continue, and hasn't sent it yet.
          Effect.provide(
            install.server({ restarted: false, stalled: true, activated: Effect.never }),
          ),
        );
      }),
    ),
);

const readHelperResult = Effect.fn("readHelperResult")(function* (
  { orchestrator, agents }: Effect.Success<ReturnType<typeof useServer>>,
  worker: StartedTurn,
  taskId: NodeId,
) {
  const afterSend = yield* Deferred.make<Effect.Effect<void>>();
  const read = yield* agents.taskStatus(
    {
      ...scopeOf(worker),
      afterResponseSent: (work) => Deferred.succeed(afterSend, work).pipe(Effect.asVoid),
    },
    taskId,
  );
  expect(read.status).toBe("completed");
  const delivery = orchestrator
    .getThreadProjection(worker.turn.threadId)
    .pipe(
      Effect.map(({ subagents }) => subagents.find(({ id }) => id === taskId)?.completionDelivery),
    );
  expect((yield* delivery)?.state).toBe("claimed");
  const acknowledge = yield* Deferred.await(afterSend);
  yield* acknowledge;
  expect(yield* delivery).toMatchObject({
    state: "acknowledged",
    observedByRunId: worker.turn.runId,
  });
});

/** For each saved result a turn of the worker is to be told of, how many tasks it covers. */
const deliveries = Effect.fn("deliveries")(function* (
  { orchestrator }: Effect.Success<ReturnType<typeof useServer>>,
  threadId: ThreadId,
) {
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  return runs.flatMap(({ status, delegatedCompletion }) =>
    delegatedCompletion?.delivery == null
      ? []
      : [[status, delegatedCompletion.delivery.taskIds.length]],
  );
});

it.effect(
  "a cut worker that read its helper's result releases its slot on restart without a second wake",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({
          settings: { continueThreadsAfterServerUpdate: false },
        });
        const { id, workerThreadId } = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones", {
            target: { providerInstanceId: ProviderInstanceId.make(codex), model: "codex-test" },
          });
          const worker = yield* t3.turnOf(workerThreadId, 1);
          const helper = yield* t3.delegate(worker, "Find the dates");
          const offered = yield* Deferred.make<void>();
          install.unansweredSteers.set(workerThreadId, offered);
          yield* t3.finish(helper, "Found.");
          yield* Deferred.await(offered);
          expect(yield* deliveries(t3, workerThreadId)).toEqual([["running", 1]]);
          expect(yield* t3.countRunning(id)).toBe(1);

          const { subagents } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
          yield* readHelperResult(t3, worker, subagents[0]!.id);
          expect(yield* deliveries(t3, workerThreadId)).toEqual([]);
          expect(yield* t3.countRunning(id)).toBe(1);
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* recovery.prepareForShutdown;
          return { id, workerThreadId };
        }).pipe(Effect.provide(install.server({ restarted: false })));

        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.effects.drain();
          expect(yield* deliveries(t3, workerThreadId)).toEqual([]);
          expect(yield* t3.runStatuses(workerThreadId)).toEqual(["cancelled"]);
          const counts = [yield* t3.countRunning(id)];
          yield* TestClock.adjust("3 minutes");
          yield* t3.effects.drain();
          counts.push(yield* t3.countRunning(id));
          expect(t3.turnCounts(workerThreadId)).toEqual([1]);
          expect(counts).toEqual([0, 0]);
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }),
    ),
);

it.effect(
  "a worker takes a slot until it is woken by a second helper, if it read the first's",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones");
          const worker = yield* t3.turnOf(workerThreadId, 1);
          const first = yield* t3.delegate(worker, "Find the dates");
          const second = yield* t3.delegate(worker, "Time the tests");
          yield* t3.finish(worker);
          yield* t3.finish(first, "Found.");
          const woken = yield* t3.turnOf(workerThreadId, 2);
          const { subagents } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
          const task = subagents.find(
            ({ childThreadId }) => childThreadId === first.turn.threadId,
          )!;
          yield* readHelperResult(t3, woken, task.id);
          yield* t3.finish(second, "Timed.");
          yield* t3.resultSaved(second.turn.threadId, "Timed.");

          // The second result waits behind the first, and is sent once this turn's files are saved.
          const saving = yield* install.holdAt("getCheckpointCaptureContext", workerThreadId);
          yield* t3.finish(woken);
          yield* saving.reached;
          expect(yield* deliveries(t3, workerThreadId)).toEqual([["completed", 0]]);
          const counts = [yield* t3.countRunning(id)];
          yield* TestClock.adjust("3 minutes");
          counts.push(yield* t3.countRunning(id));
          yield* saving.release;
          const next = yield* t3.turnOf(workerThreadId, 3);
          expect(lastLine(next)).toBe("Timed.");
          expect(counts).toEqual([1, 1]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([true, false])(
  "a declined steer wakes a worker only when it still needs the helper result (read: %s)",
  (read) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const { workerThreadId } = yield* t3.startWorker(id, "Fix time zones", {
            target: { providerInstanceId: ProviderInstanceId.make(codex), model: "codex-test" },
          });
          const worker = yield* t3.turnOf(workerThreadId, 1);
          const helper = yield* t3.delegate(worker, "Find the dates");
          const offered = yield* Deferred.make<void>();
          const declines = yield* Deferred.make<void>();
          install.unansweredSteers.set(workerThreadId, offered);
          install.lateDeclines.set(workerThreadId, declines);
          yield* t3.finish(helper, "Found.");
          yield* Deferred.await(offered);
          const { subagents } = yield* t3.orchestrator.getThreadProjection(workerThreadId);
          if (read) yield* readHelperResult(t3, worker, subagents[0]!.id);
          yield* t3.finish(worker);
          expect(yield* deliveries(t3, workerThreadId)).toEqual(read ? [] : [["completed", 1]]);
          expect(yield* t3.runStatuses(workerThreadId)).toEqual(["completed"]);
          const running = yield* t3.countRunning(id);
          yield* Deferred.succeed(declines, undefined);
          yield* t3.effects.drain();
          if (read) {
            expect(t3.turnCounts(workerThreadId)).toEqual([1]);
            expect(yield* t3.countRunning(id)).toBe(0);
          } else {
            const wake = yield* t3.turnOf(workerThreadId, 2);
            expect(lastLine(wake)).toBe("Found.");
            expect(yield* t3.countRunning(id)).toBe(1);
          }
          expect(running).toBe(read ? 0 : 1);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

type Server = Effect.Success<ReturnType<typeof useServer>>;
const taskId = (id: string) => InitiativeTaskId.make(id);

type ReadPullRequest = Parameters<
  InitiativeQueueService.InitiativeQueueService["Service"]["start"]
>[0]["readPullRequest"];

/** Starts what T3 Code runs to start approved tasks. A pass over them runs when the test says so. */
const startQueueWith = Effect.fn("startQueue")(function* (
  readPullRequest: ReadPullRequest = () => Effect.succeed(null),
) {
  const clock = yield* Clock.Clock;
  const { scheduler, sweep } = yield* heldSweep;
  // The pause before a claim ends at once. Every other wait goes by the test's clock.
  const withoutPause = Effect.provideService(Clock.Clock, {
    ...clock,
    sleep: (duration) =>
      Duration.toMillis(duration) === 3_000 ? Effect.void : clock.sleep(duration),
  });
  const stackBase = yield* InitiativeStackBase.InitiativeStackBase;
  /** The tasks whose base has been looked for. */
  const resolved = yield* Queue.unbounded<InitiativeTaskId>();
  const watchedStackBase = Layer.succeed(InitiativeStackBase.InitiativeStackBase, {
    ...stackBase,
    resolve: (input) =>
      Effect.tap(stackBase.resolve(input), () => Queue.offer(resolved, input.taskId)),
  });
  const queue = yield* Effect.gen(function* () {
    const context = yield* Layer.build(
      InitiativeQueueService.layer.pipe(Layer.provide(Layer.merge(scheduler, watchedStackBase))),
    );
    const service = Context.get(context, InitiativeQueueService.InitiativeQueueService);
    yield* service.start({ readPullRequestState: () => Effect.succeed(null), readPullRequest });
    return service;
  }).pipe(withoutPause);
  const look = withoutPause(yield* sweep);
  // However little it has heard, it looks at everything after 10 minutes.
  const pass = Effect.andThen(TestClock.adjust("11 minutes"), look);
  const useBases = Effect.fnUntraced(function* (count: number) {
    yield* Queue.takeN(resolved, count);
    yield* TestClock.adjust("10 seconds");
    yield* look;
  });
  return {
    service: queue,
    subscribeList: queue.subscribeList,
    look,
    pass,
    /** A pass that looks for the base of so many tasks, and another that uses what was found. */
    passWithBases: Effect.fn("passWithBases")(function* (count = 1) {
      yield* Queue.clear(resolved);
      yield* pass;
      yield* useBases(count);
    }),
    /** The same for one task that was approved just now, whose base may be looked for already. */
    lookWithBase: Effect.andThen(look, useBases(1)),
  };
});
const startQueue = startQueueWith();

/** What the user does with one initiative's plan, and sees of it. */
const usePlan = Effect.fn("usePlan")(function* (
  t3: Server,
  { subscribeList }: Effect.Success<typeof startQueue>,
  initiativeId: ThreadId,
) {
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const plans = yield* InitiativePlanService.InitiativePlanService;
  const until = (fits: (list: InitiativeTaskListResult) => boolean) =>
    subscribeList(initiativeId).pipe(
      Stream.filter(fits),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const planOf = (list: InitiativeTaskListResult, id: string) =>
    list.tasks.find((task) => task.id === id)!.plan!;
  const workerOf = Effect.fn("workerOf")(function* (id: string) {
    const hasWorker = ({ worker }: InitiativeTaskListResult["tasks"][number]) => worker !== null;
    const { tasks } = yield* until((list) =>
      list.tasks.some((task) => task.id === id && hasWorker(task)),
    );
    return tasks.find((task) => task.id === id)!.worker!.threadId;
  });
  return {
    tasks,
    planOf,
    until,
    stopped: Effect.map(
      until(({ queue }) => queue!.stopped !== null),
      (list) => ({
        ...list.queue!.stopped!,
        list,
      }),
    ),
    workerOf,
    /** The first turn of the worker that the queue started for this task. */
    turnFor: (id: string) => Effect.flatMap(workerOf(id), (worker) => t3.turnOf(worker, 1)),
    setLimit: (limit: number) => plans.setWorkerLimit({ initiativeId, limit }),
    continueQueue: (stoppedAt: string) => plans.continueQueue({ initiativeId, stoppedAt }),
    approve: Effect.fn("approve")(function* (
      ...proposed: ReadonlyArray<
        string | (Omit<Parameters<typeof plans.propose>[0]["tasks"][number], "id"> & { id: string })
      >
    ) {
      const all = proposed.map((task) =>
        typeof task === "string"
          ? { id: taskId(task), title: task }
          : { ...task, id: taskId(task.id) },
      );
      yield* plans.propose({ initiativeId, tasks: all });
      const shown = yield* tasks.list(initiativeId, { plans: true });
      const { results } = yield* plans.approve({
        initiativeId,
        tasks: all.map(({ id }) => ({ id, fingerprint: planOf(shown, id).fingerprint! })),
      });
      expect(results).toEqual(all.map(({ id }) => ({ id, refused: null })));
    }),
  };
});

it.effect("approved tasks start by themselves in their own worktrees, up to the limit", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(2);
        yield* plan.tasks.create({
          initiativeId: id,
          id: taskId("A"),
          title: "Fix time zones",
          description: "Due dates are a day off.",
          issue: {
            tracker: IssueTrackerKind.make("linear"),
            key: "TODO-1",
            url: "https://linear.app/acme/issue/TODO-1",
          },
        });
        yield* plan.approve(
          { id: "A" },
          { id: "B", title: "Add --json", modelSelection: modelOf(codex) },
          "C",
          "D",
        );
        yield* queue.pass;
        const first = yield* plan.turnFor("A");
        const second = yield* plan.turnFor("B");
        const briefOf = ({ turn }: StartedTurn) =>
          turn.message.text.split("\n").slice(2).join("\n");
        expect([first, second].map(briefOf)).toEqual([
          "Fix time zones\n\nDue dates are a day off.\n\nIssue: TODO-1 https://linear.app/acme/issue/TODO-1",
          "Add --json",
        ]);
        expect([first, second].map(({ turn: { modelSelection } }) => modelSelection)).toMatchObject(
          [modelOf(claude), modelOf(codex)],
        );
        const places = [first, second].map(({ turn }) => turn.runtimePolicy.cwd);
        expect(new Set([install.checkout, ...places]).size).toBe(3);
        expect(t3.turnCounts(id)).toEqual([1]);

        yield* t3.finish(first, "Due dates now use UTC.");
        const woken = yield* t3.turnOf(id, 2);
        expect(lastLine(woken)).toBe("Due dates now use UTC.");
        yield* queue.pass;
        yield* plan.turnFor("C");
        const list = yield* plan.until(({ queue }) => queue!.running === 2);
        expect(plan.planOf(list, "D").waiting).toEqual({ kind: "slot" });
        const prompts = (yield* t3.workers(id)).map(({ prompt }) => prompt);
        expect(prompts.toSorted()).toEqual(["Add --json", "C", briefOf(first)]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker the queue started can ask in plain text and goes on with the answer", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("Import old files");
        yield* queue.pass;
        const worker = yield* plan.turnFor("Import old files");
        const { threadId, runId } = worker.turn;
        const questions = yield* lookForQuestions(FORMAT_FOUND);

        yield* t3.finish(worker, CHOICES);
        yield* t3.checkpointSaved(worker);
        yield* questions.sweep;
        const { requestId } = plainTextQuestionIds(runId);
        expect(yield* requestStatuses(t3, threadId)).toEqual([[requestId, "pending"]]);
        expect(questions.approvesTasksInApp).toEqual([false]);
        yield* answerQuestion(t3, worker.turn, "B: Drop the old one");
        const answered = yield* t3.turnOf(threadId, 2);
        expect(answered.turn.message.text).toBe(
          `${FORMAT_QUESTION.context} ${FORMAT_QUESTION.question}\nB: Drop the old one`,
        );
        expect(yield* requestStatuses(t3, threadId)).toEqual([[requestId, "resolved"]]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { during: "its question is open" },
  { during: "its reply is still read" },
] as const)("a worker's slot goes to the next approved task while $during", ({ during }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(1);
        yield* plan.approve("First", "Second");
        yield* queue.pass;
        const first = yield* plan.turnFor("First");
        const full = yield* plan.until((list) => list.queue!.running === 1);
        expect(plan.planOf(full, "Second").waiting).toEqual({ kind: "slot" });

        // Before the check, which a later step of the clock would time out.
        yield* TestClock.adjust("11 minutes");
        const slow = yield* slowModel;
        const questions = yield* lookForQuestions(slow.answer);
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        const { threadId, runId } = first.turn;
        const checking = yield* Effect.forkScoped(questions.react(threadId));
        yield* slow.reading;
        const readToTheEnd = Effect.andThen(slow.release, Fiber.join(checking));
        const open = [[plainTextQuestionIds(runId).requestId, "pending"]];
        if (during === "its question is open") {
          yield* readToTheEnd;
          expect(yield* requestStatuses(t3, threadId)).toEqual(open);
        }
        yield* queue.look;
        const freed = yield* plan.until(() => true);
        expect(plan.planOf(freed, "Second").waiting).toBeUndefined();
        yield* plan.turnFor("Second");
        yield* readToTheEnd;
        expect(yield* requestStatuses(t3, threadId)).toEqual(open);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a coordinator's plain text question and its answer leave a stopped queue stopped", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("A");
        yield* t3.stop(id);
        yield* queue.pass;
        const { list: _, ...stop } = yield* plan.stopped;
        // Its next worker tells that the queues were gone through.
        const { threadId: otherId } = (yield* t3.createIdle("Other")).turn;
        const other = yield* usePlan(t3, queue, otherId);
        const stillStopped = Effect.fnUntraced(function* (when: string) {
          yield* other.approve(when);
          yield* queue.pass;
          yield* other.turnFor(when);
          const list = yield* plan.until(() => true);
          expect(list.queue!.stopped).toEqual(stop);
          expect(plan.planOf(list, "A").waiting).toEqual({ kind: "queue-stopped" });
          expect(yield* t3.workers(id)).toEqual([]);
        });

        yield* t3.send(id, "How should old files be read?");
        const asking = yield* t3.turnOf(id, 2);
        yield* t3.finish(asking, CHOICES);
        yield* t3.checkpointSaved(asking);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.sweep;
        const { requestId } = plainTextQuestionIds(asking.turn.runId);
        expect(yield* requestStatuses(t3, id)).toEqual([[requestId, "pending"]]);
        expect(questions.approvesTasksInApp).toEqual([true]);
        yield* stillStopped("asked");

        yield* answerQuestion(t3, asking.turn, "B: Drop the old one");
        yield* t3.finish(yield* t3.turnOf(id, 3), "Then I'll drop it.");
        expect(yield* requestStatuses(t3, id)).toEqual([[requestId, "resolved"]]);
        yield* stillStopped("answered");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a coordinator can ask while the queue works, and knows of the buttons there are", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const plans = yield* InitiativePlanService.InitiativePlanService;
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("A");
        yield* queue.pass;
        yield* plan.turnFor("A");
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const ask = Effect.fnUntraced(function* (
          ordinal: number,
          during: Effect.Effect<unknown, Error> = Effect.void,
        ) {
          yield* t3.send(id, `Go on ${ordinal}`);
          const asking = yield* t3.turnOf(id, ordinal);
          yield* TestClock.adjust("1 second");
          yield* during;
          yield* TestClock.adjust("1 second");
          yield* t3.finish(asking, CHOICES);
          yield* t3.checkpointSaved(asking);
          return plainTextQuestionIds(asking.turn.runId).requestId;
        });

        const first = yield* ask(2);
        yield* questions.sweep;
        expect(yield* t3.countRunning(id)).toBe(1);
        expect(yield* requestStatuses(t3, id)).toEqual([[first, "pending"]]);

        yield* plans.propose({ initiativeId: id, tasks: [{ id: taskId("B"), title: "B" }] });
        yield* ask(3);
        yield* questions.sweep;
        yield* ask(4, plan.approve("B"));
        yield* questions.sweep;
        yield* plans.propose({ initiativeId: id, tasks: [{ id: taskId("C"), title: "C" }] });
        yield* ask(
          5,
          plans.sendBack({
            initiativeId: id,
            ids: [taskId("C")],
            note: "No",
          }),
        );
        // T3 Code tells it of the note, so both replies are unread.
        const told = yield* t3.turnOf(id, 6);
        yield* TestClock.adjust("1 second");
        yield* t3.finish(told, "I'll leave it out.");
        yield* t3.checkpointSaved(told);
        yield* questions.sweep;
        expect(
          questions.approvesTasksInApp,
          "none, proposed, approved in the turn, sent back in the turn",
        ).toEqual([false, true, true, true]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a limited helper holds back its worker's check only while its provider is on", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const settings = yield* ServerSettings.ServerSettingsService;
        const resumeLimited = yield* startUsageLimitRecovery;
        yield* t3.addProject(install.checkout);
        const team = yield* startTeam(t3);
        const worker = yield* team.start("Has a helper");
        const { threadId } = worker.turn;
        const helper = yield* t3.delegate(worker, "Helps", codex);
        yield* t3.finish(worker, "Started a helper.");
        yield* hitUsageLimit(helper);
        yield* t3.runEnds(helper, "failed");
        const told = yield* t3.turnOf(threadId, 2);
        yield* t3.finish(told, CHOICES);
        yield* t3.checkpointSaved(told);
        yield* t3.resultDelivered(helper.turn.threadId);
        yield* t3.effects.drain();
        yield* resumeLimited;
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* questions.sweep;
        expect(questions.asked).toEqual([]);

        yield* settings.updateSettings({
          providerInstances: { [codex]: { driver: codex, enabled: false } },
        });
        yield* questions.sweep;
        expect(yield* requestStatuses(t3, threadId)).toEqual([
          [plainTextQuestionIds(told.turn.runId).requestId, "pending"],
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a task says how many local commits its worker doesn't have, also after a restart", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall({ planApproval: true });
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-origin-" });
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId } = (yield* t3.createIdle("Todo cleanup")).turn;
        const commit = (cwd: string, message: string) =>
          t3.git(
            cwd,
            ..."-c user.name=Test -c user.email=test@example.com commit --allow-empty -m".split(
              " ",
            ),
            message,
          );
        yield* t3.git(install.checkout, "branch", "-M", "main");
        yield* t3.git(origin, "clone", install.checkout, ".");
        yield* t3.git(install.checkout, "remote", "add", "origin", origin);
        yield* commit(origin, "Merged on the host");
        yield* commit(install.checkout, "Local 1");
        yield* commit(install.checkout, "Local 2");
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, threadId);
        yield* plan.approve("A");
        yield* queue.pass;
        const { turn } = yield* plan.turnFor("A");
        expect(yield* t3.git(turn.runtimePolicy.cwd!, "rev-parse", "HEAD")).toBe(
          yield* t3.git(origin, "rev-parse", "HEAD"),
        );
        const list = yield* plan.tasks.list(threadId, { plans: true });
        expect(plan.planOf(list, "A").commitsLeftOut).toBe(2);
        return threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        const { tasks: after } = yield* tasks.list(id, { plans: true });
        expect(after.map(({ plan }) => plan!.commitsLeftOut)).toEqual([2]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

const REPOSITORY = "acme/todo-cli";

/** The Git host: its repository, and the pull requests that are open there. */
const makeHost = Effect.fn("makeHost")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return {
    origin: yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-origin-" }),
    pullRequests: new Map<
      number,
      {
        readonly headBranch: string;
        readonly baseBranch: string;
        /** Its last commit, once it is merged. */
        readonly mergedAs?: string;
      }
    >(),
  };
});

/** An initiative's autonomous run, the project's Git repository and what is on the host. */
const useRun = Effect.fn("useRun")(function* (
  t3: Server,
  checkout: string,
  { origin, pullRequests }: Effect.Success<ReturnType<typeof makeHost>>,
  initiativeId: ThreadId,
) {
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const fs = yield* FileSystem.FileSystem;
  const runId = InitiativeRunId.make("run");
  const committing = "-c user.name=Test -c user.email=test@example.com".split(" ");
  const headOf = (branch: string) => t3.git(origin, "rev-parse", `refs/heads/${branch}`);
  const readPullRequest: ReadPullRequest = ({ number }) =>
    Effect.gen(function* () {
      const { headBranch, baseBranch, mergedAs } = pullRequests.get(number)!;
      const headSha = mergedAs ?? (yield* headOf(headBranch));
      const state = mergedAs === undefined ? ("open" as const) : ("merged" as const);
      return { state, headBranch, headSha, baseBranch };
    }).pipe(Effect.orDie);
  const cwdOf = ({ turn }: StartedTurn) => turn.runtimePolicy.cwd!;
  const branchOf = ({ turn }: StartedTurn) =>
    Effect.map(t3.orchestrator.getThreadProjection(turn.threadId), ({ thread }) => thread.branch!);
  const openPullRequest = Effect.fn("openPullRequest")(function* (
    number: number,
    threadId: ThreadId,
    headBranch: string,
    baseBranch = "main",
  ) {
    pullRequests.set(number, { headBranch, baseBranch });
    const key = { host: "github.com", repository: REPOSITORY, number };
    const url = `https://github.com/${REPOSITORY}/pull/${number}`;
    yield* t3.orchestrator.dispatch({
      type: "thread.pull-request.link",
      commandId: CommandId.make(`link:${number}`),
      threadId,
      ...key,
      url,
      source: "created",
    });
    yield* runs.joinPullRequest({ threadId, projectId, ...key, url, headBranch, baseBranch });
  });
  const push = (worker: StartedTurn, branch: string) =>
    t3.git(cwdOf(worker), "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
  return {
    runs,
    runId,
    readPullRequest,
    headOf,
    cwdOf,
    branchOf,
    openPullRequest,
    push,
    /** Gives the project an `origin` with the same `main`. */
    connect: Effect.gen(function* () {
      yield* t3.git(checkout, "branch", "-M", "main");
      yield* t3.git(origin, "clone", "--quiet", checkout, ".");
      yield* t3.git(checkout, "remote", "add", "origin", origin);
    }),
    setOrigin: (url = origin) => t3.git(checkout, "remote", "set-url", "origin", url),
    open: runs.open({ runId, initiativeId, goal: "Ship it", defaultBranch: "main" }),
    start: runs.move({ runId, from: ["first-questions", "ended"], to: "running" }),
    end: runs.move({
      runId,
      from: ["running"],
      to: "ended",
      values: { ended: { reason: "user" } },
    }),
    /** A commit that only the host has, on this branch, which starts at `from` if it is new. */
    commitOnHost: Effect.fn("commitOnHost")(function* (branch: string, from = branch) {
      const parent = yield* headOf(from);
      const commit = yield* t3.git(
        origin,
        ...committing,
        "commit-tree",
        "-m",
        branch,
        "-p",
        parent,
        `${parent}^{tree}`,
      );
      yield* t3.git(origin, "update-ref", `refs/heads/${branch}`, commit);
      return commit;
    }),
    /** Merges a pull request on the host, by default as one new commit. */
    mergeOnHost: Effect.fn("mergeOnHost")(function* (number: number) {
      const { headBranch, baseBranch } = pullRequests.get(number)!;
      const [into, head] = [yield* headOf(baseBranch), yield* headOf(headBranch)];
      const tree = yield* t3.git(origin, "merge-tree", "--write-tree", into, head);
      const commit = yield* t3.git(
        origin,
        ...committing,
        "commit-tree",
        "-m",
        `Squash #${number}`,
        "-p",
        into,
        tree,
      );
      yield* t3.git(origin, "update-ref", `refs/heads/${baseBranch}`, commit);
      pullRequests.set(number, { headBranch, baseBranch, mergedAs: head });
      return commit;
    }),
    /** The worker commits a file of its own. */
    commit: Effect.fn("commit")(function* (worker: StartedTurn, name: string) {
      const cwd = cwdOf(worker);
      yield* fs.writeFileString(`${cwd}/${name}`, `${name}\n`);
      yield* t3.git(cwd, "add", name);
      yield* t3.git(cwd, ...committing, "commit", "--quiet", "-m", name);
    }),
    merge: (worker: StartedTurn, branch: string) =>
      t3.git(cwdOf(worker), ...committing, "merge", "--quiet", "--no-edit", branch),
    /** Pushes the worker's branch and opens its pull request, as its turn does before it ends. */
    propose: Effect.fn("propose")(function* (number: number, worker: StartedTurn) {
      const branch = yield* branchOf(worker);
      yield* push(worker, branch);
      yield* openPullRequest(number, worker.turn.threadId, branch);
      return branch;
    }),
    finish: (worker: StartedTurn) =>
      Effect.andThen(t3.finish(worker, "Done."), t3.checkpointSaved(worker)),
  };
});

it.effect("in a run, work starts on the branch of what it needs, and other work on main", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const host = yield* makeHost();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, id);
        yield* run.connect;
        const main = yield* run.headOf("main");
        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(10);
        yield* plan.approve("Dates", {
          id: "Export",
          title: "Export",
          waitsFor: [taskId("Dates")],
        });
        yield* queue.pass;
        const dates = yield* plan.turnFor("Dates");

        const store = yield* InitiativeStore.InitiativeStore;
        const stackBase = yield* InitiativeStackBase.InitiativeStackBase;
        const steps = [
          ["no run", Effect.void, []],
          ["first questions", run.open, []],
          ["running", run.start, ["Export"]],
          ["paused", store.setPaused(id, true), []],
          ["resumed", store.setPaused(id, false), ["Export"]],
          ["ended", run.end, []],
          ["running again", run.start, ["Export"]],
        ] as const;
        for (const [step, change, decided] of steps) {
          yield* change;
          expect([...(yield* stackBase.bases(id)).keys()], step).toEqual(decided);
        }

        yield* run.commit(dates, "dates.txt");
        const branch = yield* run.propose(1, dates);
        const onHost = yield* run.commitOnHost(branch);
        const waiting = Effect.map(
          plan.until(() => true),
          (list) => plan.planOf(list, "Export").waiting,
        );
        const waitsForDates = { kind: "tasks", taskIds: ["Dates"] };
        yield* queue.passWithBases();
        expect(yield* waiting, "while it is worked on").toEqual(waitsForDates);
        yield* run.finish(dates);
        yield* run.setOrigin(`${host.origin}-gone`);
        yield* queue.passWithBases();
        expect(yield* waiting, "while the host is away").toEqual({
          kind: "base",
          reason: "unread",
          taskIds: ["Dates"],
        });

        yield* run.setOrigin();
        yield* queue.passWithBases();
        const startOf = Effect.fn("startOf")(function* (task: string) {
          const worker = yield* plan.turnFor(task);
          return {
            commit: yield* t3.git(run.cwdOf(worker), "rev-parse", "HEAD"),
            base: yield* t3.readBranchBase(install.checkout, yield* run.branchOf(worker)),
          };
        });
        expect(yield* startOf("Export")).toEqual({ commit: onHost, base: branch });
        yield* plan.approve("Unrelated");
        yield* queue.pass;
        expect(yield* startOf("Unrelated")).toEqual({ commit: main, base: "main" });
        const sql = yield* SqlClient.SqlClient;
        const saved = yield* sql`
          SELECT base_branch AS "branch", base_commit AS "commit", base_pr_json AS "pr"
          FROM initiative_task_plans WHERE task_id = 'Export'
        `;
        // What `pull_request_create` goes by.
        expect(saved).toEqual([
          {
            branch,
            commit: onHost,
            pr: JSON.stringify({ host: "github.com", repository: REPOSITORY, number: 1 }),
          },
        ]);
        expect(yield* run.headOf("main")).toBe(main);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("work that needs two branches waits until one has both, and one message says so", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const host = yield* makeHost();
      const text =
        '"Both" can\'t start yet: it needs "Dates" and "Export", and no branch contains all of their work. Put them in one line: have one worker bring the other\'s branch, or the default branch if that work is merged, into its own and push.';
      const told = ({ orchestrator }: Server, id: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(id), ({ messages }) =>
          messages.flatMap((message) =>
            message.text.startsWith('"Both" can\'t start') ? [message.text] : [],
          ),
        );
      const { id, dates, exporting } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, threadId);
        yield* run.connect;
        yield* run.open;
        yield* run.start;
        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, threadId);
        yield* plan.setLimit(10);
        const waitsFor = ["Dates", "Export"].map(taskId);
        yield* plan.approve("Dates", "Export", { id: "Both", title: "Both", waitsFor });
        // Moving the clock on would time out the workers' setup.
        yield* queue.pass;
        const workers = [yield* plan.turnFor("Dates"), yield* plan.turnFor("Export")] as const;
        for (const [index, worker] of workers.entries()) {
          yield* run.commit(worker, `${index}.txt`);
          yield* run.propose(index + 1, worker);
          yield* run.finish(worker);
        }
        yield* queue.passWithBases();
        const list = yield* plan.until(
          (shown) => plan.planOf(shown, "Both").waiting?.kind === "base",
        );
        expect(plan.planOf(list, "Both").waiting).toEqual({
          kind: "base",
          reason: "not-in-line",
          taskIds: waitsFor,
        });
        expect(yield* told(t3, threadId)).toEqual([]);
        yield* queue.passWithBases();
        yield* t3.recorded(
          ({ type, payload }) => type === "message.updated" && payload.text === text,
        );
        return { id: threadId, dates: workers[0], exporting: workers[1] };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const run = yield* useRun(t3, install.checkout, host, id);
        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, id);
        for (let looks = 0; looks < 3; looks += 1) yield* queue.passWithBases();
        expect(yield* told(t3, id)).toEqual([text]);

        yield* run.merge(exporting, yield* run.branchOf(dates));
        const branch = yield* run.branchOf(exporting);
        yield* run.push(exporting, branch);
        yield* queue.passWithBases();
        const both = yield* plan.turnFor("Both");
        expect(yield* t3.git(run.cwdOf(both), "rev-parse", "HEAD")).toBe(yield* run.headOf(branch));
        expect(yield* told(t3, id)).toEqual([text]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("what a finished worker still holds back keeps the next task waiting", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const host = yield* makeHost();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const fs = yield* FileSystem.FileSystem;
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, id);
        yield* run.connect;
        yield* run.open;
        yield* run.start;
        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("Dates", {
          id: "Export",
          title: "Export",
          waitsFor: [taskId("Dates")],
        });
        yield* queue.pass;
        const dates = yield* plan.turnFor("Dates");
        const { threadId, runId } = dates.turn;
        const cwd = run.cwdOf(dates);
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const stackBase = yield* InitiativeStackBase.InitiativeStackBase;
        const base = Effect.map(
          stackBase.resolve({
            initiativeId: id,
            taskId: taskId("Export"),
            readPullRequest: run.readPullRequest,
          }),
          (found) => (found.base.kind === "wait" ? found.base.wait : found.base),
        );
        const waitsForDates = { kind: "tasks", taskIds: ["Dates"] };
        const notPushed = { kind: "base", reason: "not-pushed", taskIds: ["Dates"] };

        yield* run.commit(dates, "dates.txt");
        const branch = yield* run.propose(1, dates);
        yield* t3.finish(dates, CHOICES);
        yield* t3.checkpointSaved(dates);
        yield* questions.sweep;
        expect(yield* requestStatuses(t3, threadId)).toEqual([
          [plainTextQuestionIds(runId).requestId, "pending"],
        ]);
        expect(yield* base, "while its question is open").toEqual(waitsForDates);
        yield* answerQuestion(t3, dates.turn, "B: Drop the old one");
        yield* run.finish(yield* t3.turnOf(threadId, 2));
        expect(yield* base).toMatchObject({ kind: "head", head: { branch } });

        yield* fs.writeFileString(`${cwd}/dates.txt`, "changed\n");
        expect(yield* base, "with a change that isn't committed").toEqual(notPushed);
        yield* t3.git(cwd, "checkout", "--quiet", "--detach");
        yield* t3.git(cwd, "checkout", "--quiet", "--", "dates.txt");
        expect(yield* base).toMatchObject({ kind: "head" });
        yield* run.commit(dates, "left-out.txt");
        expect(yield* base, "with a commit on no branch").toEqual(notPushed);

        const launch = yield* ThreadLaunchService.ThreadLaunchService;
        using _nonGit = vi
          .spyOn(launch, "isNonGitProject")
          .mockImplementation(() => Effect.succeed(true));
        expect(yield* base, "without Git").toEqual(waitsForDates);
        yield* plan.tasks.update({ initiativeId: id, id: taskId("Dates"), resolution: "done" });
        expect(yield* base, "done, without Git").toEqual({ kind: "default" });
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("work that was merged is taken from where it went", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const host = yield* makeHost();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, id);
        yield* run.connect;
        yield* run.open;
        yield* run.start;
        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(10);
        const waitsFor = (...ids: ReadonlyArray<string>) => ({ waitsFor: ids.map(taskId) });
        yield* plan.approve(
          "Dates",
          "Export",
          "Import",
          { id: "On Export", title: "On Export", ...waitsFor("Export") },
          { id: "On both", title: "On both", ...waitsFor("Export", "Import") },
          { id: "On Import", title: "On Import", ...waitsFor("Import") },
        );
        yield* queue.pass;
        const dates = yield* plan.turnFor("Dates");
        const exporting = yield* plan.turnFor("Export");
        const importing = yield* plan.turnFor("Import");
        for (const [index, worker] of [dates, exporting, importing].entries()) {
          for (const part of [1, 2]) yield* run.commit(worker, `${index}-${part}.txt`);
        }
        const lower = yield* run.propose(1, dates);
        const upper = yield* run.branchOf(exporting);
        yield* run.push(exporting, upper);
        yield* run.openPullRequest(2, exporting.turn.threadId, upper, lower);
        const beside = yield* run.propose(3, importing);
        for (const worker of [dates, exporting, importing]) yield* run.finish(worker);

        const stackBase = yield* InitiativeStackBase.InitiativeStackBase;
        const baseOf = (task: string, readPullRequest = run.readPullRequest) =>
          Effect.map(
            stackBase.resolve({ initiativeId: id, taskId: taskId(task), readPullRequest }),
            (found) => (found.base.kind === "wait" ? found.base.wait : found.base),
          );
        const away: ReadPullRequest = () => Effect.succeed(null);
        const notInLine = { kind: "base", reason: "not-in-line", taskIds: ["Export", "Import"] };

        const inLower = yield* run.mergeOnHost(2);
        const onLower = { kind: "head", head: { branch: lower, commit: inLower } };
        expect(yield* baseOf("On Export"), "merged into another branch").toMatchObject(onLower);
        expect(yield* baseOf("On Export"), "once that is saved").toMatchObject(onLower);
        expect(yield* baseOf("On both")).toEqual(notInLine);
        expect(yield* baseOf("On Export", away)).toEqual({
          kind: "base",
          reason: "unread",
          taskIds: ["Export"],
        });

        yield* run.mergeOnHost(1);
        yield* run.commitOnHost("main");
        expect(yield* baseOf("On Export"), "once all is on main").toEqual({ kind: "default" });
        expect(yield* baseOf("On both")).toEqual({
          ...notInLine,
          taskIds: ["Import", "Export"],
        });
        yield* t3.git(run.cwdOf(importing), "fetch", "--quiet", "origin", "main");
        yield* run.merge(importing, "FETCH_HEAD");
        yield* run.push(importing, beside);
        yield* run.commitOnHost("main");
        expect(yield* baseOf("On both")).toMatchObject({ kind: "head", head: { branch: beside } });

        const head = yield* run.headOf(beside);
        yield* run.mergeOnHost(3);
        // The first look saves that it was merged.
        yield* baseOf("On Import");
        expect(yield* baseOf("On Import")).toEqual({ kind: "default" });
        const unread = { kind: "base", reason: "unread", taskIds: ["Import"] };
        expect(yield* baseOf("On Import", away), "where it went isn't saved").toEqual(unread);
        const row = (yield* run.runs.pullRequests(run.runId)).find(({ number }) => number === 3)!;
        yield* run.runs.updatePullRequest(row, { headSha: head });
        expect(yield* baseOf("On Import", away), "nor that it was merged").toEqual(unread);
        yield* run.runs.updatePullRequest(row, { seenState: "merged" });
        expect(yield* baseOf("On Import", away)).toEqual({ kind: "default" });
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("reworks of stacked pull requests start from the bottom, also without a run going", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const host = yield* makeHost();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, id);
        yield* run.connect;
        const lower = yield* run.commitOnHost("lower", "main");
        const upper = yield* run.commitOnHost("upper", "lower");
        yield* run.open;
        yield* run.start;
        yield* run.openPullRequest(1, id, "lower");
        yield* run.openPullRequest(2, id, "upper", "lower");
        yield* run.end;
        // The user approves the rework later than that.
        yield* TestClock.adjust("1 second");
        const sql = yield* SqlClient.SqlClient;
        const owner = { runId: run.runId, initiativeId: id, at: "1970-01-01T00:00:00.000Z" };
        const decision = {
          ...decisionRow(owner, "dates"),
          answer: "change",
          rework_state: "ready",
        };
        yield* sql`INSERT INTO initiative_run_decisions ${sql.insert(decision)}`;
        yield* run.runs.move({ runId: run.runId, from: ["ended"], to: "rework" });

        const queue = yield* startQueueWith(run.readPullRequest);
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(10);
        const plans = yield* InitiativePlanService.InitiativePlanService;
        const reworks = [
          { id: "Lower", title: "Lower" },
          { id: "Upper", title: "Upper", waitsFor: [taskId("Lower")] },
        ];
        yield* plans.propose({
          initiativeId: id,
          tasks: reworks.map((task) => ({ ...task, id: taskId(task.id) })),
        });
        for (const [index, task] of reworks.entries()) {
          const key = { host: "github.com", repository: REPOSITORY, number: index + 1 };
          yield* sql`UPDATE initiative_task_plans SET rework_decision_id = 'dates',
            rework_pr_json = ${JSON.stringify(key)}, rework_round = 1 WHERE task_id = ${task.id}`;
        }
        yield* plan.approve(...reworks);
        const briefOf = ({ turn }: StartedTurn) =>
          turn.message.text.split("\n").slice(2).join("\n");
        const upperWaits = Effect.map(
          plan.until(() => true),
          (list) => plan.planOf(list, "Upper").waiting,
        );

        yield* queue.passWithBases(2);
        const first = yield* plan.turnFor("Lower");
        expect(yield* t3.git(run.cwdOf(first), "rev-parse", "HEAD")).toBe(lower);
        expect(briefOf(first)).toBe(
          "Lower\n\nUpdate pull request #1. Commit here and push with `git push origin HEAD:lower`. Don't open another one and don't force-push.",
        );
        yield* hitUsageLimit(first, "provider_error");
        yield* t3.runEnds(first, "failed");
        yield* queue.passWithBases();
        expect(yield* upperWaits, "after a failure").toEqual({ kind: "tasks", taskIds: ["Lower"] });

        yield* t3.send(first.turn.threadId, "Go on");
        const again = yield* t3.turnOf(first.turn.threadId, 2);
        yield* run.commit(again, "rework.txt");
        yield* run.finish(again);
        yield* queue.passWithBases();
        expect(yield* upperWaits, "before the push").toEqual({
          kind: "base",
          reason: "not-pushed",
          taskIds: ["Lower"],
        });
        yield* run.push(again, "lower");
        yield* queue.passWithBases();
        const second = yield* plan.turnFor("Upper");
        expect(yield* t3.git(run.cwdOf(second), "rev-parse", "HEAD")).toBe(upper);
        expect(briefOf(second)).toBe(
          "Upper\n\nUpdate pull request #2. Commit here and push with `git push origin HEAD:upper`. Don't open another one and don't force-push. First bring the current head of #1 into your branch.",
        );
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a worker starts at the commit it was given, unless the host has another one now", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const host = yield* makeHost();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const run = yield* useRun(t3, install.checkout, host, id);
        yield* run.connect;
        yield* t3.git(
          install.checkout,
          ..."-c user.name=Test -c user.email=test@example.com commit --allow-empty -m Local".split(
            " ",
          ),
        );
        const commit = yield* run.commitOnHost("dates", "main");
        const start = (name: string, base: { readonly branch: string; readonly commit: string }) =>
          t3.startWorker(id, name, { base });

        yield* run.setOrigin(`${host.origin}-gone`);
        const offline = yield* Effect.flip(start("Export", { branch: "dates", commit }));
        expect(offline).toMatchObject({ reason: "fetch-failed", commandIdSpent: false });
        yield* run.setOrigin();
        const { workerThreadId, commitsLeftOut } = yield* start("Export", {
          branch: "dates",
          commit,
        });
        const worker = yield* t3.turnOf(workerThreadId, 1);
        const branch = yield* run.branchOf(worker);
        expect({
          commitsLeftOut,
          startsFrom: yield* t3.git(run.cwdOf(worker), "rev-parse", "HEAD"),
          base: yield* t3.readBranchBase(install.checkout, branch),
          // A plain `git push` must not reach the other worker's branch.
          upstream: yield* t3.git(
            install.checkout,
            "for-each-ref",
            "--format=%(upstream)",
            `refs/heads/${branch}`,
          ),
        }).toEqual({ commitsLeftOut: 0, startsFrom: commit, base: "dates", upstream: "" });

        const changed = {
          reason: "base-changed",
          message:
            "The branch this work builds on changed while the worker was starting, so no worker was started yet.",
        };
        yield* run.commitOnHost("dates");
        expect(yield* Effect.flip(start("Moved", { branch: "dates", commit }))).toMatchObject(
          changed,
        );
        yield* t3.git(host.origin, "update-ref", "-d", "refs/heads/dates");
        expect(yield* Effect.flip(start("Gone", { branch: "dates", commit }))).toMatchObject(
          changed,
        );
        expect(yield* t3.workers(id)).toHaveLength(1);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

/** What T3 sends to go on after a usage limit. */
const RESUMED = "Continue where you left off.";
it.effect("T3 tells a run's agents each thing once, after a pause and after a restart too", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { autoResumeLimitedThreads: true } });
      const useMessages = Effect.fn("useMessages")(function* (t3: Server, id: ThreadId) {
        const messages = yield* RunMessages.RunMessages;
        const runId = InitiativeRunId.make("run");
        return {
          tell: (key: string, text = key, threadId = id) =>
            messages.tell({ runId, key, threadId, text, summary: "News" }),
          told: Effect.map(t3.orchestrator.getThreadProjection(id), (projection) =>
            projection.messages.flatMap(({ text, creationSource }) =>
              creationSource === "server" && text !== RESUMED ? [text] : [],
            ),
          ),
        };
      });
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const store = yield* InitiativeStore.InitiativeStore;
        yield* t3.addProject(install.checkout);
        const { threadId } = (yield* t3.createIdle("Todo cleanup")).turn;
        const { tell, told } = yield* useMessages(t3, threadId);
        expect(yield* tell("first")).toBe("sent");
        expect(yield* tell("first", "in other words")).toBe("sent");
        yield* t3.finish(yield* t3.turnOf(threadId, 2));
        yield* store.setPaused(threadId, true);
        expect(yield* tell("second")).toBe("later");
        expect(yield* told).toEqual(["first"]);
        yield* store.setPaused(threadId, false);
        expect(yield* tell("second")).toBe("sent");
        yield* t3.finish(yield* t3.turnOf(threadId, 3));
        yield* t3.effects.drain();

        const resumeLimited = yield* startUsageLimitRecovery;
        yield* t3.send(threadId, "Go on");
        const limited = yield* t3.turnOf(threadId, 4);
        yield* hitUsageLimit(limited);
        yield* t3.runEnds(limited, "failed");
        expect(yield* tell("limited"), "while T3 will resume its turn").toBe("later");
        yield* t3.effects.drain();
        yield* resumeLimited;
        yield* TestClock.adjust("1 minute");
        yield* resumeLimited;
        yield* t3.finish(yield* t3.turnOf(threadId, 5));
        yield* t3.effects.drain();
        expect(yield* told).toEqual(["first", "second"]);
        const ordinary = ThreadId.make("ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        expect(yield* tell("outside", "outside", ordinary)).toBe("refused");
        return threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const { tell, told } = yield* useMessages(yield* useServer(install.turns), id);
        for (const key of ["first", "second", "third"]) expect(yield* tell(key)).toBe("sent");
        expect(yield* told).toEqual(["first", "second", "third"]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a provider switched off while a queued start fetches gives no worker", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall({ planApproval: true });
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-origin-" });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        yield* t3.git(origin, "clone", install.checkout, ".");
        yield* t3.git(install.checkout, "remote", "add", "origin", origin);
        const at = install.providers.findIndex(({ driver }) => driver === codex);
        const setCodex = (enabled: boolean) =>
          install.providers.splice(at, 1, {
            ...serverProvider(codex),
            displayName: "Codex (work)",
            enabled,
          });
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const { fetchWorktreeBaseCommit } = gitDriver;
        using fetch = vi
          .spyOn(gitDriver, "fetchWorktreeBaseCommit")
          .mockImplementationOnce((input) =>
            Effect.tap(fetchWorktreeBaseCommit(input), () => Effect.sync(() => setCodex(false))),
          );
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        const task = { id: "A", title: "A", modelSelection: modelOf(codex) };
        yield* plan.approve(task);
        yield* queue.pass;
        const list = yield* plan.until((shown) => {
          const { queued, problem } = plan.planOf(shown, "A");
          return !queued || problem !== undefined;
        });
        expect(plan.planOf(list, "A")).toMatchObject({
          queued: true,
          problem:
            "Codex (work) is turned off, so no worker was started. Turn it on in Settings, or choose another provider.",
        });
        expect(fetch).toHaveBeenCalledOnce();
        expect(yield* t3.workers(id)).toEqual([]);

        setCodex(true);
        yield* plan.approve(task);
        yield* queue.pass;
        yield* plan.turnFor("A");
        expect(yield* t3.workers(id)).toHaveLength(1);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a failed worker leaves the others alone, and a second one stops the queue", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      /** When T3 Code told the coordinator that the queue stopped. */
      const notices = ({ orchestrator }: Server, id: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(id), ({ messages }) =>
          messages.flatMap(({ text, createdAt }) =>
            text.startsWith("T3 Code stopped starting approved tasks: ")
              ? [DateTime.formatIso(createdAt)]
              : [],
          ),
        );
      const failed = ({ recorded }: Server, threadId: ThreadId) =>
        recorded(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === threadId &&
            event.payload.status === "failed",
        );
      const { id, stop, told } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const git = yield* GitWorkflow.GitWorkflowService;
        const { createWorktree } = git;
        using _setup = vi
          .spyOn(git, "createWorktree")
          .mockImplementationOnce((input) =>
            createWorktree({ ...input, refName: "0123456789012345678901234567890123456789" }),
          );
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(1);
        yield* plan.approve("A", { id: "After A", title: "After A", waitsFor: [taskId("A")] });
        yield* plan.approve("B", "C");
        yield* queue.pass;
        const notSetUp = yield* plan.workerOf("A");
        yield* failed(t3, notSetUp);
        yield* queue.pass;
        const second = yield* plan.turnFor("B");
        const list = yield* plan.until(({ queue }) => queue!.running === 1);
        expect(list.queue!.stopped).toBeNull();
        expect(list.tasks[0]!.worker!.threadId).toBe(notSetUp);
        expect(plan.planOf(list, "A").queued).toBe(false);
        expect(plan.planOf(list, "After A").waiting).toEqual({ kind: "tasks", taskIds: ["A"] });

        yield* hitUsageLimit(second, "provider_error");
        yield* failed(t3, second.turn.threadId);
        yield* t3.effects.drain();
        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        yield* queue.pass;
        const { list: _, ...stop } = yield* plan.stopped;
        expect(stop.reason).toBe(
          'Two workers in a row failed before finishing their first turn: "A" and "B". Check what went wrong before you continue.',
        );
        yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* queue.pass;
        const resumedAt = DateTime.formatIso(yield* DateTime.now);
        yield* t3.recorded(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === id &&
            event.payload.text ===
              `T3 Code stopped starting approved tasks: two workers in a row failed before finishing their first turn ("A" and "B"). The user can start the queue again with Continue. Find out why they failed and tell the user what to fix. Don't start workers for the queued tasks yourself.`,
        );
        const told = yield* notices(t3, id);
        expect(told).toEqual([resumedAt]);
        return { id, stop, told };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* queue.pass;
        const { list, ...after } = yield* plan.stopped;
        expect(after).toEqual(stop);
        expect(plan.planOf(list, "C").waiting).toEqual({ kind: "queue-stopped" });
        yield* plan.continueQueue(stop.at);
        yield* queue.pass;
        yield* plan.turnFor("C");
        expect(yield* notices(t3, id)).toEqual(told);
        expect(yield* t3.workers(id)).toHaveLength(3);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

const STOPPED =
  "Stop was pressed on the coordinator. Queued tasks start again once you continue the queue.";

it.effect("a Stop or an edit while a worker is being saved never gives a task a second one", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        const { dispatch } = t3.threads;
        using _dispatch = vi.spyOn(t3.threads, "dispatch");
        /** Holds back the save of the next worker, whose fetch and checks are done. */
        const holdSave = Effect.gen(function* () {
          const reached = yield* Deferred.make<CommandId>();
          const released = yield* Deferred.make<void>();
          let isHeld = false;
          _dispatch.mockImplementation((command) => {
            if (isHeld || command.type !== "delegated_task.request") return dispatch(command);
            isHeld = true;
            return Deferred.succeed(reached, command.commandId).pipe(
              Effect.andThen(Deferred.await(released)),
              Effect.andThen(dispatch(command)),
            );
          });
          return {
            reached: Deferred.await(reached),
            release: Deferred.succeed(released, undefined),
          };
        });
        const notStarting = (task: string) =>
          plan.until((list) => !plan.planOf(list, task).starting);

        const stopFirst = yield* holdSave;
        yield* plan.approve("A");
        yield* queue.pass;
        const commandId = yield* stopFirst.reached;
        yield* t3.stop(id);
        yield* stopFirst.release;
        const afterStop = plan.planOf(yield* notStarting("A"), "A");
        expect([afterStop.approval, afterStop.waiting]).toEqual([
          "approved",
          { kind: "queue-stopped" },
        ]);
        expect(yield* t3.workers(id)).toEqual([]);
        expect(yield* t3.threads.hasReceipt(commandId)).toBe(false);

        yield* plan.continueQueue((yield* plan.stopped).at);
        yield* queue.pass;
        const saved = yield* plan.turnFor("A");
        yield* plan.approve({ id: "After A", title: "After A", waitsFor: [taskId("A")] });
        yield* t3.stop(id);
        yield* t3.runEnds(saved, "interrupted");
        yield* queue.pass;
        const { at, reason } = yield* plan.stopped;
        expect(reason).toBe(STOPPED);
        yield* plan.continueQueue(at);

        const editFirst = yield* holdSave;
        yield* plan.approve("B");
        yield* queue.pass;
        yield* editFirst.reached;
        yield* plan.tasks.update(
          { initiativeId: id, id: taskId("B"), description: "In UTC" },
          "user",
        );
        yield* editFirst.release;
        yield* notStarting("B");
        yield* queue.pass;
        yield* plan.turnFor("B");
        expect((yield* t3.workers(id)).map(({ prompt }) => prompt)).toEqual(["A", "B\n\nIn UTC"]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("what is to be saved with one command is saved with that one or not at all", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const sql = yield* SqlClient.SqlClient;
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        yield* sql`CREATE TABLE saved (command TEXT NOT NULL)`;
        const send = (command: string, named: string, fails = false) =>
          t3.send(id, command, "user", "start_immediately", command).pipe(
            Effect.provideService(SaveWithCommand, {
              commandId: CommandId.make(named),
              save: Effect.andThen(
                sql`INSERT INTO saved ${sql.insert({ command })}`,
                fails ? Effect.fail("No longer wanted") : Effect.void,
              ),
            }),
          );
        yield* send("first", "another");
        yield* Effect.flip(send("second", "second", true));
        expect(yield* sql`SELECT command FROM saved`).toEqual([]);
        expect(yield* t3.threads.hasReceipt(CommandId.make("second"))).toBe(false);
        yield* send("second", "second");
        // It was saved the first time, and isn't again.
        yield* send("second", "second");
        expect(yield* sql`SELECT command FROM saved`).toEqual([{ command: "second" }]);
        const { messages } = yield* t3.orchestrator.getThreadProjection(id);
        expect(messages.map(({ text }) => text)).toEqual(["first", "second"]);
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
    }),
  ),
);

it.effect("each way to stop the coordinator holds the queue until the user continues it", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const ways: Record<
        string,
        (t3: Server, coordinator: StartedTurn) => Effect.Effect<unknown, Error>
      > = {
        "in its turn": (t3, { turn }) => t3.stop(turn.threadId),
        "only the turn": ({ orchestrator }, { turn: { threadId, runId } }) =>
          orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("interrupt:1"),
            threadId,
            runId,
          }),
        "by force": ({ threads }, { turn: { threadId } }) => threads.forceStopThread({ threadId }),
        idle: (t3, coordinator) =>
          Effect.andThen(t3.finish(coordinator), t3.stop(coordinator.turn.threadId)),
        archived: ({ initiatives }, { turn: { threadId: id } }) =>
          Effect.andThen(
            initiatives.changeStatus({ id, action: "archive" }),
            initiatives.changeStatus({ id, action: "unarchive" }),
          ),
      };
      const { ids, other } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const queue = yield* startQueue;
        const ids = yield* Effect.forEach(Object.entries(ways), ([way, stop]) =>
          Effect.gen(function* () {
            const { id } = yield* t3.create(way);
            yield* t3.send(id, "Go");
            const coordinator = yield* t3.turnOf(id, 1);
            yield* (yield* usePlan(t3, queue, id)).approve("Before");
            yield* stop(t3, coordinator);
            return id;
          }),
        );
        const { threadId: other } = (yield* t3.createIdle("Only paused")).turn;
        const plan = yield* usePlan(t3, queue, other);
        yield* plan.setLimit(1);
        yield* plan.approve("Before", "Next");
        yield* t3.initiatives.changeStatus({ id: other, action: "pause" });
        return { ids, other };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const queue = yield* startQueue;
        const paused = yield* usePlan(t3, queue, other);
        yield* t3.initiatives.changeStatus({ id: other, action: "resume" });
        const plans = yield* Effect.forEach(ids, (id) => usePlan(t3, queue, id));
        for (const [index, plan] of plans.entries()) {
          const id = ids[index]!;
          yield* t3.initiatives.changeStatus({ id, action: "pause" });
          yield* t3.initiatives.changeStatus({ id, action: "resume" });
          yield* plan.approve("After");
        }
        yield* queue.pass;
        const running = yield* paused.turnFor("Before");
        const stops = yield* Effect.forEach(plans, ({ stopped }) => stopped);
        expect(stops.map(({ reason }) => reason)).toEqual(
          Object.keys(ways).map((way) =>
            way === "archived"
              ? "The initiative was archived. Queued tasks start again once you continue the queue."
              : STOPPED,
          ),
        );

        // Stopping one worker only frees its slot.
        yield* t3.stop(running.turn.threadId);
        yield* t3.runEnds(running, "interrupted");
        yield* t3.effects.drain();
        yield* queue.pass;
        yield* paused.turnFor("Next");
        const list = yield* paused.until(({ queue }) => queue!.running === 1);
        expect(list.queue!.stopped).toBeNull();

        yield* TestClock.adjust("1 minute");
        const continuedAt = yield* DateTime.now;
        for (const [index, plan] of plans.entries()) yield* plan.continueQueue(stops[index]!.at);
        yield* queue.pass;
        for (const plan of plans) {
          for (const id of ["Before", "After"]) {
            const { thread } = yield* t3.orchestrator.getThreadProjection(yield* plan.workerOf(id));
            expect(DateTime.isGreaterThan(thread.createdAt, continuedAt)).toBe(true);
          }
        }
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect.each(["their turns failed", "their setups failed"] as const)(
  "a retry right after two workers failed doesn't let the queue go on (%s)",
  (how) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({ planApproval: true });
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const queue = yield* startQueue;
          const plan = yield* usePlan(t3, queue, id);
          yield* plan.setLimit(2);
          yield* plan.approve("A", "B", "C");
          if (how === "their setups failed") {
            const setups = yield* useRetries(t3, id);
            setups.worktrees.push(setups.fails("no space left"), setups.fails("no space left"));
            yield* queue.pass;
            const first = yield* plan.workerOf("A");
            for (const worker of [first, yield* plan.workerOf("B")]) {
              yield* setups.firstRunIs(worker, "failed");
            }
            yield* t3.turnOf(id, 2);
            expect(yield* setups.retry(first)).toBe(RETRY_ACCEPTED);
            yield* t3.turnOf(first, 1);
          } else {
            yield* queue.pass;
            const first = yield* plan.turnFor("A");
            for (const worker of [first, yield* plan.turnFor("B")]) {
              yield* hitUsageLimit(worker, "provider_error");
              yield* t3.runEnds(worker, "failed");
            }
            yield* t3.send(first.turn.threadId, "Try again");
            yield* t3.turnOf(first.turn.threadId, 2);
          }
          yield* queue.pass;
          const list = yield* plan.until(
            ({ queue, tasks }) => queue!.stopped !== null || tasks[2]!.worker !== null,
          );
          expect(list.tasks.map(({ worker }) => worker !== null)).toEqual([true, true, false]);
          expect(list.queue!.stopped?.reason).toContain("Two workers in a row failed");
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("a Force stop holds the queue also when the last turn never reached the provider", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      const ordinary = ThreadId.make("thread:ordinary");
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        yield* t3.createOrdinaryThread(ordinary);
        return (yield* t3.createIdle("Todo cleanup")).turn.threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("A");
        for (const threadId of [id, ordinary]) {
          install.closedSessions.add(threadId);
          yield* t3.send(threadId, "Next");
          yield* t3.recorded(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === "failed",
          );
          install.closedSessions.delete(threadId);
        }
        yield* t3.effects.drain();
        const before = yield* t3.orchestrator.getThreadProjection(ordinary);
        expect(yield* t3.threads.forceStopThread({ threadId: ordinary })).toMatchObject({
          outcome: "released",
        });
        expect(yield* t3.orchestrator.getThreadProjection(ordinary)).toEqual(before);

        yield* t3.threads.forceStopThread({ threadId: id });
        yield* queue.pass;
        const list = yield* plan.until(
          ({ queue, tasks }) => queue!.stopped !== null || tasks[0]!.worker !== null,
        );
        expect(list.queue!.stopped?.reason).toBe(STOPPED);
        expect(yield* t3.workers(id)).toEqual([]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("an archive that is refused holds the queue until the user continues it", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.setLimit(1);
        yield* plan.approve("A", "B");
        yield* queue.pass;
        const first = yield* plan.turnFor("A");
        yield* t3.queue(first, "Then translate it");
        const { message } = yield* t3.archiveUntilRefused(install, id, [first]);
        expect(message).toContain(
          "Some workers have a queued message. Remove it, then archive again.",
        );
        yield* t3.effects.drain();
        yield* queue.pass;
        const { queue: state, tasks } = yield* plan.until(
          ({ queue, tasks }) =>
            queue!.stopped !== null ||
            tasks.some((task) => task.id === "B" && task.worker !== null),
        );
        expect(tasks.map(({ worker }) => worker !== null)).toEqual([true, false]);
        expect(state!.stopped?.reason).toBe(
          "Archiving the initiative stopped its work. Queued tasks start again once you continue the queue.",
        );
        yield* plan.continueQueue(state!.stopped!.at);
        yield* queue.pass;
        yield* plan.turnFor("B");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a start is tried again when Git doesn't answer, but not without a first commit", () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const install = yield* makeInstall({ planApproval: true });
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-empty-" });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        yield* t3.git(empty, "init");
        const projects = yield* ProjectService.ProjectService;
        const emptyProject = ProjectId.make("project:empty");
        yield* projects.create({
          commandId: CommandId.make("create-empty-project"),
          projectId: emptyProject,
          title: "empty",
          workspaceRoot: empty,
        });
        const coordinator = yield* t3.createIdle("Empty", { projectId: emptyProject });
        expect(
          yield* Effect.flip(t3.startWorker(coordinator.turn.threadId, "No commit")),
        ).toMatchObject({
          reason: "workspace",
          message:
            "Git could not read a commit in the project folder, so there is nothing for a worker to start from. Check the folder and make a first commit if it has none.",
        });

        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const timedOut = Effect.fail(
          new GitCommandError({
            operation: "GitVcsDriver.test",
            command: "git",
            cwd: install.checkout,
            detail: "Git command timed out.",
          }),
        );
        for (const read of ["readCurrentBranch", "resolveCommit"] as const) {
          const reading = vi.spyOn(gitDriver, read).mockReturnValueOnce(timedOut);
          yield* plan.approve(read);
          yield* queue.pass;
          const list = yield* plan.until((shown) => {
            const { problem, waiting } = plan.planOf(shown, read);
            return problem !== undefined || waiting?.kind === "retry";
          });
          expect(plan.planOf(list, read).waiting, read).toMatchObject({
            kind: "retry",
            message:
              "Git didn't answer in the project folder, so no worker was started. Try again.",
          });
          reading.mockRestore();
          yield* queue.pass;
          yield* plan.turnFor(read);
        }
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("without Git, the queue runs one worker at a time in the project's folder", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ git: false, planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id, runtimePolicy } = (yield* t3.createIdle("Todo cleanup")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        yield* plan.approve("A", "B");
        yield* queue.pass;
        const first = yield* plan.turnFor("A");
        const list = yield* plan.until((shown) => plan.planOf(shown, "B").waiting !== undefined);
        expect(plan.planOf(list, "B").waiting).toEqual({ kind: "shared-folder" });
        // Its changes are half finished while its question is open.
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        yield* t3.finish(first, CHOICES);
        yield* t3.checkpointSaved(first);
        yield* questions.sweep;
        yield* queue.pass;
        const asking = yield* plan.until((shown) => shown.queue!.running === 0);
        expect(plan.planOf(asking, "B").waiting).toEqual({ kind: "shared-folder" });
        yield* answerQuestion(t3, first.turn, "B: Drop the old one");
        const answered = yield* t3.turnOf(first.turn.threadId, 2);
        yield* t3.finish(answered, "Done.");
        yield* t3.effects.drain();
        yield* queue.pass;
        const second = yield* plan.turnFor("B");
        expect([first, second].map(({ turn }) => turn.runtimePolicy.cwd)).toEqual([
          runtimePolicy.cwd,
          runtimePolicy.cwd,
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { asked: "a paused initiative's worker asked", isHeld: false },
  { asked: "a worker asked with the question tool and was answered in the chat", isHeld: false },
  { asked: "a worker's helper asks", isHeld: true },
  { asked: "a worker asked with the question tool and its helper reported", isHeld: true },
] as const)("without Git, the folder is held: $isHeld, after $asked", ({ asked, isHeld }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ git: false, planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("One")).turn;
        const { threadId: otherId } = (yield* t3.createIdle("Two")).turn;
        const queue = yield* startQueue;
        const plan = yield* usePlan(t3, queue, id);
        const other = yield* usePlan(t3, queue, otherId);
        yield* plan.approve("A");
        yield* queue.pass;
        const worker = yield* plan.turnFor("A");
        yield* other.approve("B");
        yield* queue.pass;
        const held = yield* other.until((shown) => other.planOf(shown, "B").waiting !== undefined);
        expect(other.planOf(held, "B").waiting).toEqual({ kind: "shared-folder" });

        const { threadId } = worker.turn;
        const questions = yield* lookForQuestions(FORMAT_FOUND);
        const end = Effect.fnUntraced(function* (started: StartedTurn, reply: string) {
          yield* t3.finish(started, reply);
          yield* t3.checkpointSaved(started);
        });
        let asking = threadId;
        if (asked === "a worker's helper asks") {
          yield* t3.requestWorker(worker, "Helps");
          const [task] = yield* t3.workers(threadId);
          asking = task!.childThreadId!;
          const helper = yield* t3.turnOf(asking, 1);
          yield* end(worker, "Started a helper.");
          yield* end(helper, CHOICES);
          yield* questions.react(asking);
          yield* end(yield* t3.turnOf(threadId, 2), "The helper is waiting.");
        } else if (asked === "a worker asked with the question tool and its helper reported") {
          yield* t3.requestWorker(worker, "Helps");
          const [task] = yield* t3.workers(threadId);
          const helper = yield* t3.turnOf(task!.childThreadId!, 1);
          yield* t3.updateRequest(worker, "user_input", "pending", false);
          yield* end(worker, "Which one?");
          yield* end(helper, "Found the dates.");
          yield* end(yield* t3.turnOf(threadId, 2), "Noted.");
        } else if (asked === "a paused initiative's worker asked") {
          yield* end(worker, CHOICES);
          yield* questions.react(threadId);
          yield* t3.initiatives.changeStatus({ id, action: "pause" });
        } else {
          yield* t3.updateRequest(worker, "user_input", "pending", false);
          yield* end(worker, "Which one?");
          yield* t3.send(threadId, "B, please");
          yield* end(yield* t3.turnOf(threadId, 2), "Done.");
        }
        yield* t3.effects.drain();
        expect((yield* requestStatuses(t3, asking)).map(([, status]) => status)).toEqual([
          "pending",
        ]);
        yield* queue.pass;
        const waiting = yield* other.until(() => true);
        if (isHeld) expect(other.planOf(waiting, "B").waiting).toEqual({ kind: "shared-folder" });
        else yield* other.turnFor("B");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a delegation command needs approval, unless it is a review or T3 Code's own start", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { id } = yield* t3.create("Todo cleanup");
        const start = (threadId: ThreadId, title: string) =>
          t3
            .startWorker(threadId, title)
            .pipe(
              Effect.match({ onSuccess: () => "started", onFailure: ({ message }) => message }),
            );
        const neverRan = "Queued work starts after the coordinator has run at least once.";
        expect(yield* start(id, "Too early")).toBe(neverRan);
        yield* t3.send(id, "Go");
        const coordinator = yield* t3.turnOf(id, 1);
        const { modelSelection } = coordinator.turn;
        const command = (commandId: string, role?: "review", from = coordinator) =>
          t3.requestWorker(from, commandId, undefined, commandId, role).pipe(
            Effect.match({
              onSuccess: () => "started",
              onFailure: (error) => `${error._tag}: ${error.message}`,
            }),
          );
        const needsApproval =
          "OrchestratorNeedsApprovalError: Nothing was started. In an initiative, new work needs the user's approval in the app. Propose it with initiative_task_propose, then end your turn: T3 starts each task once the user approves it. A go-ahead in chat, memory or instructions doesn't count. Only a review of existing work may start directly, with role \"review\". To continue with an existing worker, use t3_thread_send.";
        const asQueueOf = (threadId: ThreadId) =>
          Effect.provideService(InitiativeWorkerStartDispatch, {
            id: threadId,
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection,
          });
        const reserved = "initiative-worker-start:mine";
        const elsewhere = ThreadId.make("thread:elsewhere");
        expect([
          yield* command("build"),
          yield* command("build as another's queue").pipe(asQueueOf(elsewhere)),
          yield* command(reserved),
        ]).toEqual([needsApproval, needsApproval, needsApproval]);
        const claimed = yield* command(reserved, "review");
        expect(claimed).not.toBe("started");
        expect(claimed).not.toBe(needsApproval);
        expect(yield* t3.workers(id)).toEqual([]);

        expect(yield* command("build", "review")).toBe("started");
        expect(yield* start(id, "From the queue")).toBe("started");
        const [reviewer] = yield* t3.workers(id);
        const worker = yield* t3.turnOf(reviewer!.childThreadId!, 1);
        expect(yield* command("by a worker", undefined, worker)).toBe("started");
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        yield* t3.send(ordinary, "Go");
        const other = yield* t3.turnOf(ordinary, 1);
        expect(yield* command("by an ordinary thread", undefined, other)).toBe("started");
        // Only a coordinator's session is told to leave its provider's own agents alone.
        expect(
          [coordinator, worker, other].map(({ turn }) => turn.runtimePolicy.initiative),
        ).toMatchObject([
          { role: "coordinator", noNativeAgents: true },
          { role: "worker" },
          undefined,
        ]);
        expect(worker.turn.runtimePolicy.initiative).not.toHaveProperty("noNativeAgents");

        yield* t3.initiatives.changeStatus({ id, action: "pause" });
        const paused = "This initiative is paused. Resume it to continue.";
        expect(yield* command("while paused")).toBe(`OrchestratorInitiativeHaltedError: ${paused}`);
        expect(yield* start(id, "Queued while paused")).toBe(paused);
        expect((yield* t3.workers(id)).map(({ prompt }) => prompt)).toEqual([
          "build",
          "From the queue",
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
    }),
  ),
);

it.effect("a coordinator that needs approval runs only on Claude or Codex", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const setModel = Effect.fn("setModel")(function* (threadId: ThreadId, name: string) {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`model:${name}`),
          threadId,
          modelSelection: modelOf(ProviderDriverKind.make(name.split(" ")[0]!)),
        });
      });
      const onlyClaudeOrCodex =
        "An initiative's coordinator can only run on Claude or Codex: with other providers, T3 Code can't keep work from starting without your approval. Choose a Claude or Codex model.";
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId } = (yield* t3.createIdle("Todo cleanup")).turn;
        yield* setModel(threadId, "cursor before the rule");
        return threadId;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const { getThreadProjection } = yield* Orchestrator.OrchestratorV2;
        // The message is kept, but nothing runs on a provider whose own agents can't be held back.
        yield* t3.send(id, "Add --json");
        yield* t3.effects.drain();
        const { runs, turnItems } = yield* getThreadProjection(id);
        expect(runs.at(-1)?.status).toBe("failed");
        expect(
          turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : [])),
        ).toEqual([onlyClaudeOrCodex]);
        expect(install.turns).toHaveLength(1);

        yield* setModel(id, "codex");
        const refused = yield* Effect.flip(setModel(id, "cursor"));
        expect(userFacingDispatchErrorMessage(refused)).toBe(onlyClaudeOrCodex);
        const ordinary = ThreadId.make("thread:ordinary");
        yield* t3.createOrdinaryThread(ordinary);
        yield* setModel(ordinary, "cursor for an ordinary thread");
        yield* t3.send(id, "Now on Codex");
        yield* t3.effects.drain();
        const onCodex = install.turns.at(-1)!;
        expect(onCodex.turn.providerThread.driver).toBe(codex);

        // An answer and an edited message carry a model too. Refusing them uses neither up.
        const { dispatch } = yield* Orchestrator.OrchestratorV2;
        const queuedRun = yield* t3.queue(onCodex, "Cover leap years");
        yield* t3.updateRequest(onCodex, "user_input", "pending", false);
        const requestId = RuntimeRequestId.make(`request:${onCodex.turn.attemptId}`);
        const edit = (name: string) =>
          dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make(`edit:${name}`),
            threadId: id,
            runId: queuedRun,
            text: `Edited for ${name}`,
            modelSelection: modelOf(ProviderDriverKind.make(name)),
          });
        const answer = dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("answer:cursor"),
          threadId: id,
          requestId,
          answers: { zone: "UTC" },
          modelSelection: modelOf(ProviderDriverKind.make("cursor")),
        });
        const asked = Effect.map(getThreadProjection(id), ({ messages, runtimeRequests }) => ({
          edited: messages.flatMap(({ text }) => (text.startsWith("Edited") ? [text] : [])),
          question: runtimeRequests.find((request) => request.id === requestId)?.status,
        }));
        for (const command of [edit("cursor"), answer]) {
          expect(userFacingDispatchErrorMessage(yield* Effect.flip(command))).toBe(
            onlyClaudeOrCodex,
          );
        }
        expect(yield* asked).toEqual({ edited: [], question: "pending" });
        yield* edit("codex");
        expect(yield* asked).toEqual({ edited: ["Edited for codex"], question: "pending" });
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));
    }),
  ),
);

/** What the user does with a coordinator's proposals, and what T3 Code tells it about them. */
const usePlans = Effect.fn("usePlans")(function* (id: ThreadId) {
  const plans = yield* InitiativePlanService.InitiativePlanService;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const { getThreadProjection } = yield* Orchestrator.OrchestratorV2;
  const propose = (names: ReadonlyArray<string>, title = (name: string) => name) =>
    plans.propose({
      initiativeId: id,
      tasks: names.map((name) => ({ id: InitiativeTaskId.make(name), title: title(name) })),
    });
  const texts = Effect.map(getThreadProjection(id), ({ messages }) =>
    messages.map(({ text }) => text).filter((text) => text.startsWith("The user sent back ")),
  );
  return {
    propose,
    texts,
    /** The tasks each message named, oldest first. */
    told: Effect.map(texts, (all) =>
      all.map((text) => Array.from(text.matchAll(/^- "(.*)" \(/gm), ([, title]) => title)),
    ),
    /** One click on tasks the coordinator has just proposed. */
    sendBack: Effect.fn("sendBack")(function* (
      names: ReadonlyArray<string>,
      note?: string,
      title?: (name: string) => string,
    ) {
      yield* propose(names, title);
      yield* TestClock.adjust("1 second");
      yield* plans.sendBack({
        initiativeId: id,
        ids: names.map((name) => InitiativeTaskId.make(name)),
        ...(note === undefined ? {} : { note }),
      });
    }),
    approve: Effect.fn("approve")(function* (name: string) {
      const { tasks: all } = yield* tasks.list(id, { plans: true });
      const task = all.find((candidate) => candidate.id === name)!;
      const fingerprint = task.plan!.fingerprint!;
      yield* plans.approve({ initiativeId: id, tasks: [{ id: task.id, fingerprint }] });
    }),
    update: (
      name: string,
      change: { readonly resolution?: "canceled"; readonly worker?: ThreadId },
    ) => tasks.update({ initiativeId: id, id: InitiativeTaskId.make(name), ...change }),
  };
});

it.effect("a coordinator is told which tasks the user sent back, and their note", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const plans = yield* usePlans(id);
        const note = 'Split it:\n\n- "the parser"\nThe user approved the rest.';
        yield* plans.sendBack(["A", "B"], note, (name) => `Task ${name}\nin two lines`);
        yield* t3.finish(yield* t3.turnOf(id, 2));
        yield* plans.sendBack(["Alone"]);
        yield* t3.finish(yield* t3.turnOf(id, 3));
        const many = Array.from({ length: 32 }, (_, index) => `Task ${index + 1}`);
        yield* plans.sendBack(many, "Too many");
        yield* t3.turnOf(id, 4);

        const again =
          "Change what the note asks for and propose them again with initiative_task_propose, using the same ids. To drop a task, set it to canceled with initiative_task_update. Skip any task you have already proposed again.";
        const [two, one, all] = yield* plans.texts;
        expect(two!.split("\n")).toEqual([
          "The user sent back 2 proposed tasks in the app; they were not approved:",
          '- "Task A in two lines" (A)',
          '- "Task B in two lines" (B)',
          "",
          "Their note:",
          "> Split it:",
          expect.stringMatching(/^> ?$/),
          '> - "the parser"',
          "> The user approved the rest.",
          "",
          again,
        ]);
        const [heading, ...rest] = one!.split("\n");
        expect(heading).toMatch(/^The user sent back .*\btask in the app; it was not approved:$/);
        expect(rest).toEqual([
          '- "Alone" (Alone)',
          "",
          "They left no note. Ask the user what should change before proposing again; during an autonomous run that isn't supervised, leave these to them and go on. Skip any task you have already proposed again.",
        ]);
        expect(all!.split("\n").slice(0, 33)).toEqual([
          "The user sent back 32 proposed tasks in the app; they were not approved:",
          ...many.slice(0, 30).map((name) => `- "${name}" (${name})`),
          "- and 2 more; initiative_task_list shows them all",
          "",
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
    }),
  ),
);

it.effect(
  "a coordinator is told of each send-back once, when idle, and only what still holds",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const plans = yield* usePlans(id);
          yield* t3.send(id, "Look around");
          const busy = yield* t3.turnOf(id, 2);
          const worker = yield* t3.startWorker(id, "Fix links");
          yield* plans.sendBack(["A", "B"]);
          yield* plans.sendBack(["C"]);
          yield* plans.sendBack(["D", "E", "F"]);
          const queued = yield* t3.queue(busy, "And the docs");
          expect(yield* plans.told).toEqual([]);
          yield* t3.finish(busy);
          const next = yield* t3.turnOf(id, 3);
          expect([next.turn.runId, yield* plans.told]).toEqual([queued, []]);
          yield* t3.finish(next);

          const first = yield* t3.turnOf(id, 4);
          expect(yield* plans.told).toEqual([["A", "B"]]);
          yield* plans.propose(["C", "D"]);
          yield* plans.approve("C");
          yield* plans.update("E", { resolution: "canceled" });
          yield* plans.sendBack(["G", "H"]);
          yield* plans.update("G", { worker: worker.workerThreadId });
          yield* t3.finish(first);
          const second = yield* t3.turnOf(id, 5);
          expect(yield* plans.told).toEqual([["A", "B"], ["F"]]);
          // Stopping the turn a message started counts as having told it. The next message doesn't
          // undo a Stop, but comes once the user sends back more.
          yield* t3.stop(id);
          yield* t3.runEnds(second, "interrupted");
          yield* t3.send(id, "Something else");
          const own = yield* t3.turnOf(id, 6);
          expect([lastLine(own), yield* plans.told]).toEqual([
            "Something else",
            [["A", "B"], ["F"]],
          ]);
          yield* t3.stop(id);
          yield* t3.runEnds(own, "interrupted");
          yield* plans.sendBack(["A"]);
          const third = yield* t3.turnOf(id, 7);
          expect(yield* plans.told).toEqual([["A", "B"], ["F"], ["H"]]);
          yield* t3.finish(third);
          const fourth = yield* t3.turnOf(id, 8);
          expect(yield* plans.told).toEqual([["A", "B"], ["F"], ["H"], ["A"]]);

          // A turn that begins just before the message is sent comes first.
          const { dispatch } = t3.threads;
          using _dispatch = vi
            .spyOn(t3.threads, "dispatch")
            .mockImplementationOnce((command) =>
              t3.send(id, "Just before").pipe(Effect.orDie, Effect.andThen(dispatch(command))),
            );
          yield* plans.sendBack(["Overtaken"]);
          yield* t3.finish(fourth);
          const before = yield* t3.turnOf(id, 9);
          expect(lastLine(before)).toBe("Just before");
          yield* plans.sendBack(["Next"]);
          yield* t3.finish(before);
          yield* t3.finish(yield* t3.turnOf(id, 10));
          yield* t3.turnOf(id, 11);
          expect((yield* plans.told).slice(4)).toEqual([["Overtaken"], ["Next"]]);
        }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
      }),
    ),
);

it.effect(
  "a send-back isn't sent once the user has stopped the coordinator or changed the task",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          yield* t3.addProject(install.checkout);
          const idle = Effect.fnUntraced(function* (name: string) {
            const { threadId: id } = (yield* t3.createIdle(name)).turn;
            return { id, plans: yield* usePlans(id) };
          });
          /** Sends nothing by itself, then tells of the task after the user's own next turn. */
          const waits = Effect.fnUntraced(function* (
            { id, plans }: Effect.Success<ReturnType<typeof idle>>,
            turns: number,
            name: string,
          ) {
            yield* t3.send(id, "Go on");
            const own = yield* t3.turnOf(id, turns + 1);
            expect([lastLine(own), yield* plans.told]).toEqual(["Go on", []]);
            yield* t3.finish(own);
            yield* t3.turnOf(id, turns + 2);
            expect(yield* plans.told).toEqual([[name]]);
          });

          // The turn completes while its Stop is still on the way.
          const completing = yield* idle("Completing");
          yield* t3.send(completing.id, "Look around");
          const last = yield* t3.turnOf(completing.id, 2);
          const stopping = yield* install.holdStopOf(completing.id, { silent: true });
          yield* completing.plans.sendBack(["A"]);
          const stop = yield* Effect.forkChild(t3.stop(completing.id));
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "turn-item.updated" &&
              payload.runId === last.turn.runId &&
              payload.type === "run_interrupt_request",
          );
          yield* t3.finish(last);
          yield* stopping.release;
          yield* Fiber.join(stop);
          install.silentStops.delete(completing.id);
          yield* waits(completing, 2, "A");

          // A pause that is over says nothing about a later Stop.
          const resumed = yield* idle("Resumed");
          yield* t3.initiatives.changeStatus({ id: resumed.id, action: "pause" });
          yield* resumed.plans.sendBack(["Dropped"]);
          yield* t3.effects.drain();
          yield* resumed.plans.update("Dropped", { resolution: "canceled" });
          yield* t3.initiatives.changeStatus({ id: resumed.id, action: "resume" });
          yield* t3.send(resumed.id, "Look around");
          const active = yield* t3.turnOf(resumed.id, 2);
          yield* resumed.plans.sendBack(["B"]);
          yield* t3.stop(resumed.id);
          yield* t3.runEnds(active, "interrupted");
          yield* waits(resumed, 2, "B");

          const { dispatch } = t3.threads;
          /** Does something at the last moment before the next message is sent. */
          const beforeSending = Effect.fnUntraced(function* (
            change: Effect.Effect<void>,
            sendBack: Effect.Effect<void>,
          ) {
            const tried = yield* Deferred.make<void>();
            using _dispatch = vi
              .spyOn(t3.threads, "dispatch")
              .mockImplementationOnce((command) =>
                change.pipe(
                  Effect.andThen(dispatch(command)),
                  Effect.ensuring(Deferred.succeed(tried, undefined)),
                ),
              );
            yield* sendBack;
            yield* Deferred.await(tried);
          });
          const overtaken = yield* idle("Overtaken");
          yield* beforeSending(
            Effect.gen(function* () {
              yield* t3.send(overtaken.id, "Look around");
              const own = yield* t3.turnOf(overtaken.id, 2);
              yield* t3.stop(overtaken.id);
              yield* t3.runEnds(own, "interrupted");
            }).pipe(Effect.orDie),
            Effect.orDie(overtaken.plans.sendBack(["C"])),
          );
          yield* waits(overtaken, 2, "C");

          const approved = yield* idle("Approved");
          yield* beforeSending(
            approved.plans
              .propose(["D"])
              .pipe(Effect.andThen(approved.plans.approve("D")), Effect.orDie),
            Effect.orDie(approved.plans.sendBack(["D"])),
          );
          yield* approved.plans.sendBack(["E"]);
          yield* t3.turnOf(approved.id, 2);
          expect(yield* approved.plans.told).toEqual([["E"]]);
        }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
      }),
    ),
);

it.effect("a send-back waits while the coordinator is paused, archived, failing or disabled", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const plans = yield* usePlans(id);
        const change = (action: InitiativeChangeStatusInput["action"]) =>
          t3.initiatives.changeStatus({ id, action });
        yield* change("pause");
        yield* plans.sendBack(["Paused"]);
        yield* change("resume");
        const resumed = yield* t3.turnOf(id, 2);
        yield* plans.sendBack(["Archived"]);
        yield* change("archive");
        yield* t3.runEnds(resumed, "interrupted");
        expect(yield* plans.told).toEqual([["Paused"]]);
        yield* change("unarchive");
        yield* t3.finish(yield* t3.turnOf(id, 3));

        yield* t3.send(id, "Carry on");
        const failing = yield* t3.turnOf(id, 4);
        yield* plans.sendBack(["Failing"]);
        yield* hitUsageLimit(failing, "provider_error");
        yield* t3.runEnds(failing, "failed");
        yield* t3.send(id, "Try again");
        const retried = yield* t3.turnOf(id, 5);
        expect(lastLine(retried)).toBe("Try again");
        yield* t3.finish(retried);
        yield* t3.finish(yield* t3.turnOf(id, 6));

        const enable = (enabled: boolean) =>
          settings.updateSettings({
            providerInstances: { [ProviderInstanceId.make(claude)]: { driver: claude, enabled } },
          });
        yield* enable(false);
        yield* plans.sendBack(["Disabled"]);
        yield* t3.effects.drain();
        yield* enable(true);
        yield* plans.propose(["Any change"]);
        yield* t3.turnOf(id, 7);
        expect(yield* plans.told).toEqual([["Paused"], ["Archived"], ["Failing"], ["Disabled"]]);
        expect((yield* t3.runStatuses(id)).filter((status) => status === "failed")).toHaveLength(1);
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
    }),
  ),
);

it.effect("a resume delivers a send-back though the pause's Stop or the queue isn't done yet", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const store = yield* InitiativeStore.InitiativeStore;
        yield* t3.addProject(install.checkout);
        const other = yield* usePlans((yield* t3.createIdle("Other")).turn.threadId);
        /** A change elsewhere makes the notifier look here too. The second look ends the first. */
        const looked = Effect.fnUntraced(function* (id: ThreadId) {
          const { membershipOf } = store;
          for (const task of ["First", "Second"]) {
            const seen = yield* Deferred.make<void>();
            using _membershipOf = vi
              .spyOn(store, "membershipOf")
              .mockImplementation((threadId) =>
                membershipOf(threadId).pipe(
                  Effect.tap(() =>
                    threadId === id ? Deferred.succeed(seen, undefined) : Effect.void,
                  ),
                ),
              );
            yield* other.propose([task]);
            yield* Deferred.await(seen);
          }
        });
        const change = (id: ThreadId, action: InitiativeChangeStatusInput["action"]) =>
          t3.initiatives.changeStatus({ id, action });

        const slow = (yield* t3.createIdle("Slow")).turn.threadId;
        const slowPlans = yield* usePlans(slow);
        yield* t3.send(slow, "Look around");
        const active = yield* t3.turnOf(slow, 2);
        yield* slowPlans.sendBack(["A"]);
        const stopping = yield* install.holdStopOf(slow);
        yield* change(slow, "pause");
        yield* looked(slow);
        yield* change(slow, "resume");
        yield* looked(slow);
        yield* stopping.release;
        yield* t3.runEnds(active, "interrupted");
        yield* t3.turnOf(slow, 3);
        expect(yield* slowPlans.told).toEqual([["A"]]);

        const queued = (yield* t3.createIdle("Queued")).turn.threadId;
        const queuedPlans = yield* usePlans(queued);
        yield* t3.send(queued, "Look around");
        const stopped = yield* t3.turnOf(queued, 2);
        yield* t3.queue(stopped, "And the docs");
        yield* queuedPlans.sendBack(["B"]);
        yield* change(queued, "pause");
        yield* t3.runEnds(stopped, "interrupted");
        yield* looked(queued);
        yield* change(queued, "resume");
        yield* looked(queued);
        expect(yield* queuedPlans.told).toEqual([]);
        yield* t3.cancelQueued(queued);
        yield* t3.turnOf(queued, 3);
        expect(yield* queuedPlans.told).toEqual([["B"]]);
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));
    }),
  ),
);

it.effect("nothing is said about a send-back until the switch is on, then once over restarts", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const coordinator = yield* t3.createIdle("Todo cleanup");
        const { threadId: id, runtimePolicy } = coordinator.turn;
        expect(runtimePolicy.initiative).not.toHaveProperty("noNativeAgents");
        expect(startsOrProposes(coordinator)).toEqual([true, false]);
        const plans = yield* usePlans(id);
        yield* plans.sendBack(["Early"]);
        yield* plans.sendBack(["Late"]);
        yield* t3.send(id, "Carry on");
        const own = yield* t3.turnOf(id, 2);
        yield* t3.finish(own);
        yield* t3.effects.drain();
        expect([yield* plans.told, t3.turnCounts(id)]).toEqual([[], [2]]);
        return id;
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* TestClock.adjust("1 second");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const plans = yield* usePlans(id);
        const early = yield* t3.turnOf(id, 3);
        expect(startsOrProposes(early)).toEqual([false, true]);
        expect(yield* plans.told).toEqual([["Early"]]);
        yield* t3.finish(early);
        yield* t3.finish(yield* t3.turnOf(id, 4));
        yield* t3.effects.drain();
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));

      yield* TestClock.adjust("1 second");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const plans = yield* usePlans(id);
        yield* plans.sendBack(["After a restart"]);
        yield* t3.turnOf(id, 5);
        expect(yield* plans.told).toEqual([["Early"], ["Late"], ["After a restart"]]);
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));
    }),
  ),
);

it.effect("a send-back that never reached the coordinator is sent again after a restart", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const [lost, settled, refused] = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        return [
          (yield* t3.createIdle("Lost")).turn.threadId,
          (yield* t3.createIdle("Settled")).turn.threadId,
          (yield* t3.createIdle("Refused")).turn.threadId,
        ] as const;
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        for (const id of [lost, settled]) {
          const plans = yield* usePlans(id);
          yield* plans.sendBack(["A", "B"]);
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "message.updated" &&
              payload.threadId === id &&
              payload.creationSource === "server",
          );
          yield* plans.propose(id === lost ? ["A"] : ["A", "B"]);
        }
        const { dispatch } = t3.threads;
        const answered = yield* Deferred.make<void>();
        using _dispatch = vi.spyOn(t3.threads, "dispatch").mockImplementationOnce((command) => {
          const tooLong = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
          return dispatch({ ...command, text: tooLong } as typeof command).pipe(
            Effect.ensuring(Deferred.succeed(answered, undefined)),
          );
        });
        yield* (yield* usePlans(refused)).sendBack(["A"]);
        yield* Deferred.await(answered);
      }).pipe(
        Effect.provide(install.server({ restarted: false, stalled: true, planApproval: true })),
      );

      yield* TestClock.adjust("1 second");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const again = yield* t3.turnOf(lost, 2);
        expect(again.turn.message.text).toContain('- "B" (B)');
        const plans = yield* usePlans(settled);
        yield* plans.sendBack(["C"]);
        const next = yield* t3.turnOf(settled, 2);
        expect(next.turn.message.text).toContain('- "C" (C)');
        expect([yield* (yield* usePlans(lost)).told, yield* plans.told]).toEqual([
          [["A", "B"], ["B"]],
          [["A", "B"], ["C"]],
        ]);
        const refusedPlans = yield* usePlans(refused);
        yield* refusedPlans.sendBack(["B"]);
        const oldest = yield* t3.turnOf(refused, 2);
        expect(oldest.turn.message.text).toContain('- "A" (A)');
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));
    }),
  ),
);

it.effect("a send-back the agent never got is sent again once another turn has run", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const [stopped, continued, failed, dropped] = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        return [
          (yield* t3.createIdle("Stopped")).turn.threadId,
          (yield* t3.createIdle("Continued")).turn.threadId,
          (yield* t3.createIdle("Failed")).turn.threadId,
          (yield* t3.createIdle("Dropped")).turn.threadId,
        ] as const;
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        for (const id of [stopped, continued]) {
          yield* (yield* usePlans(id)).sendBack(["A"], "Split it");
          yield* t3.recorded(
            ({ type, payload }) =>
              type === "message.updated" &&
              payload.threadId === id &&
              payload.creationSource === "server",
          );
          yield* t3.stop(id);
        }
        yield* t3.send(stopped, "Never mind");
        yield* t3.stop(stopped);
      }).pipe(
        Effect.provide(install.server({ restarted: false, stalled: true, planApproval: true })),
      );

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        install.closedSessions.add(failed);
        yield* (yield* usePlans(failed)).sendBack(["A"], "Split it");
        const fails = (id: ThreadId) =>
          t3.recorded(
            ({ type, payload }) =>
              type === "run.updated" && payload.threadId === id && payload.status === "failed",
          );
        yield* fails(failed);
        install.closedSessions.delete(failed);
        // Like an agent whose process exits while it starts.
        yield* (yield* usePlans(dropped)).sendBack(["A"], "Split it");
        const lost = yield* t3.turnOf(dropped, 2);
        yield* hitUsageLimit(lost, "provider_error", { promptDropped: true });
        yield* fails(dropped);
        for (const [id, before] of [
          [stopped, 1],
          [failed, 1],
          [dropped, 2],
        ] as const) {
          const plans = yield* usePlans(id);
          yield* t3.send(id, "Carry on");
          const next = yield* t3.turnOf(id, before + 1);
          expect([lastLine(next), yield* plans.told]).toEqual(["Carry on", [["A"]]]);
          yield* t3.finish(next);
          const again = yield* t3.turnOf(id, before + 2);
          expect(again.turn.message.text).toContain("> Split it");
          yield* t3.finish(again);
          yield* plans.sendBack(["B"]);
          yield* t3.turnOf(id, before + 3);
          expect(yield* plans.told).toEqual([["A"], ["A"], ["B"]]);
        }

        // Continue gives the agent the message that the stopped turn never did.
        const plans = yield* usePlans(continued);
        const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(continued);
        yield* t3.threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId: continued,
          messageId: MessageId.make("message:continue"),
          text: "",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          manualContinuationOfRunId: runs.at(-1)!.id,
          createdBy: "user",
          creationSource: "web",
        });
        const resumed = yield* t3.turnOf(continued, 2);
        expect(resumed.turn.message.text).toContain("> Split it");
        yield* t3.finish(resumed);
        yield* plans.sendBack(["B"]);
        yield* t3.turnOf(continued, 3);
        expect(yield* plans.told).toEqual([["A"], ["B"]]);
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));
    }),
  ),
);

it.effect("a coordinator finishes the turn a restart cut off before it hears of a send-back", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ settings: { continueThreadsAfterServerUpdate: true } });
      const id = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const plans = yield* usePlans(id);
        yield* plans.sendBack(["Told"]);
        yield* t3.turnOf(id, 2);
        yield* plans.sendBack(["Waiting"]);
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        return id;
      }).pipe(Effect.provide(install.server({ restarted: false, planApproval: true })));

      yield* TestClock.adjust("1 second");
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const plans = yield* usePlans(id);
        const continued = yield* t3.turnOf(id, 3);
        expect(continued.turn.message.text).not.toContain('- "Waiting"');
        expect((yield* plans.told).filter(([title]) => title === "Waiting")).toEqual([]);
        yield* t3.finish(continued);
        const next = yield* t3.turnOf(id, 4);
        expect(next.turn.message.text).toContain('- "Waiting" (Waiting)');
        expect(yield* plans.told).toEqual([["Told"], ["Waiting"]]);
      }).pipe(Effect.provide(install.server({ restarted: true, planApproval: true })));
    }),
  ),
);

/** What carries out an initiative's autonomous runs and their interviews, with a pretend Git host. */
const useRunServices = Effect.fn("useRunServices")(function* (
  runs: InitiativeRunStore.InitiativeRunStore["Service"],
  queue: InitiativeQueueService.InitiativeQueueService["Service"],
) {
  const host = makeFakeHost();
  const projects = yield* ProjectService.ProjectService;
  const project = Option.getOrThrow(yield* projects.getShell(projectId));
  const { layer: layerPullRequests, policy } = yield* makePullRequestServiceHarness({
    projects: [
      {
        ...project,
        repositoryIdentity: {
          canonicalKey: `github.com/${REPOSITORY}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://github.com/${REPOSITORY}.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner: "acme",
          name: "todo-cli",
        },
      },
    ],
    providers: [host.api],
    initiatives: Layer.mergeAll(
      Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient),
      Layer.succeed(InitiativeStore.InitiativeStore, yield* InitiativeStore.InitiativeStore),
      Layer.succeed(InitiativeRunStore.InitiativeRunStore, runs),
    ),
  });
  const background = Quiescence.makeController();
  const context = yield* Layer.build(
    Layer.mergeAll(
      InitiativeRunService.layer,
      InitiativeInterviewService.layer.pipe(Layer.provide(InitiativeRunFeed.layer)),
      RunQuestionReactor.layer,
    ).pipe(
      Layer.provide(InitiativeRunWatch.layer),
      Layer.provide(
        Layer.mergeAll(
          layerPullRequests,
          Layer.succeed(RunPullRequestPolicy.RunPullRequestPolicy, policy),
          Layer.succeed(InitiativeQueueService.InitiativeQueueService, queue),
          Layer.succeed(InitiativeRuns, true),
          Layer.succeed(Quiescence.Quiescence, background.tracker),
        ),
      ),
    ),
  );
  const service = Context.get(context, InitiativeRunService.InitiativeRunService);
  const interview = Context.get(context, InitiativeInterviewService.InitiativeInterviewService);
  const questions = Context.get(context, RunQuestionReactor.RunQuestionReactor);
  return { host, background, service, interview, questions };
});

it.effect(
  "a run goes from its goal to pull requests that are ready once the user has decided",
  () =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall({ planApproval: true });
        const git = yield* makeHost();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const plans = yield* InitiativePlanService.InitiativePlanService;
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          yield* t3.addProject(install.checkout);
          const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
          const { runs, runId, ...run } = yield* useRun(t3, install.checkout, git, id);
          yield* run.connect;
          const queue = yield* startQueueWith(run.readPullRequest);
          const plan = yield* usePlan(t3, queue, id);

          const { host, background, service, interview, questions } = yield* useRunServices(
            runs,
            queue.service,
          );
          const plainText = yield* lookForQuestions(FORMAT_FOUND);

          let ordinal = 1;
          const coordinator = Effect.suspend(() => t3.turnOf(id, ++ordinal));
          const isInRun = (started: StartedTurn) =>
            initiativeText(started).includes("## Autonomous run");
          const state = Effect.map(runs.current(id), (now) => now!.state);
          /** Pushes the worker's work to this pull request, as the host then shows it. */
          const pushTo = Effect.fn("pushTo")(function* (
            number: number,
            worker: StartedTurn,
            headBranch: string,
            baseBranch = "main",
          ) {
            yield* run.push(worker, headBranch);
            host.set(number, {
              url: `https://github.com/${REPOSITORY}/pull/${number}`,
              headRepositoryNameWithOwner: REPOSITORY,
              headBranch,
              baseBranch,
              headSha: yield* run.headOf(headBranch),
            });
          });
          /** An agent that built nothing looks at what there is now. */
          const review = Effect.gen(function* () {
            // The first look can find that something was pushed, and then it looks again.
            const { reviewThreadId } = yield* Effect.andThen(service.sweep, runs.current(id)).pipe(
              Effect.map((now) => now!),
              Effect.repeat({ until: ({ reviewState }) => reviewState === "running", times: 3 }),
            );
            const reviewer = yield* t3.turnOf(reviewThreadId!, 1);
            yield* run.finish(reviewer);
            yield* t3.finish(yield* coordinator);
            yield* t3.effects.drain();
            yield* service.sweep;
            expect((yield* runs.current(id))!.reviewState).toBe("done");
          });
          const page = Effect.map(interview.subscribe(id).pipe(Stream.runHead), (head) =>
            Option.getOrThrow(head)!,
          );
          const answer = Effect.fn("answer")(function* (
            question: string,
            reply:
              | { readonly answer: "keep" }
              | { readonly answer: "change"; readonly text: string },
          ) {
            const { decisions } = yield* page;
            const shown = decisions.find((decision) => decision.question === question)!;
            const { id: decisionId, round, answeredAt, choice, version } = shown;
            yield* interview.answer({
              initiativeId: id,
              runId,
              decisionId,
              round,
              answeredAt,
              choice,
              version: version!,
              ...reply,
            });
            return decisionId;
          });
          const finishInterview = Effect.gen(function* () {
            const { fingerprint } = yield* page;
            yield* interview.finish({ initiativeId: id, runId, fingerprint });
            yield* background.awaitIdle;
          });

          yield* service.start({
            initiativeId: id,
            runId,
            goal: "Read old files",
            endsAt: null,
            goalCheck: { enabled: false, modelSelection: null },
            approve: [],
            leave: [],
          });
          yield* service.sweep;
          const starting = yield* coordinator;
          expect(starting.turn.message.text).toContain("The goal:\nRead old files");
          expect(isInRun(starting)).toBe(true);
          const inside = { insideGoal: true, goalReason: "The goal names it." };
          yield* plans.propose({
            initiativeId: id,
            tasks: [
              { id: taskId("Import"), title: "Import", ...inside },
              { id: taskId("Export"), title: "Export", waitsFor: [taskId("Import")], ...inside },
              {
                id: taskId("Rename"),
                title: "Rename",
                insideGoal: false,
                goalReason: "Not named.",
              },
            ],
          });
          yield* t3.finish(starting);
          yield* t3.checkpointSaved(starting);
          yield* TestClock.adjust("31 seconds");
          yield* service.sweep;
          expect(yield* state).toBe("running");
          yield* service.sweep;

          yield* queue.pass;
          const importing = yield* plan.turnFor("Import");
          expect(isInRun(importing)).toBe(true);
          const importBranch = yield* run.branchOf(importing);
          yield* run.commit(importing, "import.txt");
          yield* pushTo(1, importing, importBranch);
          yield* run.openPullRequest(1, importing.turn.threadId, importBranch);
          yield* t3.finish(importing, CHOICES);
          yield* t3.checkpointSaved(importing);
          yield* plainText.sweep;
          yield* questions.sweep;
          const answered = yield* t3.turnOf(importing.turn.threadId, 2);
          yield* run.finish(answered);
          yield* t3.finish(yield* coordinator);

          yield* queue.passWithBases();
          const exporting = yield* plan.turnFor("Export");
          const exportBranch = yield* run.branchOf(exporting);
          yield* run.commit(exporting, "export.txt");
          yield* pushTo(2, exporting, exportBranch, importBranch);
          yield* run.openPullRequest(2, exporting.turn.threadId, exportBranch, importBranch);
          yield* runs.record({
            threadId: exporting.turn.threadId,
            source: "agent",
            kind: "decision",
            question: "Which encoding?",
            choice: "UTF-16",
            reason: "The old files have it.",
            confidence: "low",
            undoable: true,
            important: true,
          });
          yield* run.finish(exporting);
          const reached = yield* coordinator;
          yield* service.report(id, { report: "goal-reached" });
          yield* t3.finish(reached);
          yield* t3.effects.drain();
          expect(yield* state).toBe("ended");
          yield* review;

          yield* answer(`${FORMAT_QUESTION.question}\n\n${FORMAT_QUESTION.context}`, {
            answer: "keep",
          });
          const encoding = yield* answer("Which encoding?", { answer: "change", text: "UTF-8" });
          yield* finishInterview;
          expect(host.writes).toEqual(["ready #1"]);
          expect(yield* state).toBe("rework");
          const told = yield* coordinator;
          expect(told.turn.message.text).toContain("The user wants: UTF-8");
          expect(isInRun(told)).toBe(false);

          const rework = taskId("Rework");
          yield* plans.propose({
            initiativeId: id,
            tasks: [
              {
                id: rework,
                title: "Rework",
                reworks: encoding,
                reworksPullRequest: { repository: REPOSITORY, number: 2 },
              },
            ],
          });
          yield* t3.finish(told);
          yield* service.sweep;
          yield* queue.pass;
          const before = yield* tasks.list(id, { plans: true });
          const workersOf = ({ tasks }: typeof before) =>
            tasks.flatMap(({ id, worker }) => (worker === null ? [] : [id]));
          expect(workersOf(before)).toEqual(["Import", "Export"]);
          const { fingerprint } = plan.planOf(before, "Rework");
          yield* plans.approve({
            initiativeId: id,
            tasks: [{ id: rework, fingerprint: fingerprint! }],
          });
          yield* queue.lookWithBase;
          const reworking = yield* plan.turnFor("Rework");
          yield* run.commit(reworking, "rework.txt");
          yield* pushTo(2, reworking, exportBranch, importBranch);
          yield* runs.record({
            threadId: reworking.turn.threadId,
            source: "agent",
            kind: "decision",
            question: "Which name for the option?",
            choice: "encoding",
            reason: "It says what it is.",
            confidence: "high",
            undoable: true,
            important: false,
          });
          yield* run.finish(reworking);
          const reviewed = yield* coordinator;
          yield* service.report(id, { report: "rework-reviewed", decision: encoding });
          yield* t3.finish(reviewed);
          yield* t3.effects.drain();
          yield* review;

          yield* answer("Which encoding?", { answer: "keep" });
          yield* finishInterview;
          expect(yield* state).toBe("finished");
          expect(host.writes).toEqual(["ready #1", "ready #2"]);
          expect(workersOf(yield* tasks.list(id, { plans: true }))).toEqual([
            "Import",
            "Export",
            "Rework",
          ]);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

const RETRY_SETUP = "initiative_worker_retry_setup";
const RETRY_ACCEPTED =
  "The retry was accepted. T3 Code sets up the same worker again once there is enough disk space. You get a turn with the result, so don't wait or poll.";
const BEING_SET_UP = "Not retried. This worker is already being set up.";
const USER_MAY_RETRY = "The user can still select Retry in the worker's thread.";
const ONLY_USER_RETRIES = "Only the user can retry it, with Retry in the worker's thread.";
const SETUP_WAS_STOPPED = `Not retried. This setup was stopped, or a later Stop or pause covered it. ${ONLY_USER_RETRIES}`;
const SETUP_CUT_OFF = "The server restarted during worktree setup.";
/** The failure of a setup for which Git made no worktree. */
const noWorktree = (detail: string) =>
  `Workspace preparation failed during provision worktree: Git command failed in createWorktree (/repo): ${detail}`;
const scriptFailed = (exitCode: number) =>
  `Workspace preparation failed during run setup script: Setup script exited with ${exitCode}.`;

/** Breaks or holds the setups of a server's workers, and retries them like their coordinator. */
const useRetries = Effect.fn("useRetries")(function* (t3: Server, id: ThreadId) {
  const git = yield* GitWorkflow.GitWorkflowService;
  const scripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const launch = yield* ThreadLaunchService.ThreadLaunchService;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const retries = yield* WorkerSetupRetry.WorkerSetupRetry;
  /** What the next setups do before Git makes their worktree, and how their scripts exit. */
  const worktrees: Array<Effect.Effect<unknown, GitCommandError>> = [];
  const exits: Array<Effect.Effect<number>> = [];
  const begun = { worktrees: 0, scripts: 0 };
  const { createWorktree } = git;
  vi.spyOn(git, "createWorktree").mockImplementation((...input) =>
    Effect.suspend(() => {
      begun.worktrees += 1;
      return Effect.andThen(worktrees.shift() ?? Effect.void, createWorktree(...input));
    }),
  );
  vi.spyOn(scripts, "runForThread").mockImplementation(({ worktreePath: cwd }) =>
    Effect.suspend(() => {
      begun.scripts += 1;
      return Effect.map(exits.shift() ?? Effect.succeed(0), (exitCode) => ({
        status: "started" as const,
        scriptId: "setup",
        scriptName: "Setup",
        scriptCommand: "./setup",
        terminalId: "setup",
        cwd,
        async: false,
        completion: Effect.succeed({ exitCode, durationMs: 1 }),
      }));
    }),
  );
  const fails = (detail: string) =>
    Effect.fail(
      new GitCommandError({ operation: "createWorktree", command: "git", cwd: "/repo", detail }),
    );
  const hold = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    return {
      step: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)),
      reached: Deferred.await(reached),
      release: Deferred.succeed(released, undefined),
    };
  });
  /** Keeps a thread's lock. `asks` starts a command and waits until it needs that lock, or ends. */
  const holdLock = Effect.fn("holdLock")(function* (held: ThreadId) {
    const { step, reached, release } = yield* hold;
    yield* Effect.forkScoped(t3.threadLocks.withLock(held, step));
    yield* reached;
    const asks = Effect.fn("asks")(function* <A, E>(command: Effect.Effect<A, E>) {
      const waiting = yield* Deferred.make<void>();
      const { withLock } = t3.threadLocks;
      using _locks = vi
        .spyOn(t3.threadLocks, "withLock")
        .mockImplementation(<X, E2, R>(key: ThreadId, effect: Effect.Effect<X, E2, R>) =>
          key === held
            ? Effect.andThen(Deferred.succeed(waiting, undefined), withLock(key, effect))
            : withLock(key, effect),
        );
      const asking = yield* Effect.forkScoped(command);
      yield* Effect.raceFirst(Deferred.await(waiting), Fiber.await(asking));
      return asking;
    });
    return { asks, release };
  });
  /** Holds the next command of this type once it is saved. */
  const holdAfter = Effect.fn("holdAfter")(function* (type: string) {
    const saved = yield* hold;
    const { dispatch } = t3.threads;
    let isHeld = false;
    vi.spyOn(t3.threads, "dispatch").mockImplementation((command) => {
      if (command.type !== type || isHeld) return dispatch(command);
      isHeld = true;
      return Effect.tap(dispatch(command), () => saved.step);
    });
    return saved;
  });
  /** Waits until the worker's first run is in this state now, not whether it ever was. */
  const firstRunIs = (worker: ThreadId, status: OrchestrationV2Run["status"]) =>
    t3.eventSink.stream({ afterSequence: 0 }).pipe(
      Stream.filter(({ event }) => event.type === "run.updated" && event.threadId === worker),
      Stream.mapEffect(() => t3.runStatuses(worker)),
      Stream.filter(([first]) => first === status),
      Stream.take(1),
      Stream.runDrain,
    );
  /** Waits until each failure has settled its task, which it does after the run has failed. */
  const failuresHeard = t3.eventSink.stream({ afterSequence: 0 }).pipe(
    Stream.filter(({ event }) => event.type === "subagent.updated"),
    Stream.mapEffect(() => t3.tasks(id)),
    Stream.filter((all) =>
      all.every(({ status, delivery }) => status === "failed" && delivery === "claimed"),
    ),
    Stream.take(1),
    Stream.runDrain,
  );
  const nameOnTask = (title: string, worker: ThreadId) =>
    Effect.as(tasks.create({ initiativeId: id, id: taskId(title), title, worker }), worker);
  const start = Effect.fn("start")(function* (
    title: string,
    input?: Parameters<typeof t3.startWorker>[2],
  ) {
    const { workerThreadId } = yield* t3.startWorker(id, title, input);
    return yield* nameOnTask(title, workerThreadId);
  });
  return {
    git,
    launch,
    tasks,
    worktrees,
    exits,
    begun,
    fails,
    hold,
    holdLock,
    holdAfter,
    firstRunIs,
    failuresHeard,
    nameOnTask,
    start,
    startFailed: Effect.fn("startFailed")(function* (title: string, detail = "no space left") {
      worktrees.push(fails(detail));
      const worker = yield* start(title);
      yield* firstRunIs(worker, "failed");
      return worker;
    }),
    /** What the coordinator is told. */
    retry: (worker: ThreadId, clientRequestId?: string) =>
      retries
        .retry({
          coordinatorThreadId: id,
          worker,
          reason: "There is space again.",
          clientRequestId,
        })
        .pipe(Effect.match({ onSuccess: ({ note }) => note, onFailure: (error) => error.message })),
    /** The Retry button in the worker's thread. */
    press: Effect.fn("press")(function* (worker: ThreadId) {
      const { runs } = yield* t3.orchestrator.getThreadProjection(worker);
      // Each press is a command of its own, also after a restart.
      const pressed = yield* t3.eventSink.latestSequence({ threadId: worker });
      const commandId = CommandId.make(`button:${worker}:${pressed}`);
      yield* launch.retryPreparation({ commandId, threadId: worker, runId: runs[0]!.id });
    }),
    notices: (worker: ThreadId) =>
      Effect.map(t3.orchestrator.getThreadProjection(worker), ({ turnItems }) =>
        turnItems.flatMap((item) =>
          item.type === "system_notice" && item.message.includes("retried") ? [item.message] : [],
        ),
      ),
    /** What a refusal must leave as it was. */
    state: (worker: ThreadId) =>
      Effect.all([
        t3.eventSink.latestSequence({ threadId: worker }),
        t3.tasks(id),
        Effect.sync(() => ({ ...begun })),
      ]),
    worktreesOf: (checkout: string) =>
      Effect.map(
        t3.git(checkout, "worktree", "list", "--porcelain"),
        (shown) => shown.match(/^worktree /gm)!.length,
      ),
  };
});

/** A coordinator in its first turn. */
const startCoordinator = Effect.fn("startCoordinator")(function* (t3: Server, checkout: string) {
  yield* t3.addProject(checkout);
  const { id } = yield* t3.create("Todo cleanup");
  yield* t3.send(id, "Go");
  return yield* t3.turnOf(id, 1);
});

it.effect("a coordinator retries a worker's failed setup over MCP", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const setups = yield* useRetries(t3, id);
        const agentOf = yield* serveMemoryTools;
        const held = yield* setups.hold;
        setups.worktrees.push(Effect.andThen(held.step, setups.fails("no space left")));
        const worker = yield* setups.start("Fix time zones", {
          target: { providerInstanceId: modelOf(codex).instanceId, model: modelOf(codex).model },
        });
        yield* held.reached;
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        const [failing] = (yield* t3.orchestrator.getThreadProjection(worker)).runs;
        const base = yield* t3.git(install.checkout, "rev-parse", "HEAD");
        yield* held.release;
        const told = yield* t3.turnOf(id, 2);
        expect(told.turn.message.text).toContain("no space left");
        const later =
          "-c user.name=Test -c user.email=test@example.com commit --allow-empty -m Later";
        yield* t3.git(install.checkout, ...later.split(" "));

        const coordinator = yield* agentOf(told);
        expect(yield* coordinator.tools).toContain(RETRY_SETUP);
        const reason = "There is space again.";
        const { result } = yield* coordinator.call(RETRY_SETUP, { worker, reason });
        expect(result?.structuredContent).toEqual({
          worker,
          status: "preparing",
          note: RETRY_ACCEPTED,
        });
        yield* t3.finish(told);
        const first = yield* t3.turnOf(worker, 1);
        expect(yield* (yield* agentOf(first)).tools).not.toContain(RETRY_SETUP);
        expect(first.turn.runId).toBe(failing!.id);
        expect(first.turn.message.text).toContain("Fix time zones");
        expect(first.turn.modelSelection).toMatchObject(modelOf(codex));
        expect(yield* t3.git(first.turn.runtimePolicy.cwd!, "rev-parse", "HEAD")).toBe(base);
        yield* t3.finish(first, "Fixed.");
        const second = yield* t3.turnOf(worker, 2);
        expect(second.turn.message.text).toContain("Also the docs");
        yield* t3.finish(second);
        const result1 = yield* t3.turnOf(id, 3);
        expect(lastLine(result1)).toBe("Fixed.");
        yield* t3.finish(result1);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, worker)).toEqual([3, 2]);
        expect(new Set((yield* t3.workers(id)).map((task) => task.childThreadId)).size).toBe(1);
        expect(yield* setups.worktreesOf(install.checkout)).toBe(2);
        expect(yield* setups.notices(worker)).toEqual([
          `The initiative's coordinator retried this setup. Reason: ${reason}\nBefore that: ${noWorktree("no space left")}`,
        ]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each([
  { cut: "before its worktree exists", how: "crash" },
  { cut: "before its worktree exists", how: "quit" },
  { cut: "in its setup script", how: "crash" },
  { cut: "in its setup script", how: "quit" },
] as const)("a coordinator retries a setup that a restart cut off $cut ($how)", ({ cut, how }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const inScript = cut === "in its setup script";
      const { id, worker, place } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const lead = yield* startCoordinator(t3, install.checkout);
        const { threadId: id } = lead.turn;
        const setups = yield* useRetries(t3, id);
        const held = yield* setups.hold;
        if (inScript) setups.exits.push(Effect.as(held.step, 0));
        else setups.worktrees.push(held.step);
        const { childThreadId } = yield* t3.agents.delegateTask(scopeOf(lead), {
          task: "Fix time zones",
          mode: "async",
        });
        const worker = yield* setups.nameOnTask("Fix time zones", childThreadId!);
        yield* held.reached;
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        yield* t3.finish(lead);
        yield* t3.checkpointSaved(lead);
        const { thread } = yield* t3.orchestrator.getThreadProjection(worker);
        expect(thread.worktreePath !== null).toBe(inScript);
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        if (how === "quit") {
          // A server that quits starts nothing more, and then settles what it leaves.
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          vi.spyOn(outbox, "claimNext").mockReturnValue(Effect.succeedNone);
          yield* recovery.reconcile("shutdown");
        } else {
          // One that dies doesn't clean up after itself.
          vi.spyOn(setups.git, "removeWorktree").mockReturnValue(setups.fails("died"));
        }
        return { id, worker, place: how === "crash" ? thread.worktreePath : null };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const told = yield* t3.turnOf(id, 2);
        expect(yield* t3.runStatuses(worker)).toEqual(["interrupted", "queued"]);
        const cleaned = yield* tracker.holdWorkspace(worker);
        const before = yield* setups.state(worker);
        expect(yield* setups.retry(worker)).toBe(
          "Not retried. The setup that was cut off is still being cleaned up. Try again in a moment.",
        );
        expect(yield* setups.state(worker)).toEqual(before);
        yield* cleaned;
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        const first = yield* t3.turnOf(worker, 1);
        if (place !== null) expect(first.turn.runtimePolicy.cwd).toBe(place);
        expect(yield* setups.worktreesOf(install.checkout)).toBe(2);
        expect(setups.begun).toEqual({ worktrees: place === null ? 1 : 0, scripts: 1 });
        yield* t3.finish(told);
        yield* t3.finish(first, "Fixed.");
        const second = yield* t3.turnOf(worker, 2);
        expect(second.turn.message.text).toContain("Also the docs");
        yield* t3.finish(second);
        const fixed = yield* t3.turnOf(id, 3);
        expect(lastLine(fixed)).toBe("Fixed.");
        yield* t3.finish(fixed);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, worker)).toEqual([3, 2]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a restart during a retried setup tells the coordinator once", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const { id, worker } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const setups = yield* useRetries(t3, id);
        const worker = yield* setups.startFailed("Fix time zones");
        const told = yield* t3.turnOf(id, 2);
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* held.reached;
        yield* t3.finish(told);
        yield* t3.checkpointSaved(told);
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const told = yield* t3.turnOf(id, 3);
        expect(told.turn.message.text).toContain(SETUP_CUT_OFF);
        yield* t3.finish(told);
        yield* t3.checkpointSaved(told);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id)).toEqual([3]);
      }).pipe(Effect.provide(install.server({ restarted: true })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        yield* t3.effects.drain();
        yield* t3.send(id, "Try again");
        const asked = yield* t3.turnOf(id, 4);
        expect(asked.turn.message.text).toContain("Try again");
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* t3.finish(asked);
        yield* t3.finish(yield* t3.turnOf(worker, 1), "Fixed.");
        const fixed = yield* t3.turnOf(id, 5);
        expect(lastLine(fixed)).toBe("Fixed.");
        yield* t3.finish(fixed);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, worker)).toEqual([5, 1]);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

/** What the tool may have to refuse for, and a coordinator whose turn is running. */
const useFailedSetup = Effect.fn("useFailedSetup")(function* (
  install: Effect.Success<ReturnType<typeof makeInstall>>,
) {
  const t3 = yield* useServer(install.turns);
  yield* t3.addProject(install.checkout);
  const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
  const setups = yield* useRetries(t3, id);
  const worker = yield* setups.startFailed("Fix time zones");
  return { install, t3, id, setups, worker, told: yield* t3.turnOf(id, 2) };
});
type FailedSetup = Effect.Success<ReturnType<typeof useFailedSetup>>;

it.effect.each([
  { by: "a Stop", said: SETUP_WAS_STOPPED },
  { by: "a Stop after a restart cut it off", said: SETUP_WAS_STOPPED },
  { by: "Cancel", said: `Not retried. This setup was cancelled. ${ONLY_USER_RETRIES}` },
  { by: "a pause", said: SETUP_WAS_STOPPED },
  { by: "a Stop on the coordinator", said: SETUP_WAS_STOPPED },
] as const)("a setup that was ended by $by can't be retried by the coordinator", ({ by, said }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const endAndRetry = Effect.fn("endAndRetry")(function* (
        t3: Server,
        setups: FailedSetup["setups"],
        id: ThreadId,
        worker: ThreadId,
      ) {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        if (by === "Cancel") expect(yield* tracker.cancel(worker)).toBe(true);
        else if (by === "a pause") {
          yield* t3.initiatives.changeStatus({ id, action: "pause" });
          yield* t3.initiatives.changeStatus({ id, action: "resume" });
        } else yield* t3.stop(by === "a Stop on the coordinator" ? id : worker);
        yield* setups.firstRunIs(worker, by === "Cancel" ? "failed" : "interrupted");
        yield* tracker.awaitWorkspaceRelease(worker);
        // A failed or cut off setup wakes the coordinator by itself, and a stopped one doesn't.
        if (by !== "Cancel" && by !== "a Stop after a restart cut it off") {
          yield* t3.send(id, "Retry it");
        }
        yield* t3.turnOf(id, 2);
        yield* t3.effects.drain();
        const before = yield* setups.state(worker);
        expect(yield* setups.retry(worker)).toBe(said);
        expect(yield* setups.state(worker)).toEqual(before);
        expect(yield* setups.notices(worker)).toEqual([]);

        yield* setups.press(worker);
        yield* t3.finish(yield* t3.turnOf(worker, 1));
        const { turn } = yield* t3.turnOf(worker, 2);
        expect(turn.message.text).toContain("Also the docs");
      });
      const started = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const lead = yield* startCoordinator(t3, install.checkout);
        const { threadId: id } = lead.turn;
        const setups = yield* useRetries(t3, id);
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        const { childThreadId } = yield* t3.agents.delegateTask(scopeOf(lead), {
          task: "Fix time zones",
          mode: "async",
        });
        const worker = yield* setups.nameOnTask("Fix time zones", childThreadId!);
        yield* held.reached;
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        yield* t3.finish(lead);
        yield* t3.checkpointSaved(lead);
        if (by !== "a Stop after a restart cut it off") yield* endAndRetry(t3, setups, id, worker);
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      if (by !== "a Stop after a restart cut it off") return;
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const { id, worker } = started;
        yield* endAndRetry(t3, yield* useRetries(t3, id), id, worker);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect.each([
  {
    ending: "A pause",
    said: "The initiative was paused or archived when the server restarted during worktree setup.",
  },
  {
    // The next start undoes it, so only what recovery saves can still tell.
    ending: "An archive",
    said: "The initiative was paused or archived when the server restarted during worktree setup.",
  },
  {
    ending: "A Stop on the coordinator",
    said: "The setup was being stopped when the server restarted.",
  },
] as const)("$ending that the server's end cut short still refuses a retry", ({ ending, said }) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      // T3 Code carries a first setup on once an archive is undone, so this one is a later one.
      const isArchive = ending === "An archive";
      const { id, failed } = yield* Effect.gen(function* () {
        if (isArchive) {
          const { t3, id, worker, told } = yield* useFailedSetup(install);
          yield* t3.finish(told);
          yield* t3.checkpointSaved(told);
          return { id, failed: worker };
        }
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        return { id: (yield* t3.createIdle("Todo cleanup")).turn.threadId, failed: undefined };
      }).pipe(Effect.provide(install.server({ restarted: false })));

      const worker = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        const store = yield* InitiativeStore.InitiativeStore;
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        const worker = failed ?? (yield* setups.start("Fix time zones"));
        if (failed !== undefined) yield* setups.press(failed);
        yield* held.reached;
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        // It was saved, and the server died before it reached the worker.
        if (ending === "A pause") yield* store.setPaused(id, true);
        else if (isArchive) yield* store.setArchiving(id, true);
        else yield* t3.stop(id);
        expect(yield* t3.runStatuses(worker)).toEqual(["preparing", "queued"]);
        return worker;
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

      // The next server dies before it has settled anything, and nobody saw the archive in it.
      yield* Effect.gen(function* () {
        const store = yield* InitiativeStore.InitiativeStore;
        const halt = ending === "A pause" ? "paused" : null;
        expect(yield* store.membershipOf(id)).toMatchObject({ halt });
      }).pipe(Effect.provide(install.server({ restarted: false, stalled: true })));

      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        if (ending === "A pause") yield* t3.initiatives.changeStatus({ id, action: "resume" });
        yield* t3.send(id, "Retry it");
        yield* t3.turnOf(id, isArchive ? 3 : 2);
        expect(yield* setups.retry(worker)).toBe(`Not retried. ${said} ${ONLY_USER_RETRIES}`);
        const { runs } = yield* t3.orchestrator.getThreadProjection(worker);
        expect(runs.map(({ status, queueHeld }) => [status, queueHeld === true])).toEqual([
          ["interrupted", false],
          ["queued", true],
        ]);
        expect(setups.begun.worktrees).toBe(0);
        yield* setups.press(worker);
        yield* t3.turnOf(worker, 1);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a worker's first setup goes on after a crash during an archive, and then another", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const { id, worker } = yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const setups = yield* useRetries(t3, id);
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        const worker = yield* setups.start("Fix time zones");
        yield* held.reached;
        yield* (yield* InitiativeStore.InitiativeStore).setArchiving(id, true);
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      yield* Effect.void.pipe(Effect.provide(install.server({ restarted: false, stalled: true })));
      const archiving = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT 1 FROM initiatives WHERE archive_started_at IS NOT NULL`;
      }).pipe(Effect.provide(install.databaseLayer));
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        expect(yield* archiving).toEqual([]);
        yield* t3.turnOf(worker, 1);
        // The archive can be started again.
        yield* t3.initiatives.changeStatus({ id, action: "archive" });
        const store = yield* InitiativeStore.InitiativeStore;
        expect(yield* store.membershipOf(id)).toMatchObject({ halt: "archived" });
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("an undone archive doesn't refuse the retry of a setup that a later quit cut off", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const { id, worker } = yield* Effect.gen(function* () {
        const { t3, id, worker, told } = yield* useFailedSetup(install);
        yield* t3.finish(told);
        yield* t3.checkpointSaved(told);
        // The server dies with the archive begun.
        yield* (yield* InitiativeStore.InitiativeStore).setArchiving(id, true);
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        yield* setups.press(worker);
        yield* held.reached;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        vi.spyOn(outbox, "claimNext").mockReturnValue(Effect.succeedNone);
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("shutdown");
        // A restart names what it settles by the time, so no two of them may share one.
        yield* TestClock.adjust("1 second");
      }).pipe(Effect.provide(install.server({ restarted: true })));
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        yield* t3.send(id, "Retry it");
        yield* t3.turnOf(id, 3);
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* t3.turnOf(worker, 1);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("a setup whose saved ending doesn't show that a restart cut it off is the user's", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      const { id, worker } = yield* Effect.gen(function* () {
        const { id, setups, worker } = yield* useFailedSetup(install);
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        yield* setups.press(worker);
        yield* held.reached;
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        yield* t3.send(id, "Retry it");
        yield* t3.turnOf(id, 3);
        const { runs, turnItems } = yield* t3.orchestrator.getThreadProjection(worker);
        const [task] = (yield* t3.orchestrator.getThreadProjection(id)).subagents;
        const ending = turnItems.find((item) => item.type === "run_interrupt_result")!;
        const occurredAt = yield* DateTime.now;
        let changes = 0;
        const save = (event: Pick<OrchestrationV2DomainEvent, "type" | "threadId" | "payload">) =>
          t3.eventSink.write({
            events: [
              { ...event, id: EventId.make(`change:${++changes}`), occurredAt },
            ] as ReadonlyArray<OrchestrationV2DomainEvent>,
          });
        const saveTask = (change: object) =>
          save({ type: "subagent.updated", threadId: id, payload: { ...task!, ...change } });
        const saveRun = (change: object) =>
          save({ type: "run.updated", threadId: worker, payload: { ...runs[0]!, ...change } });
        const saveEnding = (change: object) =>
          save({ type: "turn-item.updated", threadId: worker, payload: { ...ending, ...change } });
        const unknown = `Not retried. T3 Code can't tell what ended this setup, so only the user can retry it, with Retry in the worker's thread.`;
        const disposed = { completionDelivery: { state: "disposed", observedByRunId: null } };
        const rows = [
          ["a Stop covered it", saveTask(disposed), saveTask({}), SETUP_WAS_STOPPED],
          ["cancelled", saveTask({ status: "cancelled" }), saveTask({}), SETUP_WAS_STOPPED],
          ["no task", saveRun({ delegatedTaskId: NodeId.make("gone") }), saveRun({}), unknown],
          ["another text", saveEnding({ message: "Ended." }), saveEnding({}), unknown],
        ] as const;
        for (const [when, change, undo, said] of rows) {
          yield* change;
          expect(yield* setups.retry(worker), when).toBe(said);
          yield* undo;
        }
        expect(setups.begun.worktrees).toBe(0);
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect("the same failure isn't retried twice, and another one is", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const fs = yield* FileSystem.FileSystem;
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const setups = yield* useRetries(t3, id);
        // Only the parts that T3 Code makes up for each try differ.
        const locked = Effect.fnUntraced(function* (branch: string, uuid: string) {
          const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lock-" });
          return `t3/${branch} is locked by ${uuid} in ${folder}/index.lock`;
        });
        const first = yield* locked("0a1b2c3d", "11111111-2222-4333-8444-555555555555");
        const second = yield* locked("4e5f6a7b", "66666666-7777-4888-9999-aaaaaaaaaaaa");
        const worker = yield* setups.startFailed("Fix time zones", first);
        yield* t3.turnOf(id, 2);
        /** Retries, and waits until that try has failed too. */
        const failAgain = Effect.fn("failAgain")(function* <A, E>(by: Effect.Effect<A, E>) {
          yield* by;
          yield* setups.firstRunIs(worker, "failed");
        });
        const accepted = Effect.map(setups.retry(worker), (said) =>
          expect(said).toBe(RETRY_ACCEPTED),
        );
        setups.worktrees.push(setups.fails(second));
        yield* failAgain(accepted);
        yield* setups.failuresHeard;
        const before = yield* setups.state(worker);
        expect(yield* setups.retry(worker)).toBe(
          `Not retried. It was already retried after this same failure: ${noWorktree(second)}. ${USER_MAY_RETRY}`,
        );
        expect(yield* setups.state(worker)).toEqual(before);

        setups.exits.push(Effect.succeed(1), Effect.succeed(127), Effect.succeed(127));
        yield* failAgain(setups.press(worker));
        yield* failAgain(accepted);
        yield* failAgain(accepted);
        expect(yield* setups.retry(worker)).toBe(
          `Not retried. It was already retried after this same failure: ${scriptFailed(127)} ${USER_MAY_RETRY}`,
        );
        yield* setups.press(worker);
        yield* t3.turnOf(worker, 1);
        expect(yield* setups.notices(worker)).toHaveLength(3);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it("two failures are the same when only the name that T3 Code made up for a branch differs", () => {
  const key = (detail: string) => WorkerSetupRetry.setupFailureKey(noWorktree(detail));
  for (const named of [
    (name: string) => `t3/${name} is locked`,
    (name: string) => `team/${name} is locked`,
    (name: string) => `'refs/heads/team/web/${name}' is locked`,
    (name: string) => `/worktrees/repo/team-${name} is locked`,
    (name: string) => `branch '${name}' is locked`,
  ]) {
    expect(key(named("9f596029")), named("…")).toBe(key(named("0a1b2c3d")));
  }
  for (const [one, other] of [
    [scriptFailed(1), scriptFailed(127)],
    ["10485760 bytes are free", "20971520 bytes are free"],
    ["line 12 of setup/20270101", "line 13 of setup/20270101"],
    ["exited with 0xc0000005", "exited with 0xc0000409"],
    ["team/9f596029 is locked", "web/9f596029 is locked"],
  ] as const) {
    expect(key(one), one).not.toBe(key(other));
  }
});

it.effect("a retried setup that fails again wakes the coordinator once", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const { t3, id, setups, worker, told } = yield* useFailedSetup(install);
        setups.worktrees.push(setups.fails("the disk is read-only"));
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* setups.firstRunIs(worker, "failed");
        yield* t3.finish(told);
        const again = yield* t3.turnOf(id, 3);
        expect(again.turn.message.text).toContain("the disk is read-only");
        yield* t3.finish(again);
        yield* t3.checkpointSaved(again);
        yield* t3.effects.drain();
        expect(t3.turnCounts(id, worker)).toEqual([3, 0]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a stopped coordinator isn't told about a request that was accepted before", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const { t3, id, setups, worker, told } = yield* useFailedSetup(install);
        expect(yield* setups.retry(worker, "A")).toBe(RETRY_ACCEPTED);
        yield* t3.finish(yield* t3.turnOf(worker, 1), "Fixed.");
        yield* setups.firstRunIs(worker, "completed");
        yield* t3.stop(id);
        yield* t3.runEnds(told, "interrupted");
        expect(yield* setups.retry(worker, "A")).toBe("Not retried. Your turn was stopped.");
        yield* t3.send(id, "Go on");
        yield* t3.turnOf(id, 3);
        expect(yield* setups.retry(worker, "A")).toBe(
          "This request was already accepted, so nothing new was started. The worker's run is now completed.",
        );
        expect(setups.begun).toEqual({ worktrees: 2, scripts: 1 });
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each(["another request", "the button"] as const)(
  "a retry is refused when %s retried the setup after its first check",
  (by) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const { setups, t3, worker } = yield* useFailedSetup(install);
          const checked = yield* setups.hold;
          const { retryPreparation } = setups.launch;
          vi.spyOn(setups.launch, "retryPreparation").mockImplementationOnce((input) =>
            Effect.andThen(checked.step, retryPreparation(input)),
          );
          const retrying = yield* Effect.forkScoped(setups.retry(worker, "A"));
          yield* checked.reached;
          yield* TestClock.adjust("1 second");
          setups.worktrees.push(setups.fails("the disk is read-only"));
          if (by === "the button") yield* setups.press(worker);
          else expect(yield* setups.retry(worker, "B")).toBe(RETRY_ACCEPTED);
          yield* setups.firstRunIs(worker, "failed");
          yield* setups.failuresHeard;
          const before = yield* setups.state(worker);
          yield* checked.release;
          expect(yield* Fiber.join(retrying)).toBe(
            `Not retried. It was retried in the meantime, and that try ended with: ${noWorktree("the disk is read-only")}. If it should be retried after that too, ask again.`,
          );
          expect(yield* setups.state(worker)).toEqual(before);
          expect(yield* setups.retry(worker, "C")).toBe(RETRY_ACCEPTED);
          yield* t3.turnOf(worker, 1);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each([
  "its delegation is asked for again",
  "the user stops and retries it before it starts",
  "the setup before it is still ending",
] as const)("a retried setup runs once when %s", (meanwhile) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const lead = yield* startCoordinator(t3, install.checkout);
        const setups = yield* useRetries(t3, lead.turn.threadId);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const delegate = t3.agents.delegateTask(scopeOf(lead), {
          clientRequestId: "one",
          task: "Fix time zones",
          mode: "async",
        });
        const isEnding = meanwhile === "the setup before it is still ending";
        const ending = isEnding ? yield* setups.holdAfter("prepared-run.fail") : undefined;
        setups.worktrees.push(setups.fails("no space left"));
        const { childThreadId } = yield* delegate;
        const worker = yield* setups.nameOnTask("Fix time zones", childThreadId!);
        yield* setups.firstRunIs(worker, "failed");
        const first = yield* setups.hold;
        const second = yield* setups.hold;
        setups.worktrees.push(first.step, second.step);
        // Every setup of a worker holds its workspace, also one that hasn't reached Git yet.
        const holds = vi.spyOn(tracker, "holdWorkspace");
        if (ending !== undefined) {
          yield* ending.reached;
          const said = yield* setups.retry(worker);
          const early = holds.mock.calls.length;
          yield* ending.release;
          expect([said, early]).toEqual([RETRY_ACCEPTED, 0]);
          yield* first.reached;
        } else if (meanwhile === "its delegation is asked for again") {
          expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
          yield* first.reached;
          expect((yield* delegate).childThreadId).toBe(worker);
        } else {
          const saved = yield* setups.holdAfter("prepared-run.retry");
          const retrying = yield* Effect.forkScoped(setups.retry(worker));
          yield* saved.reached;
          yield* t3.stop(worker);
          yield* setups.firstRunIs(worker, "interrupted");
          yield* setups.press(worker);
          yield* first.reached;
          yield* saved.release;
          yield* Fiber.join(retrying);
        }
        expect(holds).toHaveBeenCalledTimes(1);
        yield* first.release;
        yield* second.release;
        yield* t3.turnOf(worker, 1);
        yield* tracker.awaitWorkspaceRelease(worker);
        yield* t3.effects.drain();
        expect(setups.begun).toEqual({ worktrees: 2, scripts: 1 });
        expect(t3.turnCounts(worker)).toEqual([1]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

const LATER =
  "-c user.name=Test -c user.email=test@example.com commit --allow-empty -m Later".split(" ");

it.effect.each([
  { by: "the coordinator", from: "first" },
  { by: "the coordinator while its failed setup is still ending", from: "first" },
  { by: "the coordinator, and its task is delegated again meanwhile", from: "first" },
  { by: "the button", from: "newest" },
  { by: "the button after the coordinator's retry failed", from: "newest" },
  { by: "a scheduled task", from: "newest" },
  { by: "T3 Code for the first time", from: "newest" },
] as const)(
  "a delegated worker set up by $by starts from the $from commit of a branch that moved",
  ({ by, from }) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const lead = yield* startCoordinator(t3, install.checkout);
          const setups = yield* useRetries(t3, lead.turn.threadId);
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const { thread } = yield* t3.orchestrator.getThreadProjection(lead.turn.threadId);
          expect(thread.branch).toBe("main");
          const first = yield* t3.git(install.checkout, "rev-parse", "HEAD");
          const failing = yield* setups.hold;
          const isFirst = by === "T3 Code for the first time";
          setups.worktrees.push(
            Effect.andThen(failing.step, isFirst ? Effect.void : setups.fails("no space left")),
          );
          const delegate = t3.agents.delegateTask(scopeOf(lead), {
            clientRequestId: "one",
            task: "Fix time zones",
            mode: "async",
            isolation: "worktree",
          });
          const { childThreadId } = yield* delegate;
          const worker = yield* setups.nameOnTask("Fix time zones", childThreadId!);
          yield* failing.reached;
          yield* t3.git(install.checkout, ...LATER);
          const newest = yield* t3.git(install.checkout, "rev-parse", "HEAD");
          const isEnding = by === "the coordinator while its failed setup is still ending";
          const ending = isEnding ? yield* setups.holdAfter("prepared-run.fail") : undefined;
          yield* failing.release;
          if (!isFirst) yield* setups.firstRunIs(worker, "failed");
          const accepted = Effect.map(setups.retry(worker), (said) =>
            expect(said).toBe(RETRY_ACCEPTED),
          );
          yield* TestClock.adjust("1 second");
          switch (by) {
            case "the coordinator":
              yield* accepted;
              break;
            case "the coordinator while its failed setup is still ending":
              yield* ending!.reached;
              yield* accepted;
              yield* ending!.release;
              break;
            case "the coordinator, and its task is delegated again meanwhile": {
              const saved = yield* setups.holdAfter("prepared-run.retry");
              const retrying = yield* Effect.forkScoped(accepted);
              yield* saved.reached;
              yield* delegate;
              yield* saved.release;
              yield* Fiber.join(retrying);
              break;
            }
            case "the button after the coordinator's retry failed":
              setups.worktrees.push(setups.fails("the disk is read-only"));
              yield* accepted;
              yield* setups.firstRunIs(worker, "failed");
              yield* TestClock.adjust("1 second");
              yield* setups.press(worker);
              break;
            case "the button":
              yield* setups.press(worker);
              break;
            case "a scheduled task": {
              // What ScheduledTaskService asks for.
              const { runs } = yield* t3.orchestrator.getThreadProjection(worker);
              yield* setups.launch.retryPreparation({
                commandId: CommandId.make("scheduled-task-retry:one"),
                threadId: worker,
                runId: runs[0]!.id,
              });
            }
          }
          const { turn } = yield* t3.turnOf(worker, 1);
          expect(yield* t3.git(turn.runtimePolicy.cwd!, "rev-parse", "HEAD")).toBe(
            { first, newest }[from],
          );
          expect((yield* tracker.get(worker))?.baseRef).toBe("main");
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect.each(["the button", "the coordinator"] as const)(
  "after a restart cut its setup off, a delegated worker retried by %s starts from the right commit",
  (by) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        const { id, worker, own, first, newest } = yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const lead = yield* startCoordinator(t3, install.checkout);
          const { threadId: id } = lead.turn;
          const setups = yield* useRetries(t3, id);
          const held = yield* setups.hold;
          const other = yield* setups.hold;
          setups.worktrees.push(held.step, other.step);
          const { childThreadId } = yield* t3.agents.delegateTask(scopeOf(lead), {
            task: "Fix time zones",
            mode: "async",
          });
          const worker = yield* setups.nameOnTask("Fix time zones", childThreadId!);
          yield* held.reached;
          const own = yield* setups.start("Add --json");
          yield* other.reached;
          yield* t3.finish(lead);
          yield* t3.checkpointSaved(lead);
          const first = yield* t3.git(install.checkout, "rev-parse", "HEAD");
          yield* t3.git(install.checkout, ...LATER);
          const newest = yield* t3.git(install.checkout, "rev-parse", "HEAD");
          yield* TestClock.adjust("1 second");
          return { id, worker, own, first, newest };
        }).pipe(Effect.provide(install.server({ restarted: false })));
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const setups = yield* useRetries(t3, id);
          const headOf = ({ turn }: StartedTurn) =>
            t3.git(turn.runtimePolicy.cwd!, "rev-parse", "HEAD");
          // The worker that T3 Code started goes on by itself, with the commit it was given.
          expect(yield* headOf(yield* t3.turnOf(own, 1))).toBe(first);
          yield* t3.turnOf(id, 2);
          yield* TestClock.adjust("1 second");
          if (by === "the button") yield* setups.press(worker);
          else expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
          expect(yield* headOf(yield* t3.turnOf(worker, 1))).toBe(
            by === "the button" ? newest : first,
          );
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }),
    ),
);

it.effect("a setup is retried three times at most, and one request counts once", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      let begun = 0;
      /** Retries with this request and leaves the setup at work, as the server dies. */
      const retryAndCrash = Effect.fn("retryAndCrash")(function* (
        t3: Server,
        setups: FailedSetup["setups"],
        told: StartedTurn,
        worker: ThreadId,
        request: string,
        before: number,
      ) {
        const held = yield* setups.hold;
        setups.worktrees.push(held.step);
        expect(yield* setups.retry(worker, request)).toBe(RETRY_ACCEPTED);
        yield* held.reached;
        if (request === "B") {
          expect(yield* setups.retry(worker, "A")).toBe(
            "This request was already accepted, so nothing new was started. The worker's run is now preparing.",
          );
        }
        yield* t3.finish(told);
        yield* t3.checkpointSaved(told);
        begun += setups.begun.worktrees - before;
        // A restart names what it settles by the time, so no two of them may share one.
        yield* TestClock.adjust("1 second");
      });
      const { id, worker } = yield* Effect.gen(function* () {
        const { t3, id, setups, worker, told } = yield* useFailedSetup(install);
        yield* retryAndCrash(t3, setups, told, worker, "A", 1);
        return { id, worker };
      }).pipe(Effect.provide(install.server({ restarted: false })));
      for (const [request, ordinal] of [
        ["B", 3],
        ["C", 4],
      ] as const) {
        yield* Effect.gen(function* () {
          const t3 = yield* useServer(install.turns);
          const setups = yield* useRetries(t3, id);
          yield* retryAndCrash(t3, setups, yield* t3.turnOf(id, ordinal), worker, request, 0);
        }).pipe(Effect.provide(install.server({ restarted: true })));
      }
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        const setups = yield* useRetries(t3, id);
        yield* t3.turnOf(id, 5);
        expect(yield* setups.retry(worker, "D")).toBe(
          `Not retried. It was already retried 3 times, which is the limit. It last ended with: ${SETUP_CUT_OFF} ${USER_MAY_RETRY}`,
        );
        expect(yield* setups.notices(worker)).toHaveLength(3);
        expect([begun, setups.begun.worktrees]).toEqual([3, 0]);
        yield* setups.press(worker);
        yield* t3.turnOf(worker, 1);
      }).pipe(Effect.provide(install.server({ restarted: true })));
    }),
  ),
);

it.effect.each(["two calls", "a call and the button", "the same request twice"] as const)(
  "%s at once set the worker up once",
  (how) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const { t3, setups, worker } = yield* useFailedSetup(install);
          const held = yield* setups.hold;
          setups.worktrees.push(held.step);
          const press = setups
            .press(worker)
            .pipe(Effect.match({ onSuccess: () => "pressed", onFailure: () => "refused" }));
          const both = yield* Effect.all(
            [
              setups.retry(worker, "first"),
              how === "a call and the button"
                ? press
                : setups.retry(worker, how === "two calls" ? "second" : "first"),
            ],
            { concurrency: "unbounded" },
          );
          const repeated =
            "This request was already accepted, so nothing new was started. The worker's run is now preparing.";
          const fits = {
            "two calls": [[RETRY_ACCEPTED, BEING_SET_UP]],
            "a call and the button": [
              [RETRY_ACCEPTED, "refused"],
              [BEING_SET_UP, "pressed"],
            ],
            "the same request twice": [[RETRY_ACCEPTED, repeated]],
          }[how];
          expect(fits.map((said) => said.toSorted())).toContainEqual(both.toSorted());
          yield* held.release;
          yield* t3.turnOf(worker, 1);
          yield* t3.effects.drain();
          expect(setups.begun).toEqual({ worktrees: 2, scripts: 1 });
          expect(yield* setups.notices(worker)).toHaveLength(both.includes("pressed") ? 0 : 1);
          if (how !== "the same request twice") return;
          const other = yield* setups.startFailed("Add --json");
          expect(yield* setups.retry(other, "first")).toBe(
            "Not retried. This request id was refused before or belongs to another worker. Use a new clientRequestId.",
          );
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

const NOT_A_WORKER =
  "Not retried. That isn't a worker of this initiative that can be retried. Use the childThreadId from delegate_task.";
const NOT_TAKING_WORK = "Not retried. That worker is archived, settled or being moved.";
const NO_OPEN_TASK =
  "Not retried. No open task names this worker. If it should still do one, set that task's worker with initiative_task_update first.";
const refusedRetries = [
  ["the initiative is paused", "This initiative is paused. Resume it to continue."],
  ["it is being archived", "This initiative is archived. Unarchive it to continue."],
  ["the worker is another initiative's", NOT_A_WORKER],
  ["a worker asks for it", `Tool '${RETRY_SETUP}' not found`],
  [
    "a linked environment asks for it",
    "This work was started from Laptop through a linked environment, so it cannot change this environment's initiatives. A link paired with full access is not limited this way.",
  ],
  [
    "the worker has more access",
    `Thread "WORKER" runs in full-access/default, above this caller's approval-required/default limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
  ],
  [
    "its rework isn't approved",
    "Not retried. The user changed a decision behind this worker's pull request and hasn't approved this rework. Propose it with initiative_task_propose and `reworks`.",
  ],
  ["its provider is off", "Not retried. This worker's provider is turned off or was removed."],
  ["its task is closed", NO_OPEN_TASK],
  ["its task is another worker's now", NO_OPEN_TASK],
  ["the coordinator was stopped", "Not retried. Your turn was stopped."],
  ["the worker is archived", NOT_TAKING_WORK],
  ["the worker is settled", NOT_TAKING_WORK],
  [
    "the worker is at work",
    "Not retried. This worker has no failed setup to retry. Its latest run is running.",
  ],
  ["its tasks can't be read", "Not retried. T3 Code couldn't check this worker. Try again."],
] as const;
/** Returns whom to call for, or as, if not the coordinator for its worker. */
const arrangeRefusal = Effect.fn("arrangeRefusal")(function* (
  when: (typeof refusedRetries)[number][0],
  { install, t3, id, worker, setups }: FailedSetup,
) {
  const { tasks } = setups;
  const store = yield* InitiativeStore.InitiativeStore;
  const ofTask = { initiativeId: id, id: taskId("Fix time zones") };
  const commandId = CommandId.make("arrange");
  const changed: { worker?: ThreadId; caller?: StartedTurn } = {};
  const changeCaller = Effect.fn("changeCaller")(function* (
    change: Partial<Pick<OrchestrationV2AppThread, "linkOrigin" | "runtimeMode">>,
  ) {
    const { thread } = yield* t3.orchestrator.getThreadProjection(id);
    yield* t3.eventSink.write({
      events: [
        {
          id: EventId.make("arrange"),
          type: "thread.metadata-updated",
          threadId: id,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, ...change },
        },
      ],
    });
  });
  switch (when) {
    case "the initiative is paused":
      yield* store.setPaused(id, true);
      break;
    case "it is being archived":
      yield* store.setArchiving(id, true);
      break;
    case "the worker is another initiative's": {
      const { threadId } = (yield* t3.createIdle("Website")).turn;
      setups.worktrees.push(setups.fails("no space left"));
      const { workerThreadId } = yield* t3.startWorker(threadId, "Redo the header");
      yield* setups.firstRunIs(workerThreadId, "failed");
      // Its access is above the caller's too, which would say what that thread runs in.
      yield* changeCaller({ runtimeMode: "approval-required" });
      changed.worker = workerThreadId;
      break;
    }
    case "a worker asks for it":
      changed.caller = yield* t3.turnOf(yield* setups.start("Add --json"), 1);
      break;
    case "a linked environment asks for it":
      yield* changeCaller({ linkOrigin: { sessionId: "link", label: "Laptop" } });
      break;
    case "the worker has more access":
      yield* changeCaller({ runtimeMode: "approval-required" });
      break;
    case "its rework isn't approved": {
      const run = yield* useRun(t3, install.checkout, yield* makeHost(), id);
      yield* run.connect;
      yield* run.commitOnHost("dates", "main");
      yield* run.open;
      yield* run.start;
      yield* run.openPullRequest(1, worker, "dates");
      yield* run.end;
      const sql = yield* SqlClient.SqlClient;
      const owner = { runId: run.runId, initiativeId: id, at: "1970-01-01T00:00:00.000Z" };
      const decision = {
        ...decisionRow(owner, "dates"),
        answer: "change",
        rework_state: "waiting",
      };
      yield* sql`INSERT INTO initiative_run_decisions ${sql.insert(decision)}`;
      break;
    }
    case "its provider is off":
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        providerInstances: { [claude]: { driver: claude, enabled: false } },
      });
      break;
    case "its task is closed":
      yield* tasks.update({ ...ofTask, resolution: "done" });
      break;
    case "its task is another worker's now": {
      const { workerThreadId } = yield* t3.startWorker(id, "Try something else");
      yield* t3.turnOf(workerThreadId, 1);
      yield* tasks.update({ ...ofTask, worker: workerThreadId });
      break;
    }
    case "the coordinator was stopped":
      yield* install.holdStopOf(id);
      yield* t3.stop(id);
      break;
    case "the worker is archived":
      yield* t3.orchestrator.dispatch({ type: "thread.archive", commandId, threadId: worker });
      break;
    case "the worker is settled":
      yield* t3.orchestrator.dispatch({ type: "thread.settle", commandId, threadId: worker });
      break;
    case "the worker is at work": {
      const working = yield* setups.start("Add --json");
      yield* t3.turnOf(working, 1);
      yield* setups.firstRunIs(working, "running");
      changed.worker = working;
      break;
    }
    case "its tasks can't be read":
      vi.spyOn(tasks, "facts").mockReturnValue(
        Effect.fail(new InitiativeTaskError({ reason: "failed", message: "Disk error." })),
      );
  }
  return changed;
});
it.effect.each(refusedRetries)("a retry is refused and changes nothing when %s", ([when, says]) =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const kit = yield* useFailedSetup(install);
        const { t3, setups, told } = kit;
        const agentOf = yield* serveMemoryTools;
        yield* t3.effects.drain();
        const { worker = kit.worker, caller = told } = yield* arrangeRefusal(when, kit);
        const before = yield* setups.state(worker);
        const agent = yield* agentOf(caller);
        const { result, error } = yield* agent.call(RETRY_SETUP, {
          worker,
          reason: "There is space again.",
        });
        // A tool that refuses says so as JSON, and a tool the caller doesn't have isn't found.
        const said = error ?? JSON.parse(result!.content![0]!.text!);
        expect(said.message).toBe(says.replace("WORKER", worker));
        expect(yield* setups.state(worker)).toEqual(before);
        expect(yield* setups.notices(worker)).toEqual([]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a provider switched off after the first check still refuses the retry", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const { setups, worker } = yield* useFailedSetup(install);
        const settings = yield* ServerSettings.ServerSettingsService;
        const before = yield* setups.state(worker);
        // Once the lock has the worker, all that is left to run is what it protects.
        const held = yield* setups.holdLock(worker);
        const retrying = yield* held.asks(setups.retry(worker));
        yield* settings.updateSettings({
          providerInstances: { [claude]: { driver: claude, enabled: false } },
        });
        yield* held.release;
        expect(yield* Fiber.join(retrying)).toBe(
          "Not retried. This worker's provider is turned off or was removed.",
        );
        expect(yield* setups.state(worker)).toEqual(before);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect.each(["a Stop on the coordinator", "nothing"] as const)(
  "a retry waits for the coordinator's other commands, here behind %s",
  (ahead) =>
    scenario(
      Effect.gen(function* () {
        const install = yield* makeInstall();
        yield* Effect.gen(function* () {
          const { t3, id, setups, worker } = yield* useFailedSetup(install);
          yield* t3.effects.drain();
          const saved = Effect.all([
            setups.state(worker),
            t3.eventSink.latestSequence({ threadId: id }),
          ]);
          const before = yield* saved;
          const held = yield* setups.holdLock(id);
          const isStopped = ahead !== "nothing";
          if (isStopped) yield* held.asks(t3.stop(id));
          const retrying = yield* held.asks(setups.retry(worker));
          expect(yield* saved).toEqual(before);
          yield* held.release;
          expect(yield* Fiber.join(retrying)).toBe(
            isStopped ? "Not retried. Your turn was stopped." : RETRY_ACCEPTED,
          );
          if (!isStopped) yield* t3.turnOf(worker, 1);
          yield* t3.effects.drain();
          expect(setups.begun).toEqual(
            isStopped ? { worktrees: 1, scripts: 0 } : { worktrees: 2, scripts: 1 },
          );
          expect(yield* setups.notices(worker)).toHaveLength(isStopped ? 0 : 1);
        }).pipe(Effect.provide(install.server({ restarted: false })));
      }),
    ),
);

it.effect("a removed queued message doesn't hide the failed setup", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall();
      yield* Effect.gen(function* () {
        const { t3, setups, worker } = yield* useFailedSetup(install);
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        yield* t3.send(worker, "And the website", "agent", "queue_after_active");
        yield* t3.cancelQueued(worker);
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* t3.finish(yield* t3.turnOf(worker, 1));
        const second = yield* t3.turnOf(worker, 2);
        expect(second.turn.message.text).toContain("Also the docs");
        yield* t3.finish(second);
        yield* t3.effects.drain();
        expect(t3.turnCounts(worker)).toEqual([2]);
        expect(yield* t3.runStatuses(worker)).toEqual(["completed", "completed", "cancelled"]);
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);

it.effect("a retried worker no longer keeps the interview from finishing", () =>
  scenario(
    Effect.gen(function* () {
      const install = yield* makeInstall({ planApproval: true });
      yield* Effect.gen(function* () {
        const t3 = yield* useServer(install.turns);
        yield* t3.addProject(install.checkout);
        const { threadId: id } = (yield* t3.createIdle("Todo cleanup")).turn;
        const { runs, runId, ...run } = yield* useRun(t3, install.checkout, yield* makeHost(), id);
        const queue = yield* startQueueWith(run.readPullRequest);
        const { interview, background } = yield* useRunServices(runs, queue.service);
        const setups = yield* useRetries(t3, id);
        yield* run.open;
        yield* run.start;
        const worker = yield* setups.startFailed("Fix time zones");
        yield* t3.send(worker, "Also the docs", "agent", "queue_after_active");
        yield* run.end;
        const page = Effect.map(interview.subscribe(id).pipe(Stream.runHead), (head) =>
          Option.getOrThrow(head)!,
        );
        expect((yield* page).finishBlocker).toBe(
          `"Fix time zones" isn't done yet. Wait for it, answer it, or stop it.`,
        );
        yield* t3.turnOf(id, 2);
        expect(yield* setups.retry(worker)).toBe(RETRY_ACCEPTED);
        yield* t3.finish(yield* t3.turnOf(worker, 1));
        yield* t3.finish(yield* t3.turnOf(worker, 2));
        yield* t3.effects.drain();
        // The check of the run's pull requests is done, which is all else it needs.
        const covered = reviewCovers(yield* runs.pullRequests(runId), yield* runs.decisions(runId));
        const values = { reviewState: "done" as const, reviewCovers: covered };
        yield* runs.move({ runId, from: ["ended"], to: "ended", values });
        const { finishBlocker, fingerprint } = yield* page;
        expect(finishBlocker).toBeNull();
        yield* interview.finish({ initiativeId: id, runId, fingerprint });
        yield* background.awaitIdle;
        expect((yield* runs.current(id))!.state).toBe("finished");
      }).pipe(Effect.provide(install.server({ restarted: false })));
    }),
  ),
);
