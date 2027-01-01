import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadPage,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { InitiativePlanApproval } from "../initiatives/InitiativePlanApproval.ts";
import * as InitiativeStore from "../initiatives/InitiativeStore.ts";
import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { threadReadPageFor } from "./OrchestratorMcpService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadPage);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../../testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    return {
      ...transcript,
      entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const codexProviderSnapshot: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [{ slug: codexModel, name: codexModel, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

describe("orchestrator MCP toolkit", () => {
  it.live("reports long child results", () =>
    Effect.gen(function* () {
      const result = longFollowupResult;
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
      const layerConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-orchestrator-mcp-toolkit-",
      }).pipe(Layer.provide(NodeServices.layer));
      const layerSettings = ServerSettings.layerTest();
      const environmentId = EnvironmentId.make("environment:mcp-replay");
      const layerEnvironment = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.succeed(descriptorOf(environmentId, "MCP Replay")),
        }),
      );
      const layerSecrets = ServerSecretStore.layer.pipe(
        Layer.provideMerge(layerConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
        // The transcript ends before the parent's wake, so wakes are dropped.
        {
          databaseLayer: layerDatabase,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        },
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (service) =>
          ThreadManagementService.ThreadManagementService.of({
            ...service,
            getThreadRecords: (threadId, fields, filter) =>
              Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
              ),
          }),
        ),
      ).pipe(
        Layer.provide(ThreadManagementService.layer),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        Layer.provideMerge(
          ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
        ),
        Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
        Layer.provideMerge(layerDatabase),
      );
      const layerPeers = PeerMcpClient.layer.pipe(
        Layer.provideMerge(PeerLinks.layer),
        Layer.provide(FetchHttpClient.layer),
      );
      const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
        Layer.provideMerge(layerPeers),
        Layer.provideMerge(InitiativeStore.layer),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerSecrets),
        Layer.provideMerge(layerThreads),
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const layerProviderRegistry = ProviderRegistryMock.layer([codexProviderSnapshot]);
      const layerAdapterRegistry = CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(
        transcript,
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const layerTest = Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerThreadToolkit,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(layerAdapterRegistry),
        Layer.provide(layerProviderRegistry),
        Layer.provideMerge(layerSupport),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          clientRequestId: "delegated-child-replay-queued-1",
        });
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const beforeSelfRead = threadRecordReads.length;
        yield* invoke("t3_thread_read", { threadId: parentThreadId, limit: 1 });
        expect(
          threadRecordReads
            .slice(beforeSelfRead)
            .some(({ fields }) => fields.includes("subagents")),
        ).toBe(false);

        const beforeProgress = threadRecordReads.length;
        const progress = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 1,
        });
        const progressPage = yield* decodeThreadRead(progress.structuredContent);
        expect(progressPage.items.map((item) => item.runId)).toEqual([runningFollowup.runId]);
        expect(
          threadRecordReads
            .slice(beforeProgress)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        const recordReadCountBefore = threadRecordReads.length;
        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(
          threadRecordReads
            .slice(recordReadCountBefore)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: result,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The earlier delegated run is not this run's work, so no thread-wide pending read runs.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(0);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const peek = yield* invoke("t3_thread_peek", {
          threadId: delegated.childThreadId,
          limit: 100,
          maxCharsPerItem: 50_000,
        });
        expect(peek.isError).not.toBe(true);
        expect(yield* decodeThreadRead(peek.structuredContent)).toEqual(
          threadReadPageFor(
            invocation,
            {},
            yield* decodeThreadRead(parentlessRead.structuredContent),
          ),
        );
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          const parentlessPage = yield* decodeThreadRead(parentlessRead.structuredContent);
          expect(firstPage.items.map((item) => [item.itemId, item.text])).toEqual(
            parentlessPage.items.map((item) => [item.itemId, item.text]),
          );
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);

        // Archiving detaches the provider session, so it must not land under the caller's own turn.
        const beforeSelfArchive = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(beforeSelfArchive.runs.map((run) => run.status)).toContain("running");
        yield* invoke("t3_thread_organize", { action: "archive" });
        const afterSelfArchive = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(afterSelfArchive.thread.archivedAt).toBeNull();
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

