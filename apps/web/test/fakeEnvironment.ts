// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ServerConfig } from "@t3tools/contracts/server";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcSchema from "effect/rpc/RpcSchema";

// Not from the package's index, which loads the driver this file stands in for.
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "../../../packages/client-runtime/src/connection/model.ts";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
// After the last visit, so the wake is unseen.
const WOKE_AT = DateTime.makeUnsafe("2026-03-17T20:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    workerSideChats: true,
    guardedSideChatMode: true,
    freshContext: true,
    worktreeLaunchWithoutBaseRef: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
    threadStop: true,
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
  settings: Record<string, unknown> = {},
  scratchWorkspaceRoot?: string,
  capabilities: Readonly<Record<string, boolean>> = {},
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, issues: supportsIssues, ...capabilities },
    },
    auth,
    cwd: "/workspace/render",
    ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this a worker that thread's agent delegated to, which is a T3 thread of its own. */
  readonly workerOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  /** Makes this a thread whose snooze has ended, which the sidebar marks Woke until it is visited. */
  readonly woke?: true;
  /** Makes this a thread deleted on the server: the shell leaves it out and its detail says so. */
  readonly deleted?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly pendingBackgroundTasks?: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  /** Makes this a thread a linked environment's agent started, delegated from that thread. */
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
  /** Replaces what the shell list says of this thread, such as its status. */
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

const parentOf = (thread: FakeThread) =>
  thread.sideChatOf ?? thread.providerSubagentOf ?? thread.workerOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  return {
    id: thread.id,
    projectId: PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    ...(thread.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
    ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
    ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf || thread.workerOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf || thread.workerOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : thread.workerOf ? "mcp" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest ? "completed" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: thread.olderSettled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...(thread.woke ? { snoozedAt: AT, snoozedUntil: WOKE_AT } : {}),
    ...thread.shell,
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
      ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: AT,
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let shellSubscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let sequence = 1;
const configSnapshot = () => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: serverConfig(),
});
const shellSnapshot = (): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects,
    threads: threads.filter((thread) => !thread.olderSettled && !thread.deleted).map(shellOf),
    archivedThreads: [],
  },
});
const publishSnapshots = () => {
  for (const subscriber of configSubscribers) {
    Effect.runSync(Queue.offer(subscriber, configSnapshot()));
  }
  if (shellSubscriber !== null) {
    sequence += 1;
    Effect.runSync(Queue.offerAll(shellSubscriber, [shellSnapshot(), { kind: "synchronized" }]));
  }
};
const configSubscribers = new Set<Queue.Queue<ReturnType<typeof configSnapshot>>>();
const subscribeConfig = () =>
  subscribe([configSnapshot()], (queue) => {
    configSubscribers.add(queue);
    return () => {
      configSubscribers.delete(queue);
    };
  });
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

