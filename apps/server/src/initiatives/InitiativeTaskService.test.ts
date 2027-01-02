import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  type InitiativeTaskCreateInput,
  type InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskIssue,
  type InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { taskHolds } from "@t3tools/shared/initiativeHolds";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { decisionRow, runRow } from "../../testkit/InitiativeRunRows.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolServer from "../../testkit/McpToolServer.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as InitiativeTaskHandlers from "../mcp/toolkits/initiativeTasks/handlers.ts";
import { InitiativeTaskToolkit } from "../mcp/toolkits/initiativeTasks/tools.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InitiativeLastSeenService from "./InitiativeLastSeenService.ts";
import { InitiativePlanApproval } from "./InitiativePlanApproval.ts";
import * as InitiativeQueueService from "./InitiativeQueueService.ts";
import * as InitiativePlanService from "./InitiativePlanService.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeService from "./InitiativeService.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";

const projectId = ProjectId.make("project:mcp-test");
const taskId = (id: string) => InitiativeTaskId.make(id);
const MESSAGES = {
  archived: "This initiative is archived. Unarchive it to continue.",
  notAWorker:
    "Only a thread that this initiative's coordinator delegated to can be a task's worker.",
  noThread: "That worker thread doesn't exist or was deleted.",
};

/** A server whose effect worker is off, so a deleted initiative's rows are not cleaned up yet. */
const server = (
  options: Pick<
    NonNullable<Parameters<typeof McpToolkitSupport.makeMcpTestBaseLayer>[0]>,
    "databaseLayer"
  > = {},
) =>
  Layer.merge(InitiativeTaskService.layer, InitiativeLastSeenService.layer).pipe(
    Layer.provideMerge(InitiativeService.layer),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({ name: "initiative-tasks", ...options }),
    ),
    Layer.fresh,
  );
/** The database as a file, which more than one server can open. */
const fileDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-tasks-" });
  return SqlitePersistence.layerFromPath(path.join(folder, "state.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );
});
const layerTest = Layer.unwrap(Effect.sync(() => Layer.merge(server(), NodeHttpServer.layerTest)));

const shownPullRequest = (number: number, state: PullRequestState | null) => ({
  projectId,
  repository: "acme/todo-cli",
  number,
  url: `https://github.com/acme/todo-cli/pull/${number}`,
  state,
});
const pullRequest = (
  number: number,
  state: PullRequestState | null,
  source: ThreadPullRequestLink["source"] = "agent",
): ThreadPullRequestLink => {
  const at = "2026-06-20T00:00:00.000Z";
  const branches = { headBranch: `change-${number}`, baseBranch: "main" };
  const synced = { title: "Change", ...branches, isDraft: false, updatedAt: null, syncedAt: at };
  const { repository, url } = shownPullRequest(number, state);
  const snapshot = state === null ? null : { state, ...synced };
  return {
    host: "github.com",
    repository,
    number,
    url,
    source,
    linkedAt: at,
    snapshot,
    stack: null,
  };
};
const workerFacts = (threadId: ThreadId, facts: Partial<InitiativeTask["worker"]> = {}) => ({
  threadId,
  gone: null,
  resolved: false,
  // These fixtures' workers have run nothing, unless a test starts a run.
  unfinished: true,
  pullRequests: [],
  ...facts,
});
const linear = (key: string, path: string, externalId?: string): InitiativeTaskIssue => ({
  tracker: IssueTrackerKind.make("linear"),
  key,
  url: `https://linear.app/${path}`,
  ...(externalId === undefined ? {} : { externalId }),
});

type CreateFields = Partial<Omit<InitiativeTaskCreateInput, "initiativeId" | "id">>;
type UpdateFields = Omit<InitiativeTaskUpdateInput, "initiativeId" | "id">;
type ThreadChange = Exclude<
  Extract<OrchestrationV2DomainEvent, { readonly payload: OrchestrationV2AppThread }>["type"],
  "thread.created"
>;

const useTasks = Effect.gen(function* () {
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const store = yield* InitiativeStore.InitiativeStore;
  const eventSink = yield* EventSink.EventSinkV2;
  let events = 0;
  const nextEvent = Effect.map(DateTime.now, (occurredAt) => ({
    id: EventId.make(`event:${(events += 1)}`),
    occurredAt,
  }));
  /** Saves a thread as a command would, under the event that command records. */
  const save = Effect.fn("save")(function* (type: ThreadChange, payload: OrchestrationV2AppThread) {
    const event = yield* nextEvent;
    yield* eventSink.write({ events: [{ ...event, type, threadId: payload.id, payload }] });
    return payload;
  });
  const createThread = Effect.fn("createThread")(function* (
    name: string,
    parentThreadId: ThreadId | null = null,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ) {
    const id = ThreadId.make(name);
    const payload: OrchestrationV2AppThread = {
      ...idleThreadProjection(liveThreadShell(id)).thread,
      lineage: {
        rootThreadId: parentThreadId ?? id,
        parentThreadId,
        relationshipToParent: parentThreadId === null ? null : "subagent",
      },
      ...overrides,
    };
    const event = yield* nextEvent;
    yield* eventSink.write({
      events: [{ ...event, type: "thread.created", threadId: id, payload }],
    });
    return payload;
  });
  const startRun = Effect.fn("startRun")(function* (
    threadId: ThreadId,
    overrides: Partial<OrchestrationV2Run> = {},
  ) {
    const event = yield* nextEvent;
    const payload: OrchestrationV2Run = {
      ...McpToolServer.runningRun(threadId, event.occurredAt),
      ...overrides,
    };
    yield* eventSink.write({
      events: [{ ...event, type: "run.created", threadId, runId: payload.id, payload }],
    });
    return payload;
  });
  const createInitiative = Effect.fn("createInitiative")(function* (name: string) {
    const { id: initiativeId } = yield* createThread(name);
    yield* store.insert({ id: initiativeId, goal: `Goal of ${name}` });
    const list = Effect.map(tasks.list(initiativeId), (result) => result.tasks);
    return {
      initiativeId,
      create: (id: string, input: CreateFields = {}) =>
        tasks.create({ initiativeId, id: taskId(id), title: id, ...input }),
      update: (id: string, input: UpdateFields) =>
        tasks.update({ initiativeId, id: taskId(id), ...input }),
      details: (id: string) => tasks.details({ initiativeId, id: taskId(id) }),
      list,
      order: Effect.map(list, (all) => all.map(({ id }) => id)),
    };
  });
  return { tasks, store, eventSink, nextEvent, save, createThread, startRun, createInitiative };
});

/** A client that stays subscribed: `next` is each value it is sent, `ended` why it stopped. */
const follow = Effect.fn("follow")(function* <A, E>(stream: Stream.Stream<A, E>) {
  const received = yield* Queue.unbounded<A>();
  const reading = yield* stream.pipe(
    Stream.runForEach((value) => Queue.offer(received, value)),
    Effect.forkScoped,
  );
  return { next: Queue.take(received), ended: Effect.flip(Fiber.join(reading)) };
});

const refusal = <A, R>(change: Effect.Effect<A, InitiativeTaskError, R>) =>
  Effect.map(Effect.flip(change), ({ reason, message }) => ({ reason, message }));

const markSeen = Effect.fn("markSeen")(function* (
  initiativeId: ThreadId,
  columns: ReadonlyArray<readonly [id: string, column: string | null]>,
) {
  const service = yield* InitiativeLastSeenService.InitiativeLastSeenService;
  const tasks = columns.map(([id, column]) => ({ id: taskId(id), column }));
  return yield* service.mark({ initiativeId, tasks });
});
/** What a client that connects now is sent first. */
const readLastSeen = Effect.fn("readLastSeen")(function* (initiativeId: ThreadId) {
  const service = yield* InitiativeLastSeenService.InitiativeLastSeenService;
  const [first] = yield* service.subscribe(initiativeId).pipe(Stream.take(1), Stream.runCollect);
  return first;
});

/** The initiative task tools on a real `/mcp`. */
const serveTaskTools = McpToolServer.serveTools(
  InitiativeTaskToolkit,
  InitiativeTaskHandlers.layer,
);
type Agent = Effect.Success<ReturnType<Effect.Success<typeof serveTaskTools>>>;

/** Runs a tool's handler for a thread that would not be shown the tool. */
const handleAs = (threadId: ThreadId, name: "create" | "list" | "update", input: object) =>
  McpToolServer.handleAs(
    InitiativeTaskToolkit,
    InitiativeTaskHandlers.layer,
    McpToolServer.threadCaller(threadId),
    `initiative_task_${name}`,
    input,
  );