const decodeRefusal = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.String })),
);
const linkedId = EnvironmentId.make("environment:linked");
const coordinatorId = ThreadId.make("thread:coordinator");
const ordinaryId = ThreadId.make("thread:ordinary");
const sourceId = ThreadId.make("thread:source");
const forkId = ThreadId.make("thread:source-fork");

/** One data folder with a coordinator, its worker and an ordinary thread, each in a turn. */
const makeInitiativeInstall = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* checkpointWorkspace("coordinator-starts");
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-starts-" });
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const forwarded: Array<string> = [];
  const reachedLinked = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The linked computer got the call.",
  });
  const databaseLayer = SqlitePersistence.layerFromPath(path.join(baseDir, "state.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );
  yield* Effect.provide(Effect.void, databaseLayer);
  const server = (planApproval: boolean) =>
    Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerProjectRegistration,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(DocumentText.layer),
      Layer.provide(
        Layer.effect(
          PeerForwarding.PeerForwarding,
          Effect.map(PeerForwarding.PeerForwarding, (forwarding) => ({
            ...forwarding,
            call: (_scope, tool) =>
              Effect.suspend(() => {
                forwarded.push(tool.name);
                return Effect.fail(reachedLinked);
              }),
          })),
        ),
      ),
      Layer.provideMerge(
        McpToolkitSupport.makeMcpTestBaseLayer({
          name: "coordinator-starts",
          databaseLayer,
          serverConfig: ServerConfig.layerTest(cwd, baseDir).pipe(
            Layer.provide(NodeServices.layer),
            Layer.orDie,
          ),
          runEffectWorker: true,
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            McpToolkitSupport.makeScriptedProviderAdapter({
              instanceId: codexInstanceId,
              driver: codexProviderSnapshot.driver,
              model: codexModel,
              cwd,
              // No native forks, which the scripted provider has none of.
              capabilities: {
                ...CodexProviderCapabilities,
                threads: { ...CodexProviderCapabilities.threads, canForkThread: false },
              },
              turns,
            }),
          ]),
          providerRegistry: ProviderRegistryMock.layer([codexProviderSnapshot]),
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: codexProviderSnapshot.driver, enabled: true },
            },
          },
        }),
      ),
      Layer.provide(Layer.succeed(InitiativePlanApproval, planApproval)),
      Layer.fresh,
    );
  return { cwd, turns, forwarded, server };
});

