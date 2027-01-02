import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ThreadGroup,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";

// A linked environment's session drives this one's real orchestrator through
// its real T3 tools. What the link starts carries its origin, and the link
// changes only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const boxEnvironmentId = EnvironmentId.make("environment:box");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  // A restart needs the session its turn runs in, though these commands never reach a provider.
  openSession: ({ providerSessionId, runtimePolicy }) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: adapter.driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: runtimePolicy.cwd,
            model: "gpt-5.1-codex",
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
};

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-origin-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(boxEnvironmentId),
      getDescriptor: Effect.succeed(descriptorOf(boxEnvironmentId, "Box")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false, threadGroupsEnabled: true },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  /** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
  const layerLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.gen(function* () {
      const real = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          threads
            .dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId: input.threadId!,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
              ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
              ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
              ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
              Effect.map((projection) => ({
                threadId: input.threadId!,
                projection,
                resumed: false,
              })),
              Effect.orDie,
            ),
      });
    }),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:link-origin"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "t3code",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
    }),
  );
  return Layer.mergeAll(
    McpHttpServer.layerAttachmentToolkit,
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(AssetSigner.layer),
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerSeed),
    Layer.provide(layerLaunches),
    Layer.provideMerge(layerSupport),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = (
  sessionId: string,
  linked: boolean,
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: `T3 Code · ${sessionId}`, access, linked },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});
const laptop = clientScope("laptop", true, "auto");
const desk = clientScope("desk", true, "auto");
const trusted = clientScope("trusted", true, "full-access");
const claudeCode = clientScope("claude-code", false, "full-access");

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string; message: string })
    : undefined;
};
const failureCode = (result: McpSchema.CallToolResult) => failureOf(result)?.code;

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "t3_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.map((result) => {
      assert.equal(result.isError, false, JSON.stringify(result.content));
      return (result.structuredContent as { threadId: ThreadId }).threadId;
    }),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:users-own"),
    threadId,
    projectId,
    title: "The user's own",
    modelSelection: { instanceId, model: "gpt-5" },
    // Within an `auto` link's modes, so only the fence decides.
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

/** `threadId`'s agent asks which colour, and its turn waits for the answer. */
const askLiveQuestion = Effect.fn("test.askLiveQuestion")(function* (
  threadId: ThreadId,
  name: string,
  outlivesTurn = false,
  askedOf?: "coordinator",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessionId = ProviderSessionId.make(`session:${name}`);
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const { runs } = yield* projections.getThreadProjection(threadId);
  const nodeId = runs[0]?.rootNodeId ?? NodeId.make(`node:${name}`);
  const now = yield* DateTime.now;
  const event = { threadId, occurredAt: now };
  yield* projections.apply({
    ...event,
    id: EventId.make(`${name}:session`),
    type: "provider-session.attached",
    payload: {
      id: sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: "gpt-5",
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    ...event,
    id: EventId.make(`${name}:request`),
    type: "runtime-request.updated",
    payload: {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: outlivesTurn
        ? { type: "message" }
        : { type: "live", providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
      ...(askedOf === undefined ? {} : { askedOf }),
    },
  });
  yield* projections.apply({
    ...event,
    id: EventId.make(`${name}:item`),
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(`item:${name}`),
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions: [
        {
          id: "colour",
          header: "Colour",
          question: "Which colour?",
          options: [
            { label: "Red", description: "Red" },
            { label: "Green", description: "Green" },
          ],
          multiSelect: false,
        },
      ],
    },
  });
  return requestId;
});

it.layer(makeTestLayer())("work a link starts", (it) => {
  it.effect("finds only the caller's accepted launch without starting or replaying work", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.EventStoreV2;
      const clientRequestId = "lost-reply";
      const lookup = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { projectId, clientRequestId }).pipe(
          Effect.map((result) => {
            assert.isFalse(result.isError, JSON.stringify(result.content));
            return (result.structuredContent as OrchestratorMcpThreadListResult).threads.map(
              (thread) => thread.threadId,
            );
          }),
        );
      const before = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(laptop), []);
      assert.equal(yield* events.latestApplicationSequence, before);

      const id = yield* launch(laptop, "Lost reply", { clientRequestId });
      yield* launch(laptop, "Lost reply", { clientRequestId: "another" });
      const accepted = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(desk), []);
      assert.deepEqual(yield* lookup(laptop), [id]);
      assert.equal(yield* events.latestApplicationSequence, accepted);

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:lost-reply"),
        threadId: id,
      });
      assert.deepEqual(yield* lookup(laptop), []);

      const missing = (threadId: string) =>
        call(laptop, "t3_thread_read", { threadId }).pipe(
          Effect.map((result) => failureOf(result)?.message),
        );
      assert.equal(yield* missing(id), `Thread ${id} was not found.`);
      // Handoff sources of every version match this exact text to release a move that never landed.
      const imported = "thread:import:0123456789abcdef0123456789abcdef";
      assert.equal(yield* missing(imported), `Thread ${imported} is no longer available.`);
    }),
  );

  it.effect("is stamped, and so is the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* launch(laptop, "Started from the laptop");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        // A move the parent made or is making stays with the parent.
        parentThread: {
          ...thread,
          handoff: {
            state: "failed",
            handoffId: "handoff:parent",
            environmentId: EnvironmentId.make("environment-box"),
            label: "Box",
            lastError: "The project folder is not a Git checkout with a commit.",
          },
        },
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      assert.isUndefined(child.handoff);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // A link's delegated task names its parent there; only a link's launch may.
      const delegatedFrom = {
        environmentId: "environment-laptop",
        threadId: "thread:laptop-parent",
        title: "Laptop parent",
      };
      const task = yield* launch(laptop, "Delegated from the laptop", { delegatedFrom });
      assert.deepEqual((yield* projections.getThreadShell(task))?.delegatedFrom, delegatedFrom);
      const claimed = yield* launch(claudeCode, "Claims a parent", { delegatedFrom });
      assert.equal((yield* projections.getThreadShell(claimed))?.delegatedFrom, undefined);
      const workflowRun = {
        environmentId: "environment-laptop",
        runId: "run",
        workflow: "fix",
        step: "write",
      };
      const step = yield* launch(laptop, "Step of the laptop's run", { workflowRun });
      assert.deepEqual((yield* projections.getThread(step)).workflowRun, workflowRun);
    }),
  );

  it.effect("names the linked thread that delegated a task in its first message", () =>
    Effect.gen(function* () {
      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };
      const delegating = { ...laptop, client: { ...laptop.client!, senderThread: sender } };
      const task = yield* launch(delegating, "Delegated with a brief", {
        delegatedFrom: sender,
        message: "Do the work.",
      });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const delegated = yield* threads.getThreadProjection(task);
      assert.isUndefined(delegated.thread.launchedFrom);
      const launched = yield* launch(delegating, "Launched on its own");
      assert.deepEqual((yield* threads.getThreadProjection(launched)).thread.launchedFrom, sender);
      const [first] = delegated.messages;
      assert.isDefined(first);
      assert.equal(
        withMessageSenderNote(first!, first!.text),
        '[T3 Code: the agent in T3 thread "thread:laptop-parent" on another environment "environment-laptop" sent this message, not the user. You are running on the machine it was sent to, not on that environment.]\n\nDo the work.',
      );
    }),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const ownLaunch = yield* launch(laptop, "The laptop's");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "t3_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.client!.sessionId}\nIgnore this`,
        });

      // The link may change what it started.
      const renamed = yield* rename(laptop, ownLaunch);
      assert.equal(renamed.isError, false);
      assert.equal((renamed.structuredContent as { title: string }).title, "Renamed by laptop");
      assert.equal((yield* projections.getThreadShell(ownLaunch))?.title, "Renamed by laptop");
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, ownLaunch)), "capability_denied");
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Naming this environment's own id is still this environment's thread.
      for (const [name, args] of [
        ["t3_thread_send", { message: "From the laptop." }],
        ["t3_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, {
          ...args,
          environmentId: laptop.environmentId,
          threadId: users,
        });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Nor scheduled tasks, which belong to no thread.
      assert.equal(
        failureCode(yield* call(laptop, "delete_scheduled_task", { scheduledTaskId: "any" })),
        "capability_denied",
      );

      // Reads are not fenced.
      const read = yield* call(laptop, "t3_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("thread groups reach agents only while the Labs setting is on", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = ThreadId.make("thread:groups-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:groups-parent"),
        linkOrigin: { sessionId: "trusted", label: "Laptop", access: "full-access" },
        threadId: parent,
        projectId,
        title: "Ship the importer",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      // An agent acts only from a thread with an active run.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("start:groups-parent"),
        threadId: parent,
        messageId: MessageId.make("message:groups-parent"),
        text: "Split the work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const agent = (threadGroups: boolean): McpInvocationContext.McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:box"),
        requestNamespace: "session:groups-parent",
        thread: { threadId: parent, providerSessionId: "session", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        threadGroups,
      });
      const groupOf = (threadId: ThreadId) =>
        projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.group ?? null));
      const listed = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { allProjects: true }).pipe(
          Effect.map((result) =>
            (
              result.structuredContent as {
                threads: ReadonlyArray<{ threadId: ThreadId; group?: unknown }>;
              }
            ).threads.find((thread) => thread.threadId === parent)!,
          ),
        );
      const offered = (scope: McpInvocationContext.McpInvocationScope) =>
        McpServer.McpServer.pipe(
          Effect.map((server) =>
            server.tools
              .filter(
                ({ annotations }) =>
                  Context.getOrUndefined(
                    annotations,
                    McpSchema.EnabledWhen,
                  )?.(mcpClient.initializePayload) !== false,
              )
              .map(({ tool }) => tool),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      // Off: no offered tool names groups, and a direct call finds no tool.
      const whileOff = yield* offered(agent(false));
      assert.isTrue(whileOff.some((tool) => tool.name === "t3_thread_organize"));
      assert.deepEqual(
        whileOff
          .filter((tool) =>
            /group/i.test(JSON.stringify([tool.name, tool.description, tool.inputSchema])),
          )
          .map((tool) => tool.name),
        [],
      );
      const direct = yield* call(agent(false), "t3_thread_group", {
        action: "group",
        group: { id: "sneaky", name: "Sneaky" },
      }).pipe(Effect.flip);
      assert.include(String(direct), "not found");
      let commands = 0;
      const setGroup = (
        threadId: ThreadId,
        group: { readonly id: string; readonly name: string } | null,
      ) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(`groups-test:${commands++}`),
          threadId,
          group,
        });

      // On: a launch puts the parent and the new thread in one group named after the parent.
      assert.isTrue((yield* offered(agent(true))).some((tool) => tool.name === "t3_thread_group"));
      // An agent in a thread a link started passes the link on, but cannot claim a parent or run.
      const retry = {
        clientRequestId: "first-worker",
        delegatedFrom: {
          environmentId: "environment:laptop",
          threadId: parent,
          title: "Ship the importer",
        },
        workflowRun: {
          environmentId: "environment:laptop",
          runId: "run",
          workflow: "fix",
          step: "write",
        },
      };
      const first = yield* launch(agent(true), "First worker", retry);
      const worker = yield* projections.getThread(first);
      assert.equal(worker.linkOrigin?.sessionId, "trusted");
      assert.isUndefined(worker.delegatedFrom);
      assert.isUndefined(worker.workflowRun);
      const group = yield* groupOf(parent);
      assert.equal(group?.name, "Ship the importer");
      // One command groups both, so no client sees the parent grouped alone or the worker ungrouped.
      const events = yield* EventStore.EventStoreV2;
      const [created] = yield* Stream.runCollect(
        events.read({ threadId: first, eventType: "thread.created" }),
      );
      const [joined] = yield* Stream.runCollect(
        events.read({ threadId: parent, eventType: "thread.tags-updated" }),
      );
      assert.deepEqual(
        created?.event.type === "thread.created" && created.event.payload.group,
        group,
      );
      assert.isDefined(joined);
      assert.equal(joined?.commandId, created?.commandId);
      assert.deepEqual(yield* groupOf(first), group);
      assert.deepEqual(yield* groupOf(yield* launch(agent(true), "Second worker")), group);
      assert.deepEqual((yield* listed(agent(true))).group, group);

      // A retry never regroups a thread the user took out.
      yield* setGroup(first, null);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      const moved = { id: "moved", name: "Moved" };
      yield* setGroup(parent, moved);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      // An agent sets the icon, and a rename that leaves it out keeps it.
      const icon = { kind: "lucide", name: "rocket", color: "violet" } as const;
      yield* call(agent(true), "t3_thread_group", { action: "group", group: { ...moved, icon } });
      yield* call(agent(true), "t3_thread_group", {
        action: "group",
        group: { id: moved.id, name: "Shipped" },
      });
      assert.deepEqual(yield* groupOf(parent), { id: moved.id, name: "Shipped", icon });

      // An ungrouped parent joins a new group with its next launch. Earlier ones stay put.
      yield* setGroup(parent, null);
      yield* setGroup(first, group);
      const later = yield* launch(agent(true), "Later worker");
      const fresh = yield* groupOf(parent);
      assert.isNotNull(fresh);
      assert.notEqual(fresh?.id, group?.id);
      assert.deepEqual(yield* groupOf(later), fresh);
      assert.deepEqual(yield* groupOf(first), group);

      // Launches that race from an ungrouped parent share one new group.
      yield* setGroup(parent, null);
      const raced = yield* Effect.all(
        [launch(agent(true), "Racing worker A"), launch(agent(true), "Racing worker B")],
        { concurrency: "unbounded" },
      );
      const shared = yield* groupOf(parent);
      assert.isNotNull(shared);
      assert.notEqual(shared?.id, fresh?.id);
      assert.deepEqual(yield* Effect.forEach(raced, groupOf), [shared, shared]);
      assert.deepEqual(yield* groupOf(later), fresh);

      // A linked launch runs its group step once per launched thread, so its retry changes nothing.
      const threads = yield* ThreadManagement.ThreadManagementService;
      let joins = 0;
      const linked = (join: Effect.Effect<void, string>) =>
        SpawnGroup.groupSpawnedThread(
          agent(true),
          threads,
          parent,
          () => Effect.suspend(() => (joins++, join)),
          "environment:laptop:thread:remote",
        );
      yield* linked(Effect.void);
      yield* linked(Effect.void);
      assert.equal(joins, 1);
      // A subagent made while subagents still inherited groups keeps its parent's; its launch joins none.
      const asOldSubagent: typeof threads = {
        ...threads,
        getThreadShell: (threadId) =>
          threads.getThreadShell(threadId).pipe(
            Effect.map(
              (shell) =>
                shell && {
                  ...shell,
                  lineage: { ...shell.lineage, relationshipToParent: "subagent" as const },
                },
            ),
          ),
      };
      assert.isNotNull(yield* groupOf(parent));
      yield* SpawnGroup.groupSpawnedThread(agent(true), asOldSubagent, parent, () =>
        Effect.sync(() => void joins++),
      );
      assert.equal(joins, 1);
      // A machine that cannot group the new thread leaves an ungrouped parent ungrouped.
      yield* setGroup(parent, null);
      yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Effect.fail("unsupported"),
        "environment:laptop:thread:old-peer",
      );
      assert.equal(yield* groupOf(parent), null);
      // A launch that joins the new group while the refusal is on its way keeps the parent in it,
      // also when the user has taken the new thread out since.
      const asked = yield* Deferred.make<void>();
      const refusal = yield* Deferred.make<void, string>();
      const refused = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(refusal))),
        "environment:laptop:thread:slow-peer",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      const beside = yield* launch(agent(true), "Worker beside a refusal");
      const joinedBeside = yield* groupOf(parent);
      assert.isNotNull(joinedBeside);
      assert.deepEqual(yield* groupOf(beside), joinedBeside);
      yield* setGroup(beside, null);
      yield* Deferred.fail(refusal, "unsupported");
      yield* Fiber.join(refused);
      assert.deepEqual(yield* groupOf(parent), joinedBeside);
      // So does a linked launch whose claim is still on its way when the refusal lands.
      yield* setGroup(parent, null);
      const askedAgain = yield* Deferred.make<void>();
      const refusalAgain = yield* Deferred.make<void, string>();
      const claimed = yield* Deferred.make<void>();
      const replied = yield* Deferred.make<void>();
      const slowToReply: typeof threads = {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.commandId.endsWith("late-claim")
                  ? Deferred.succeed(claimed, undefined).pipe(
                      Effect.andThen(Deferred.await(replied)),
                    )
                  : Effect.void,
              ),
            ),
      };
      const refusedAgain = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () =>
          Deferred.succeed(askedAgain, undefined).pipe(
            Effect.andThen(Deferred.await(refusalAgain)),
          ),
        "environment:laptop:thread:slow-peer-again",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(askedAgain);
      let joinedGroup: ThreadGroup | undefined;
      const lateClaim = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        slowToReply,
        parent,
        (group) => Effect.sync(() => void (joinedGroup = group)),
        "environment:laptop:thread:late-claim",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      yield* Deferred.fail(refusalAgain, "unsupported");
      yield* Fiber.join(refusedAgain);
      yield* Deferred.succeed(replied, undefined);
      yield* Fiber.join(lateClaim);
      assert.isDefined(joinedGroup);
      assert.deepEqual(yield* groupOf(parent), joinedGroup);
      yield* setGroup(parent, shared);

      // Off again: the threads keep their group, and no result shows it.
      assert.isFalse("group" in (yield* listed(agent(false))));
      assert.deepEqual(yield* groupOf(parent), shared);
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(trusted, "Started from the desk");
      assert.deepEqual((yield* projections.getThreadShell(launched))?.linkOrigin, {
        sessionId: "trusted",
        label: "T3 Code · trusted",
        access: "full-access",
      });

      const fs = yield* FileSystem.FileSystem;
      const newProjectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-origin-proj-" });
      const renamed = yield* call(trusted, "t3_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["t3_project_update", { projectId, title: "The desk's now" }],
        ["t3_project_create", { title: "t3code-desk", workspaceRoot: newProjectRoot }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );

  it.effect("records an agent's answer to a live question as the agent's, not the user's", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:live-question-agent-answer");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:live-question-agent-answer"),
        threadId,
        projectId,
        title: "Live question",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const requestId = yield* askLiveQuestion(threadId, "live-question-agent-answer");

      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-asker"),
        title: "Laptop asker",
      };
      const answering = { ...trusted, client: { ...trusted.client!, senderThread: sender } };
      const answered = yield* call(answering, "t3_pending_request", {
        action: "respond",
        threadId,
        requestId,
        answers: { colour: "Green" },
      });
      assert.equal(answered.isError, false, JSON.stringify(answered.content));

      const { messages, turnItems } = yield* projections.getThreadProjection(threadId);
      const question = turnItems.find((item) => item.type === "user_input_request");
      assert.deepEqual(question?.answeredBy, sender);
      const reply = messages.find((message) => message.role === "user");
      assert.equal(reply?.text, "Which colour?\nGreen");
      assert.equal(reply?.createdBy, "agent");
      assert.equal(reply?.creationSource, "mcp");
    }),
  );

  it.effect("a side chat answers no question of the threads above it, and other callers do", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const ids = new Map<string, ThreadId>();
      const id = (name: string) => ids.get(name)!;
      // As when the provider takes the turn, which these tests have none for.
      const takeTurn = Effect.fn("test.takeTurn")(function* (
        threadId: ThreadId,
        runtimeMode: OrchestrationV2AppThread["runtimeMode"],
      ) {
        const { attempts, runs, thread } = yield* projections.getThreadProjection(threadId);
        const run = runs[0]!;
        const attempt = attempts.find(({ id }) => id === run.activeAttemptId)!;
        const occurredAt = thread.createdAt;
        const event = (name: string) => ({
          threadId,
          occurredAt,
          id: EventId.make(`${attempt.id}:${name}`),
        });
        yield* projections.apply({
          ...event("started"),
          type: "run-attempt.updated",
          payload: {
            ...attempt,
            status: "running",
            startedAt: occurredAt,
            startedModes: { runtimeMode, interactionMode: "default" },
          },
        });
        yield* projections.apply({
          ...event("running"),
          type: "run.updated",
          payload: { ...run, status: "running", startedAt: occurredAt },
        });
        yield* projections.apply({
          ...event("turn"),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`turn:${attempt.id}`),
            providerThreadId: attempt.providerThreadId,
            nodeId: attempt.rootNodeId,
            runAttemptId: attempt.id,
            nativeTurnRef: null,
            ordinal: attempt.attemptOrdinal,
            status: "running",
            startedAt: occurredAt,
            completedAt: null,
          },
        });
      });
      const startTurn = (threadId: ThreadId, name = "first") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`start:${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`message:${threadId}:${name}`),
          text: "Go.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      const addThread = Effect.fn("test.addThread")(function* (
        name: string,
        runtimeMode: OrchestrationV2AppThread["runtimeMode"],
        parent?: readonly [string, "subagent" | "fork" | "side chat"],
      ) {
        const threadId = yield* launch(claudeCode, name, { runtimeMode });
        ids.set(name, threadId);
        const { thread } = yield* projections.getThreadProjection(threadId);
        const occurredAt = thread.createdAt;
        if (parent !== undefined) {
          const [parentName, relation] = parent;
          yield* projections.apply({
            threadId,
            occurredAt,
            id: EventId.make(`${threadId}:lineage`),
            type: "thread.created",
            payload: {
              ...thread,
              creationSource: relation === "subagent" ? "mcp" : "web",
              lineage: {
                rootThreadId: id("coordinator"),
                parentThreadId: id(parentName),
                relationshipToParent: relation === "side chat" ? "fork" : relation,
                ...(relation === "side chat" ? { sideChat: true } : {}),
              },
            },
          });
        }
        yield* startTurn(threadId);
        yield* takeTurn(threadId, runtimeMode);
      });
      const supervised = "approval-required";
      yield* addThread("coordinator", supervised);
      yield* addThread("worker", supervised, ["coordinator", "subagent"]);
      yield* addThread("worker's side chat", supervised, ["worker", "side chat"]);
      yield* addThread("side chat's worker", supervised, ["worker's side chat", "subagent"]);
      yield* addThread("fork of the side chat", supervised, ["worker's side chat", "fork"]);
      yield* addThread("fork of the worker", supervised, ["worker", "fork"]);
      yield* addThread("full access chat", "full-access");
      yield* addThread("its supervised side chat", supervised, ["full access chat", "side chat"]);
      yield* addThread("its full side chat", "full-access", ["full access chat", "side chat"]);

      const own =
        "A side chat can't answer a question of the thread it belongs to. The user answers it in that thread. The question is still open.";
      const answered = { code: undefined, status: "resolved" } as const;
      const refused = { code: "capability_denied", status: "pending" } as const;
      const aboveItsMode = { code: "runtime_mode_escalation_denied", status: "pending" } as const;
      const rows: ReadonlyArray<
        readonly [
          caller: string,
          target: string,
          expected: typeof answered | typeof refused | typeof aboveItsMode,
          message?: string,
        ]
      > = [
        ["worker's side chat", "worker", refused, own],
        ["its supervised side chat", "full access chat", refused, own],
        ["its full side chat", "full access chat", refused, own],
        ["worker's side chat", "coordinator", refused],
        ["side chat's worker", "worker", refused],
        ["side chat's worker", "worker's side chat", answered],
        ["worker's side chat", "side chat's worker", answered],
        ["worker's side chat", "worker's side chat", answered],
        ["its full side chat", "worker", answered],
        ["worker's side chat", "full access chat", aboveItsMode],
        ["fork of the side chat", "worker", answered],
        ["fork of the worker", "worker", answered],
        ["worker", "coordinator", answered],
        ["coordinator", "worker", answered],
      ];
      const scopeOf = (caller: string): McpInvocationContext.McpInvocationScope => ({
        environmentId: boxEnvironmentId,
        requestNamespace: `session:${id(caller)}`,
        thread: {
          threadId: id(caller),
          providerSessionId: "session",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      });
      const use = Effect.fn("test.use")(function* (
        caller: string,
        target: string,
        requestId: RuntimeRequestId | undefined,
        tool: string,
        args: Record<string, unknown>,
      ) {
        const result = yield* call(scopeOf(caller), tool, args);
        const { runtimeRequests } = yield* projections.getThreadProjection(id(target));
        const text = result.content[0];
        return {
          code: failureCode(result),
          status: runtimeRequests.find((request) => request.id === requestId)?.status,
          message:
            result.isError === true && text?.type === "text"
              ? (JSON.parse(text.text) as { message: string }).message
              : undefined,
        };
      });
      const respond = (
        caller: string,
        target: string,
        requestId: RuntimeRequestId,
        args: { readonly threadId?: ThreadId } = { threadId: id(target) },
      ) =>
        use(caller, target, requestId, "t3_pending_request", {
          action: "respond",
          requestId,
          answers: { colour: "Green" },
          ...args,
        });
      const outcomes = yield* Effect.forEach(rows, ([caller, target, , message], index) =>
        Effect.gen(function* () {
          const requestId = yield* askLiveQuestion(id(target), `above-${index}`);
          const { code, status, message: said } = yield* respond(caller, target, requestId);
          return [caller, target, { code, status }, message === undefined ? undefined : said];
        }),
      );
      assert.deepEqual(
        outcomes,
        rows.map(([caller, target, expected, message]) => [caller, target, expected, message]),
      );

      const held = yield* askLiveQuestion(id("worker"), "held", false, "coordinator");
      const passOn = use("coordinator", "worker", held, "t3_pending_request", {
        action: "ask_user",
        requestId: held,
        threadId: id("worker"),
      });
      assert.deepInclude(yield* passOn, { code: undefined, status: "pending" });
      const { runtimeRequests } = yield* projections.getThreadProjection(id("worker"));
      assert.equal(runtimeRequests.find((request) => request.id === held)?.askedOf, "user");
      assert.deepInclude(yield* passOn, { code: "invalid_request", status: "pending" });
      assert.deepInclude(yield* respond("coordinator", "worker", held), answered);

      // Without a thread the call is about the caller's own question.
      const self = "worker's side chat";
      const ownRequest = yield* askLiveQuestion(id(self), "above-own");
      assert.deepInclude(yield* respond(self, self, ownRequest, {}), answered);

      // A restart ends the question and goes on with the side chat's text as if the user had answered.
      // Where the provider takes no messages during a turn, so does a steer.
      yield* addThread("quiet chat", supervised);
      yield* addThread("its side chat", supervised, ["quiet chat", "side chat"]);
      const { thread, providerThreads } = yield* projections.getThreadProjection(id("worker"));
      yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).open({
        threadId: thread.id,
        providerSessionId: providerThreads[0]!.providerSessionId!,
        modelSelection: thread.modelSelection,
        runtimePolicy: { runtimeMode: supervised, interactionMode: "default", cwd: process.cwd() },
      });
      const endTurn = Effect.fn("test.endTurn")(function* (threadId: ThreadId) {
        const { runs, providerTurns } = yield* projections.getThreadProjection(threadId);
        const [run, turn] = [runs[0]!, providerTurns[0]!];
        const ended = { status: "completed", completedAt: run.requestedAt } as const;
        const event = { threadId, occurredAt: run.requestedAt };
        yield* projections.apply({
          ...event,
          id: EventId.make(`${turn.id}:ended`),
          type: "provider-turn.updated",
          payload: { ...turn, ...ended },
        });
        yield* projections.apply({
          ...event,
          id: EventId.make(`${run.id}:ended`),
          type: "run.updated",
          payload: { ...run, ...ended },
        });
      });
      yield* addThread("idle chat", supervised);
      yield* addThread("its idle side chat", supervised, ["idle chat", "side chat"]);
      yield* endTurn(id("idle chat"));
      yield* addThread("answered chat", supervised);
      yield* endTurn(id("answered chat"));
      const firstRun = Effect.fn("test.firstRun")(function* (name: string) {
        const { runs } = yield* projections.getThreadProjection(id(name));
        return { type: "run", runId: runs[0]!.id } as const;
      });
      // Merging back needs a real fork, with a finished run to merge and a live one to call from.
      for (const [name, source, sideChat] of [
        ["mergeable side chat", "idle chat", true],
        ["mergeable fork", "idle chat", false],
        ["answered side chat", "answered chat", true],
      ] as const) {
        const threadId = ThreadId.make(`thread:${name}`);
        ids.set(name, threadId);
        yield* orchestrator.dispatch({
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`fork:${threadId}`),
          sourceThreadId: id(source),
          targetThreadId: threadId,
          sourcePoint: yield* firstRun(source),
          ...(sideChat ? { sideChat } : {}),
        });
        yield* startTurn(threadId);
        yield* takeTurn(threadId, supervised);
        yield* endTurn(threadId);
        yield* startTurn(threadId, "again");
      }
      const kept = { ...refused, started: false } as const;
      const sent = { code: undefined, status: "pending", started: false } as const;
      // The provider ends the question when its turn stops, so here it still reads as pending.
      const restarted = { ...sent, started: true } as const;
      const unasked = { ...restarted, status: undefined } as const;
      const steered = { ...sent, status: undefined } as const;
      const modes = {
        queue: { mode: "queue" },
        "restart in a fresh context": { mode: "restart", freshContext: true },
        "no mode": {},
        auto: { mode: "auto" },
        steer: { mode: "steer" },
        restart: { mode: "restart" },
        "queue for data": { mode: "queue", outputSchema: { type: "object" } },
      } as const;
      const above = [
        ["worker's side chat", "worker"],
        ["its full side chat", "full access chat"],
        ["worker's side chat", "coordinator"],
        ["side chat's worker", "worker"],
      ] as const;
      const sends: ReadonlyArray<
        readonly [
          caller: string,
          target: string,
          mode:
            | keyof typeof modes
            | "attachments"
            | "promote_to_steer"
            | "edit"
            | "cancel"
            | "merge_back",
          expected: typeof kept | typeof sent | typeof restarted | typeof unasked | typeof steered,
        ]
      > = [
        ...(
          [
            ...(Object.keys(modes) as ReadonlyArray<keyof typeof modes>),
            "attachments",
            "promote_to_steer",
            "edit",
          ] as const
        ).flatMap((mode) => above.map(([caller, target]) => [caller, target, mode, kept] as const)),
        ["its idle side chat", "idle chat", "queue", kept],
        ["mergeable side chat", "idle chat", "merge_back", kept],
        ["mergeable fork", "idle chat", "merge_back", sent],
        ["answered side chat", "answered chat", "merge_back", steered],
        ["worker's side chat", "worker", "cancel", sent],
        ["its side chat", "quiet chat", "queue", steered],
        ["its side chat", "quiet chat", "restart in a fresh context", steered],
        ["its side chat", "quiet chat", "edit", steered],
        ["its side chat", "quiet chat", "auto", steered],
        ["its side chat", "quiet chat", "attachments", steered],
        ["its side chat", "quiet chat", "steer", steered],
        ["its side chat", "quiet chat", "promote_to_steer", steered],
        ["its side chat", "quiet chat", "restart", unasked],
        ["fork of the worker", "worker", "queue", sent],
        ["fork of the worker", "worker", "restart in a fresh context", sent],
        ["fork of the worker", "worker", "edit", sent],
        ["fork of the worker", "worker", "auto", sent],
        ["fork of the worker", "worker", "attachments", sent],
        ["fork of the worker", "worker", "steer", sent],
        ["fork of the worker", "worker", "promote_to_steer", sent],
        ["fork of the worker", "worker", "restart", restarted],
        ["worker", "coordinator", "restart", restarted],
      ];
      const unsaid: Array<readonly [mode: string, phrase: string]> = [];
      const sendOutcomes = yield* Effect.forEach(sends, ([caller, target, mode, expected], index) =>
        Effect.gen(function* () {
          const threadId = id(target);
          const requestId =
            expected.status === undefined
              ? undefined
              : yield* askLiveQuestion(threadId, `send-${index}`, target === "idle chat");
          const { runs, thread } = yield* projections.getThreadProjection(threadId);
          const message = "The user chose Green.";
          const send = (sendMode: keyof typeof modes) =>
            use(caller, target, requestId, "t3_thread_send", {
              threadId,
              message,
              ...modes[sendMode],
            });
          const sendAttachments = Effect.gen(function* () {
            const upload = { name: "green.png", mimeType: "image/png", sizeBytes: 4 };
            const prepared = yield* call(scopeOf(caller), "t3_attachment_prepare_upload", {
              upload,
            });
            const { attachmentId } = prepared.structuredContent as { attachmentId: string };
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const file = `${attachmentsDir}/${attachmentId}.png`;
            yield* (yield* FileSystem.FileSystem).writeFile(file, new Uint8Array(4));
            return yield* use(caller, target, requestId, "t3_thread_send_attachments", {
              threadId,
              message,
              attachments: [{ ...upload, type: "image", id: attachmentId }],
            });
          });
          const queueAction = (action: "promote_to_steer" | "edit" | "cancel") =>
            Effect.gen(function* () {
              const queueing = yield* call(claudeCode, "t3_thread_send", {
                threadId,
                message: "Then the docs.",
                mode: "queue",
              });
              assert.isUndefined(failureCode(queueing));
              const queued = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
              assert.equal(queued.status, "queued");
              return yield* use(caller, target, requestId, "t3_queue", {
                action,
                threadId,
                queuedRunId: queued.id,
                ...(action === "promote_to_steer" ? { targetRunId: runs[0]!.id } : {}),
                ...(action === "edit" ? { text: message } : {}),
              });
            });
          const result = yield* mode === "promote_to_steer" || mode === "edit" || mode === "cancel"
            ? queueAction(mode)
            : mode === "attachments"
              ? sendAttachments
              : mode === "merge_back"
                ? use(caller, target, requestId, "t3_thread_transfer", {
                    action: mode,
                    sourcePoint: yield* firstRun(caller),
                    targetThreadId: threadId,
                  })
                : send(mode);
          const { code, status } = result;
          if (code === "capability_denied") {
            for (const phrase of [/user answers|answered/i, /still open/i])
              if (!phrase.test(result.message ?? "")) unsaid.push([mode, phrase.source]);
          }
          const after = yield* projections.getThreadProjection(threadId);
          const liveAttempts = (all: typeof runs) =>
            all
              .filter(({ status, completedAt }) => status !== "queued" && completedAt === null)
              .map(({ activeAttemptId }) => activeAttemptId);
          const started = liveAttempts(after.runs).join() !== liveAttempts(runs).join();
          if (started) yield* takeTurn(thread.id, thread.runtimeMode);
          return [caller, target, mode, { code, status, started }];
        }),
      );
      assert.deepEqual(
        sendOutcomes,
        sends.map((send) => [...send]),
      );
      assert.deepEqual(unsaid, []);
      for (const [target, source] of [
        ["idle chat", "mergeable fork"],
        ["answered chat", "answered side chat"],
      ] as const) {
        const { contextTransfers } = yield* projections.getThreadProjection(id(target));
        const merges = contextTransfers.filter(({ type }) => type === "merge_back");
        assert.deepEqual(
          merges.map(({ sourceThreadId }) => sourceThreadId),
          [id(source)],
        );
      }
    }),
  );
});
