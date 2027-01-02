import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as McpServer from "effect/ai/McpServer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeLinearWritePolicyFake } from "../../testkit/LinearWritePolicyFake.ts";
import { layerRunPullRequestPolicy } from "../../testkit/PullRequestServiceHarness.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentThemeService from "../environmentTheme.ts";
import * as HomeWidgets from "../homeWidgets.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { InitiativePlanApproval } from "../initiatives/InitiativePlanApproval.ts";
import * as InitiativePlanService from "../initiatives/InitiativePlanService.ts";
import * as InitiativeRunService from "../initiatives/InitiativeRunService.ts";
import * as InitiativeRunWatch from "../initiatives/InitiativeRunWatch.ts";
import * as RunMessages from "../initiatives/runMessages.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as InitiativeStore from "../initiatives/InitiativeStore.ts";
import * as InitiativeRuns from "../initiatives/InitiativeRuns.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import {
  claudeReadOnlyTools,
  codexReadOnlyTools,
  savesOnlyLabel,
  supervisedCodexReadOnlyTools,
} from "../mcp/ReadOnlyTools.ts";
import * as LaunchNotices from "../mcp/LaunchNotices.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import {
  CLAUDE_PROVIDER,
  ClaudeProviderCapabilities,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerProviderInstances = (...instances: ReadonlyArray<ProviderInstance>) =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(instances.find(({ instanceId }) => instanceId === id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest(),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  layerProviderInstances(),
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  WorktreeSetupTracker.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  NativeTelemetryClient.layerTest(),
  layerCloudManagedEndpointRuntime,
  Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AssetSigner.layer,
  AnalyticsService.layer,
  DocumentText.layer,
  EnvironmentThemeService.layer,
  HomeWidgets.layer,
  HostResources.layer,
  ProjectStore.layer,
  ProjectionStoreV2.layer,
  PendingSettleScripts.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestReviewGuides.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  IssueTrackerConnections.layer,
  TextGeneration.layer,
).pipe(Layer.provideMerge(layerSourceControl));

const layerProjectsAndGit = Layer.mergeAll(
  ProjectCloneTracker.layer,
  RuntimeLayer.layerProjectSetupScriptRunner,
).pipe(Layer.provideMerge(layerRepos));

const layerGitAndProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(layerProjectsAndGit),
);

const layerPullRequestsAndIssues = Layer.mergeAll(
  PullRequestService.layer,
  IssueService.layer.pipe(Layer.provide(makeLinearWritePolicyFake().layer)),
).pipe(
  Layer.provideMerge(layerRunPullRequestPolicy()),
  Layer.provideMerge(layerGitAndProjectService),
);

const layerGit = Layer.mergeAll(GitManager.layer, PullRequestReviewGuideService.layer).pipe(
  Layer.provideMerge(layerPullRequestsAndIssues),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(Layer.provideMerge(layerGit));

const layerVcsStatusAndTasks = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(Layer.provideMerge(layerGitWorkflow));

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcsStatusAndTasks));

const layerPeerCore = Layer.mergeAll(PeerLinks.layer, HandoffGit.layer).pipe(
  Layer.provideMerge(layerRuntime),
);

const layerPeerClients = PeerMcpClient.layer.pipe(Layer.provideMerge(layerPeerCore));

const layerPeerForwarding = PeerForwarding.layer.pipe(Layer.provideMerge(layerPeerClients));

const layerPeersAndHandoff = Layer.mergeAll(
  PeerLinkRequests.layer,
  RemoteDelegation.layer,
  LaunchNotices.layer,
  ThreadHandoff.layer,
  HandoffImport.layer,
  ThreadIssueService.layer,
).pipe(Layer.provideMerge(layerPeerForwarding));

const layerRunService = InitiativeRunService.layer.pipe(
  Layer.provide(Layer.merge(InitiativeRunWatch.layer, RunMessages.layer)),
  Layer.provide(Scheduler.layer),
);

const makeToolLayer = (includeOptionalTools: boolean) =>
  (includeOptionalTools
    ? Layer.merge(McpHttpServer.layerTools, McpHttpServer.layerToolSearch).pipe(
        Layer.provide(FeatureFlags.layerTest({ homeWidgets: true })),
      )
    : McpHttpServer.layerTools
  ).pipe(
    Layer.provide(layerRunService),
    Layer.provide(
      StorageCleanup.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RuntimeLayer.layerEventSink,
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
          ),
        ),
      ),
    ),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(PullRequestSyncReactor.layer),
    Layer.provide(layerPeersAndHandoff),
  );

const layerAdvertisedTools = makeToolLayer(false);

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const scriptedClaude: ProviderInstance = {
  instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
  driverKind: CLAUDE_PROVIDER,
  continuationIdentity: { driverKind: CLAUDE_PROVIDER, continuationKey: "claude:test" },
  displayName: undefined,
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
    driver: CLAUDE_PROVIDER,
    model: "claude-test",
    cwd: process.cwd(),
    capabilities: ClaudeProviderCapabilities,
    turns: [],
  }),
  textGeneration: {} as ProviderInstance["textGeneration"],
};