type RpcHandler = (input: never, environmentId: EnvironmentId) => unknown;
const handlers: Record<string, RpcHandler> = {
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread. Accepted commands' events never arrive.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      if (acceptCommands && !holdCommand(command)) {
        if (command.type !== "thread.fork" || shellSubscriber === null)
          return Effect.succeed({ sequence: sequence + 1 });
        const fork: FakeThread = {
          id: command.targetThreadId,
          title: command.title ?? (command.sideChat ? "Side chat" : "Fork"),
          ...(command.sideChat ? { sideChatOf: command.sourceThreadId } : {}),
          runs: [],
          items: [],
          shell: {
            latestUserMessageAt: null,
            // Copied, as the server does.
            interactionMode:
              threads.find(({ id }) => id === command.sourceThreadId)?.shell?.interactionMode ??
              "default",
          },
        };
        threads = [...threads, fork];
        sequence += 1;
        return Queue.offer(shellSubscriber, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: (_input, environmentId) =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      if (environmentId !== ENVIRONMENT_ID) return () => {};
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (_input, environmentId) =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [shellSnapshot(), { kind: "synchronized" }],
      (queue) => {
        if (environmentId !== ENVIRONMENT_ID) return () => {};
        shellSubscriber = queue;
        return () => {
          if (shellSubscriber === queue) shellSubscriber = null;
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  [WS_METHODS.serverGetProviderRuntimeModeLimits]: () =>
    Effect.succeed({ limits: [], defaultRuntimeModeClamped: false }),
  [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: ({ threadId }: { threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === threadId);
    return thread ? Effect.succeed(projectionOf(thread)) : Effect.never;
  },
  [WS_METHODS.subscribeServerConfig]: subscribeConfig,
};

// Unanswered calls stay pending, like a server that has not replied yet.
const clientOf = (environmentId: EnvironmentId, answers = handlers) =>
  new Proxy(answers, {
    get: (target, method: string) => (input: never) => {
      const handler = target[method];
      if (handler) return handler(input, environmentId);
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    },
  }) as unknown as WsRpcProtocolClient;

const session: Omit<EnvironmentConnectionLease["session"], "client"> = {
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig: subscribeConfig,
  ready: Effect.void,
  probe: Effect.void,
  socketOpened: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
};
/** Ends the open session when it fails. */
let closed = Deferred.makeUnsafe<never, ConnectionAttemptError>();
/** Done while the environment can be reached. */
let reachable = Deferred.makeUnsafe<void>();
Deferred.doneUnsafe(reachable, Effect.void);
/** The sessions of the environments beside the fake one, by environment id. */
const otherSessions = new Map<EnvironmentId, EnvironmentConnectionLease["session"]>();

/**
 * Stands in for client-runtime's ConnectionDriver: every connection opens the session above, so
 * a second registered machine starts with the same project and threads. Live updates reach only
 * the first machine.
 */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
    // Like the real driver, a connection is not up until its session is ready.
    Effect.gen(function* () {
      const { environmentId, label } = entry.target;
      const other = otherSessions.get(environmentId);
      if (other === undefined) yield* Deferred.await(reachable);
      yield* session.ready;
      return {
        prepared: {
          environmentId,
          label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session: other ?? {
          ...session,
          client: clientOf(environmentId),
          closed: Deferred.await(closed),
        },
        refusedRouteIds: [],
      };
    }),
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
// The app polls for its environment from import, before a test installs one. Hold that
// first discovery until then, so it neither asks the dev server nor waits for the next poll.
let releaseFirstDiscovery = () => {};
const firstInstall = new Promise<void>((resolve) => (releaseFirstDiscovery = resolve));
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname ===
  "/.well-known/t3/environment"
    ? firstInstall.then(() => globalThis.fetch(input, init))
    : realFetch(input, init);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor);
const descriptorWith = (capabilities: Readonly<Record<string, boolean>>) =>
  encodeDescriptor(
    decodeDescriptor({
      ...descriptor,
      capabilities: { ...descriptor.capabilities, ...capabilities },
    }),
  );

/** Lists a thread while the app runs, as when the server creates one or its summary changes. */
export function addThread(thread: FakeThread): void {
  threads = [...threads.filter(({ id }) => id !== thread.id), thread];
  publishSnapshots();
}

/** The app's own connection commands. Imported late, as they load the driver this file replaces. */
async function connectionCommands() {
  const [{ runAtomCommand }, { environmentCatalog }, { appAtomRegistry }] = await Promise.all([
    import("@t3tools/client-runtime/state/runtime"),
    import("~/connection/catalog"),
    import("~/rpc/atomRegistry"),
  ]);
  const run = async <I, A, E>(command: AtomCommand<I, A, E>, input: I) => {
    const result = await runAtomCommand(appAtomRegistry, command, input);
    if (result._tag === "Failure") throw new Error(`Failed: ${String(result.cause)}`);
  };
  return { run, environmentCatalog };
}

/**
 * Drops the environment's connection. It cannot come back until `reconnect` or disposal. The app
 * keeps trying to, unless the server `refused` it for that reason.
 */
export function dropConnection(refused?: string) {
  const lost = closed;
  closed = Deferred.makeUnsafe();
  const back = Deferred.makeUnsafe<void>();
  reachable = back;
  Effect.runSync(
    Deferred.fail(
      lost,
      refused === undefined
        ? new ConnectionTransientError({ reason: "transport", detail: "The socket closed." })
        : new ConnectionBlockedError({ reason: "permission", detail: refused }),
    ),
  );
  const reconnect = async () => {
    Effect.runSync(Deferred.succeed(back, undefined));
    // Skips the wait before the next attempt, which grows with every drop.
    const { run, environmentCatalog } = await connectionCommands();
    await run(environmentCatalog.retryNow, ENVIRONMENT_ID);
  };
  return { reconnect, [Symbol.asyncDispose]: reconnect };
}

let sessionScopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes;

/** Signs the open app in with only these permissions, over a new connection, until disposed. */
export async function signInWith(scopes: ReadonlyArray<AuthEnvironmentScope>) {
  const signIn = async (next: typeof scopes) => {
    sessionScopes = next;
    // The app keeps what it knows of its session for as long as the connection stays up.
    await dropConnection().reconnect();
  };
  await signIn(scopes);
  return { [Symbol.asyncDispose]: () => signIn(AuthStandardClientScopes) };
}

/** The same with the usual permissions, less these. */
export const withoutScopes = (...missing: ReadonlyArray<AuthEnvironmentScope>) =>
  signInWith(AuthStandardClientScopes.filter((scope) => !missing.includes(scope)));

/** Connects a second environment with one project, which answers only the RPCs in `answers`. */
export async function connectOtherEnvironment(options: {
  readonly label: string;
  readonly projectTitle: string;
  readonly answers: Readonly<Record<string, () => unknown>>;
}): Promise<AsyncDisposable> {
  const connection = await import("@t3tools/client-runtime/connection");
  const { run, environmentCatalog } = await connectionCommands();
  const { label } = options;
  const environmentId = EnvironmentId.make("environment-other");
  const { environment, ...rest } = serverConfig();
  const config: ServerConfig = { ...rest, environment: { ...environment, environmentId, label } };
  const subscribeOtherConfig = () => subscribe([{ ...configSnapshot(), config }]);
  const answers: Record<string, () => unknown> = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
      subscribe<OrchestrationV2ShellStreamItem>([
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [
              { ...project, id: ProjectId.make("project-other"), title: options.projectTitle },
            ],
            threads: [],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ]),
    [WS_METHODS.subscribeServerConfig]: subscribeOtherConfig,
    ...options.answers,
  };
  otherSessions.set(environmentId, {
    ...session,
    client: clientOf(environmentId, answers),
    initialConfig: Effect.succeed(config),
    subscribeServerConfig: subscribeOtherConfig,
  });
  const connectionId = `bearer:${environmentId}`;
  await run(
    environmentCatalog.register,
    new connection.BearerConnectionRegistration({
      target: new connection.BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: new connection.BearerConnectionProfile({
        environmentId,
        label,
        connectionId,
        httpBaseUrl: window.location.origin,
        wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
      }),
      credential: new connection.BearerConnectionCredential({ token: "other-token" }),
    }),
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await run(environmentCatalog.remove, environmentId);
      otherSessions.delete(environmentId);
    },
  };
}

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<
      Pick<OrchestrationProjectShell, "id" | "title"> & Partial<OrchestrationProjectShell>
    >;
    /** The environment has no project yet. */
    readonly withoutProjects?: true;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
    readonly settings?: Record<string, unknown>;
    readonly scratchWorkspaceRoot?: string;
    /** The server runs initiatives, and so is new enough for scheduled task thread modes. */
    readonly initiatives?: boolean;
    /** The server also keeps a list of tasks for each initiative. */
    readonly initiativeTasks?: boolean;
    /** The server keeps what the user last saw of each initiative. */
    readonly initiativeLastSeen?: boolean;
    /** The server adds up an initiative's tokens. */
    readonly initiativeUsage?: boolean;
    /** The user approves an initiative's tasks before their workers start. */
    readonly initiativePlanApproval?: boolean;
    /** An approval can take a dependency off the task. */
    readonly initiativeDependencyRemoval?: boolean;
    /** The user can put proposed tasks on hold. */
    readonly initiativeTaskHolds?: boolean;
    /** Initiatives can follow a Linear project. */
    readonly initiativeLinear?: boolean;
    /** Coordinators can suggest Linear updates. */
    readonly initiativeLinearSuggestions?: boolean;
    /** Initiatives can run on their own. */
    readonly initiativeRuns?: boolean;
    /** Those runs can leave their questions to the user. */
    readonly initiativeSupervisedRuns?: boolean;
    /** The server can show issues, also when no thread has one. */
    readonly issues?: boolean;
    /** False for a server that has side chats, but not of workers. */
    readonly workerSideChats?: boolean;
    readonly guardedSideChatMode?: boolean;
    /** Groups the project with its copy on another machine. */
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
  },
): Disposable {
  const capabilities: Readonly<Record<string, boolean>> = {
    ...(options?.initiatives ? { initiatives: true, scheduledTaskThreadModes: true } : {}),
    ...(options?.initiativeTasks ? { initiativeTasks: true } : {}),
    ...(options?.initiativeLastSeen ? { initiativeLastSeen: true } : {}),
    ...(options?.initiativeUsage ? { initiativeUsage: true } : {}),
    ...(options?.initiativePlanApproval ? { initiativePlanApproval: true } : {}),
    ...(options?.initiativeDependencyRemoval ? { initiativeDependencyRemoval: true } : {}),
    ...(options?.initiativeTaskHolds ? { initiativeTaskHolds: true } : {}),
    ...(options?.initiativeLinear ? { initiativeLinear: true } : {}),
    ...(options?.initiativeLinearSuggestions ? { initiativeLinearSuggestions: true } : {}),
    ...(options?.initiativeRuns ? { initiativeRuns: true } : {}),
    ...(options?.initiativeSupervisedRuns ? { initiativeSupervisedRuns: true } : {}),
    ...(options?.issues ? { issues: true } : {}),
    ...(options?.workerSideChats === false ? { workerSideChats: false } : {}),
    ...(options?.guardedSideChatMode === false ? { guardedSideChatMode: false } : {}),
  };
  threads = fixtures;
  baseServerConfig = {
    ...makeServerConfig(
      options?.providers ?? [CODEX_PROVIDER],
      fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
      options?.settings,
      options?.scratchWorkspaceRoot,
      capabilities,
    ),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
  };
  dispatched = [];
  acceptCommands = options?.acceptCommands === true;
  projects = [
    ...(options?.withoutProjects
      ? []
      : [{ ...project, repositoryIdentity: options?.repositoryIdentity ?? null }]),
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  publishSnapshots();
  holdCommand = options?.holdCommand ?? (() => false);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(descriptorWith(capabilities));
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: sessionScopes,
        permissions: sessionScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  releaseFirstDiscovery();
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      dispatched = [];
      acceptCommands = false;
      projects = [project];
      holdCommand = () => false;
      pendingDispatches = [];
      publishSnapshots();
    },
  };
}

