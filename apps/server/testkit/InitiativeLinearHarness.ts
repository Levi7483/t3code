import * as NodeServices from "@effect/platform-node/NodeServices";
import * as LinearProjectReader from "@t3tools/issue-tracker-linear/server/LinearProjectReader";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativePlanApproveInput,
  InitiativeTaskProposal,
} from "@t3tools/contracts/initiativePlan";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type {
  InitiativeTaskCreateInput,
  InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as InitiativeLinearService from "../src/initiatives/InitiativeLinearService.ts";
import { InitiativePlanApproval } from "../src/initiatives/InitiativePlanApproval.ts";
import * as InitiativePlanService from "../src/initiatives/InitiativePlanService.ts";
import * as InitiativeQueueControl from "../src/initiatives/InitiativeQueueControl.ts";
import * as InitiativeQueueService from "../src/initiatives/InitiativeQueueService.ts";
import * as InitiativeRunStore from "../src/initiatives/InitiativeRunStore.ts";
import * as InitiativeService from "../src/initiatives/InitiativeService.ts";
import * as InitiativeStore from "../src/initiatives/InitiativeStore.ts";
import * as InitiativeTaskService from "../src/initiatives/InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "../src/initiatives/InitiativeWorkerStart.ts";
import * as RepositoryOrigin from "../src/initiatives/RepositoryOrigin.ts";
import * as IssueTrackerHostLive from "../src/issue/IssueTrackerHostLive.ts";
import { idleThreadProjection, liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as IssueTrackerBindings from "../src/persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as McpToolkitSupport from "./McpToolkitSupport.ts";

export const LINEAR = IssueTrackerKind.make("linear");
export const WEBSITE = "3f0c6f0e-8a55-4c0e-9d0b-1f6f5f0a7c11";
export const BILLING = "a4c1f3f2-5b7e-4a39-8c55-0d9b6f2e8d22";
export const SECOND_ACCOUNT = IssueTrackerAccountId.make("second");
export const FIRST_KEY = "lin_api_first";
export const SECOND_KEY = "lin_api_second";

export const taskId = (id: string) => InitiativeTaskId.make(id);
export const issueUrl = (key: string) => `https://linear.app/acme/issue/${key}`;
export const started = { name: "In Progress", type: "started" };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
export const linearAnswers = {
  data: (value: unknown) => json({ data: value }),
  refused: (message: string, code: string, status = 200) =>
    json({ errors: [{ message, extensions: { code } }] }, status),
  rateLimited: (headers: Record<string, string> = {}) => json({}, 429, headers),
};

const day = (number: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + number * 86_400_000));

const linearIssue = (number: number) => ({
  id: `issue-${number}`,
  identifier: `ENG-${number}`,
  title: `Issue ${number}`,
  description: `Details ${number}` as string | null,
  url: issueUrl(`ENG-${number}`),
  createdAt: day(number),
  updatedAt: day(number),
  canceledAt: null as string | null,
  archivedAt: null as string | null,
  trashed: null as boolean | null,
  state: started,
  parent: null as { readonly id: string } | null,
  project: { id: WEBSITE } as { readonly id: string } | null,
});
export type FakeLinearIssue = ReturnType<typeof linearIssue>;

export interface LinearRequest {
  readonly operation: string;
  readonly mutation: boolean;
  readonly authorization: string | undefined;
  readonly variables: Record<string, unknown>;
}

const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

/** Linear over HTTP: it lists newest first, and pages. */
export const makeFakeLinear = () => {
  const requests: Array<LinearRequest> = [];
  const issues = new Map<number, FakeLinearIssue>();
  const projects = new Map(
    [
      [WEBSITE, "Website relaunch"],
      [BILLING, "Billing"],
    ].map(([id, name]) => [
      id!,
      {
        id: id!,
        name: name!,
        url: `https://linear.app/acme/project/${id}`,
        status: { name: "Building", type: "started" },
        archivedAt: null as string | null,
        trashed: null as boolean | null,
        updatedAt: day(0),
      },
    ]),
  );
  const holds: Array<{
    readonly operation: string;
    readonly projectId: string | undefined;
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  }> = [];
  const linear = {
    requests,
    issues,
    projects,
    pageSize: 100,
    /** Answers instead of the data below, for as long as it returns a response. */
    intercept: (_request: LinearRequest): Response | undefined => undefined,
    /** What the tools for single issues are answered. */
    tracker: {} as Record<string, (variables: Record<string, unknown>) => unknown>,
    /** Adds the issue, or changes it. */
    issue: (number: number, change: Partial<FakeLinearIssue> = {}) => {
      issues.set(number, { ...(issues.get(number) ?? linearIssue(number)), ...change });
    },
    /** Deletes the issue for good, or hides it from the key. */
    hide: (number: number) => void issues.delete(number),
    count: (operation: string) =>
      requests.filter((request) => request.operation === operation).length,
    mutations: () => requests.filter(({ mutation }) => mutation).map(({ operation }) => operation),
    /** Holds back the next request of this kind, for this project if named, until released. */
    hold: (operation: string, projectId?: string) =>
      Effect.gen(function* () {
        const hold = {
          operation,
          projectId,
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        holds.push(hold);
        return {
          reached: Deferred.await(hold.reached),
          release: Deferred.succeed(hold.release, undefined),
        };
      }),
  };
  const page = (nodes: ReadonlyArray<unknown>, after: unknown) => {
    const from = after === null || after === undefined ? 0 : Number(after);
    const next = from + linear.pageSize;
    return {
      nodes: nodes.slice(from, next),
      pageInfo: {
        hasNextPage: next < nodes.length,
        endCursor: next < nodes.length ? String(next) : null,
      },
    };
  };
  const newestFirst = () =>
    [...issues.values()].toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  const notFound = (what: string) =>
    linearAnswers.refused(`Entity not found: ${what}`, "INPUT_ERROR");
  const answer = ({ operation, variables }: LinearRequest): Response => {
    const project = projects.get(String(variables.id));
    switch (operation) {
      case "T3Projects":
        return linearAnswers.data({
          projects: page(
            [...projects.values()].filter(
              ({ archivedAt }) => variables.includeArchived === true || archivedAt === null,
            ),
            variables.after,
          ),
        });
      case "T3Project":
        return project === undefined ? notFound("Project") : linearAnswers.data({ project });
      case "T3ProjectIssues":
        return project === undefined
          ? notFound("Project")
          : linearAnswers.data({
              project: {
                id: project.id,
                trashed: project.trashed,
                issues: page(
                  newestFirst().filter((issue) => issue.project?.id === project.id),
                  variables.after,
                ),
              },
            });
      case "T3IssuesById":
        return linearAnswers.data({
          issues: page(
            newestFirst().filter(({ id }) => (variables.ids as ReadonlyArray<string>).includes(id)),
            variables.after,
          ),
        });
      default: {
        const reply = linear.tracker[operation];
        return reply === undefined
          ? linearAnswers.refused(`No answer for ${operation}`, "INPUT_ERROR", 400)
          : linearAnswers.data(reply(variables));
      }
    }
  };
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const { body } = request;
      const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "{}";
      const { query, variables } = yield* decodeRequest(text).pipe(Effect.orDie);
      const [, kind, operation] = /^(query|mutation) (\w+)/.exec(query)!;
      const received: LinearRequest = {
        operation: operation!,
        mutation: kind === "mutation",
        authorization: request.headers.authorization,
        variables,
      };
      requests.push(received);
      const at = holds.findIndex(
        (hold) =>
          hold.operation === operation &&
          (hold.projectId === undefined || hold.projectId === variables.id),
      );
      if (at !== -1) {
        const [hold] = holds.splice(at, 1);
        yield* Deferred.succeed(hold!.reached, undefined);
        yield* Deferred.await(hold!.release);
      }
      return HttpClientResponse.fromWeb(request, linear.intercept(received) ?? answer(received));
    }),
  );
  return Object.assign(linear, { http });
};
export type FakeLinear = ReturnType<typeof makeFakeLinear>;