it.effect("keeps the chosen order and sends every client each change, without descriptions", () =>
  Effect.gen(function* () {
    const { tasks, createInitiative } = yield* useTasks;
    const cleanup = yield* createInitiative("cleanup");
    const release = yield* createInitiative("release");
    yield* release.create("a");
    yield* release.create("z");
    const a = yield* cleanup.create("a", { description: "Off by a day" });
    const b = yield* cleanup.create("b");
    const { initiativeId } = cleanup;
    const clients = yield* Effect.replicateEffect(follow(tasks.subscribeList(initiativeId)), 2);
    const next = Effect.forEach(clients, (client) => client.next);
    const opened = yield* follow(tasks.subscribeDetails({ initiativeId, id: taskId("a") }));
    const at = "1970-01-01T00:00:00.000Z";
    const empty = { worker: null, issue: null, resolution: null, createdAt: at, updatedAt: at };
    expect(a).toEqual({ id: "a", title: "a", ...empty });
    expect(yield* next).toEqual([{ tasks: [a, b] }, { tasks: [a, b] }]);
    const details = { id: "a", description: "Off by a day", updatedAt: at };
    expect(yield* opened.next).toEqual(details);

    const after = (id: string | null) => ({ after: id === null ? null : taskId(id) });
    const changes = [
      [cleanup.create("c"), "a b c"],
      [cleanup.update("c", after(null)), "c a b"],
      [cleanup.update("c", after("a")), "a c b"],
      [cleanup.create("d", after("a")), "a d c b"],
      [cleanup.create("e", after(null)), "e a d c b"],
      [cleanup.update("a", after("b")), "e d c b a"],
      [cleanup.create("f"), "e d c b a f"],
    ] as const;
    for (const [change, order] of changes) {
      yield* change;
      const sent = (yield* next).map((list) => list.tasks.map(({ id }) => id).join(" "));
      expect(sent).toEqual([order, order]);
    }
    // The description comes with the task's time, so a change to anything else sends it again.
    const later = [after(null), { title: "Fix due dates" }, { description: "Off by an hour" }];
    for (const [index, change] of later.entries()) {
      yield* TestClock.setTime((index + 1) * 1_000);
      const { updatedAt } = yield* cleanup.update("a", change);
      expect(updatedAt).toBe(`1970-01-01T00:00:0${index + 1}.000Z`);
      const { description } = { ...details, ...change };
      expect(yield* opened.next).toEqual({ id: "a", description, updatedAt });
    }
    expect(yield* release.order).toEqual(["a", "z"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a repeated create adds nothing and a refused change saves none of its fields", () =>
  Effect.gen(function* () {
    const { createInitiative, createThread, save } = yield* useTasks;
    const now = yield* DateTime.now;
    const cleanup = yield* createInitiative("cleanup");
    const { initiativeId } = cleanup;
    const release = yield* createInitiative("release");
    const worker = yield* createThread("worker", initiativeId);
    const second = yield* createThread("second", initiativeId);
    const archived = yield* createThread("archived", initiativeId);
    yield* save("thread.archived", { ...archived, archivedAt: now });
    const deleted = yield* createThread("deleted", initiativeId);
    yield* save("thread.deleted", { ...deleted, deletedAt: now });
    const fork = { rootThreadId: initiativeId, parentThreadId: initiativeId } as const;
    const outsiders = [
      yield* createThread("other-initiative-worker", release.initiativeId),
      yield* createThread("worker-of-worker", worker.id),
      yield* createThread("ordinary"),
      yield* createThread("side-chat", null, {
        lineage: { ...fork, relationshipToParent: "fork" },
      }),
      yield* createThread("provider-native", initiativeId, { creationSource: "provider" }),
    ];

    const first = yield* cleanup.create("dates", { description: "Off a day", worker: worker.id });
    const other = yield* cleanup.create("export", { worker: worker.id });
    expect(yield* cleanup.create("dates", { title: "Again", after: null })).toEqual(first);
    const before = [yield* cleanup.list, yield* cleanup.details("dates")];
    expect(before).toEqual([[first, other], { ...first, description: "Off a day" }]);

    const coordinator =
      "The coordinator can't be a task's worker. Choose a thread it delegated to.";
    const limits = {
      title: "The title can be at most 200 characters.",
      description: "The description can be at most 16,000 characters.",
    };
    const script = { ...linear("ENG-1", ""), url: "javascript:alert(1)" };
    const refused: ReadonlyArray<
      [Omit<CreateFields, "issue"> & { issue?: InitiativeTaskIssue }, string, string]
    > = [
      [{ title: " \n" }, "invalid", "Enter a title for the task."],
      [{ title: "t".repeat(201) }, "too-long", limits.title],
      [{ description: "d".repeat(16_001) }, "too-long", limits.description],
      [{ after: taskId("x") }, "not-found", "The task to place this one after was not found."],
      [{ issue: script }, "invalid", "Enter the issue's full web address."],
      [{ worker: initiativeId }, "invalid", coordinator],
      [{ worker: deleted.id }, "invalid", MESSAGES.noThread],
      [{ worker: ThreadId.make("unknown") }, "invalid", MESSAGES.noThread],
      ...outsiders.map(({ id }): [CreateFields, string, string] => [
        { worker: id },
        "invalid",
        MESSAGES.notAWorker,
      ]),
    ];
    const valid = { title: "Changed", description: "Changed" };
    for (const [input, reason, message] of refused) {
      const update = cleanup.update("dates", { ...valid, resolution: "done", ...input });
      const create = cleanup.create("new", { ...valid, ...input });
      expect([yield* refusal(update), yield* refusal(create)]).toEqual([
        { reason, message },
        { reason, message },
      ]);
    }
    expect(yield* refusal(cleanup.update("x", valid))).toEqual({
      reason: "not-found",
      message: "Task not found.",
    });
    expect([yield* cleanup.list, yield* cleanup.details("dates")]).toEqual(before);

    const linkTo = (id: ThreadId | null) =>
      Effect.map(cleanup.update("dates", { worker: id }), (task) => task.worker);
    expect(yield* linkTo(second.id)).toEqual(workerFacts(second.id));
    expect(yield* linkTo(archived.id)).toEqual(workerFacts(archived.id, { gone: "archived" }));
    expect(yield* linkTo(null)).toBeNull();
    expect((yield* cleanup.list)[1]).toEqual(other);

    const longest = { title: "t".repeat(200), description: "d".repeat(16_000) };
    // Two people saving different fields at once both keep their change.
    const edits = [{ title: longest.title }, { description: longest.description }];
    yield* Effect.forEach(edits, (edit) => cleanup.update("dates", edit), {
      concurrency: "unbounded",
    });
    expect(yield* cleanup.details("dates")).toEqual({ ...first, worker: null, ...longest });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an initiative holds 500 tasks, and agents read them 100 at a time", () =>
  Effect.gen(function* () {
    const { createInitiative } = yield* useTasks;
    const cleanup = yield* createInitiative("cleanup");
    const ids = Array.from({ length: 500 }, (_, index) => `task-${index}`);
    yield* Effect.forEach(ids, (id) => cleanup.create(id), { discard: true });
    yield* cleanup.update("task-0", { resolution: "canceled" });
    expect(yield* refusal(cleanup.create("one-more"))).toEqual({
      reason: "invalid",
      message: "An initiative can have at most 500 tasks.",
    });
    expect((yield* cleanup.create("task-499")).id).toBe("task-499");
    expect(yield* cleanup.order).toEqual(ids);
    const release = yield* createInitiative("release");
    expect((yield* release.create("a")).id).toBe("a");

    const all = yield* cleanup.list;
    const lead = yield* (yield* serveTaskTools)(cleanup.initiativeId);
    const firstPage = { tasks: all.slice(0, 100), total: 500, nextOffset: 100 };
    expect(yield* lead.call("initiative_task_list", {})).toEqual(firstPage);
    const lastPage = { tasks: all.slice(400), total: 500 };
    expect(yield* lead.call("initiative_task_list", { offset: 400 })).toEqual(lastPage);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("every task of a worker follows that worker's own thread, also once it is gone", () =>
  Effect.gen(function* () {
    const { tasks, createInitiative, createThread, save } = yield* useTasks;
    const now = yield* DateTime.now;
    const cleanup = yield* createInitiative("cleanup");
    let worker = yield* createThread("worker", cleanup.initiativeId);
    const { id } = worker;
    const other = yield* createThread("other", cleanup.initiativeId);
    yield* cleanup.create("dates");
    yield* cleanup.create("export");
    yield* cleanup.create("docs", { worker: other.id });
    const client = yield* follow(tasks.subscribeList(cleanup.initiativeId));
    const workers = Effect.map(client.next, (list) => list.tasks.map((task) => task.worker));
    const docs = workerFacts(other.id);
    expect(yield* workers).toEqual([null, null, docs]);
    // Linked only after the client subscribed.
    yield* cleanup.update("dates", { worker: id });
    expect(yield* workers).toEqual([workerFacts(id), null, docs]);
    yield* cleanup.update("export", { worker: id });
    expect(yield* workers).toEqual([workerFacts(id), workerFacts(id), docs]);

    const onBranch = (number: number) => {
      const { state: _state, ...branchPullRequest } = shownPullRequest(number, null);
      return { branchPullRequest };
    };
    const links = [
      pullRequest(12, "merged"),
      pullRequest(13, "open"),
      pullRequest(14, "open", "stack-dismissed"),
      pullRequest(15, null),
    ];
    const merged = shownPullRequest(12, "merged");
    const linked = [merged, shownPullRequest(13, "open"), shownPullRequest(15, null)];
    const landed = { pullRequests: [links[0]!], branchPullRequest: null };
    const settled = { settledOverride: "settled", settledAt: now } as const;
    const reopened = { settledOverride: "active", settledAt: null } as const;
    const changes: ReadonlyArray<
      [ThreadChange, Partial<OrchestrationV2AppThread>, Parameters<typeof workerFacts>[1]]
    > = [
      // The branch's own pull request was unlinked, so it stays hidden.
      [
        "thread.pull-request-synced",
        { pullRequests: links, ...onBranch(14) },
        { pullRequests: linked },
      ],
      [
        "thread.metadata-updated",
        onBranch(16),
        { pullRequests: [...linked, shownPullRequest(16, null)] },
      ],
      ["thread.pull-request-synced", landed, { pullRequests: [merged] }],
      ["thread.settled", settled, { resolved: true, pullRequests: [merged] }],
      // Pinning a resolved thread reopens it.
      ["thread.pinned", { ...reopened, pinnedAt: now }, { pullRequests: [merged] }],
      ["thread.settled", settled, { resolved: true, pullRequests: [merged] }],
      ["thread.unsettled", reopened, { pullRequests: [merged] }],
      ["thread.archived", { archivedAt: now }, { gone: "archived", pullRequests: [merged] }],
      ["thread.unarchived", { archivedAt: null }, { pullRequests: [merged] }],
      ["thread.deleted", { deletedAt: now }, { gone: "deleted", pullRequests: [merged] }],
    ];
    for (const [type, change, facts] of changes) {
      worker = yield* save(type, { ...worker, ...change });
      expect(yield* workers, type).toEqual([workerFacts(id, facts), workerFacts(id, facts), docs]);
    }
    const kept = yield* cleanup.update("dates", { worker: id, title: "Fix due dates" });
    expect(kept.worker).toEqual(workerFacts(id, { gone: "deleted", pullRequests: [merged] }));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/** Writes a worker's history as the orchestrator records it. */
const useHistory = Effect.gen(function* () {
  const fixtures = yield* useTasks;
  const { eventSink, nextEvent, startRun } = fixtures;
  const minute = (count: number) => DateTime.makeUnsafe(count * 60_000);
  const runId = (worker: ThreadId, ordinal: number) => RunId.make(`run ${ordinal}:${worker}`);
  const isGoing = (status: OrchestrationV2Run["status"]) =>
    ["queued", "preparing", "starting", "running", "waiting"].includes(status);
  /** `endedAt` is in minutes. By default runs end in the order they were sent. */
  const addRun = (
    threadId: ThreadId,
    ordinal: number,
    status: OrchestrationV2Run["status"],
    endedAt = ordinal,
    overrides: Partial<OrchestrationV2Run> = {},
  ) =>
    startRun(threadId, {
      id: runId(threadId, ordinal),
      ordinal,
      userMessageId: MessageId.make(`message ${ordinal}:${threadId}`),
      status,
      startedAt: status === "queued" ? null : minute(0),
      completedAt: isGoing(status) ? null : minute(endedAt),
      ...overrides,
    });
  const saveRun = Effect.fn("saveRun")(function* (payload: OrchestrationV2Run) {
    const event = yield* nextEvent;
    const { threadId } = payload;
    yield* eventSink.write({ events: [{ ...event, type: "run.updated", threadId, payload }] });
  });
  const saveItem = Effect.fn("saveItem")(function* (payload: OrchestrationV2TurnItem) {
    const event = yield* nextEvent;
    const { threadId } = payload;
    yield* eventSink.write({
      events: [{ ...event, type: "turn-item.updated", threadId, payload }],
    });
  });
  const itemOf = (threadId: ThreadId, ordinal: number, kind: string) => ({
    id: TurnItemId.make(`${kind}:${runId(threadId, ordinal)}`),
    threadId,
    runId: runId(threadId, ordinal),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "completed" as const,
    startedAt: minute(0),
    completedAt: minute(0),
    updatedAt: minute(0),
  });
  /** A stop recorded on run `on`. With `ended` it came after run `named`. */
  const stop = (
    threadId: ThreadId,
    on: number,
    ended?: "waiting" | "leftover",
    named = on,
    status: OrchestrationV2TurnItem["status"] = "completed",
  ) =>
    saveItem({
      ...itemOf(threadId, on, "stop"),
      type: "run_interrupt_request",
      status,
      message: "Stopped by user",
      ...(ended === undefined ? {} : { afterTurn: { runId: runId(threadId, named), ended } }),
    });
  /** Run `ordinal`'s message: `/compact`, sent by T3 Code itself or typed by the user. */
  const compactMessage = Effect.fn("compactMessage")(function* (
    threadId: ThreadId,
    ordinal: number,
    sender: "T3 Code" | "user",
  ) {
    const event = yield* nextEvent;
    yield* eventSink.write({
      events: [
        {
          ...event,
          type: "message.updated",
          threadId,
          payload: {
            id: MessageId.make(`message ${ordinal}:${threadId}`),
            threadId,
            runId: runId(threadId, ordinal),
            nodeId: null,
            role: "user",
            text: "/compact",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            ...(sender === "user" ? {} : { idleCompaction: "onReturn" }),
            createdAt: minute(0),
            updatedAt: minute(0),
          },
        },
      ],
    });
  });
  return { ...fixtures, addRun, saveRun, saveItem, itemOf, stop, compactMessage };
});

it.effect("a worker is unfinished when the last turn that really ran was cut short", () =>
  Effect.gen(function* () {
    const { createInitiative, createThread, addRun, stop, compactMessage, saveItem, itemOf } =
      yield* useHistory;
    const cleanup = yield* createInitiative("cleanup");
    type History = (
      worker: ThreadId,
    ) => ReadonlyArray<Effect.Effect<unknown, EventSink.EventSinkV2Error>>;
    const neverStarted = { startedAt: null };
    const lastTurns: ReadonlyArray<[string, boolean, History]> = [
      ["none", true, () => []],
      ["completed", false, (worker) => [addRun(worker, 1, "completed")]],
      ["interrupted", true, (worker) => [addRun(worker, 1, "interrupted")]],
      ["failed", true, (worker) => [addRun(worker, 1, "failed")]],
      ["cancelled after starting", true, (worker) => [addRun(worker, 1, "cancelled")]],
      ["rolled back", true, (worker) => [addRun(worker, 1, "rolled_back")]],
      ["preparing", false, (worker) => [addRun(worker, 1, "preparing")]],
      ["starting", false, (worker) => [addRun(worker, 1, "starting")]],
      ["running", false, (worker) => [addRun(worker, 1, "running")]],
      ["waiting", false, (worker) => [addRun(worker, 1, "waiting")]],
    ];
    const cases: ReadonlyArray<[string, boolean, History]> = [
      ...lastTurns.flatMap(([name, unfinished, history]): typeof lastTurns => [
        [name, unfinished, history],
        [
          `${name}, then a message cancelled before it started`,
          unfinished,
          (worker) => [...history(worker), addRun(worker, 2, "cancelled", 9, neverStarted)],
        ],
        [
          `${name}, then a held message`,
          unfinished,
          (worker) => [...history(worker), addRun(worker, 2, "queued", 9, { queueHeld: true })],
        ],
      ]),
      ...(
        [
          ["completed", ["waiting"], true],
          ["completed", ["leftover"], false],
          ["completed", ["waiting", "leftover"], true],
          ["completed", ["leftover", "waiting"], true],
          ["interrupted", ["waiting"], true],
          ["interrupted", ["leftover"], false],
          ["interrupted", ["waiting", "leftover"], true],
          ["interrupted", ["leftover", "waiting"], true],
          ["failed", ["leftover"], true],
          ["cancelled", ["leftover"], true],
          ["rolled_back", ["leftover"], true],
          ["running", ["waiting"], false],
        ] as const
      ).map(([status, [onFollowUp, onTurn], unfinished]): (typeof lastTurns)[number] => [
        `${status}, stopped: ${onFollowUp}${onTurn === undefined ? "" : `, then ${onTurn}`}`,
        unfinished,
        (worker) => [
          addRun(worker, 1, status),
          addRun(worker, 2, "cancelled", 9, neverStarted),
          stop(worker, 2, onFollowUp, 1),
          ...(onTurn === undefined ? [] : [stop(worker, 1, onTurn)]),
        ],
      ]),
      [
        "completed, then a turn cancelled after starting",
        true,
        (worker) => [addRun(worker, 1, "completed"), addRun(worker, 2, "cancelled")],
      ],
      [
        "completed although a stop came mid-turn",
        false,
        (worker) => [addRun(worker, 1, "completed"), stop(worker, 1)],
      ],
      [
        "interrupted by a stop mid-turn",
        true,
        (worker) => [addRun(worker, 1, "interrupted"), stop(worker, 1)],
      ],
      [
        "completed, waiting stop withdrawn",
        false,
        (worker) => [addRun(worker, 1, "completed"), stop(worker, 1, "waiting", 1, "cancelled")],
      ],
      [
        "interrupted, leftover stop withdrawn",
        true,
        (worker) => [addRun(worker, 1, "interrupted"), stop(worker, 1, "leftover", 1, "cancelled")],
      ],
      [
        "completed, an earlier turn stopped while waiting",
        false,
        (worker) => [
          addRun(worker, 1, "completed"),
          addRun(worker, 2, "completed"),
          addRun(worker, 3, "cancelled", 9, neverStarted),
          stop(worker, 3, "waiting", 1),
        ],
      ],
      [
        "interrupted, an earlier turn stopped with leftovers",
        true,
        (worker) => [
          addRun(worker, 1, "completed"),
          addRun(worker, 2, "interrupted"),
          stop(worker, 1, "leftover"),
        ],
      ],
      [
        "interrupted last, sent before the one that completed",
        true,
        (worker) => [addRun(worker, 1, "interrupted", 5), addRun(worker, 2, "completed", 3)],
      ],
      [
        "completed last, sent before the one that was interrupted",
        false,
        (worker) => [addRun(worker, 1, "completed", 5), addRun(worker, 2, "interrupted", 3)],
      ],
      [
        "running, sent before the one that was interrupted",
        false,
        (worker) => [addRun(worker, 1, "running"), addRun(worker, 2, "interrupted", 3)],
      ],
      [
        "both ended at once, the one sent last was interrupted",
        true,
        (worker) => [addRun(worker, 1, "completed", 5), addRun(worker, 2, "interrupted", 5)],
      ],
      [
        "interrupted, then T3 Code failed to compact",
        true,
        (worker) => [
          addRun(worker, 1, "interrupted"),
          compactMessage(worker, 2, "T3 Code"),
          addRun(worker, 2, "completed"),
          saveItem({
            ...itemOf(worker, 2, "compaction"),
            type: "compaction",
            status: "failed",
            driver: null,
          }),
        ],
      ],
      ...(
        [
          ["interrupted", "T3 Code", "completed", true],
          ["completed", "T3 Code", "interrupted", false],
          ["interrupted", "user", "completed", false],
        ] as const
      ).map(([status, sender, compaction, unfinished]): (typeof lastTurns)[number] => [
        `${status}, then /compact by ${sender} ${compaction}`,
        unfinished,
        (worker) => [
          addRun(worker, 1, status),
          compactMessage(worker, 2, sender),
          addRun(worker, 2, compaction),
          addRun(worker, 3, "cancelled", 9, neverStarted),
        ],
      ]),
    ];
    for (const [name, , history] of cases) {
      const { id: worker } = yield* createThread(name, cleanup.initiativeId);
      yield* Effect.all(history(worker));
      yield* cleanup.create(name, { worker });
    }
    expect(
      Object.fromEntries((yield* cleanup.list).map(({ id, worker }) => [id, worker?.unfinished])),
    ).toEqual(Object.fromEntries(cases.map(([name, unfinished]) => [name, unfinished])));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a worker's ended turn reaches the list by itself, and its steps do not re-read it", () =>
  Effect.gen(function* () {
    const { tasks, createInitiative, createThread, addRun, saveRun, saveItem, itemOf, stop } =
      yield* useHistory;
    const cleanup = yield* createInitiative("cleanup");
    const { id: worker } = yield* createThread("worker", cleanup.initiativeId);
    yield* cleanup.create("dates", { worker });
    let reads = 0;
    const tracer = Tracer.make({
      span: (options) => {
        if (options.name === "InitiativeTaskService.list") reads += 1;
        return new Tracer.NativeSpan(options);
      },
    });
    const client = yield* follow(tasks.subscribeList(cleanup.initiativeId)).pipe(
      Effect.withTracer(tracer),
    );
    const shown = Effect.map(client.next, (list) => [list.tasks[0]?.worker?.unfinished, reads]);
    expect(yield* shown).toEqual([true, 1]);
    const first = yield* addRun(worker, 1, "running");
    expect(yield* shown).toEqual([false, 2]);

    // Events of one type arrive in order, so a step that re-read the list would show in the count.
    yield* Effect.replicateEffect(saveRun(first), 3);
    const ended = { completedAt: yield* DateTime.now };
    yield* saveRun({ ...first, ...ended, status: "interrupted" });
    expect(yield* shown).toEqual([true, 3]);
    yield* addRun(worker, 2, "completed");
    expect(yield* shown).toEqual([false, 4]);
    const step = { type: "reasoning", streaming: false } as const;
    for (const text of ["Reading", "Reading store.js", "Reading store.js and dates.js"]) {
      yield* saveItem({ ...itemOf(worker, 2, "step"), ...step, text });
    }
    yield* stop(worker, 2, "waiting");
    expect(yield* shown).toEqual([true, 5]);
    const third = yield* addRun(worker, 3, "completed");
    expect(yield* shown).toEqual([false, 6]);
    yield* saveRun({ ...third, status: "rolled_back" });
    expect(yield* shown).toEqual([true, 7]);
    const fourth = yield* addRun(worker, 4, "running");
    expect(yield* shown).toEqual([false, 8]);
    yield* saveRun({ ...fourth, status: "cancelled", completedAt: third.completedAt });
    expect(yield* shown).toEqual([true, 9]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("finishing leaves the worker alone, and only an archive closes the list to changes", () =>
  Effect.gen(function* () {
    const { store, eventSink, createInitiative, createThread, startRun } = yield* useTasks;
    const initiatives = yield* InitiativeService.InitiativeService;
    const cleanup = yield* createInitiative("cleanup");
    const worker = yield* createThread("worker", cleanup.initiativeId);
    yield* startRun(worker.id);
    const task = yield* cleanup.create("dates", { worker: worker.id });
    const sequence = yield* eventSink.latestSequence();
    const steps = [
      [60_000, "done", { outcome: "done", at: "1970-01-01T00:01:00.000Z" }],
      [120_000, "done", { outcome: "done", at: "1970-01-01T00:01:00.000Z" }],
      [180_000, "canceled", { outcome: "canceled", at: "1970-01-01T00:03:00.000Z" }],
      [240_000, null, null],
    ] as const;
    for (const [time, outcome, resolution] of steps) {
      yield* TestClock.setTime(time);
      const { updatedAt: _updatedAt, ...changed } = yield* cleanup.update("dates", {
        resolution: outcome,
      });
      const { updatedAt: _createdAt, ...unchanged } = task;
      expect(changed).toEqual({ ...unchanged, resolution });
    }
    expect(yield* eventSink.latestSequence()).toBe(sequence);

    const release = yield* createInitiative("release");
    const id = release.initiativeId;
    yield* release.create("dates", { description: "Off by a day" });
    yield* initiatives.changeStatus({ id, action: "pause" });
    yield* release.create("export", { after: null });
    yield* release.update("dates", { resolution: "canceled" });
    yield* markSeen(id, [["dates", "working"]]);
    const read = Effect.all([release.list, release.details("dates"), readLastSeen(id)]);
    const saved = yield* read;
    expect(saved[0].map((row) => row.resolution?.outcome)).toEqual([undefined, "canceled"]);
    expect(saved[2]).toEqual({
      lastSeen: { at: "1970-01-01T00:04:00.000Z", tasks: [{ id: "dates", column: "working" }] },
    });
    yield* TestClock.setTime(300_000);
    const expectReadOnly = Effect.gen(function* () {
      const refused = { reason: "wrong-status", message: MESSAGES.archived };
      expect(yield* refusal(release.create("docs"))).toEqual(refused);
      expect(yield* refusal(release.update("dates", { title: "Changed" }))).toEqual(refused);
      expect(yield* refusal(markSeen(id, [["dates", "canceled"]]))).toEqual(refused);
      expect(yield* read).toEqual(saved);
    });
    // An archive still waiting for the running work to stop.
    yield* store.setArchiving(id, true);
    yield* expectReadOnly;
    yield* store.setArchiving(id, false);
    yield* initiatives.changeStatus({ id, action: "archive" });
    yield* expectReadOnly;
    yield* initiatives.changeStatus({ id, action: "unarchive" });
    expect(yield* read).toEqual(saved);
    expect((yield* release.update("dates", { resolution: null })).resolution).toBeNull();
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "deleting an initiative hides its tasks at once and takes no more, others keep theirs",
  () =>
    Effect.gen(function* () {
      const { tasks, createInitiative } = yield* useTasks;
      const initiatives = yield* InitiativeService.InitiativeService;
      const cleanup = yield* createInitiative("cleanup");
      const release = yield* createInitiative("release");
      const { initiativeId } = cleanup;
      yield* cleanup.create("dates");
      const kept = yield* release.create("dates", { title: "Tag v2" });
      const list = yield* follow(tasks.subscribeList(initiativeId));
      const opened = yield* follow(tasks.subscribeDetails({ initiativeId, id: taskId("dates") }));
      yield* markSeen(initiativeId, [["dates", "todo"]]);
      const keptSeen = yield* markSeen(release.initiativeId, [["dates", "working"]]);
      const { subscribe } = yield* InitiativeLastSeenService.InitiativeLastSeenService;
      const seen = yield* follow(subscribe(initiativeId));
      yield* Effect.all([list.next, opened.next, seen.next]);

      yield* initiatives.delete(initiativeId);
      const gone = { reason: "not-found", message: "Initiative not found." };
      expect(yield* refusal(cleanup.list)).toEqual(gone);
      expect(yield* refusal(cleanup.details("dates"))).toEqual(gone);
      expect(yield* refusal(cleanup.create("export"))).toEqual(gone);
      expect(yield* refusal(cleanup.update("dates", { title: "Changed" }))).toEqual(gone);
      for (const id of [initiativeId, ThreadId.make("never-existed")]) {
        expect(yield* refusal(readLastSeen(id))).toEqual(gone);
        expect(yield* refusal(markSeen(id, [["dates", "done"]]))).toEqual(gone);
      }
      const ended = [yield* list.ended, yield* opened.ended, yield* seen.ended];
      expect(ended).toMatchObject([gone, gone, gone]);
      expect(yield* release.list).toEqual([kept]);
      expect(yield* readLastSeen(release.initiativeId)).toEqual({ lastSeen: keptSeen });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("one issue is on one task per initiative, however its address ends", () =>
  Effect.gen(function* () {
    const { createInitiative } = yield* useTasks;
    const cleanup = yield* createInitiative("cleanup");
    const release = yield* createInitiative("release");
    const issue = linear("ENG-123", "acme/issue/ENG-123/fix-dates", "uuid-1");
    yield* cleanup.create("dates", { title: "Fix due dates", issue });
    yield* cleanup.create("export");
    const renamed = linear("ENG-123", "acme/issue/ENG-123/renamed");
    const duplicates = [
      issue,
      renamed,
      linear("ENG-123", "acme/issue/ENG-123/eng-123"),
      linear("ENG-123", "acme/issue/ENG-123?view=board#comment"),
      // The issue moved to another workspace address, but it is the same one.
      linear("ENG-123", "acme-inc/issue/ENG-123", "uuid-1"),
    ];
    const refused = {
      reason: "invalid",
      message: 'ENG-123 is already on the task "Fix due dates".',
    };
    for (const duplicate of duplicates) {
      expect(yield* refusal(cleanup.create("new", { issue: duplicate }))).toEqual(refused);
      expect(yield* refusal(cleanup.update("export", { issue: duplicate }))).toEqual(refused);
    }
    // Which of its two keys the message names is open once a move to another team changed it.
    const moved = linear("OPS-9", "acme/issue/OPS-9/fix-dates", "uuid-1");
    expect((yield* refusal(cleanup.update("export", { issue: moved }))).message).toMatch(
      /^(ENG-123|OPS-9) is already on the task "Fix due dates"\.$/,
    );
    expect((yield* cleanup.list).map((task) => task.issue)).toEqual([issue, null]);

    // Naming the same issue again without its permanent id does not lose the id.
    expect((yield* cleanup.update("dates", { issue: renamed })).issue).toEqual({
      ...renamed,
      externalId: "uuid-1",
    });
    const corrected = { ...renamed, externalId: "uuid-2" };
    expect((yield* cleanup.update("dates", { issue: corrected })).issue).toEqual(corrected);
    for (const different of [
      linear("ENG-7", "acme/issue/ENG-7/add-json", "uuid-7"),
      linear("ENG-123", "globex/issue/ENG-123/fix-dates"),
      linear("ENG-1234", "acme/issue/ENG-1234/fix-dates"),
      { ...renamed, tracker: IssueTrackerKind.make("jira") },
    ]) {
      expect((yield* cleanup.update("export", { issue: different })).issue).toEqual(different);
    }
    expect((yield* release.create("dates", { issue: renamed })).issue).toEqual(renamed);
    // The owner is named like the key: only what follows a Linear key is a title.
    for (const [kind, address] of [
      ["github", "github.com/123/repo-a/issues/123"],
      ["github", "github.com/123/repo-b/issues/123"],
      ["gitlab", "gitlab.com/group/sub/repo-a/-/issues/123"],
      ["gitlab", "gitlab.com/group/sub/repo-b/-/issues/123"],
    ] as const) {
      const issue = {
        tracker: IssueTrackerKind.make(kind),
        key: "123",
        url: `https://${address}`,
      };
      expect((yield* release.create(address, { issue })).issue).toEqual(issue);
    }
    yield* cleanup.update("dates", { issue: null });
    expect((yield* cleanup.update("export", { issue: renamed })).issue).toEqual(renamed);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("of several agents adding one issue at once, only the first gets it", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const { createInitiative } = yield* useTasks;
      const cleanup = yield* createInitiative("cleanup");
      const issue = linear("ENG-123", "acme/issue/ENG-123");
      const results = yield* Effect.forEach(
        ["a", "b", "c", "d", "e", "f"],
        (id) => Effect.result(cleanup.create(id, { issue })),
        { concurrency: "unbounded" },
      );
      const saved = yield* cleanup.list;
      expect(saved).toHaveLength(1);
      const refused = results.flatMap((result) =>
        Result.isFailure(result) ? [result.failure.message] : [],
      );
      expect(refused).toEqual(
        Array(5).fill(`ENG-123 is already on the task "${saved[0]!.title}".`),
      );
    }).pipe(Effect.provide(server({ databaseLayer: yield* fileDatabase })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "marking as seen replaces what every client is sent and keeps an unknown task's column",
  () =>
    Effect.gen(function* () {
      const { createInitiative } = yield* useTasks;
      const { subscribe } = yield* InitiativeLastSeenService.InitiativeLastSeenService;
      const cleanup = yield* createInitiative("cleanup");
      const release = yield* createInitiative("release");
      const { initiativeId } = cleanup;
      const clients = yield* Effect.replicateEffect(follow(subscribe(initiativeId)), 2);
      const next = Effect.forEach(clients, (client) => client.next);
      expect(yield* next).toEqual([{ lastSeen: null }, { lastSeen: null }]);

      yield* TestClock.setTime(60_000);
      const first = yield* markSeen(initiativeId, [
        ["a", "working"],
        ["b", "queued"],
        ["__proto__", "needs-you"],
        ["newer", "column-of-a-newer-version"],
        ["not-sent-again", "done"],
        ["unknown", null],
      ]);
      expect(first).toEqual({
        at: "1970-01-01T00:01:00.000Z",
        tasks: [
          { id: "a", column: "working" },
          { id: "b", column: "queued" },
          { id: "__proto__", column: "needs-you" },
          { id: "newer", column: "column-of-a-newer-version" },
          { id: "not-sent-again", column: "done" },
        ],
      });
      expect(yield* next).toEqual([{ lastSeen: first }, { lastSeen: first }]);

      yield* TestClock.setTime(120_000);
      const other = yield* markSeen(release.initiativeId, [
        ["a", "canceled"],
        ["constructor", "todo"],
      ]);
      yield* cleanup.create("a");
      yield* cleanup.update("a", { resolution: "done" });
      expect(yield* readLastSeen(initiativeId)).toEqual({ lastSeen: first });

      yield* TestClock.setTime(180_000);
      const second = yield* markSeen(initiativeId, [
        ["newer", null],
        ["__proto__", null],
        ["constructor", null],
        ["b", "in-review"],
        ["a", null],
      ]);
      expect(second).toEqual({
        at: "1970-01-01T00:03:00.000Z",
        tasks: [
          { id: "newer", column: "column-of-a-newer-version" },
          { id: "__proto__", column: "needs-you" },
          { id: "b", column: "in-review" },
          { id: "a", column: "working" },
        ],
      });
      expect(yield* next).toEqual([{ lastSeen: second }, { lastSeen: second }]);
      expect(yield* readLastSeen(release.initiativeId)).toEqual({ lastSeen: other });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a mark that can't be saved says why and leaves the snapshot as it was", () =>
  Effect.gen(function* () {
    const { createInitiative } = yield* useTasks;
    const sql = yield* SqlClient.SqlClient;
    const { initiativeId } = yield* createInitiative("cleanup");
    const columns = (count: number, column: string) =>
      Array.from({ length: count }, (_, index) => [`task-${index}`, column] as const);
    const lastSeen = yield* markSeen(initiativeId, columns(500, "working"));
    yield* TestClock.setTime(60_000);
    expect(yield* refusal(markSeen(initiativeId, columns(501, "done")))).toEqual({
      reason: "invalid",
      message: "An initiative can have at most 500 tasks.",
    });
    expect(yield* readLastSeen(initiativeId)).toEqual({ lastSeen });

    yield* sql`PRAGMA query_only = ON`;
    const unsaved = yield* refusal(markSeen(initiativeId, columns(1, "done")));
    const unread = yield* refusal(readLastSeen(initiativeId));
    yield* sql`PRAGMA query_only = OFF`;
    expect(yield* readLastSeen(initiativeId)).toEqual({ lastSeen });
    const readOnly =
      "The T3 Code server database is read-only (SQLITE_READONLY). On the machine running the server, check that its data directory is writable and its disk is mounted read-write, then retry.";
    expect([unsaved, unread]).toEqual([
      { reason: "failed", message: `Could not save what you last saw. ${readOnly}` },
      { reason: "failed", message: `Could not read what you last saw. ${readOnly}` },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a change is sent to the others although its sender left as it was saved", () => {
  let leaveOnceSaved = false;
  // Interrupts the sender between the commit and whatever follows it.
  const databaseLayer = Layer.effect(
    SqlClient.SqlClient,
    Effect.map(SqlClient.SqlClient, (sql) => {
      const withTransaction: typeof sql.withTransaction = (change) =>
        Effect.tap(sql.withTransaction(change), () =>
          Effect.withFiber((fiber) => {
            if (leaveOnceSaved) fiber.interruptUnsafe();
            leaveOnceSaved = false;
            return Effect.void;
          }),
        );
      return new Proxy(sql, {
        get: (target, property) =>
          property === "withTransaction" ? withTransaction : Reflect.get(target, property),
      });
    }),
  ).pipe(Layer.provide(SqlitePersistence.layerMemory), Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const { tasks, createInitiative } = yield* useTasks;
    const cleanup = yield* createInitiative("cleanup");
    const other = yield* follow(tasks.subscribeList(cleanup.initiativeId));
    expect(yield* other.next).toEqual({ tasks: [] });
    leaveOnceSaved = true;
    const sender = yield* Effect.forkScoped(cleanup.create("dates"));
    expect(Exit.hasInterrupts(yield* Fiber.await(sender))).toBe(true);
    const saved = yield* cleanup.list;
    expect(saved.map(({ id }) => id)).toEqual(["dates"]);
    expect(yield* other.next).toEqual({ tasks: saved });

    const { subscribe } = yield* InitiativeLastSeenService.InitiativeLastSeenService;
    const otherSeen = yield* follow(subscribe(cleanup.initiativeId));
    expect(yield* otherSeen.next).toEqual({ lastSeen: null });
    leaveOnceSaved = true;
    const marker = yield* Effect.forkScoped(markSeen(cleanup.initiativeId, [["dates", "todo"]]));
    expect(Exit.hasInterrupts(yield* Fiber.await(marker))).toBe(true);
    expect(yield* otherSeen.next).toEqual({
      lastSeen: { at: "1970-01-01T00:00:00.000Z", tasks: [{ id: "dates", column: "todo" }] },
    });
  }).pipe(Effect.scoped, Effect.provide(server({ databaseLayer })));
});

it.effect("a restarted server has every task as it was", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const initiativeId = ThreadId.make("cleanup");
    const read = Effect.gen(function* () {
      const tasks = yield* InitiativeTaskService.InitiativeTaskService;
      const dates = yield* tasks.details({ initiativeId, id: taskId("dates") });
      return {
        ...(yield* tasks.list(initiativeId)),
        dates,
        seen: yield* readLastSeen(initiativeId),
      };
    });
    const before = yield* Effect.gen(function* () {
      const { createInitiative, createThread } = yield* useTasks;
      const cleanup = yield* createInitiative("cleanup");
      const worker = (yield* createThread("worker", initiativeId)).id;
      const issue = linear("ENG-123", "acme/issue/ENG-123", "uuid-1");
      yield* cleanup.create("dates", { description: "Off by a day", worker, issue });
      yield* cleanup.create("export", { after: null });
      yield* cleanup.update("dates", { resolution: "done" });
      const seen = { at: "1970-01-01T00:00:00.000Z", tasks: [{ id: "dates", column: "done" }] };
      // Of two marks at once, the one that doesn't know the column must not bring back the old one.
      for (const columns of [
        ["done", null],
        [null, "done"],
      ]) {
        yield* markSeen(initiativeId, [["dates", "working"]]);
        yield* Effect.forEach(columns, (column) => markSeen(initiativeId, [["dates", column]]), {
          concurrency: "unbounded",
        });
        expect(yield* readLastSeen(initiativeId)).toEqual({ lastSeen: seen });
      }
      return yield* read;
    }).pipe(Effect.provide(server({ databaseLayer })));
    expect(before.dates).toEqual({ ...before.tasks[1], description: "Off by a day" });
    expect(before.seen).toEqual({
      lastSeen: { at: "1970-01-01T00:00:00.000Z", tasks: [{ id: "dates", column: "done" }] },
    });
    expect(yield* read.pipe(Effect.provide(server({ databaseLayer })))).toEqual(before);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "the coordinator changes its own tasks, its workers only read them, nobody else can",
  () =>
    Effect.gen(function* () {
      const { store, createInitiative, createThread, startRun } = yield* useTasks;
      const cleanup = yield* createInitiative("cleanup");
      const release = yield* createInitiative("release");
      const worker = yield* createThread("worker", cleanup.initiativeId);
      const nested = yield* createThread("nested", worker.id);
      const releaseWorker = yield* createThread("release-worker", release.initiativeId);
      const ordinary = yield* createThread("ordinary");
      const callers = [
        cleanup.initiativeId,
        release.initiativeId,
        worker.id,
        nested.id,
        ordinary.id,
      ];
      yield* Effect.forEach(callers, (caller) => startRun(caller));
      const [lead, otherLead, helper, nestedHelper, stranger] = yield* Effect.forEach(
        callers,
        yield* serveTaskTools,
      ).pipe(Effect.map((agents) => agents as [Agent, Agent, Agent, Agent, Agent]));
      const reads = ["initiative_task_list", "initiative_task_read"];
      const all = ["initiative_task_create", ...reads, "initiative_task_update"];
      expect(yield* lead.tools).toEqual(all);
      expect([yield* helper.tools, yield* nestedHelper.tools]).toEqual([reads, reads]);
      expect(yield* stranger.tools).toEqual([]);
      expect(yield* lead.outputs).toContain('"resolution"');
      expect(yield* lead.outputs).not.toContain('"plan"');
      const clearable = ["after", "issue", "resolution", "worker"];
      expect(yield* lead.clearable("initiative_task_update")).toEqual(clearable);

      const create = (agent: Agent, input: object) =>
        Effect.map(agent.call("initiative_task_create", input), (task) => task as InitiativeTask);
      const dates = { title: "Fix due dates", description: "Off by a day", clientRequestId: "1" };
      const created = yield* create(lead, dates);
      expect(yield* create(lead, dates)).toEqual(created);
      // The same request id from another coordinator is another request.
      const foreign = yield* create(otherLead, { title: "Tag v2", clientRequestId: "1" });
      const added = yield* create(lead, { title: "Add --json", worker: worker.id, after: null });
      expect([yield* cleanup.list, yield* release.list]).toEqual([[added, created], [foreign]]);
      expect(added.worker).toEqual(workerFacts(worker.id, { unfinished: false }));

      const update = (input: object) =>
        lead.call("initiative_task_update", { id: added.id, ...input });
      const resolution = { outcome: "done", at: "1970-01-01T00:00:00.000Z" };
      expect(yield* update({ resolution: "done", after: created.id })).toEqual({
        ...added,
        resolution,
      });
      expect(yield* cleanup.order).toEqual([created.id, added.id]);
      const cleared = { ...added, worker: null };
      expect(yield* update({ resolution: null, worker: null, after: null })).toEqual(cleared);
      const page = { tasks: [cleared, created], total: 2 };

      const refused = (message: string) => ({ code: "invalid_request", message });
      const change = { id: created.id, title: "Changed" };
      expect(yield* update({ ...change, worker: releaseWorker.id })).toEqual(
        refused(MESSAGES.notAWorker),
      );
      expect(yield* create(lead, { title: " " })).toEqual(refused("Enter a title for the task."));
      const notFound = refused("Task not found.");
      expect(yield* lead.call("initiative_task_read", { id: foreign.id })).toEqual(notFound);
      expect(yield* lead.call("initiative_task_update", { ...change, id: foreign.id })).toEqual(
        notFound,
      );
      expect(yield* update({ ...change, after: foreign.id })).toEqual(
        refused("The task to place this one after was not found."),
      );
      yield* store.setArchiving(cleanup.initiativeId, true);
      expect(yield* update(change)).toEqual(refused(MESSAGES.archived));
      yield* store.setArchiving(cleanup.initiativeId, false);

      for (const reader of [lead, helper, nestedHelper]) {
        expect(yield* reader.call("initiative_task_list", {})).toEqual(page);
        const read = yield* reader.call("initiative_task_read", { id: created.id });
        expect(read).toEqual({ ...created, description: "Off by a day" });
      }
      const hidden = "Tool 'initiative_task_update' not found";
      expect(yield* helper.call("initiative_task_update", change)).toBe(hidden);
      expect(yield* nestedHelper.call("initiative_task_update", change)).toBe(hidden);
      expect(yield* stranger.call("initiative_task_list", {})).toBe(
        "Tool 'initiative_task_list' not found",
      );

      // Hiding a tool is not what protects the tasks: the handlers refuse these callers too.
      const attempt = (id: ThreadId) =>
        Effect.all([
          handleAs(id, "create", { title: "New" }),
          handleAs(id, "update", change),
          handleAs(id, "list", {}),
        ]);
      const readOnly = {
        code: "capability_denied",
        message:
          "Only the initiative's coordinator can change its tasks. Say in your result what should change.",
      };
      const outside = refused("This thread is not part of an initiative.");
      expect(yield* attempt(worker.id)).toMatchObject([readOnly, readOnly, page]);
      expect(yield* attempt(nested.id)).toMatchObject([readOnly, readOnly, page]);
      expect(yield* attempt(ordinary.id)).toMatchObject([outside, outside, outside]);
      expect([yield* cleanup.list, yield* release.list]).toEqual([page.tasks, [foreign]]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/** The initiative's coordinator and one worker, on a server where the user approves new work. */
/** Without a run, the queue's list says what the tasks' own list does. */
const listedTasks = (running?: number) =>
  Layer.effect(
    InitiativeQueueService.InitiativeQueueService,
    Effect.map(InitiativeTaskService.InitiativeTaskService, (tasks) =>
      InitiativeQueueService.InitiativeQueueService.of({
        start: () => Effect.void,
        list: (id) => tasks.list(id, { plans: true }),
        listWithReasons: (id) =>
          Effect.map(tasks.list(id, { plans: true }), (list) =>
            running === undefined ? list : { ...list, queue: { ...list.queue!, running } },
          ),
        subscribeList: (id) => tasks.subscribeList(id, { plans: true }),
      }),
    ),
  );

const withPlanApproval = <A, E, R>(
  use: (
    kit: Effect.Success<typeof useTasks> & {
      readonly website: Effect.Success<
        ReturnType<Effect.Success<typeof useTasks>["createInitiative"]>
      >;
      readonly worker: OrchestrationV2AppThread;
      readonly lead: Agent;
      readonly helper: Agent;
      readonly threads: Effect.Effect<number>;
    },
  ) => Effect.Effect<A, E, R>,
  /** How many workers the queue counts. */
  running?: number,
) =>
  Effect.gen(function* () {
    const kit = yield* useTasks;
    const sql = yield* SqlClient.SqlClient;
    const website = yield* kit.createInitiative("website");
    const worker = yield* kit.createThread("worker", website.initiativeId);
    yield* kit.startRun(website.initiativeId);
    yield* kit.startRun(worker.id);
    const agentOf = yield* McpToolServer.serve(McpHttpServer.layerInitiativeTaskToolkit);
    return yield* use({
      ...kit,
      website,
      worker,
      lead: yield* agentOf(website.initiativeId),
      helper: yield* agentOf(worker.id),
      threads: sql`SELECT thread_id FROM orchestration_v2_projection_threads`.pipe(
        Effect.map((rows) => rows.length),
        Effect.orDie,
      ),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(InitiativePlanService.layer, listedTasks(running)).pipe(
        Layer.provideMerge(InitiativeRunStore.layer),
        Layer.provideMerge(server()),
        Layer.provide(Layer.succeed(InitiativePlanApproval, true)),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.fresh,
      ),
    ),
  );
const proposeTool = "initiative_task_propose";
const PROPOSED_NOTE =
  "Saved, and waiting for the user's approval in the app. Nothing has started. Tell the user what waits for them, then end your turn.";
/** The plans the tasks have, without what no agent is shown. */
const savedPlans = (tasks: ReadonlyArray<InitiativeTask>) =>
  tasks.map(({ id, title, plan }) => [
    id,
    title,
    plan?.approval,
    plan?.waitsFor,
    plan?.expectedFiles,
    plan?.modelSelection,
  ]);

it.effect("a coordinator proposes several tasks in one call, which starts none of them", () =>
  withPlanApproval(({ tasks, website, threads, lead }) =>
    Effect.gen(function* () {
      const saved = Effect.map(
        tasks.list(website.initiativeId, { plans: true }),
        (list) => list.tasks,
      );
      const before = yield* threads;
      const own = { instanceId: "claudeAgent", model: "claude-haiku-4-5" };
      const row = (id: string, title: string, waitsFor: ReadonlyArray<string> = []) => ({
        id,
        title,
        approval: "proposed",
        waitsFor,
      });
      const files = ["src/parser.ts", "docs"];
      const parser = { id: "A", title: "Parser", description: "Parse dates", expectedFiles: files };
      expect(
        yield* lead.call(proposeTool, {
          tasks: [
            parser,
            { id: "B", title: "Export", description: "Add --json", modelSelection: own },
            { id: "C", title: "Release", description: "Tag it", waitsFor: ["A"] },
          ],
        }),
      ).toEqual({
        tasks: [row("A", "Parser"), row("B", "Export"), row("C", "Release", ["A"])],
        note: PROPOSED_NOTE,
      });
      const { modelSelection: coordinators } = liveThreadShell(website.initiativeId);
      expect(savedPlans(yield* saved)).toEqual([
        ["A", "Parser", "proposed", [], files, coordinators],
        ["B", "Export", "proposed", [], [], own],
        ["C", "Release", "proposed", ["A"], [], coordinators],
      ]);
      expect((yield* website.details("A")).description).toBe("Parse dates");

      // The same ids change the proposals; what a call leaves out stays.
      const changes = [
        { id: "C", title: "Release v2", waitsFor: ["B", "A"] },
        { id: "A", description: "Parse times too" },
      ];
      expect(yield* lead.call(proposeTool, { tasks: changes })).toEqual({
        tasks: [row("C", "Release v2", ["B", "A"]), row("A", "Parser")],
        note: PROPOSED_NOTE,
      });
      expect(savedPlans(yield* saved)).toEqual([
        ["A", "Parser", "proposed", [], files, coordinators],
        ["B", "Export", "proposed", [], [], own],
        ["C", "Release v2", "proposed", ["B", "A"], [], coordinators],
      ]);
      expect((yield* website.details("A")).description).toBe("Parse times too");

      // Proposing an approved task again unchanged leaves it approved, and the answer says so.
      const plans = yield* InitiativePlanService.InitiativePlanService;
      yield* plans.approve({
        initiativeId: website.initiativeId,
        tasks: (yield* saved).flatMap(({ id, plan }) =>
          id === "B" ? [] : [{ id, fingerprint: plan!.fingerprint! }],
        ),
      });
      const docs = { id: "D", title: "Docs", description: "Explain --json" };
      const mixed = yield* lead.call(proposeTool, {
        tasks: [changes[0], docs, { id: "A" }, { id: "B" }],
      });
      const approved = yield* lead.call(proposeTool, { tasks: [changes[0], { id: "A" }] });
      const release = { ...row("C", "Release v2", ["B", "A"]), approval: "approved" };
      const parse = { ...row("A", "Parser"), approval: "approved" };
      expect([mixed, approved]).toEqual([
        {
          tasks: [release, row("D", "Docs"), parse, row("B", "Export")],
          note: "Saved. Waiting for the user's approval in the app: D, B. Already approved, so don't ask again: C, A. Tell the user what waits for them, then end your turn.",
        },
        {
          tasks: [release, parse],
          note: "Saved. The user has already approved these, so don't ask again. T3 starts each one when its turn comes. End your turn.",
        },
      ]);
      expect(yield* threads).toBe(before);
    }),
  ),
);

it.effect("a coordinator that proposes something invalid hears why, and nothing is saved", () =>
  withPlanApproval(({ tasks, website, worker, lead, helper }) =>
    Effect.gen(function* () {
      yield* website.create("Busy", { worker: worker.id });
      yield* website.create("Finished");
      yield* website.update("Finished", { resolution: "done" });
      yield* website.create("Open");
      const before = yield* tasks.list(website.initiativeId, { plans: true });
      const task = (id: string, ...waitsFor: ReadonlyArray<string>) => ({
        id,
        title: id,
        description: id,
        waitsFor,
      });
      const invalid = [
        [[task("A", "A")], `"A" can't wait for itself.`],
        [
          [task("A", "C"), task("B", "A"), task("C", "B")],
          `These tasks wait for each other in a loop: "A", "C", "B".`,
        ],
        [
          [task("A", "Elsewhere")],
          `"A" waits for "Elsewhere", which isn't a task of this initiative.`,
        ],
        [[task("Busy")], `"Busy" already has a worker.`],
        [[task("Finished")], `"Finished" is already finished.`],
        [[task("A"), task("A")], `Task "A" is in the proposal more than once.`],
        [[{ id: "New", description: "Parse dates" }], `Task "New": Enter a title for the task.`],
        [
          [{ id: "New", title: "Parser" }],
          `"Parser" needs a description: it is the worker's whole brief.`,
        ],
        [
          [{ id: "New", title: "Parser", description: " \n" }],
          `"Parser" needs a description: it is the worker's whole brief.`,
        ],
        [[{ id: "New" }], `"New" needs a description: it is the worker's whole brief.`],
        [
          [{ id: "Open", description: " " }],
          `"Open" needs a description: it is the worker's whole brief.`,
        ],
      ] as const;
      const refused = yield* Effect.forEach(invalid, ([proposed]) =>
        lead.call(proposeTool, { tasks: [task("Valid"), ...proposed] }),
      );
      expect(refused).toEqual(invalid.map(([, message]) => ({ code: "invalid_request", message })));
      // One call takes 1 to 20 tasks.
      const many = Array.from({ length: 21 }, (_, index) => task(`Task ${index}`));
      for (const proposed of [[], many]) {
        expect(yield* lead.call(proposeTool, { tasks: proposed })).not.toHaveProperty("note");
      }
      expect(yield* helper.call(proposeTool, { tasks: [task("Valid")] })).toBe(
        `Tool '${proposeTool}' not found`,
      );
      expect(yield* tasks.list(website.initiativeId, { plans: true })).toEqual(before);
    }),
  ),
);

it.effect("the coordinator's list says of each page what the board says of the whole", () =>
  withPlanApproval(
    ({ website, worker, lead }) =>
      Effect.gen(function* () {
        const plans = yield* InitiativePlanService.InitiativePlanService;
        const queue = yield* InitiativeQueueService.InitiativeQueueService;
        const { initiativeId } = website;
        yield* website.create("S", { worker: worker.id });
        const others = Array.from({ length: 99 }, (_, index) => `Later ${index}`);
        yield* plans.propose({
          initiativeId,
          tasks: ["R", ...others].map((id) => ({ id: taskId(id), title: id })),
        });
        const needsCode = (id: string) => [{ taskId: id, kind: "needs-code", why: "Uses it." }];
        const waits = [
          ["A", "R"],
          ["B", "A", needsCode("A")],
          ["C", "B"],
          ["D", "S"],
        ] as const;
        yield* lead.call(proposeTool, {
          tasks: waits.map(([id, on, waitReasons]) => ({
            id,
            title: id,
            description: id,
            waitsFor: [on],
            ...(waitReasons === undefined ? {} : { waitReasons }),
          })),
        });
        const { tasks } = yield* queue.listWithReasons(initiativeId);
        yield* plans.approve({
          initiativeId,
          tasks: tasks.flatMap(({ id, plan }) =>
            waits.some(([waiting]) => waiting === id)
              ? [{ id, fingerprint: plan!.fingerprint! }]
              : [],
          ),
        });
        yield* plans.sendBack({ initiativeId, ids: [taskId("R")] });

        const list = yield* queue.listWithReasons(initiativeId);
        const holds = taskHolds(list);
        expect(
          waits.map(([id]) => [holds.get(taskId(id))?.state, holds.get(taskId(id))?.rootId]),
        ).toEqual(["R", "R", "R", "S"].map((root) => ["blocked", root]));
        const workers = { limit: 3, running: 1, free: 2 };
        expect(yield* lead.call("initiative_task_list", {})).toMatchObject({ workers, total: 105 });
        const last = (yield* lead.call("initiative_task_list", { offset: 100 })) as {
          readonly tasks: ReadonlyArray<{ readonly id: InitiativeTaskId; readonly plan: object }>;
        };
        expect(last).toMatchObject({ workers });
        expect(last.tasks.slice(-4)).toMatchObject(
          waits.map(([id, on, waitReasons]) => ({
            id,
            plan: {
              hold: holds.get(taskId(id)),
              ...(waitReasons === undefined ? { mayBeOutOfDate: [on] } : { waitReasons }),
            },
          })),
        );
        expect(last.tasks.find(({ id }) => id === "B")!.plan).not.toHaveProperty("mayBeOutOfDate");
        // The coordinator's own lower limit leaves no worker free.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO initiative_queue_actions ${sql.insert({
          coordinator_thread_id: initiativeId,
          request_id: "1",
          actor: "coordinator",
          action: "set-limit",
          worker_limit: 1,
          reason: "Disk is low",
          created_at: "1970-01-01T00:00:00.000Z",
        })}`;
        expect(yield* lead.call("initiative_task_list", {})).toMatchObject({
          workers: { limit: 1, running: 1, free: 0 },
        });
      }),
    1,
  ),
);

it.effect("a coordinator sees where each of its proposals stands, and no tool decides one", () =>
  withPlanApproval(({ tasks, website, lead, helper }) =>
    Effect.gen(function* () {
      const plans = yield* InitiativePlanService.InitiativePlanService;
      const sql = yield* SqlClient.SqlClient;
      const { initiativeId } = website;
      const waitsFor = [taskId("Proposed")];
      const afterHold = [taskId("On hold")];
      const ids = ["Proposed", "Waiting", "Changed", "Stuck", "Sent back", "On hold", "Behind"].map(
        taskId,
      );
      yield* plans.propose({
        initiativeId,
        tasks: ids.map((id) => ({
          id,
          title: id,
          ...(id === "Waiting" ? { waitsFor, expectedFiles: ["src"] } : {}),
          ...(id === "Behind" ? { waitsFor: afterHold } : {}),
        })),
      });
      const shown = (yield* tasks.list(initiativeId, { plans: true })).tasks;
      const approved = ["Waiting", "Changed", "Stuck", "Behind"];
      yield* plans.approve({
        initiativeId,
        tasks: shown.flatMap(({ id, plan }) =>
          approved.includes(id) ? [{ id, fingerprint: plan!.fingerprint! }] : [],
        ),
      });
      yield* website.update("Changed", { title: "Something else" });
      yield* sql`UPDATE initiative_task_plans SET problem = 'No such model.' WHERE task_id = 'Stuck'`;
      yield* TestClock.setTime(1_000);
      yield* plans.sendBack({ initiativeId, ids: [taskId("Sent back")], note: "Split it" });
      yield* plans.sendBack({
        initiativeId,
        ids: [taskId("On hold")],
        note: "Not yet",
        hold: true,
      });
      yield* website.create("Later");

      const nothing = { waitsFor: [], queued: false };
      const onUser = { state: "blocked", more: 0, remedy: "approve", by: "user" };
      const expected = {
        Proposed: { ...nothing, approval: "proposed" },
        Waiting: {
          approval: "approved",
          waitsFor,
          expectedFiles: ["src"],
          queued: true,
          waiting: { kind: "tasks", taskIds: waitsFor },
          mayBeOutOfDate: waitsFor,
          hold: {
            ...onUser,
            cause: "task-unapproved",
            taskId: "Proposed",
            rootId: "Proposed",
          },
        },
        Changed: { ...nothing, approval: "changed", hold: { ...onUser, cause: "changed" } },
        Stuck: { ...nothing, approval: "approved", queued: true, problem: "No such model." },
        "Sent back": {
          ...nothing,
          approval: "none",
          sentBack: { at: "1970-01-01T00:00:01.000Z", note: "Split it" },
        },
        "On hold": {
          ...nothing,
          approval: "none",
          onHold: { at: "1970-01-01T00:00:01.000Z", note: "Not yet" },
        },
        Behind: {
          approval: "approved",
          waitsFor: afterHold,
          queued: true,
          waiting: { kind: "tasks", taskIds: afterHold },
          mayBeOutOfDate: afterHold,
          hold: { ...onUser, cause: "task-on-hold", taskId: "On hold", rootId: "On hold" },
        },
        Later: { ...nothing, approval: "none" },
      };
      const listed = (agent: Agent) =>
        Effect.map(agent.call("initiative_task_list", {}), (list) =>
          Object.fromEntries(
            (list as { readonly tasks: ReadonlyArray<InitiativeTask> }).tasks.map(
              ({ id, plan }) => [id, plan],
            ),
          ),
        );
      expect(yield* listed(lead)).toEqual(expected);
      expect(yield* listed(helper)).toEqual(expected);
      expect(yield* lead.outputs).not.toMatch(/"(fingerprint|stopped)"/);

      const reads = ["initiative_task_list", "initiative_task_read"];
      expect(yield* lead.tools).toEqual(
        ["initiative_task_create", ...reads, proposeTool, "initiative_task_update"].toSorted(),
      );
      expect(yield* helper.tools).toEqual(reads);
      const { fingerprint } = shown.find(({ id }) => id === "Proposed")!.plan!;
      const decision = { id: "Proposed", approval: "approved", approved: true, fingerprint };
      yield* lead.call(proposeTool, { tasks: [decision] });
      yield* lead.call("initiative_task_update", decision);
      yield* lead.call("initiative_task_create", { ...decision, title: "New" });
      const after = (yield* tasks.list(initiativeId, { plans: true })).tasks;
      expect(after.filter(({ plan }) => plan?.approval === "approved").map(({ id }) => id)).toEqual(
        ["Waiting", "Stuck", "Behind"],
      );

      // The cause goes with the hold: the task is only not approved then, and queued once it is.
      const causeBehind = Effect.map(
        listed(lead),
        (list) => list["Behind"] as { readonly hold?: { readonly cause: string } } | undefined,
      ).pipe(Effect.map((plan) => plan?.hold?.cause));
      yield* plans.takeOffHold({ initiativeId, id: taskId("On hold") });
      expect(yield* causeBehind).toBe("task-unapproved");
      const again = (yield* tasks.list(initiativeId, { plans: true })).tasks;
      const lifted = again.find(({ id }) => id === "On hold")!.plan!.fingerprint!;
      yield* plans.approve({
        initiativeId,
        tasks: [{ id: taskId("On hold"), fingerprint: lifted }],
      });
      expect(yield* causeBehind).toBe("task-queued");
    }),
  ),
);

it.effect("a task is done by its worker's own pull requests, and a rework by its interview", () =>
  withPlanApproval(({ tasks, website, createThread, startRun, save }) =>
    Effect.gen(function* () {
      const plans = yield* InitiativePlanService.InitiativePlanService;
      const sql = yield* SqlClient.SqlClient;
      const { initiativeId } = website;
      const worker = yield* createThread("finished", initiativeId, { branch: "change-1" });
      yield* startRun(worker.id, { status: "completed", completedAt: yield* DateTime.now });
      yield* website.create("Work", { worker: worker.id });
      const after = taskId("After");
      yield* plans.propose({
        initiativeId,
        tasks: [{ id: after, title: "After", waitsFor: [taskId("Work")] }],
      });
      const list = Effect.map(tasks.list(initiativeId, { plans: true }), (result) => result.tasks);
      const { fingerprint } = (yield* list).find(({ id }) => id === after)!.plan!;
      yield* plans.approve({ initiativeId, tasks: [{ id: after, fingerprint: fingerprint! }] });
      /** Whether the task that waits may go on, and which pull requests aren't the worker's own. */
      const standing = Effect.map(list, (all) => ({
        isDone: all.find(({ id }) => id === after)!.plan!.waiting === undefined,
        stacked: all
          .find(({ id }) => id === "Work")!
          .worker!.pullRequests.flatMap(({ number, stacked }) => (stacked === true ? number : [])),
      }));

      const inStack = (number: number, state: PullRequestState) =>
        pullRequest(number, state, "stack");
      const { state: _state, ...onBranch } = shownPullRequest(9, null);
      const reopened = { settledOverride: "active", settledAt: null } as const;
      const rows: ReadonlyArray<
        readonly [
          string,
          ReadonlyArray<ThreadPullRequestLink>,
          isDone: boolean,
          stacked: ReadonlyArray<number>,
          change?: Partial<OrchestrationV2AppThread>,
        ]
      > = [
        ["own merged, one open above", [pullRequest(1, "merged"), inStack(2, "open")], true, [2]],
        ["own open, the stack merged", [pullRequest(1, "open"), inStack(2, "merged")], false, [2]],
        ["own unknown", [pullRequest(1, null), inStack(2, "merged")], false, [2]],
        [
          "own merged and open",
          [pullRequest(1, "merged"), pullRequest(3, "open"), inStack(2, "merged")],
          false,
          [2],
        ],
        ["on its branch, though linked by the stack", [inStack(1, "open")], false, []],
        [
          "only the one on its branch is open",
          [inStack(1, "open"), inStack(2, "merged")],
          false,
          [2],
        ],
        ["only the stack, merged", [inStack(2, "merged"), inStack(3, "merged")], true, [2, 3]],
        ["only the stack, one open", [inStack(2, "merged"), inStack(3, "open")], false, [2, 3]],
        [
          "found by its branch, the stack merged",
          [inStack(2, "merged")],
          false,
          [2],
          { branchPullRequest: onBranch },
        ],
        [
          "own merged, but reopened",
          [pullRequest(1, "merged"), inStack(2, "open")],
          false,
          [2],
          reopened,
        ],
      ];
      for (const [name, pullRequests, isDone, stacked, change] of rows) {
        yield* save("thread.pull-request-synced", { ...worker, pullRequests, ...change });
        expect(yield* standing, name).toEqual({ isDone, stacked });
      }

      // The user has to see a rework, so nothing of its worker says that it is done.
      const settled = { settledOverride: "settled", settledAt: yield* DateTime.now } as const;
      const landed = { ...worker, pullRequests: [pullRequest(1, "merged")], ...settled };
      yield* save("thread.settled", landed);
      expect((yield* standing).isDone).toBe(true);
      const owner = { runId: "run", initiativeId, at: "1970-01-01T00:00:00.000Z" };
      yield* sql`INSERT INTO initiative_runs ${sql.insert(runRow(owner, "rework"))}`;
      const decision = { ...decisionRow(owner, "dates"), rework_state: "ready" };
      yield* sql`INSERT INTO initiative_run_decisions ${sql.insert(decision)}`;
      yield* sql`INSERT INTO initiative_task_plans ${sql.insert({
        coordinator_thread_id: initiativeId,
        task_id: "Work",
        rework_decision_id: "dates",
        created_at: owner.at,
        updated_at: owner.at,
      })}`;
      expect((yield* standing).isDone).toBe(false);
      yield* tasks.update({ initiativeId, id: taskId("Work"), resolution: "done" }, "user");
      expect((yield* standing).isDone).toBe(true);
      yield* website.update("Work", { resolution: null });
      expect((yield* standing).isDone).toBe(false);
      yield* sql`UPDATE initiative_run_decisions SET rework_state = 'done'`;
      expect((yield* standing).isDone).toBe(true);
    }),
  ),
);

it.effect("an approval also covers what a task reworks, and otherwise reads as it always did", () =>
  withPlanApproval(({ tasks, website }) =>
    Effect.gen(function* () {
      const plans = yield* InitiativePlanService.InitiativePlanService;
      const sql = yield* SqlClient.SqlClient;
      const { initiativeId } = website;
      const id = taskId("Dates");
      yield* plans.propose({
        initiativeId,
        tasks: [{ id, title: "Parse dates", description: "Use UTC." }],
      });
      const plan = Effect.map(
        tasks.list(initiativeId, { plans: true }),
        (list) => list.tasks[0]!.plan!,
      );
      const approve = Effect.fn("approve")(function* () {
        const { fingerprint } = yield* plan;
        yield* plans.approve({ initiativeId, tasks: [{ id, fingerprint: fingerprint! }] });
        expect((yield* plan).approval).toBe("approved");
        return fingerprint!;
      });
      // Approvals saved by earlier versions hold this one.
      const fingerprints = [yield* approve()];
      expect(fingerprints).toEqual([
        "2a160a84ff961bb2d7778023736e55877aa80d3b8614df1e9fa6053654e8a477",
      ]);
      const changes = [
        sql`UPDATE initiative_task_plans SET rework_decision_id = 'dates'`,
        sql`UPDATE initiative_task_plans
          SET rework_pr_json = '{"host":"github.com","repository":"acme/web","number":1}'`,
        sql`UPDATE initiative_task_plans
          SET rework_pr_json = '{"host":"github.com","repository":"acme/web","number":2}'`,
      ];
      for (const change of changes) {
        yield* tasks.transact(change);
        expect((yield* plan).approval).toBe("changed");
        fingerprints.push(yield* approve());
      }
      expect(new Set(fingerprints).size).toBe(4);
    }),
  ),
);