/** Answers the oldest unanswered command with the server's rejection. */
/** Delivers a live event to the open thread's subscription, as the server streams one. */
export function pushThreadEvent(event: OrchestrationV2DomainEvent): void {
  const subscriber = threadSubscribers.get(event.threadId);
  if (subscriber === undefined) throw new Error(`No subscription to thread ${event.threadId}`);
  sequence += 1;
  Effect.runSync(Queue.offer(subscriber, { kind: "event", sequence, event }));
}

export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
      }),
    ),
  );
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

/** What a subscription RPC streams: the current value, then each one it is updated to. */
export function liveValue<A>(initial: A) {
  const ref = Effect.runSync(SubscriptionRef.make(initial));
  return {
    subscribe: () => SubscriptionRef.changes(ref),
    update: (change: (current: A) => A) =>
      Effect.runSync(SubscriptionRef.updateAndGet(ref, change)),
  };
}

/** Answers one RPC method with `handler` until disposed. It also gets the usual answer. */
export function answerRpc(
  method: string,
  handler: (input: never, usual: () => unknown, environmentId: EnvironmentId) => unknown,
): Disposable {
  const previous = handlers[method];
  handlers[method] = (input, environmentId) =>
    handler(input, () => previous?.(input, environmentId), environmentId);
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}