type ThreadChange = Exclude<
  Extract<OrchestrationV2DomainEvent, { readonly payload: OrchestrationV2AppThread }>["type"],
  "thread.created"
>;

type Unsaved = OrchestrationV2DomainEvent extends infer Event
  ? Event extends unknown
    ? Omit<Event, "id" | "occurredAt">
    : never
  : never;

type Origin = string | null | "unreadable";

/** The computer around the server: whether it may work, and what Git says of each folder. */
const makeOutside = () => {
  const holds: Array<{
    readonly folder: string;
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  }> = [];
  const outside = {
    origins: new Map<string, Origin>(),
    hostWork: true,
    gitReads: 0,
    /** Holds back Git's next answer about this folder, which stays what it was when asked. */
    holdGit: (folder: string) =>
      Effect.gen(function* () {
        const hold = {
          folder,
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        holds.push(hold);
        return {
          reached: Deferred.await(hold.reached),
          release: Deferred.succeed(hold.release, undefined),
        };
      }),
  };
  const keyOf = Effect.fnUntraced(function* (folder: string) {
    outside.gitReads += 1;
    const origin = outside.origins.get(folder) ?? null;
    const at = holds.findIndex((hold) => hold.folder === folder);
    if (at !== -1) {
      const [hold] = holds.splice(at, 1);
      yield* Deferred.succeed(hold!.reached, undefined);
      yield* Deferred.await(hold!.release);
    }
    return origin === "unreadable"
      ? yield* new RepositoryOrigin.RepositoryOriginUnknownError({ folder })
      : origin;
  });
  return Object.assign(outside, { keyOf });
};
type Outside = ReturnType<typeof makeOutside>;

/** What `InitiativeQueueControl` reads of the queue, without one that starts workers. */
const layerIdleQueue = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* InitiativeTaskService.InitiativeTaskService;
    return Layer.merge(
      Layer.succeed(
        InitiativeQueueService.InitiativeQueueService,
        InitiativeQueueService.InitiativeQueueService.of({
          start: () => Effect.void,
          list: (id) => tasks.list(id, { plans: true }),
          listWithReasons: (id) => tasks.list(id, { plans: true }),
          subscribeList: (id) => tasks.subscribeList(id, { plans: true }),
        }),
      ),
      Layer.succeed(
        InitiativeWorkerStart.InitiativeWorkerStart,
        InitiativeWorkerStart.InitiativeWorkerStart.of({
          start: () =>
            Effect.fail(
              new InitiativeWorkerStart.InitiativeWorkerStartError({
                reason: "failed",
                message: "This server starts no workers.",
                commandIdSpent: false,
              }),
            ),
          inspect: () => Effect.succeed({ hasRun: true, sharesFolder: false }),
          countRunning: (id) =>
            sql<{ readonly count: number }>`
              SELECT COUNT(*) AS "count" FROM orchestration_v2_projection_runs r
              JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
              WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') = ${id}
                AND r.status = 'running'
            `.pipe(
              Effect.orDie,
              Effect.map(([row]) => row!.count),
            ),
        }),
      ),
    );
  }),
);