const useInitiative = Effect.fn("useInitiative")(function* (
  install: Effect.Success<typeof makeInitiativeInstall>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const server = yield* McpServer.McpServer;
  const scheduler = yield* ScheduledTaskService.ScheduledTaskService;
  const store = yield* InitiativeStore.InitiativeStore;
  const sql = yield* SqlClient.SqlClient;
  const recorded = (
    threadId: ThreadId,
    predicate: (event: OrchestrationV2DomainEvent) => boolean,
  ) =>
    orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
      Stream.filter((stored) => predicate(stored.event)),
      Stream.take(1),
      Stream.runDrain,
    );
  const running = Effect.fn("running")(function* (threadId: ThreadId) {
    yield* recorded(
      threadId,
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    );
    return install.turns.find(({ turn }) => turn.threadId === threadId)!;
  });
  const call = (threadId: ThreadId, name: string, input: object) =>
    server.callTool({ name, arguments: { ...input } }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: `session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `session:${threadId}`,
          providerInstanceId: codexInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration", "pull-requests"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  /** "done", or the refusal the agent reads. */
  const outcome = (threadId: ThreadId, name: string, input: object) =>
    Effect.map(call(threadId, name, input), ({ isError, content }) =>
      isError === true
        ? decodeRefusal((content[0] as { readonly text: string }).text)
        : ("done" as const),
    );
  const createThread = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection: codexSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
  const send = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`send:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "Go",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  const finish = Effect.fn("finish")(function* (threadId: ThreadId) {
    const { turn, events } = yield* running(threadId);
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver: codexProviderSnapshot.driver,
      providerThreadId: turn.providerThread.id,
      providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
      runOrdinal: turn.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* recorded(
      threadId,
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        event.payload.status === "completed",
    );
  });
  /** What the user saved in the app: a schedule that opens a thread each time, and a paused one. */
  const schedule = (id: string, enabled: boolean, threadId: ThreadId | null = null) =>
    scheduler.upsert({
      id: ScheduledTaskId.make(id),
      title: id,
      prompt: "Check the build",
      enabled,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection: codexSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
  const threadIds = sql<{ readonly id: string }>`
    SELECT thread_id AS "id" FROM orchestration_v2_projection_threads ORDER BY thread_id
  `.pipe(Effect.map((rows) => rows.map(({ id }) => id)));
  return {
    outcome,
    call,
    finish,
    running,
    store,
    threadIds,
    roleOf: (threadId: string | null) =>
      sql<{ readonly role: string | null }>`
        SELECT json_extract(payload_json, '$.lineage.role') AS "role"
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map(([row]) => row?.role)),
    /** Everything a start would have changed. */
    traces: Effect.all({
      threads: threadIds,
      schedules: Effect.map(scheduler.list(), ({ tasks }) => tasks),
      forwarded: Effect.sync(() => [...install.forwarded]),
    }),
    /** Makes every read of who runs an initiative fail while `effect` runs. */
    withoutInitiatives: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql`ALTER TABLE initiatives RENAME TO initiatives_unreadable`.pipe(
        Effect.andThen(effect),
        Effect.ensuring(
          sql`ALTER TABLE initiatives_unreadable RENAME TO initiatives`.pipe(Effect.orDie),
        ),
      ),
    seed: Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      yield* projects.create({
        commandId: CommandId.make("create-project"),
        projectId,
        title: "todo-cli",
        workspaceRoot: install.cwd,
      });
      for (const threadId of [coordinatorId, ordinaryId, sourceId]) {
        yield* createThread(threadId);
        yield* send(threadId);
        yield* running(threadId);
      }
      yield* finish(sourceId);
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId: sourceId,
        targetThreadId: forkId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(forkId);
      yield* finish(forkId);
      yield* store.insert({ id: coordinatorId, goal: "Ship the todo app" });
      const { structuredContent } = yield* call(coordinatorId, "delegate_task", {
        task: "Review the parser",
        role: "review",
      });
      const delegated = yield* decodeDelegateTaskResult(structuredContent);
      const workerId = localChild(delegated.childThreadId);
      yield* running(workerId);
      yield* schedule("opens-threads", true);
      yield* schedule("paused", false);
      for (const threadId of [coordinatorId, workerId, ordinaryId]) {
        yield* schedule(`bound:${threadId}`, true, threadId);
      }
      return { workerId };
    }),
  };
});

const needsApproval = {
  code: "capability_denied",
  message:
    "Nothing was started. In an initiative, new work needs the user's approval in the app. Propose it with initiative_task_propose, then end your turn: T3 starts each task once the user approves it. A go-ahead in chat, memory or instructions doesn't count. Only a review of existing work may start directly, with role \"review\". To continue with an existing worker, use t3_thread_send.",
};
const couldNotCheck = {
  code: "orchestration_error",
  message:
    "T3 couldn't check whether this thread runs an initiative, so nothing was started. Try again.",
};
const reached = { code: "orchestration_error", message: "The linked computer got the call." };

const pr = "https://github.com/example/todo-cli/pull/1";
const every = { type: "interval", everyMs: 3_600_000 };
const onLinked = { environmentId: linkedId };
const task = "Build the parser";
const schedule = "schedule_task";
const launch = "t3_thread_launch";

/** Every call that starts new work, with how it ends for a thread that may start it. */
const starts = (caller: ThreadId) =>
  [
    ["delegate_task", { task }, "done"],
    ["delegate_task", { task, role: "research", mode: "async" }, "done"],
    ["create_threads", { threads: [{ prompt: task }] }, "done"],
    [launch, { title: "Parser", message: task }, "done"],
    [launch, { title: "Later" }, "done"],
    [launch, { title: "Parser", message: task, scratch: true }, "done"],
    [launch, { title: "Parser", message: task, ...onLinked }, reached],
    ["t3_thread_transfer", { action: "fork", threadId: sourceId }, "done"],
    ["t3_thread_transfer", { action: "fork", threadId: sourceId, ...onLinked }, reached],
    [schedule, { prompt: task, schedule: every, bindToCurrentThread: false }, "done"],
    [
      schedule,
      { prompt: task, schedule: every, bindToCurrentThread: false, enabled: false },
      "done",
    ],
    [
      schedule,
      { prompt: task, schedule: every, bindToCurrentThread: false, freshSession: true },
      "done",
    ],
    [schedule, { scheduledTaskId: `bound:${caller}`, bindToCurrentThread: false }, "done"],
    [schedule, { scheduledTaskId: "paused", enabled: true }, "done"],
    [schedule, { scheduledTaskId: "opens-threads", prompt: task }, "done"],
    [schedule, { prompt: task, schedule: every, ...onLinked }, reached],
    [schedule, { scheduledTaskId: "there", prompt: task, ...onLinked }, reached],
    [schedule, { scheduledTaskId: "there", enabled: true, ...onLinked }, reached],
    [
      schedule,
      { scheduledTaskId: "there", enabled: false, bindToCurrentThread: false, ...onLinked },
      reached,
    ],
    [schedule, { scheduledTaskId: "there", enabled: false, prompt: task, ...onLinked }, reached],
    ["run_scheduled_task_now", { taskId: "opens-threads" }, "done"],
    ["run_scheduled_task_now", { taskId: "there", ...onLinked }, reached],
  ] as const;

/** Starts that would wait, go out to the network or fail for another reason if let through. */
const otherStarts = [
  ["delegate_task", { task, mode: "wait" }],
  ["delegate_task", { task, target: { ...onLinked, projectId: "there" } }],
  ["delegate_task", { task, target: { providerInstanceId: "codex", model: "unknown" } }],
  ["delegate_task", { task, target: { projectId: "project:other" } }],
  [launch, { title: "Review", message: task, reviewPullRequest: pr }],
] as const;

type Call = readonly [name: string, input: object, ...ReadonlyArray<unknown>];
const named = ([name, input]: Call) => `${name} ${JSON.stringify(input)}`;

const withInitiative = <A, E, R>(
  planApproval: boolean,
  use: (
    t3: Effect.Success<ReturnType<typeof useInitiative>>,
    threads: { readonly workerId: ThreadId },
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const install = yield* makeInitiativeInstall;
    return yield* Effect.gen(function* () {
      const t3 = yield* useInitiative(install);
      return yield* use(t3, yield* t3.seed);
    }).pipe(Effect.provide(install.server(planApproval)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("coordinator needs approval", () => {
  it.effect("for every way to start new work, and a paused or unreadable initiative says so", () =>
    withInitiative(true, (t3) =>
      Effect.gen(function* () {
        const before = yield* t3.traces;
        const refusals = (threadId: ThreadId, attempts: ReadonlyArray<Call>) =>
          Effect.forEach(attempts, (attempt) =>
            Effect.map(
              t3.outcome(threadId, attempt[0], attempt[1]),
              (outcome) => [named(attempt), outcome] as const,
            ),
          );
        const all = (attempts: ReadonlyArray<Call>, outcome: unknown) =>
          attempts.map((attempt) => [named(attempt), outcome]);

        const own = starts(coordinatorId);
        expect(yield* refusals(coordinatorId, own)).toEqual(all(own, needsApproval));
        expect(yield* refusals(coordinatorId, otherStarts)).toEqual(
          all(otherStarts, needsApproval),
        );
        const calls = [...own, ...otherStarts];
        expect(yield* t3.withoutInitiatives(refusals(coordinatorId, calls))).toEqual(
          all(calls, couldNotCheck),
        );
        // T3 can't tell that an ordinary thread is one, either.
        const ordinary = starts(ordinaryId);
        expect(yield* t3.withoutInitiatives(refusals(ordinaryId, ordinary))).toEqual(
          all(ordinary, couldNotCheck),
        );

        const messagesOf = (outcomes: Effect.Success<ReturnType<typeof refusals>>) =>
          outcomes.map(([name, outcome]) => [name, outcome === "done" ? outcome : outcome.message]);
        yield* t3.store.setPaused(coordinatorId, true);
        expect(messagesOf(yield* refusals(coordinatorId, calls))).toEqual(
          all(calls, "This initiative is paused. Resume it to continue."),
        );
        yield* t3.store.setArchiving(coordinatorId, true);
        expect(messagesOf(yield* refusals(coordinatorId, calls))).toEqual(
          all(calls, "This initiative is archived. Unarchive it to continue."),
        );

        expect(yield* t3.traces).toEqual(before);
      }),
    ),
  );

  it.effect(
    "but its workers, ordinary threads, and any thread while the switch is off do not",
    () =>
      Effect.forEach(["worker", "ordinary thread", "coordinator, off"], (caller) =>
        withInitiative(caller !== "coordinator, off", (t3, { workerId }) =>
          Effect.gen(function* () {
            const threadId =
              caller === "worker"
                ? workerId
                : caller === "ordinary thread"
                  ? ordinaryId
                  : coordinatorId;
            const calls = starts(threadId);
            const outcomes = yield* Effect.forEach(calls, ([name, input]) =>
              t3.outcome(threadId, name, input),
            );
            expect(
              outcomes.map((outcome, index) => [caller, named(calls[index]!), outcome]),
            ).toEqual(calls.map((call) => [caller, named(call), call[2]]));
          }),
        ),
      ),
  );

  it.effect("and the same request starts one worker once it is sent as a review", () =>
    withInitiative(true, (t3) =>
      Effect.gen(function* () {
        const before = yield* t3.threadIds;
        const build = { task, clientRequestId: "refused-first" };
        expect(yield* t3.outcome(coordinatorId, "delegate_task", build)).toEqual(needsApproval);
        const unread = { task, role: "review", clientRequestId: "unread-first" };
        expect(
          yield* t3.withoutInitiatives(t3.outcome(coordinatorId, "delegate_task", unread)),
        ).not.toBe("done");
        expect(yield* t3.threadIds).toEqual(before);

        const childOf = (input: object) =>
          t3.call(coordinatorId, "delegate_task", input).pipe(
            Effect.flatMap(({ structuredContent }) => decodeDelegateTaskResult(structuredContent)),
            Effect.map(({ childThreadId }) => childThreadId),
          );
        const review = yield* childOf({ ...build, role: "review" });
        expect(yield* t3.roleOf(review)).toBe("review");
        const readable = yield* childOf(unread);
        const started = [...before, review, readable].toSorted();
        expect(yield* t3.threadIds).toEqual(started);

        // An answer that got lost: the retry finds the worker, whatever role it names.
        expect(yield* childOf({ ...build, role: "review" })).toBe(review);
        expect(yield* childOf(build)).toBe(review);
        yield* t3.store.setPaused(coordinatorId, true);
        expect(yield* childOf(build)).toBe(review);
        expect(yield* t3.threadIds).toEqual(started);
      }),
    ),
  );

  it.effect("but not to get back a worker it started before the rule was switched on", () =>
    Effect.gen(function* () {
      const install = yield* makeInitiativeInstall;
      const build = { task, clientRequestId: "before-the-rule" };
      const start = (t3: Effect.Success<ReturnType<typeof useInitiative>>) =>
        t3
          .call(coordinatorId, "delegate_task", build)
          .pipe(
            Effect.flatMap(({ structuredContent }) => decodeDelegateTaskResult(structuredContent)),
          );
      const first = yield* Effect.gen(function* () {
        const t3 = yield* useInitiative(install);
        yield* t3.seed;
        const { childThreadId } = yield* start(t3);
        yield* t3.running(localChild(childThreadId));
        return { childThreadId, threads: yield* t3.threadIds };
      }).pipe(Effect.provide(install.server(false)));
      yield* Effect.gen(function* () {
        const t3 = yield* useInitiative(install);
        expect((yield* start(t3)).childThreadId).toBe(first.childThreadId);
        expect(yield* t3.outcome(coordinatorId, "delegate_task", { task })).toEqual(needsApproval);
        expect(yield* t3.threadIds).toEqual(first.threads);
      }).pipe(Effect.provide(install.server(true)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("but not to review, to message a thread, or for schedules that open none", () =>
    withInitiative(true, (t3, { workerId }) =>
      Effect.gen(function* () {
        const allowed = [
          [
            "t3_thread_transfer",
            { action: "merge_back", threadId: forkId, targetThreadId: sourceId },
            "done",
          ],
          ["delegate_task", { task: "Review the diff", role: "review" }, "done"],
          ["t3_thread_send", { threadId: workerId, message: "Go on", mode: "queue" }, "done"],
          ["t3_thread_send", { threadId: ordinaryId, message: "Go on", mode: "queue" }, "done"],
          ["t3_thread_send", { threadId: sourceId, message: "Go on" }, "done"],
          [schedule, { prompt: task, schedule: every }, "done"],
          [schedule, { prompt: task, schedule: every, freshSession: true }, "done"],
          [schedule, { scheduledTaskId: `bound:${coordinatorId}`, prompt: task }, "done"],
          [schedule, { scheduledTaskId: "opens-threads", enabled: false }, "done"],
          [schedule, { scheduledTaskId: "opens-threads", prompt: task }, "done"],
          [schedule, { scheduledTaskId: "paused", bindToCurrentThread: true }, "done"],
          ["run_scheduled_task_now", { taskId: `bound:${coordinatorId}` }, "done"],
          ["delete_scheduled_task", { scheduledTaskId: "opens-threads" }, "done"],
          ["t3_thread_transfer", { action: "status", threadId: sourceId }, "done"],
          [schedule, { scheduledTaskId: "there", enabled: false, ...onLinked }, reached],
          ["delete_scheduled_task", { scheduledTaskId: "there", ...onLinked }, reached],
        ] as const;
        const outcomes = yield* Effect.forEach(allowed, ([name, input]) =>
          t3.outcome(coordinatorId, name, input),
        );
        expect(outcomes.map((outcome, index) => [named(allowed[index]!), outcome])).toEqual(
          allowed.map((call) => [named(call), call[2]]),
        );
        expect(
          yield* t3.outcome(coordinatorId, "run_scheduled_task_now", { taskId: "gone" }),
        ).toEqual({ code: "invalid_request", message: "The scheduled task was not found." });
        const remoteReview = { task, role: "review", target: { ...onLinked, projectId: "there" } };
        expect(yield* t3.outcome(coordinatorId, "delegate_task", remoteReview)).toEqual({
          code: "invalid_request",
          message:
            "Workers of an initiative run in this environment. Remove the environment and try again.",
        });
        // A schedule bound to a chat opens no thread, so nothing needs checking.
        const bound = { scheduledTaskId: `bound:${coordinatorId}`, prompt: "Check the tests" };
        expect(yield* t3.withoutInitiatives(t3.outcome(coordinatorId, schedule, bound))).toBe(
          "done",
        );
      }),
    ),
  );
});