it.layer(makeToolLayer(true))("MCP approval lists", (it) => {
  it.effect(
    "Claude and Codex exemptions name registered read-only tools, and the one that saves a label",
    () =>
      Effect.gen(function* () {
        const { tools } = yield* McpServer.McpServer;
        const registered = new Map(tools.map(({ tool, annotations }) => [tool.name, annotations]));
        for (const tool of [...claudeReadOnlyTools, ...codexReadOnlyTools]) {
          const annotations = registered.get(tool.name);
          expect(annotations && Context.get(annotations, Tool.Readonly), tool.name).toBe(
            !savesOnlyLabel(tool),
          );
        }
        expect(Context.get(registered.get("device_list")!, Tool.Readonly)).toBe(true);
        expect(supervisedCodexReadOnlyTools.has("device_list")).toBe(false);
        expect([...supervisedCodexReadOnlyTools]).toEqual(
          codexReadOnlyTools.map((tool) => tool.name),
        );
      }),
  );
});

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect("only the four tools listed here ask Claude Code to load them up front", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const alwaysLoad = mcp.tools
        .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
        .map(({ tool }) => [tool.name, tool._meta]);
      expect(alwaysLoad).toEqual([
        ["t3_background_wait", { "anthropic/alwaysLoad": true }],
        ["request_secret", { "anthropic/alwaysLoad": true }],
        ["initiative_phase", { "anthropic/alwaysLoad": true }],
        ["send_to_user", { "anthropic/alwaysLoad": true }],
      ]);
    }),
  );

  // Only a user's click may post to Linear, so no tool may use InitiativeLinearSuggestionPoster.
  it.effect("agents can suggest a Linear update, but no tool posts one", () =>
    Effect.gen(function* () {
      const { tools } = yield* McpServer.McpServer;
      const names = tools.map(({ tool }) => tool.name);
      expect(names.filter((name) => /linear|suggest/.test(name))).toEqual([
        "initiative_linear_suggest",
      ]);
    }),
  );

  it.effect("agents get the tools of autonomous runs unless runs are switched off", () =>
    Effect.gen(function* () {
      const runTools = Effect.map(McpServer.McpServer, ({ tools }) =>
        tools.map(({ tool }) => tool.name).filter((name) => name.startsWith("initiative_run")),
      );
      expect(yield* runTools).toEqual(["initiative_run_record", "initiative_run_report"]);
      const layerSwitchedOff = Layer.fresh(layerAdvertisedTools).pipe(
        Layer.provide(Layer.succeed(InitiativeRuns.InitiativeRuns, false)),
      );
      expect(yield* runTools.pipe(Effect.provide(layerSwitchedOff))).toEqual([]);
    }),
  );

  // Only a user's click may approve, send back or reorder, or change the queue or its limit.
  it.effect("with plan approval on, the only new tool proposes tasks for the user to approve", () =>
    Effect.gen(function* () {
      const definitions = Effect.map(
        McpServer.McpServer,
        ({ tools }) =>
          new Map(
            tools.map(({ tool }) => [
              tool.name,
              JSON.stringify([tool.description, tool.inputSchema]),
            ]),
          ),
      );
      const on = yield* definitions;
      const off = yield* definitions.pipe(
        Effect.provide(
          layerAdvertisedTools.pipe(
            Layer.provide(Layer.succeed(InitiativePlanApproval, false)),
            Layer.fresh,
          ),
        ),
      );
      const different = [...on].filter(([name, definition]) => off.get(name) !== definition);
      expect(different.map(([name]) => name).toSorted()).toEqual([
        "initiative_task_create",
        "initiative_task_list",
        "initiative_task_propose",
        "initiative_task_update",
      ]);
      expect([...off.keys()].filter((name) => !on.has(name))).toEqual([]);
      expect(off.has("initiative_task_propose")).toBe(false);
    }),
  );

  // This file is the only one that builds the runtime as the real server does.
  it.effect("with plan approval on, the server tells a coordinator what the user sent back", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projects = yield* ProjectService.ProjectService;
      const initiatives = yield* InitiativeStore.InitiativeStore;
      const plans = yield* InitiativePlanService.InitiativePlanService;
      const fs = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("project:todo-cli");
      const initiativeId = ThreadId.make("thread:coordinator");
      yield* projects.create({
        commandId: CommandId.make("create-project"),
        projectId,
        title: "todo-cli",
        workspaceRoot: yield* fs.makeTempDirectoryScoped({ prefix: "t3-sent-back-" }),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-coordinator"),
        threadId: initiativeId,
        projectId,
        title: "Todo cleanup",
        modelSelection: { instanceId: scriptedClaude.instanceId, model: "claude-test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* initiatives.insert({ id: initiativeId, goal: "" });
      const id = InitiativeTaskId.make("A");
      yield* plans.propose({ initiativeId, tasks: [{ id, title: "Parser" }] });
      yield* plans.sendBack({ initiativeId, ids: [id], note: "Split it" });
      const told = yield* orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter((event) => event.type === "message.updated"),
        Stream.runHead,
      );
      expect(Option.getOrThrow(told).payload).toMatchObject({
        threadId: initiativeId,
        creationSource: "server",
        text: expect.stringContaining('- "Parser" (A)'),
      });
    }).pipe(
      Effect.provide(
        RuntimeLayer.layerProduction.pipe(
          Layer.provide(layerProviderInstances(scriptedClaude)),
          Layer.provideMerge(layerVcsStatusAndTasks),
          Layer.fresh,
        ),
      ),
    ),
  );

  // CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
  // needs the agent-context-increase label. Lower the values when the text shrinks.
  it.effect("agent context matches the committed budget", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const measured = {
        claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
        codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
        // The model sees these fields. outputSchema and annotations are protocol metadata.
        mcpToolListJsonBytes: utf8Bytes(
          JSON.stringify(
            mcp.tools
              // No agent in a thread is offered these, so they cost no agent any context.
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return (
                  enabledWhen !== McpInvocationContext.hiddenFromThreads &&
                  enabledWhen !== McpInvocationContext.linkedCallersOnly
                );
              })
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
          ),
        ),
      };

      expect(
        measured,
        "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
      ).toEqual(budget);
    }),
  );
});