const layerServer = (
  linear: FakeLinear,
  outside: Outside,
  {
    realGit = false,
    planApproval = false,
    ...options
  }: Pick<
    NonNullable<Parameters<typeof McpToolkitSupport.makeMcpTestBaseLayer>[0]>,
    "databaseLayer" | "adapterRegistry"
  > & {
    /** Asks Git about each project's folder instead of `outside.origins`. */
    readonly realGit?: boolean;
    /** Whether this server lets the user approve plans, and starts what is approved. */
    readonly planApproval?: boolean;
  },
) =>
  InitiativePlanService.layer.pipe(
    Layer.provideMerge(InitiativeQueueControl.layer.pipe(Layer.provide(layerIdleQueue))),
    Layer.provideMerge(InitiativeRunStore.layer),
    Layer.provideMerge(InitiativeLinearService.layer),
    Layer.provideMerge(InitiativeTaskService.layer),
    Layer.provideMerge(InitiativeService.layer),
    Layer.provideMerge(LinearProjectReader.layer),
    Layer.provideMerge(Layer.mergeAll(IssueTrackerHostLive.layer, IssueTrackerBindings.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, linear.http),
        Layer.succeed(
          BackgroundPolicy.BackgroundPolicy,
          BackgroundPolicy.BackgroundPolicy.of({
            reportClientActivity: () => Effect.void,
            removeRpcClient: () => Effect.void,
            snapshot: Effect.die("Unused in these tests."),
            shouldRunScopeWork: () => Effect.succeed(true),
            shouldRunOpportunisticWork: Effect.succeed(true),
            shouldRunHostWork: Effect.sync(() => outside.hostWork),
          }),
        ),
        realGit
          ? RepositoryOrigin.layer
          : Layer.succeed(
              RepositoryOrigin.RepositoryOrigin,
              RepositoryOrigin.RepositoryOrigin.of({ keyOf: outside.keyOf }),
            ),
      ),
    ),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({ name: "initiative-linear", ...options }),
    ),
    Layer.provide(Layer.succeed(InitiativePlanApproval, planApproval)),
    Layer.fresh,
  );

let kits = 0;

const makeKit = (linear: FakeLinear, outside: Outside) =>
  Effect.gen(function* () {
    const service = yield* InitiativeLinearService.InitiativeLinearService;
    const plans = yield* InitiativePlanService.InitiativePlanService;
    const controls = yield* InitiativeQueueControl.InitiativeQueueControl;
    const tasks = yield* InitiativeTaskService.InitiativeTaskService;
    const store = yield* InitiativeStore.InitiativeStore;
    const accounts = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    // Servers that share a database must not reuse each other's event IDs.
    const kit = (kits += 1);
    let events = 0;
    const nextEvent = Effect.map(DateTime.now, (occurredAt) => ({
      id: EventId.make(`event:${kit}:${(events += 1)}`),
      occurredAt,
    }));

    const saveKey = (account: IssueTrackerAccountId | null, token: string | null) => {
      const name = IssueTrackerHostLive.issueTrackerSecretName(LINEAR, account);
      return token === null
        ? secrets.remove(name)
        : secrets.set(
            name,
            IssueTrackerHostLive.encodeIssueTrackerCredential({ token, fields: {} }),
          );
    };

    const createProject = Effect.fn("createProject")(function* (
      name: string,
      origin: Origin,
      workspaceRoot = `/w/${name}`,
    ) {
      const id = ProjectId.make(name);
      outside.origins.set(workspaceRoot, origin);
      yield* projects.apply({
        ...(yield* Effect.map(nextEvent, ({ id: eventId }) => ({ eventId }))),
        sequence: events,
        aggregateKind: "project",
        aggregateId: id,
        occurredAt: day(0),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: id,
          title: name,
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: day(0),
          updatedAt: day(0),
        },
      });
      return id;
    });

    const createThread = Effect.fn("createThread")(function* (
      name: string,
      projectId: ProjectId,
      parentThreadId: ThreadId | null = null,
      overrides: Partial<OrchestrationV2AppThread> = {},
    ) {
      const id = ThreadId.make(name);
      const payload: OrchestrationV2AppThread = {
        ...idleThreadProjection(liveThreadShell(id)).thread,
        projectId,
        lineage: {
          rootThreadId: parentThreadId ?? id,
          parentThreadId,
          relationshipToParent: parentThreadId === null ? null : "subagent",
        },
        ...overrides,
      };
      yield* eventSink.write({
        events: [{ ...(yield* nextEvent), type: "thread.created", threadId: id, payload }],
      });
      return payload;
    });

    /** Saves a thread as a command would, under the event that command records. */
    const saveThread = (type: ThreadChange, payload: OrchestrationV2AppThread) =>
      Effect.flatMap(nextEvent, (event) =>
        eventSink.write({ events: [{ ...event, type, threadId: payload.id, payload }] }),
      );

    const createRun = Effect.fn("createRun")(function* (
      { id: threadId, providerInstanceId, modelSelection }: OrchestrationV2AppThread,
      status: OrchestrationV2Run["status"],
      change: Partial<OrchestrationV2Run> = {},
    ) {
      const event = yield* nextEvent;
      const runId = RunId.make(`run:${threadId}`);
      const payload: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${threadId}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: event.occurredAt,
        startedAt: event.occurredAt,
        completedAt: ["completed", "failed"].includes(status) ? event.occurredAt : null,
        checkpointId: null,
        contextHandoffId: null,
        ...change,
      };
      yield* eventSink.write({
        events: [{ ...event, type: "run.created", threadId, runId: payload.id, payload }],
      });
      return payload;
    });
    /** Saves an event as the server would. */
    const record = (event: Unsaved) =>
      Effect.flatMap(nextEvent, (base) => {
        const saved: object = { ...base, ...(event as object) };
        return eventSink.write({ events: [saved as OrchestrationV2DomainEvent] });
      });

    /** What a client can do with, and see of, an initiative this database already holds. */
    const initiativeOf = (thread: OrchestrationV2AppThread) => {
      const initiativeId = thread.id;
      const status = service.status({ initiativeId });
      let current = thread;
      const save = (type: ThreadChange, change: Partial<OrchestrationV2AppThread>) =>
        Effect.suspend(() => {
          current = { ...current, ...change };
          return saveThread(type, current);
        });
      /** What a client shows of a task now, which it sends along to use Linear's text. */
      const seen = Effect.fn("seen")(function* (id: string) {
        const { project } = yield* Effect.map(Stream.runHead(status), Option.getOrThrow);
        const { updatedAt } = yield* tasks.details({ initiativeId, id: taskId(id) });
        return { linkId: project!.linkId, updatedAt };
      });
      const useText = Effect.fn("useText")(function* (
        id: string,
        shown?: Effect.Success<ReturnType<typeof seen>>,
      ) {
        yield* service.useText({
          initiativeId,
          taskId: taskId(id),
          ...(shown ?? (yield* Effect.orDie(seen(id)))),
        });
      });
      return {
        initiativeId,
        projectId: thread.projectId,
        thread,
        link: (projectId: string, accountId: IssueTrackerAccountId | null = null) =>
          service.link({ initiativeId, projectId, accountId }),
        /** Gives this link another account to be read with. */
        replace: (linkId: string, projectId: string, accountId: IssueTrackerAccountId | null) =>
          service.link({ initiativeId, projectId, accountId, replacesLinkId: linkId }),
        unlink: (linkId: string) => service.unlink({ initiativeId, linkId }),
        refresh: (trigger: "open" | "button" = "button") =>
          service.refresh({ initiativeId, trigger }),
        allowWrites: (allowed: boolean) => service.setAgentWrites({ initiativeId, allowed }),
        useText,
        seen,
        /** What a client that opens the tab now is sent first. */
        status: Effect.map(Stream.runHead(status), Option.getOrThrow),
        /** What the client that stays is sent, up to the first that fits. */
        until: (fits: (sent: Stream.Success<typeof status>) => boolean) =>
          Effect.map(Stream.runHead(Stream.filter(status, fits)), Option.getOrThrow),
        create: (
          id: string,
          input: Partial<Omit<InitiativeTaskCreateInput, "initiativeId" | "id">> = {},
        ) => tasks.create({ initiativeId, id: taskId(id), title: id, ...input }),
        update: (
          id: string,
          input: Omit<InitiativeTaskUpdateInput, "initiativeId" | "id">,
          by?: "user" | "agent",
        ) => tasks.update({ initiativeId, id: taskId(id), ...input }, by),
        propose: (proposed: ReadonlyArray<InitiativeTaskProposal>) =>
          plans.propose({ initiativeId, tasks: proposed }),
        approve: (approved: InitiativePlanApproveInput["tasks"]) =>
          plans.approve({ initiativeId, tasks: approved }),
        withdraw: (id: string) => plans.withdraw({ initiativeId, id: taskId(id) }),
        sendBack: (ids: ReadonlyArray<string>, note?: string) =>
          plans.sendBack({
            initiativeId,
            ids: ids.map(taskId),
            ...(note === undefined ? {} : { note }),
          }),
        putOnHold: (ids: ReadonlyArray<string>, note?: string) =>
          plans.sendBack({
            initiativeId,
            ids: ids.map(taskId),
            hold: true,
            ...(note === undefined ? {} : { note }),
          }),
        takeOffHold: (id: string) => plans.takeOffHold({ initiativeId, id: taskId(id) }),
        continueQueue: (stoppedAt: string) => plans.continueQueue({ initiativeId, stoppedAt }),
        setWorkerLimit: (limit: number) => plans.setWorkerLimit({ initiativeId, limit }),
        /** What the coordinator does to its queue. Each call is a new request unless it has an id. */
        control: (
          input: Omit<
            Parameters<typeof controls.control>[0],
            "initiativeId" | "reason" | "requestId"
          > & { readonly reason?: string; readonly requestId?: string },
        ) =>
          Effect.suspend(() =>
            controls.control({
              initiativeId,
              reason: "The disk is almost full",
              requestId: `request:${kit}:${(events += 1)}`,
              ...input,
            }),
          ),
        readQueue: (page: { readonly offset?: number }) => controls.read(initiativeId, page.offset),
        lift: (seq: number) => controls.lift({ initiativeId, seq }),
        queueHistory: Effect.map(controls.history(initiativeId), ({ actions }) => actions),
        /** The tasks with their plans, and the queue, as a client's list shows them. */
        planned: tasks.list(initiativeId, { plans: true }),
        followPlanned: tasks.subscribeList(initiativeId, { plans: true }),
        /** What a client that opens the task now is sent first. */
        opened: (id: string) =>
          Effect.map(
            Stream.runHead(
              tasks.subscribeDetails({ initiativeId, id: taskId(id) }, { plans: true }),
            ),
            Option.getOrThrow,
          ),
        /** The tasks in order, with their descriptions. */
        tasks: Effect.flatMap(tasks.list(initiativeId), (list) =>
          Effect.forEach(list.tasks, ({ id }) => tasks.details({ initiativeId, id })),
        ),
        pause: store.setPaused(initiativeId, true),
        resume: store.setPaused(initiativeId, false),
        switchModel: (modelSelection: ModelSelection) =>
          save("thread.model-selection-updated", { modelSelection }),
        archive: Effect.flatMap(DateTime.now, (archivedAt) =>
          save("thread.archived", { archivedAt }),
        ),
        unarchive: save("thread.unarchived", { archivedAt: null }),
        /** The coordinator goes to another T3 project, as `thread.metadata.update` does it. */
        moveTo: (projectId: ProjectId) => save("thread.metadata-updated", { projectId }),
        /** The rows go when the server cleans up after the deleted chat. */
        delete: Effect.flatMap(DateTime.now, (deletedAt) =>
          save("thread.deleted", { deletedAt }),
        ).pipe(Effect.andThen(store.deleteForThread(initiativeId))),
      };
    };

    const createInitiative = Effect.fn("createInitiative")(function* (
      name: string,
      projectId: ProjectId,
    ) {
      const thread = yield* createThread(name, projectId);
      yield* store.insert({ id: thread.id, goal: `Goal of ${name}` });
      return initiativeOf(thread);
    });

    /** Everything saved about initiatives' tasks, plans and links, as the database holds it. */
    const saved = Effect.all({
      tasks: sql`SELECT * FROM initiative_tasks ORDER BY coordinator_thread_id, task_id`,
      plans: sql`SELECT * FROM initiative_task_plans ORDER BY coordinator_thread_id, task_id`,
      queues: sql`SELECT * FROM initiative_queues ORDER BY coordinator_thread_id`,
      links: sql`SELECT * FROM initiative_linear ORDER BY coordinator_thread_id`,
      issues: sql`SELECT * FROM initiative_linear_issues ORDER BY coordinator_thread_id, issue_id`,
    });

    yield* saveKey(null, FIRST_KEY);
    return {
      linear,
      outside,
      service,
      store,
      accounts,
      eventSink,
      sql,
      saved,
      saveKey,
      createProject,
      createThread,
      saveThread,
      createRun,
      record,
      createInitiative,
      initiativeOf,
    };
  });
export type InitiativeLinearKit = Effect.Success<ReturnType<typeof makeKit>>;
export type LinkedInitiative = Effect.Success<ReturnType<InitiativeLinearKit["createInitiative"]>>;

/** Runs `body` on a server of its own that talks to a fake Linear. */
export const withServer = <A, E, R>(
  body: (kit: InitiativeLinearKit) => Effect.Effect<A, E, R>,
  options: Parameters<typeof layerServer>[2] & { readonly linear?: FakeLinear } = {},
) => {
  const { linear = makeFakeLinear(), ...rest } = options;
  const outside = makeOutside();
  return makeKit(linear, outside).pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(layerServer(linear, outside, rest)),
  );
};

/** The database as a file, which a second server can open after the first. */
export const fileDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-linear-" });
  return SqlitePersistence.layerFromPath(path.join(folder, "state.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );
});

/** A folder with a Git repository whose config is `config`, or with no repository. */
export const makeFolder = Effect.fn("makeFolder")(function* (config: string | null) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-linear-" });
  const git = path.join(folder, ".git");
  const configure = (text: string) => fs.writeFileString(path.join(git, "config"), text);
  if (config !== null) {
    yield* fs.makeDirectory(path.join(git, "objects"), { recursive: true });
    yield* fs.makeDirectory(path.join(git, "refs"));
    yield* fs.writeFileString(path.join(git, "HEAD"), "ref: refs/heads/main\n");
    yield* configure(config);
  }
  return { folder, configure };
});

const core = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n";
const remotes = (urls: Record<string, string>) =>
  core +
  Object.entries(urls)
    .map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n`)
    .join("");
const originOf = (repository: string) =>
  remotes({ origin: `https://github.com/${repository}.git` });
const origin = originOf("acme/web");
export const gitConfig = {
  origin,
  originOf,
  remotes,
  noRemote: core,
  /** Git finds the repository but refuses to list its remotes. */
  brokenRemotes: `${origin}[branch "main"]\n\tremote\n`,
  /** Git can't even say where the repository is. */
  broken: "[broken\n",
};
