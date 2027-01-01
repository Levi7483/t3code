import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { InitiativeTaskProposal } from "@t3tools/contracts/initiativePlan";
import { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type {
  InitiativeTaskListResult,
  InitiativeTaskPlan,
  InitiativeTaskPullRequest,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { idleCapacity, outOfDateWaits, taskHolds } from "@t3tools/shared/initiativeHolds";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  BILLING,
  type InitiativeLinearKit,
  issueUrl,
  LINEAR,
  type LinkedInitiative,
  taskId,
  WEBSITE,
  withServer,
} from "../../testkit/InitiativeLinearHarness.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { initiativeWorkerThreadId } from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SetupDiskSpaceMock from "../../testkit/SetupDiskSpaceMock.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InitiativeQueueControl from "./InitiativeQueueControl.ts";
import * as InitiativeQueueService from "./InitiativeQueueService.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStackBase from "./InitiativeStackBase.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import * as RunMessages from "./runMessages.ts";
import type { StackBase, StackHead } from "./stackBase.ts";

const modelOf = (driver: string, model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(driver),
  model,
});
const provider = (driver: string, displayName: string, model: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  displayName,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "1970-01-01T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const diskError = new SqlError.SqlError({
  reason: new SqlError.UnknownError({ cause: "disk I/O error" }),
});
const isStartError = Schema.is(InitiativeWorkerStart.InitiativeWorkerStartError);
const startError = (
  reason: InitiativeWorkerStart.InitiativeWorkerStartError["reason"],
  message: string,
  commandIdSpent = false,
) => new InitiativeWorkerStart.InitiativeWorkerStartError({ reason, message, commandIdSpent });

/** Long enough for the next tick of the scheduler, the wait before a claim, and the claim. */
const pass = TestClock.adjust("10 seconds");
const issue = (key: string) => ({ tracker: LINEAR, key, url: issueUrl(key) });
const isoAfter = (at: DateTime.Utc, millis: number) =>
  DateTime.formatIso(DateTime.add(at, { milliseconds: millis }));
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

/** The head of a pull request on branch `branch`. */
const headOf = (branch: string, number: number, commit = "a".repeat(40)): StackHead => ({
  pullRequest: { host: "github.com", repository: "acme/website", number },
  branch,
  commit,
});
const on = (head: StackHead): StackBase => ({ kind: "head", head });
const waitsFor = (...ids: ReadonlyArray<string>): StackBase => ({
  kind: "wait",
  wait: { kind: "tasks", taskIds: ids.map(taskId) },
});

/** The real queue and database, around workers that are only started on paper. */
const makeT3 = Effect.fn("makeT3")(function* (kit: InitiativeLinearKit) {
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const runStore = yield* Layer.build(Layer.fresh(InitiativeRunStore.layer));
  const runs = Context.get(runStore, InitiativeRunStore.InitiativeRunStore);
  const providers = [
    provider("codex", "Codex (work)", "gpt-5"),
    provider("claudeAgent", "Claude (work)", "opus"),
  ];
  const outside = {
    commitsLeftOut: 0,
    hasRun: true,
    /** What a start does with the project folder, and what is said of it before. */
    sharesFolder: false,
    foundShared: undefined as boolean | undefined,
    /** Coordinators whose workers can't be counted. */
    uncounted: new Set<ThreadId>(),
    /** Coordinators with a worker that waits for its limit while its provider is off. */
    limitedAndOff: new Set<ThreadId>(),
    /** What the starts of a title fail with. */
    failures: new Map<string, InitiativeWorkerStart.InitiativeWorkerStartError>(),
    /** What the host says of a pull request, by its address. */
    pullRequests: new Map<string, PullRequestState>(),
    settingsUnreadable: false,
    /** Of the disk that holds the worktrees. Null when it can't be read. */
    freeGiB: 900 as number | null,
    /** The tasks whose base the run decides, and what is found when it is looked for. */
    bases: new Map<
      string,
      {
        readonly signature: string;
        readonly waitsFor: ReadonlyArray<string>;
        readonly base: StackBase;
        readonly below?: number;
      }
    >(),
    /** Happens once a server's queue is built, before its first pass. */
    beforeFirstPass: Effect.void,
  };
  const starts: Array<{
    readonly coordinatorThreadId: ThreadId;
    readonly commandId: CommandId;
    readonly title: string;
    readonly brief: string;
    readonly target: unknown;
    readonly base: { readonly branch: string; readonly commit: string } | undefined;
    readonly at: DateTime.Utc;
  }> = [];
  /** The tasks whose base was looked for, in order. */
  const resolved: Array<string> = [];
  const lookups: Array<string> = [];
  let reads = 0;
  const workers = new Map<
    string,
    { thread: OrchestrationV2AppThread; run: OrchestrationV2Run; task: OrchestrationV2Subagent }
  >();
  /** When the usage limit that a worker hit ends. */
  const resetAt = "1970-01-02T00:00:00.000Z";
  const holds = new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >();
  /** Holds back the next start or lookup that gets to this step. */
  const holdAt = Effect.fnUntraced(function* (step: string) {
    const hold = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
    holds.set(step, hold);
    return {
      /** After a pass, everything it began has either ended or is held. */
      reached: Effect.map(Deferred.isDone(hold.reached), (isReached) =>
        expect(isReached, `reached "${step}"`).toBe(true),
      ),
      release: Deferred.succeed(hold.release, undefined),
    };
  });
  const reach = (step: string) =>
    Effect.suspend(() => {
      const hold = holds.get(step);
      if (hold === undefined) return Effect.void;
      holds.delete(step);
      return Effect.andThen(
        Deferred.succeed(hold.reached, undefined),
        Deferred.await(hold.release),
      );
    });

  const saveWorker = Effect.fn("saveWorker")(function* (
    coordinatorThreadId: ThreadId,
    threadId: ThreadId,
    title: string,
    status: OrchestrationV2Run["status"] = "running",
    change: Partial<OrchestrationV2AppThread> = {},
  ) {
    const [coordinator] = yield* kit.sql<{ readonly projectId: string }>`
      SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
      WHERE thread_id = ${coordinatorThreadId}
    `;
    const thread = yield* kit.createThread(
      threadId,
      coordinator!.projectId as OrchestrationV2AppThread["projectId"],
      coordinatorThreadId,
      { title, ...change },
    );
    const run = yield* kit.createRun(thread, status);
    const now = yield* DateTime.now;
    const task: OrchestrationV2Subagent = {
      id: NodeId.make(`task:${threadId}`),
      threadId: coordinatorThreadId,
      runId: null,
      parentNodeId: NodeId.make(`node:${coordinatorThreadId}`),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: threadId,
      nativeTaskRef: null,
      prompt: title,
      title,
      model: null,
      status: status === "running" ? "running" : "completed",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* kit.record({ type: "subagent.updated", threadId: coordinatorThreadId, payload: task });
    workers.set(title, { thread, run, task });
    return { thread, run };
  });

  const workerStart: InitiativeWorkerStart.InitiativeWorkerStart["Service"] = {
    start: Effect.fn("start")(function* ({
      coordinatorThreadId,
      commandId,
      title,
      brief,
      target,
      base,
      onSave,
    }) {
      starts.push({
        coordinatorThreadId,
        commandId,
        title,
        brief,
        target,
        base,
        at: yield* DateTime.now,
      });
      yield* reach(`fetch: ${title}`);
      const failure = outside.failures.get(title);
      if (failure !== undefined) return yield* failure;
      const workerThreadId = initiativeWorkerThreadId(commandId);
      const { commitsLeftOut, sharesFolder } = outside;
      const notSaved = () =>
        startError("failed", "The worker wasn't confirmed as started. Trying again is safe.");
      yield* kit.sql
        .withTransaction(
          Effect.gen(function* () {
            const isWanted =
              onSave === undefined ||
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The caller's hook may fail with anything.
              (yield* onSave({ commitsLeftOut, sharesFolder }).pipe(Effect.mapError(notSaved)));
            if (!isWanted) {
              return yield* startError(
                "not-wanted",
                "This start is no longer wanted, so no worker was started.",
              );
            }
            yield* saveWorker(coordinatorThreadId, workerThreadId, title);
          }),
        )
        .pipe(Effect.mapError((error) => (isStartError(error) ? error : notSaved())));
      yield* reach(`saved: ${title}`);
      return { workerThreadId, commitsLeftOut };
    }),
    inspect: () =>
      Effect.sync(() => {
        reads += 1;
        return {
          hasRun: outside.hasRun,
          sharesFolder: outside.foundShared ?? outside.sharesFolder,
        };
      }),
    countRunning: Effect.fnUntraced(function* (coordinatorThreadId, options) {
      reads += 1;
      if (outside.uncounted.has(coordinatorThreadId)) {
        return yield* new InitiativeWorkerStart.InitiativeWorkerCountError({
          message: "Could not read which workers are running.",
        });
      }
      const [row] = yield* kit.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') = ${coordinatorThreadId}
          AND t.archived_at IS NULL AND t.deleted_at IS NULL AND r.status = 'running'
      `.pipe(Effect.orDie);
      const isLimited = outside.limitedAndOff.has(coordinatorThreadId);
      return row!.count + (options?.countSwitchedOff && isLimited ? 1 : 0);
    }),
  };

  const stackBase: InitiativeStackBase.InitiativeStackBase["Service"] = {
    bases: () =>
      Effect.sync(
        () =>
          new Map(
            [...outside.bases].flatMap(([id, { signature, waitsFor: awaited }]) =>
              workers.has(id)
                ? []
                : [[taskId(id), { signature, waitsFor: awaited.map(taskId) }] as const],
            ),
          ),
      ),
    resolve: Effect.fn("resolve")(function* ({ taskId: id }) {
      const { signature, base, below = null } = outside.bases.get(id)!;
      resolved.push(id);
      yield* reach(`base: ${id}`);
      const runId = InitiativeRunId.make("run");
      return { signature, base, below, runId, situation: signature };
    }),
  };

  /** Starts a server's queue. `crash` ends it with all it was doing, and another call is a restart. */
  const serve = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* InitiativeQueueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(InitiativeWorkerStart.InitiativeWorkerStart, workerStart),
          Layer.succeed(InitiativeStackBase.InitiativeStackBase, stackBase),
          RunMessages.layer,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeedContext(runStore),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                ...settings,
                getSettings: Effect.suspend(() =>
                  outside.settingsUnreadable
                    ? Effect.fail(
                        new ServerSettingsError({
                          operation: "read-file",
                          settingsPath: "settings.json",
                        }),
                      )
                    : settings.getSettings,
                ),
              }),
              ProviderRegistryMock.layer(providers),
              SetupDiskSpaceMock.layerWithDisk(() => outside.freeGiB),
            ),
          ),
        ),
      ),
      Layer.fresh,
      Layer.buildWithScope(scope),
    );
    const queue = Context.get(context, InitiativeQueueService.InitiativeQueueService);
    yield* outside.beforeFirstPass;
    yield* queue
      .start({
        readPullRequestState: ({ url }: InitiativeTaskPullRequest) =>
          Effect.gen(function* () {
            lookups.push(url);
            yield* reach(`lookup: ${url}`);
            return outside.pullRequests.get(url) ?? null;
          }),
        readPullRequest: () => Effect.succeed(null),
      })
      .pipe(Scope.provide(scope));
    const list = ({ initiativeId }: Pick<LinkedInitiative, "initiativeId">) =>
      Effect.map(Stream.runHead(queue.subscribeList(initiativeId)), Option.getOrThrow);
    return {
      list,
      listed: ({ initiativeId }: Pick<LinkedInitiative, "initiativeId">) =>
        queue.listWithReasons(initiativeId),
      /** What the coordinator reads of it. */
      read: ({ initiativeId }: Pick<LinkedInitiative, "initiativeId">) =>
        Effect.flatMap(InitiativeQueueControl.InitiativeQueueControl, ({ read }) =>
          read(initiativeId),
        ).pipe(
          Effect.provide(
            InitiativeQueueControl.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(InitiativeQueueService.InitiativeQueueService, queue),
                  Layer.succeed(InitiativeWorkerStart.InitiativeWorkerStart, workerStart),
                  Layer.succeedContext(runStore),
                ),
              ),
            ),
          ),
        ),
      /** Opens the list and leaves it open. Returns what it was sent last. */
      open: Effect.fnUntraced(function* ({ initiativeId }: Pick<LinkedInitiative, "initiativeId">) {
        const sent: Array<InitiativeTaskListResult> = [];
        yield* queue.subscribeList(initiativeId).pipe(
          Stream.runForEach((shown) => Effect.sync(() => sent.push(shown))),
          Effect.forkIn(scope),
        );
        return () => sent.at(-1)!;
      }),
      crash: Scope.close(scope, Exit.void),
      /** What the app shows of the queue, and of each task that isn't finished. */
      shows: (initiative: Pick<LinkedInitiative, "initiativeId">) =>
        Effect.map(list(initiative), ({ tasks, queue: state }) => ({
          queue: state,
          tasks: Object.fromEntries(
            tasks
              .filter(({ resolution }) => resolution === null)
              .map(({ id, worker, plan }) => [
                id,
                worker !== null && worker.gone !== "deleted" ? "has a worker" : standing(plan!),
              ]),
          ),
        })),
    };
  });

  let received = 0;
  /** Records a command that went through, as each of them is. */
  const receive = Effect.fnUntraced(function* (
    threadId: ThreadId,
    commandType: string,
    commandId = `6f1f0b7e-${(received += 1)}`,
    status: "accepted" | "rejected" = "accepted",
  ) {
    yield* receipts.insertIfAbsent({
      commandId: CommandId.make(commandId),
      threadId,
      commandType,
      acceptedAt: yield* DateTime.now,
      resultSequence: 0,
      status,
      error: status === "accepted" ? null : "Refused.",
    });
  });
  const approve = Effect.fn("approve")(function* (
    initiative: LinkedInitiative,
    ids: ReadonlyArray<string>,
  ) {
    const { tasks } = yield* initiative.planned;
    const { results } = yield* initiative.approve(
      ids.map((id) => ({
        id: taskId(id),
        fingerprint: tasks.find((task) => task.id === id)!.plan!.fingerprint!,
      })),
    );
    expect(results).toEqual(ids.map((id) => ({ id, refused: null })));
  });

  return {
    ...kit,
    providers,
    outside,
    starts,
    lookups,
    resolved,
    reads: () => reads,
    started: () => starts.map(({ title }) => title),
    holdAt,
    serve,
    saveWorker,
    approve,
    receive,
    /** The user's Stop on the coordinator, in the web or desktop app. */
    stop: ({ initiativeId }: LinkedInitiative) => receive(initiativeId, "thread.stop"),
    archive: ({ initiativeId, archive }: LinkedInitiative) =>
      Effect.andThen(
        receive(initiativeId, "thread.archive", `initiative:archive:${(received += 1)}`),
        archive,
      ),
    end: Effect.fn("end")(function* (
      title: string,
      status: "completed" | "failed" | "interrupted",
    ) {
      const { run, task } = workers.get(title)!;
      const completedAt = yield* DateTime.now;
      yield* kit.record({
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        payload: { ...run, status, completedAt },
      });
      yield* kit.record({
        type: "subagent.updated",
        threadId: task.threadId,
        payload: { ...task, status, completedAt, updatedAt: completedAt },
      });
    }),
    /** What its turn fails on, if not a usage limit. */
    hitLimit: Effect.fn("hitLimit")(function* (title: string, setupFailure?: string) {
      const { run } = workers.get(title)!;
      const now = yield* DateTime.now;
      yield* kit.record({
        type: "turn-item.updated",
        threadId: run.threadId,
        payload: {
          id: TurnItemId.make(`limit:${run.id}`),
          threadId: run.threadId,
          runId: run.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure:
            setupFailure === undefined
              ? {
                  class: "usage_limit",
                  message: "Usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt,
                }
              : {
                  class: "unknown",
                  message: setupFailure,
                  code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
                  retryable: null,
                },
        },
      });
    }),
    /** The user switches off that this worker goes on when its limit ends. */
    dontResume: (title: string) =>
      Effect.suspend(() => {
        const { thread, run } = workers.get(title)!;
        const limitRecovery = { runId: run.id, resetAt, autoResume: false };
        return kit.saveThread("thread.metadata-updated", { ...thread, limitRecovery });
      }),
    changeWorker: (
      title: string,
      type: "thread.metadata-updated" | "thread.archived" | "thread.deleted",
      change: Partial<OrchestrationV2AppThread>,
    ) => kit.saveThread(type, { ...workers.get(title)!.thread, ...change }),
    /** The workers that exist for this coordinator, by title. */
    workersOf: ({ initiativeId }: LinkedInitiative) =>
      Effect.map(
        kit.sql<{ readonly title: string }>`
          SELECT title FROM orchestration_v2_projection_threads
          WHERE json_extract(payload_json, '$.lineage.parentThreadId') = ${initiativeId}
          ORDER BY title
        `,
        (rows) => rows.map(({ title }) => title),
      ),
    create: (name = "website") =>
      Effect.flatMap(kit.createProject(name, `github.com/acme/${name}`), (projectId) =>
        kit.createInitiative(name, projectId),
      ),
    runs,
    /** An autonomous run of the initiative that is going. */
    run: Effect.fn("run")(function* ({ initiativeId }: LinkedInitiative) {
      const runId = InitiativeRunId.make(`run:${initiativeId}`);
      yield* runs.open({ runId, initiativeId, goal: "Ship it" });
      yield* runs.move({ runId, from: ["first-questions"], to: "running" });
    }),
    /** A task whose worker has finished its turn. */
    finished: Effect.fn("finished")(function* (initiative: LinkedInitiative, id: string) {
      const { thread } = yield* saveWorker(
        initiative.initiativeId,
        ThreadId.make(id),
        id,
        "completed",
      );
      yield* initiative.create(id, { worker: thread.id });
    }),
    /** Where the task's worker is saved to have started. */
    savedBase: (id: string) =>
      Effect.map(
        kit.sql<{ readonly branch: string; readonly commit: string; readonly pr: string | null }>`
          SELECT base_branch AS "branch", base_commit AS "commit", base_pr_json AS "pr"
          FROM initiative_task_plans WHERE task_id = ${id}
        `,
        ([row]) => ({ ...row!, pr: JSON.parse(row!.pr ?? "null") as unknown }),
      ),
    /** Proposes and approves these, each at once with the tasks it waits for. */
    plan: Effect.fn("plan")(function* (
      initiative: LinkedInitiative,
      proposed: ReadonlyArray<string | InitiativeTaskProposal>,
    ) {
      const tasks = proposed.map((task) => (typeof task === "string" ? proposal(task) : task));
      yield* initiative.propose(tasks);
      yield* approve(
        initiative,
        tasks.map(({ id }) => id),
      );
    }),
  };
});
type T3 = Effect.Success<ReturnType<typeof makeT3>>;

/** Why a task without a worker isn't started, or what else it is. */
const standing = ({ approval, queued, starting, problem, waiting }: InitiativeTaskPlan) => {
  if (starting) return "starting";
  if (!queued) return approval;
  return problem ?? waiting ?? "free to start";
};

const withQueue = <A, E, R>(
  body: (t3: T3) => Effect.Effect<A, E, R>,
  options: Parameters<typeof withServer>[1] = {},
) => withServer((kit) => Effect.flatMap(makeT3(kit), body), { planApproval: true, ...options });

it.effect("approved tasks start in order with what was approved, as far as there is room", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.create("With issue", {
        title: "Fix time zones",
        description: "Due dates are a day off.",
        issue: issue("ENG-7"),
      });
      yield* t3.plan(website, [
        proposal("Blocked", { waitsFor: ["Last"] }),
        {
          id: taskId("With issue"),
          modelSelection: {
            ...modelOf("claudeAgent", "opus"),
            options: [{ id: "effort", value: "high" }],
          },
        },
        proposal("Only title"),
        proposal("Issue only", { description: "Both\n\nparagraphs" }),
        proposal("Last"),
      ]);
      yield* website.setWorkerLimit(2);
      const server = yield* t3.serve;
      yield* pass;

      const codex = { providerInstanceId: "codex", model: "gpt-5", options: [] };
      const calls = t3.starts.map(({ title, brief, target, coordinatorThreadId }) => ({
        title,
        brief,
        target,
        coordinatorThreadId,
      }));
      expect(calls).toEqual([
        {
          title: "Fix time zones",
          brief: `Fix time zones\n\nDue dates are a day off.\n\nIssue: ENG-7 ${issueUrl("ENG-7")}`,
          target: {
            providerInstanceId: "claudeAgent",
            model: "opus",
            options: [{ id: "effort", value: "high" }],
          },
          coordinatorThreadId: website.initiativeId,
        },
        {
          title: "Only title",
          brief: "Only title",
          target: codex,
          coordinatorThreadId: website.initiativeId,
        },
      ]);
      expect(yield* server.shows(website)).toEqual({
        queue: { limit: 2, running: 2, stopped: null },
        tasks: {
          "With issue": "has a worker",
          Blocked: { kind: "tasks", taskIds: ["Last"] },
          "Only title": "has a worker",
          "Issue only": { kind: "slot" },
          Last: { kind: "slot" },
        },
      });

      yield* t3.end("Fix time zones", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["Fix time zones", "Only title", "Issue only"]);
      expect(t3.starts[2]!.brief).toBe("Issue only\n\nBoth\n\nparagraphs");
      yield* t3.end("Only title", "completed");
      yield* pass;
      yield* t3.end("Last", "completed");
      yield* pass;
      // Its turn is over, which isn't the same as done.
      expect((yield* server.shows(website)).tasks.Blocked).toEqual({
        kind: "tasks",
        taskIds: ["Last"],
      });
      yield* website.update("Last", { resolution: "done" });
      yield* pass;
      expect(t3.started().slice(3)).toEqual(["Last", "Blocked"]);
      expect(new Set(t3.starts.map(({ commandId }) => commandId)).size).toBe(5);
    }),
  ),
);

it.effect("the limit holds back new starts only, also when it is lowered just before one", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.plan(website, ["A", "B", "C", "D", "E"]);
      const server = yield* t3.serve;
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C"]);
      yield* website.setWorkerLimit(1);
      yield* t3.end("A", "completed");
      yield* t3.end("B", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C"]);
      expect((yield* server.shows(website)).queue).toEqual({ limit: 1, running: 1, stopped: null });
      yield* t3.end("C", "completed");
      // The next tick has come, and the queue waits a moment before it claims.
      yield* TestClock.adjust("6 seconds");
      expect(t3.started()).toEqual(["A", "B", "C"]);
      yield* website.setWorkerLimit(0);
      yield* TestClock.adjust("14 seconds");
      expect(t3.started()).toEqual(["A", "B", "C"]);
      expect((yield* server.shows(website)).tasks.D).toEqual({ kind: "slot" });
      yield* website.setWorkerLimit(10);
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C", "D", "E"]);

      // A worker that is still being started takes a slot too.
      yield* website.setWorkerLimit(3);
      const fetching = yield* t3.holdAt("fetch: F");
      yield* t3.plan(website, ["F"]);
      yield* pass;
      yield* fetching.reached;
      yield* t3.plan(website, ["G"]);
      yield* pass;
      expect(t3.started().slice(5)).toEqual(["F"]);
      expect(yield* server.shows(website)).toMatchObject({
        queue: { running: 3 },
        tasks: { F: "starting", G: { kind: "slot" } },
      });
    }),
  ),
);

it.effect("one initiative's slow start, slow host or failed read holds up nothing else", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const [slow, broken, other] = [
        yield* t3.create("slow"),
        yield* t3.create("broken"),
        yield* t3.create("other"),
      ];
      const url = "https://github.com/acme/slow/pull/1";
      const { thread } = yield* t3.saveWorker(
        slow.initiativeId,
        ThreadId.make("unknown"),
        "Unknown",
        "completed",
        { branchPullRequest: pullRequestOf(slow, url) },
      );
      yield* slow.create("Unknown", { worker: thread.id });
      const fetching = yield* t3.holdAt("fetch: Slow");
      const asking = yield* t3.holdAt(`lookup: ${url}`);
      t3.outside.uncounted.add(broken.initiativeId);
      yield* t3.plan(slow, ["Slow", proposal("After unknown", { waitsFor: ["Unknown"] })]);
      yield* t3.plan(broken, ["Broken"]);
      yield* t3.plan(other, ["Other"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* fetching.reached;
      yield* asking.reached;
      yield* t3.plan(slow, ["Quick"]);
      yield* pass;
      expect(t3.started().toSorted()).toEqual(["Other", "Quick", "Slow"]);
      expect((yield* server.shows(slow)).tasks.Slow).toBe("starting");
      expect(yield* server.shows(broken)).toEqual({
        queue: { limit: 3, stopped: null },
        tasks: { Broken: "free to start" },
      });

      t3.outside.uncounted.clear();
      yield* TestClock.adjust("70 seconds");
      expect(t3.started().filter((title) => title === "Broken")).toEqual(["Broken"]);
      yield* fetching.release;
      yield* asking.release;
      yield* pass;
      expect(yield* t3.workersOf(slow)).toEqual(["Quick", "Slow", "Unknown"]);
    }),
  ),
);

const pullRequestOf = ({ projectId }: LinkedInitiative, url: string) => ({
  projectId,
  repository: "acme/website",
  number: Number(url.split("/").at(-1)),
  url,
});
const linkOf = (url: string, state: PullRequestState | null): ThreadPullRequestLink => ({
  host: new URL(url).host,
  repository: "acme/website",
  number: Number(url.split("/").at(-1)),
  url,
  source: "agent",
  linkedAt: "1970-01-01T00:00:00.000Z",
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Change",
          headBranch: "change",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "1970-01-01T00:00:00.000Z",
        },
  stack: null,
});

it.effect("a waiting task starts as soon as what it waits for is done, however that happens", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      const url = "https://github.com/acme/website/pull/1";
      for (const id of ["Settled", "Merged", "Archived"]) {
        const { thread } = yield* t3.saveWorker(
          website.initiativeId,
          ThreadId.make(id),
          id,
          "completed",
          { pullRequests: id === "Merged" ? [linkOf(url, "open")] : [] },
        );
        yield* website.create(id, { worker: thread.id });
      }
      yield* website.create("Marked done");
      yield* website.create("Canceled");
      const awaited = ["Settled", "Merged", "Archived", "Marked done", "Canceled"];
      yield* t3.plan(website, [
        ...awaited.map((id) => proposal(`After ${id}`, { waitsFor: [id] })),
        proposal("After two", { waitsFor: ["Settled", "Marked done"] }),
      ]);
      const server = yield* t3.serve;
      yield* pass;
      expect(t3.started()).toEqual([]);

      const settled = {
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
      } as const;
      yield* t3.changeWorker("Settled", "thread.metadata-updated", settled);
      yield* pass;
      expect(t3.started()).toEqual(["After Settled"]);
      yield* t3.changeWorker("Merged", "thread.metadata-updated", {
        pullRequests: [linkOf(url, "merged")],
      });
      yield* pass;
      expect(t3.started().slice(1)).toEqual(["After Merged"]);
      yield* t3.changeWorker("Archived", "thread.archived", { archivedAt: yield* DateTime.now });
      yield* pass;
      expect(t3.started()).toHaveLength(2);
      yield* website.update("Marked done", { resolution: "done" });
      yield* pass;
      expect(t3.started().slice(2)).toEqual(["After Marked done", "After two"]);
      yield* website.update("Canceled", { resolution: "canceled" });
      yield* pass;
      expect(t3.started()).toHaveLength(4);
      expect((yield* server.shows(website)).tasks).toMatchObject({
        "After Archived": { kind: "tasks", taskIds: ["Archived"] },
        "After Canceled": { kind: "canceled-task", taskId: "Canceled" },
      });
      expect(t3.lookups).toEqual([]);
    }),
  ),
);

it.effect("the host is asked only about pull requests whose merge T3 Code can't know", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      const at = (number: number, host = "github.com") =>
        `https://${host}/acme/website/pull/${number}`;
      const archivedAt = yield* DateTime.now;
      const branch = (url: string) => ({ branchPullRequest: pullRequestOf(website, url) });
      const linked = (url: string, state: PullRequestState | null) => ({
        pullRequests: [linkOf(url, state)],
      });
      // Its worker, whether anything waits for it, and whether the host is asked.
      const rows: ReadonlyArray<
        readonly [string, Partial<OrchestrationV2AppThread>, boolean, string | null]
      > = [
        ["Branch only", branch(at(1)), true, at(1)],
        ["Same number elsewhere", branch(at(1, "github.example.com")), true, "host 2"],
        ["Closed", linked(at(2), "closed"), true, at(2)],
        ["Archived", { ...linked(at(3), "open"), archivedAt }, true, at(3)],
        ["Open", linked(at(4), "open"), true, null],
        ["Merged", linked(at(5), "merged"), true, null],
        ["Nobody waits", branch(at(6)), false, null],
      ];
      for (const [id, change, isAwaited] of rows) {
        const { thread } = yield* t3.saveWorker(
          website.initiativeId,
          ThreadId.make(id),
          id,
          "completed",
          change,
        );
        yield* website.create(id, { worker: thread.id });
        if (isAwaited) yield* t3.plan(website, [proposal(`After ${id}`, { waitsFor: [id] })]);
      }
      const asked = [at(1), at(1, "github.example.com"), at(2), at(3)].toSorted();
      t3.outside.pullRequests.set(at(1), "merged");
      t3.outside.pullRequests.set(at(1, "github.example.com"), "open");
      t3.outside.pullRequests.set(at(2), "closed");
      yield* t3.serve;
      yield* TestClock.adjust("20 seconds");
      expect(t3.lookups.toSorted()).toEqual(asked);
      expect(t3.started().toSorted()).toEqual(["After Branch only", "After Merged"]);

      for (const url of asked) t3.outside.pullRequests.set(url, "merged");
      yield* website.create("Something else");
      yield* TestClock.adjust("4 minutes");
      expect(t3.lookups).toHaveLength(4);
      yield* TestClock.adjust("90 seconds");
      // The one known as merged is never asked about again.
      expect(t3.lookups.slice(4).toSorted()).toEqual(asked.filter((url) => url !== at(1)));
      expect(t3.started().slice(2).toSorted()).toEqual([
        "After Archived",
        "After Closed",
        "After Same number elsewhere",
      ]);
    }),
  ),
);

it.effect(
  "a start that fails tries again by itself, or needs the user when only they can help",
  () =>
    withQueue((t3) =>
      Effect.gen(function* () {
        const website = yield* t3.create();
        yield* website.setWorkerLimit(10);
        const rows = [
          ["provider-unavailable", false, "needs you"],
          ["model-unavailable", false, "needs you"],
          ["invalid-options", false, "needs you"],
          ["workspace", false, "needs you"],
          ["failed", true, "needs you"],
          ["fetch-failed", false, "retry"],
          ["failed", false, "retry"],
        ] as const;
        const names = rows.map(([reason, isSpent]) => `${reason}${isSpent ? ", ID spent" : ""}`);
        for (const [index, [reason, isSpent]] of rows.entries()) {
          const name = names[index]!;
          t3.outside.failures.set(name, startError(reason, `Refused: ${name}`, isSpent));
        }
        yield* t3.plan(website, names);
        const server = yield* t3.serve;
        yield* pass;
        expect(t3.started()).toEqual(names);
        const failedAt = t3.starts[0]!.at;
        expect((yield* server.shows(website)).tasks).toEqual(
          Object.fromEntries(
            rows.map(([, , result], index) => {
              const message = `Refused: ${names[index]!}`;
              return [
                names[index]!,
                result === "needs you"
                  ? message
                  : {
                      kind: "retry",
                      at: isoAfter(failedAt, 300_000),
                      message,
                      cause: "start-failed",
                    },
              ];
            }),
          ),
        );
        expect((yield* website.planned).queue!.stopped).toBeNull();

        yield* TestClock.adjust("4 minutes");
        expect(t3.starts).toHaveLength(rows.length);
        t3.outside.failures.clear();
        yield* TestClock.adjust("70 seconds");
        expect(t3.started().slice(rows.length)).toEqual(["fetch-failed", "failed"]);
        yield* t3.approve(website, ["provider-unavailable"]);
        yield* pass;
        expect(t3.started().slice(rows.length + 2)).toEqual(["provider-unavailable"]);
        expect(yield* t3.workersOf(website)).toEqual([
          "failed",
          "fetch-failed",
          "provider-unavailable",
        ]);
        expect(new Set(t3.starts.map(({ commandId }) => commandId)).size).toBe(t3.starts.length);
      }),
    ),
);

it.effect("a task waits for a known usage limit, and goes on when that ends early", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      const codex = t3.providers[0]!;
      const now = yield* DateTime.now;
      const resetsAt = isoAfter(now, 3_600_000);
      const limited = (of: ServerProvider, reset?: string, more = {}): ServerProvider => ({
        ...of,
        usageLimits: {
          checkedAt: DateTime.formatIso(now),
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              ...(reset === undefined ? {} : { resetsAt: reset }),
            },
          ],
          ...more,
        },
      });
      const set = (change: ServerProvider) => t3.providers.splice(0, 1, change);
      const waits = {
        kind: "retry",
        at: resetsAt,
        message: "Codex (work) has reached its usage limit, so no worker was started yet.",
        cause: "usage-limit",
      } satisfies InitiativeTaskWait;
      set(limited(codex, resetsAt));
      yield* t3.plan(website, [
        "A",
        proposal("Claude", { modelSelection: modelOf("claudeAgent", "opus") }),
      ]);
      const server = yield* t3.serve;
      yield* pass;
      expect(t3.started()).toEqual(["Claude"]);
      expect((yield* server.shows(website)).tasks.A).toEqual(waits);

      set(limited(codex, resetsAt, { continuesOnCredits: true }));
      yield* TestClock.adjust("70 seconds");
      expect(t3.started()).toEqual(["Claude", "A"]);

      // The limit is reached during the fetch.
      set(codex);
      const fetching = yield* t3.holdAt("fetch: B");
      yield* t3.plan(website, ["B"]);
      yield* pass;
      yield* fetching.reached;
      set(limited(codex, resetsAt));
      yield* fetching.release;
      yield* pass;
      expect(yield* t3.workersOf(website)).toEqual(["A", "Claude"]);
      expect((yield* server.shows(website)).tasks.B).toEqual(waits);
      yield* TestClock.adjust("57 minutes");
      expect(t3.started()).toEqual(["Claude", "A", "B"]);
      yield* TestClock.adjust("3 minutes");
      expect(t3.started()).toEqual(["Claude", "A", "B", "B"]);

      // Switched off is no limit: the start itself says what is wrong.
      set({ ...limited(codex, isoAfter(now, 86_400_000)), enabled: false });
      t3.outside.failures.set("C", startError("provider-unavailable", "Codex (work) is off."));
      yield* t3.plan(website, ["C"]);
      yield* pass;
      expect((yield* server.shows(website)).tasks.C).toBe("Codex (work) is off.");
      set(limited(codex));
      yield* t3.plan(website, ["Unknown reset"]);
      yield* pass;
      expect(t3.started().at(-1)).toBe("Unknown reset");
    }),
  ),
);

it.effect("tasks share the free disk space across initiatives, and the rest wait for more", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const [website, shop] = [yield* t3.create("website"), yield* t3.create("shop")];
      // 5 GiB stays free and a setup takes 4, so this is exactly enough for three.
      t3.outside.freeGiB = 17;
      yield* t3.plan(website, ["A", "B"]);
      yield* t3.plan(shop, ["C", "D"]);
      const server = yield* t3.serve;
      yield* pass;
      expect(t3.starts).toHaveLength(3);
      const shown = [yield* server.shows(website), yield* server.shows(shop)];
      const waiting = shown.flatMap(({ tasks }) => Object.values(tasks));
      const message =
        "Not enough disk space to set up this worker: 17 GiB free, 21 GiB needed, counting 3 others.";
      expect(waiting.filter((task) => task !== "has a worker")).toEqual([
        { kind: "retry", at: expect.any(String), message, cause: "disk-space" },
      ]);

      t3.outside.freeGiB = 21 - 1 / 1024 ** 3;
      yield* TestClock.adjust("70 seconds");
      expect(t3.starts).toHaveLength(3);
      t3.outside.freeGiB = 21;
      yield* TestClock.adjust("70 seconds");
      expect(t3.started().toSorted()).toEqual(["A", "B", "C", "D"]);
      expect([...(yield* t3.workersOf(website)), ...(yield* t3.workersOf(shop))]).toHaveLength(4);
    }),
  ),
);

it.effect("space that returns starts nothing a pause or a usage limit holds back", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const now = yield* DateTime.now;
      const [codex, claude] = [t3.providers[0]!, t3.providers[1]!];
      const window = {
        id: "primary",
        kind: "session",
        label: "Session",
        usedPercent: 100,
      } as const;
      t3.providers[1] = {
        ...claude,
        usageLimits: {
          checkedAt: DateTime.formatIso(now),
          windows: [{ ...window, resetsAt: isoAfter(now, 86_400_000) }],
        },
      };
      t3.outside.freeGiB = 5;
      yield* t3.plan(website, [
        proposal("Limited", { modelSelection: modelOf("claudeAgent", "opus") }),
        proposal("A", { modelSelection: modelOf(codex.driver, "gpt-5") }),
      ]);
      const server = yield* t3.serve;
      yield* pass;
      const limit = { kind: "retry", message: expect.stringContaining("usage limit") };
      const { tasks } = yield* server.shows(website);
      expect(tasks.Limited).toMatchObject(limit);
      expect(tasks.A).toMatchObject({ message: expect.stringContaining("5 GiB free, 9 GiB") });

      yield* website.pause;
      t3.outside.freeGiB = 900;
      yield* TestClock.adjust("11 minutes");
      expect(t3.started()).toEqual([]);
      expect((yield* server.shows(website)).tasks.A).toEqual({ kind: "paused" });

      yield* website.resume;
      yield* pass;
      expect(t3.started()).toEqual(["A"]);
      expect((yield* server.shows(website)).tasks.Limited).toMatchObject(limit);
    }),
  ),
);

it.effect("a start that fails gives its space back, and an unknown disk holds back nothing", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      t3.outside.freeGiB = 9;
      t3.outside.failures.set("Broken", startError("workspace", "The folder is gone."));
      yield* t3.plan(website, ["Broken", "A", "B"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* TestClock.adjust("70 seconds");
      expect(t3.started()).toEqual(["Broken", "A"]);
      expect((yield* server.shows(website)).tasks.B).toMatchObject({ kind: "retry" });

      t3.outside.freeGiB = null;
      yield* TestClock.adjust("70 seconds");
      expect(t3.started()).toEqual(["Broken", "A", "B"]);
    }),
  ),
);

it.effect(
  "whatever changes while a worker is being started, only what is still approved gets one",
  () =>
    withQueue((t3) =>
      Effect.gen(function* () {
        const { linear } = t3;
        interface Row {
          readonly when: string;
          readonly change: (
            initiative: LinkedInitiative,
            id: string,
            number: number,
          ) => Effect.Effect<unknown, Error>;
          readonly shows: unknown;
          /** Lifts what kept the task from starting, which then gets its one worker. */
          readonly lift?: (
            initiative: LinkedInitiative,
            id: string,
            number: number,
          ) => Effect.Effect<unknown, Error>;
        }
        const base = (number: number) => `Base ${number}`;
        const inLinear =
          (change: Parameters<typeof linear.issue>[1]): Row["change"] =>
          (initiative, _, number) =>
            Effect.suspend(() => {
              linear.issue(number, change);
              return initiative.refresh();
            });
        const rows: ReadonlyArray<Row> = [
          {
            when: "paused",
            change: ({ pause }) => pause,
            shows: { kind: "paused" },
            lift: ({ resume }) => resume,
          },
          {
            when: "held by the coordinator",
            change: ({ control }) => control({ action: "hold" }),
            shows: { kind: "held" },
            lift: ({ control }) => control({ action: "resume" }),
          },
          { when: "archived", change: t3.archive, shows: { kind: "archived" } },
          {
            when: "archived and unarchived",
            change: (initiative) => Effect.andThen(t3.archive(initiative), initiative.unarchive),
            shows: { kind: "queue-stopped" },
          },
          { when: "stopped", change: t3.stop, shows: { kind: "queue-stopped" } },
          {
            when: "what it waits for reopened",
            change: (initiative, _, number) =>
              initiative.update(base(number), { resolution: null }),
            shows: (number: number) => ({ kind: "tasks", taskIds: [base(number)] }),
            lift: (initiative, _, number) =>
              initiative.update(base(number), { resolution: "done" }),
          },
          {
            when: "what it waits for canceled",
            change: (initiative, _, number) =>
              initiative.update(base(number), { resolution: "canceled" }),
            shows: (number: number) => ({ kind: "canceled-task", taskId: base(number) }),
          },
          {
            when: "no room",
            change: ({ setWorkerLimit }) => setWorkerLimit(0),
            shows: { kind: "slot" },
            lift: ({ setWorkerLimit }) => setWorkerLimit(1),
          },
          {
            when: "issue moved",
            change: inLinear({ project: { id: BILLING } }),
            shows: { kind: "issue", mark: "moved" },
            lift: (initiative, id, number) =>
              inLinear({ project: { id: `project-${number}` } })(initiative, id, number),
          },
          {
            when: "issue archived",
            change: inLinear({ archivedAt: "2026-02-01T00:00:00.000Z" }),
            shows: { kind: "issue", mark: "archived" },
            lift: inLinear({ archivedAt: null }),
          },
          {
            when: "issue closed",
            change: inLinear({ state: { name: "Done", type: "completed" } }),
            shows: "approved",
          },
          {
            when: "Linear project gone",
            change: (initiative, _, number) =>
              Effect.suspend(() => {
                linear.projects.delete(`project-${number}`);
                return initiative.refresh();
              }),
            shows: { kind: "issue", mark: "not-visible" },
          },
          {
            when: "edited by an agent",
            change: (initiative, id) => initiative.update(id, { description: "Drop the table" }),
            shows: "changed",
          },
          {
            when: "given a worker by hand",
            change: (initiative, id) =>
              Effect.flatMap(
                t3.saveWorker(
                  initiative.initiativeId,
                  ThreadId.make(`by hand: ${id}`),
                  `by hand: ${id}`,
                ),
                ({ thread }) => initiative.update(id, { worker: thread.id }),
              ),
            shows: "has a worker",
          },
          {
            when: "canceled and reopened",
            change: (initiative, id) =>
              Effect.andThen(
                initiative.update(id, { resolution: "canceled" }),
                initiative.update(id, { resolution: null }),
              ),
            shows: "none",
          },
        ];
        const world = yield* Effect.forEach(rows, (row, index) =>
          Effect.gen(function* () {
            const number = index + 1;
            const id = row.when;
            const initiative = yield* t3.create(`row-${number}`);
            const project = `project-${number}`;
            linear.projects.set(project, { ...linear.projects.get(WEBSITE)!, id: project });
            linear.issue(number, { project: { id: project } });
            yield* initiative.create(id, { issue: issue(`ENG-${number}`) });
            yield* initiative.link(project);
            yield* initiative.create(base(number));
            yield* initiative.update(base(number), { resolution: "done" });
            yield* t3.plan(initiative, [proposal(id, { waitsFor: [base(number)] })]);
            return { row, id, number, initiative, fetching: yield* t3.holdAt(`fetch: ${id}`) };
          }),
        );
        const server = yield* t3.serve;
        yield* pass;
        for (const { fetching } of world) yield* fetching.reached;
        expect(t3.starts).toHaveLength(rows.length);
        for (const { row, id, number, initiative } of world)
          yield* row.change(initiative, id, number);
        for (const { fetching } of world) yield* fetching.release;
        yield* pass;
        expect(t3.starts).toHaveLength(rows.length);
        for (const { row, id, number, initiative } of world) {
          const shown = (yield* server.shows(initiative)).tasks[id];
          const { shows } = row;
          expect(shown, row.when).toEqual(typeof shows === "function" ? shows(number) : shows);
          expect(yield* t3.workersOf(initiative), row.when).toEqual(
            shown === "has a worker" ? [`by hand: ${id}`] : [],
          );
        }
        const lifted = world.filter(({ row }) => row.lift !== undefined);
        for (const { row, id, number, initiative } of lifted)
          yield* row.lift!(initiative, id, number);
        yield* pass;
        expect(t3.started().slice(rows.length).toSorted()).toEqual(
          lifted.map(({ id }) => id).toSorted(),
        );
        for (const { id, initiative } of lifted) {
          expect(yield* t3.workersOf(initiative), id).toEqual([id]);
        }
      }),
    ),
);

it.effect(
  "the user's edit or new approval during a start gives one worker, with the new text",
  () =>
    withQueue((t3) =>
      Effect.gen(function* () {
        const website = yield* t3.create();
        const edited = yield* t3.holdAt("fetch: Edited");
        const again = yield* t3.holdAt("fetch: Again");
        yield* t3.plan(website, ["Edited", "Again"]);
        yield* t3.serve;
        yield* pass;
        yield* edited.reached;
        yield* again.reached;
        yield* website.update("Edited", { description: "In UTC" }, "user");
        yield* website.update("Again", { resolution: "canceled" });
        yield* website.update("Again", { resolution: null });
        yield* t3.approve(website, ["Again"]);
        // The newer approval doesn't wait for the old start, which can't save a worker any more.
        yield* pass;
        expect(yield* t3.workersOf(website)).toEqual(["Again"]);
        yield* edited.release;
        yield* again.release;
        yield* pass;
        expect(yield* t3.workersOf(website)).toEqual(["Again", "Edited"]);
        expect(t3.starts.map(({ brief }) => brief)).toEqual([
          "Edited",
          "Again",
          "Again",
          "Edited\n\nIn UTC",
        ]);
        const { tasks } = yield* website.planned;
        expect(tasks.map(({ worker }) => worker?.threadId)).toEqual([
          initiativeWorkerThreadId(t3.starts[3]!.commandId),
          initiativeWorkerThreadId(t3.starts[2]!.commandId),
        ]);
      }),
    ),
);

it.effect("a server that ends at any moment leaves each task one worker or still queued", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      yield* t3.plan(website, ["Claimed before", "Fetching", "Saved"]);
      // Another server claimed it and is gone.
      yield* t3.sql`UPDATE initiative_task_plans SET start_command_id = 'gone' WHERE task_id = 'Claimed before'`;
      const fetching = yield* t3.holdAt("fetch: Fetching");
      const saved = yield* t3.holdAt("saved: Saved");
      const first = yield* t3.serve;
      yield* pass;
      yield* fetching.reached;
      yield* saved.reached;
      yield* first.crash;
      expect(yield* t3.workersOf(website)).toEqual(["Claimed before", "Saved"]);
      const second = yield* t3.serve;
      yield* pass;
      expect(t3.started().toSorted()).toEqual(["Claimed before", "Fetching", "Fetching", "Saved"]);
      expect(yield* t3.workersOf(website)).toEqual(["Claimed before", "Fetching", "Saved"]);
      expect((yield* second.shows(website)).tasks).toEqual({
        "Claimed before": "has a worker",
        Fetching: "has a worker",
        Saved: "has a worker",
      });
    }),
  ),
);

it.effect("a save that fails starts nothing, and the task is tried again", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const server = yield* t3.serve;
      yield* t3.sql`
        CREATE TRIGGER refuse_worker BEFORE INSERT ON initiative_worker_starts
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      yield* t3.plan(website, ["A"]);
      yield* pass;
      expect(yield* t3.workersOf(website)).toEqual([]);
      expect((yield* server.shows(website)).tasks.A).toEqual({
        kind: "retry",
        at: isoAfter(t3.starts[0]!.at, 300_000),
        message: "The worker wasn't confirmed as started. Trying again is safe.",
        cause: "start-failed",
      });
      yield* t3.sql`DROP TRIGGER refuse_worker`;
      yield* TestClock.adjust("310 seconds");
      expect(yield* t3.workersOf(website)).toEqual(["A"]);

      // The start fails, and so does saving that it did.
      yield* t3.sql`
        CREATE TRIGGER refuse_release BEFORE UPDATE ON initiative_task_plans
        WHEN OLD.start_command_id IS NOT NULL AND NEW.start_command_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      t3.outside.failures.set("B", startError("fetch-failed", "Offline."));
      yield* t3.plan(website, ["B"]);
      yield* pass;
      expect((yield* server.shows(website)).tasks.B).toBe("starting");
      yield* t3.sql`DROP TRIGGER refuse_release`;
      t3.outside.failures.clear();
      yield* TestClock.adjust("70 seconds");
      expect(yield* t3.workersOf(website)).toEqual(["A", "B"]);
    }),
  ),
);

it.effect("pausing holds the queue until resumed, archiving until continued", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      const server = yield* t3.serve;
      yield* website.pause;
      yield* t3.plan(website, ["A"]);
      yield* pass;
      expect(t3.started()).toEqual([]);
      yield* website.resume;
      yield* pass;
      expect(t3.started()).toEqual(["A"]);

      // An archive that failed stopped the coordinator, and took itself back.
      yield* t3.receive(website.initiativeId, "thread.stop", "initiative:archive:stop");
      yield* t3.plan(website, ["B"]);
      yield* t3.receive(website.initiativeId, "thread.stop", "initiative:pause:stop");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B"]);

      yield* website.pause;
      yield* t3.plan(website, ["C", "D"]);
      yield* t3.archive(website);
      const archivedAt = DateTime.formatIso(yield* DateTime.now);
      yield* website.unarchive;
      yield* website.resume;
      yield* pass;
      const stopped = {
        reason:
          "The initiative was archived. Queued tasks start again once you continue the queue.",
        at: archivedAt,
      };
      expect(yield* server.shows(website)).toMatchObject({
        queue: { stopped },
        tasks: { C: { kind: "queue-stopped" } },
      });
      expect(t3.started()).toEqual(["A", "B"]);
      yield* website.continueQueue(archivedAt);
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C", "D"]);
      expect((yield* server.shows(website)).queue).toEqual({
        limit: 10,
        running: 4,
        stopped: null,
      });

      // One approval starts one worker.
      yield* website.update("A", { worker: null });
      yield* t3.changeWorker("B", "thread.deleted", { deletedAt: yield* DateTime.now });
      yield* pass;
      expect(t3.started()).toHaveLength(4);
      expect((yield* server.shows(website)).tasks).toMatchObject({ A: "none", B: "none" });

      yield* website.setWorkerLimit(0);
      yield* t3.plan(website, ["E"]);
      yield* website.delete;
      yield* TestClock.adjust("2 minutes");
      expect(t3.started()).toHaveLength(4);
      for (const table of [
        "initiative_task_plans",
        "initiative_queues",
        "initiative_worker_starts",
      ]) {
        expect(yield* t3.sql`SELECT * FROM ${t3.sql(table)}`, table).toEqual([]);
      }
    }),
  ),
);

it.effect("only a Stop or an archive of the coordinator holds what was approved before it", () =>
  withServer(
    (kit) =>
      Effect.gen(function* () {
        const t3 = yield* makeT3(kit);
        const tasks = yield* InitiativeTaskService.InitiativeTaskService;
        const user =
          "Stop was pressed on the coordinator. Queued tasks start again once you continue the queue.";
        const agent =
          "Another agent stopped the coordinator. Queued tasks start again once you continue the queue.";
        const archived =
          "The initiative was archived. Queued tasks start again once you continue the queue.";
        const archiving =
          "Archiving the initiative stopped its work. Queued tasks start again once you continue the queue.";
        const rows = [
          ["thread.stop", "6f1f0b7e-0000", user],
          ["run.interrupt", "6f1f0b7e-0001", user],
          ["thread.background-work.settle", "server:force-stop:run:1", user],
          ["run.interrupt", "server:force-stop:run:2", user],
          ["thread.stop", "command:mcp:1", agent],
          ["run.interrupt", "command:mcp:2", agent],
          ["thread.stop", "workflow:1", agent],
          ["run.interrupt", "workflow:2", agent],
          ["thread.archive", "initiative:archive:1", archived],
          ["thread.archive", "6f1f0b7e-0002", archived],
          ["thread.archive", "command:mcp:3", archived],
          ["thread.archive", "6f1f0b7e-0003", null, "rejected"],
          ["thread.stop", "initiative:archive:2", archiving],
          ["thread.stop", "initiative:pause:1", null],
          ["thread.background-work.settle", "stop-effect:1", null],
          ["message.dispatch", "6f1f0b7e-0004", null],
          ["queued-run.cancel", "6f1f0b7e-0005", null],
          ["queue.resume", "6f1f0b7e-0006", null],
          ["checkpoint.rollback", "6f1f0b7e-0007", null],
          ["runtime-request.respond", "6f1f0b7e-0008", null],
          ["thread.model-selection.set", "6f1f0b7e-0009", null],
          ["provider.switch", "6f1f0b7e-0010", null],
          ["provider-session.detach", "6f1f0b7e-0011", null],
          ["subagent.stop", "6f1f0b7e-0012", null],
          ["thread.metadata.update", "limit-arm:1", null],
        ] as const;
        const at = DateTime.formatIso(yield* DateTime.now);
        const stopOf = (initiative: LinkedInitiative) =>
          Effect.map(initiative.planned, ({ queue }) => queue!.stopped);
        const outcomes: Record<string, unknown> = {};
        const expected: typeof outcomes = {};
        for (const [index, [type, commandId, reason, status]] of rows.entries()) {
          const initiative = yield* t3.create(`row-${index}`);
          yield* t3.plan(initiative, ["A"]);
          yield* t3.receive(initiative.initiativeId, type, commandId, status);
          yield* tasks.transact(Effect.void);
          const name = `${type} ${commandId}`;
          outcomes[name] = yield* stopOf(initiative);
          expected[name] = reason === null ? null : { reason, at };
        }
        expect(outcomes).toEqual(expected);

        // What is approved after a Stop was approved knowing about it, until the next one.
        const later = yield* t3.create("later");
        yield* t3.stop(later);
        yield* t3.plan(later, ["A"]);
        yield* tasks.transact(Effect.void);
        expect(yield* stopOf(later)).toBeNull();
        yield* t3.receive(later.initiativeId, "thread.stop", "twice");
        yield* t3.receive(later.initiativeId, "thread.stop", "twice");
        yield* tasks.transact(Effect.void);
        expect(yield* stopOf(later)).toEqual({ reason: user, at });
        yield* later.continueQueue(at);
        yield* tasks.transact(Effect.void);
        expect(yield* stopOf(later)).toBeNull();
        const { thread } = yield* t3.saveWorker(later.initiativeId, ThreadId.make("one"), "One");
        yield* t3.receive(thread.id, "thread.stop");
        yield* tasks.transact(Effect.void);
        expect(yield* stopOf(later)).toBeNull();

        // Two at the same time stay apart, and the newest one says why.
        yield* t3.stop(later);
        yield* tasks.transact(Effect.void);
        yield* later.withdraw("A");
        yield* t3.receive(later.initiativeId, "thread.stop", "command:mcp:4");
        yield* tasks.transact(Effect.void);
        expect(yield* stopOf(later)).toEqual({
          reason: agent,
          at: "1970-01-01T00:00:00.001Z",
        });
      }),
    { planApproval: true },
  ),
);

it.effect.each([false, true])(
  "a deleted success still separates failures after cleanup (offline=%s)",
  (offline) =>
    withQueue((t3) =>
      Effect.gen(function* () {
        const website = yield* t3.create();
        const server = yield* t3.serve;
        yield* t3.plan(website, ["A", "B", "C", "D"]);
        yield* pass;
        expect(t3.started()).toEqual(["A", "B", "C"]);
        yield* server.crash;
        yield* t3.end("A", "failed");
        yield* TestClock.adjust("1 second");
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* t3.end("B", "completed");
        yield* TestClock.adjust("1 second");
        yield* t3.end("C", "failed");
        const id = initiativeWorkerThreadId(t3.starts[1]!.commandId);
        yield* t3.changeWorker("B", "thread.deleted", { deletedAt: yield* DateTime.now });
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2.pipe(
          Effect.provide(ProjectionMaintenance.layer),
          Effect.provideService(SqlClient.SqlClient, t3.sql),
        );
        if (offline) {
          yield* maintenance.pruneEventStore(Effect.void, { offline });
        } else {
          // Interrupt the batched purge after it removes the runs, before it marks the thread purged.
          yield* t3.sql`CREATE TEMP TRIGGER interrupt_purge BEFORE UPDATE OF title
        ON orchestration_v2_projection_threads BEGIN SELECT RAISE(ABORT, 'stop purge'); END`;
          yield* maintenance.purgeDeletedThread(id).pipe(Effect.flip);
          yield* t3.sql`DROP TRIGGER interrupt_purge`;
        }
        expect(
          yield* t3.sql`SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ${id}`,
        ).toEqual([]);
        const next = yield* t3.serve;
        yield* pass;
        const saved =
          yield* t3.sql`SELECT first_turn, first_turn_at FROM initiative_worker_starts WHERE worker_thread_id = ${id}`;
        expect({
          saved,
          stopped: (yield* next.shows(website)).queue!.stopped,
          starts: t3.started(),
        }).toEqual({
          saved: [{ first_turn: "succeeded", first_turn_at: at }],
          stopped: null,
          starts: ["A", "B", "C", "D"],
        });
      }),
    ),
);

it.effect("two workers that fail in a row stop the queue until it is continued", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(2);
      const server = yield* t3.serve;
      const stopped = Effect.map(server.shows(website), ({ queue }) => queue!.stopped);
      yield* t3.plan(website, ["A", "B", "C", "D", "E", "F", "G"]);
      yield* pass;
      yield* t3.end("A", "failed");
      yield* pass;
      yield* t3.end("B", "completed");
      yield* pass;
      yield* t3.end("C", "failed");
      yield* pass;
      expect(yield* stopped).toBeNull();
      expect(t3.started()).toEqual(["A", "B", "C", "D", "E"]);
      yield* t3.end("D", "failed");
      yield* pass;
      const first = (yield* stopped)!;
      expect(first.reason).toBe(
        'Two workers in a row failed before finishing their first turn: "C" and "D". Check what went wrong before you continue.',
      );
      yield* t3.end("E", "failed");
      yield* pass;
      expect(yield* stopped).toEqual(first);
      expect(t3.started()).toHaveLength(5);

      yield* website.continueQueue(first.at);
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
      yield* t3.end("F", "failed");
      yield* pass;
      expect(yield* stopped).toBeNull();
      // Also when nothing is queued any more.
      yield* t3.end("G", "failed");
      yield* pass;
      expect((yield* stopped)?.reason).toContain('"F" and "G"');
    }),
  ),
);

it.effect("a Stop that only Continue finds is shown, and the next Continue lifts it", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const server = yield* t3.serve;
      const shown = yield* server.open(website);
      yield* t3.plan(website, ["A"]);
      yield* t3.stop(website);
      yield* pass;
      const first = shown().queue!.stopped!;
      expect(first.reason).toContain("Stop was pressed");
      yield* website.withdraw("A");
      yield* pass;

      // Between two ticks, and without an event.
      yield* TestClock.adjust("1 second");
      yield* t3.receive(website.initiativeId, "thread.stop", "command:mcp:1");
      const second = {
        reason:
          "Another agent stopped the coordinator. Queued tasks start again once you continue the queue.",
        at: DateTime.formatIso(yield* DateTime.now),
      };
      expect(shown().queue!.stopped).toEqual(first);
      expect(yield* Effect.flip(website.continueQueue(first.at))).toMatchObject({
        reason: "wrong-status",
        message:
          "The queue stopped again since you last looked. Check the new reason, then continue.",
      });
      yield* TestClock.adjust("1 second");
      expect(shown().queue!.stopped).toEqual(second);
      yield* website.continueQueue(second.at);
      yield* TestClock.adjust("1 second");
      expect(shown().queue!.stopped).toBeNull();
    }),
  ),
);

it.effect("while the settings can't be read nothing starts, and the open list stays", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const server = yield* t3.serve;
      const shown = yield* server.open(website);
      yield* TestClock.adjust("1 second");
      t3.outside.settingsUnreadable = true;
      yield* t3.plan(website, ["A"]);
      yield* pass;
      expect(t3.started()).toEqual([]);
      expect(shown().queue).toEqual({ limit: 3, stopped: null });
      t3.outside.settingsUnreadable = false;
      yield* TestClock.adjust("40 seconds");
      expect(t3.started()).toEqual([]);
      yield* TestClock.adjust("30 seconds");
      expect(t3.started()).toEqual(["A"]);
      expect(shown().queue).toEqual({ limit: 3, running: 1, stopped: null });
    }),
  ),
);

it.effect("a failed worker whose thread is gone neither blocks the queue nor counts", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(1);
      yield* t3.plan(website, ["A", "B", "C"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* t3.end("A", "failed");
      yield* t3.sql`DELETE FROM orchestration_v2_projection_threads WHERE title = 'A'`;
      yield* pass;
      expect(t3.started()).toEqual(["A", "B"]);
      yield* t3.end("B", "failed");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C"]);
      expect((yield* server.shows(website)).queue!.stopped).toBeNull();
    }),
  ),
);

it.effect("a failed worker whose turn can't be decoded neither blocks the queue nor counts", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(1);
      yield* t3.plan(website, ["A", "B", "C"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* t3.end("A", "failed");
      const workerId = initiativeWorkerThreadId(t3.starts[0]!.commandId);
      yield* t3.sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_remove(payload_json, '$.requestedAt') WHERE thread_id = ${workerId}
      `;
      yield* pass;
      expect(t3.started()).toEqual(["A", "B"]);
      yield* t3.end("B", "failed");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C"]);
      expect((yield* server.shows(website)).queue!.stopped).toBeNull();
    }),
  ),
);

it.effect("while the database can't read a failed worker nothing starts, and it still counts", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const website = yield* t3.create();
      yield* website.setWorkerLimit(1);
      yield* t3.plan(website, ["A", "B", "C"]);
      const server = yield* t3.serve;
      yield* pass;
      const workerId = initiativeWorkerThreadId(t3.starts[0]!.commandId);
      const { getThreadRecords } = projections;
      const reading = vi
        .spyOn(projections, "getThreadRecords")
        .mockImplementation((threadId, ...rest) =>
          threadId === workerId
            ? new ProjectionStore.ProjectionStoreReadError({ threadId, cause: diskError })
            : getThreadRecords(threadId, ...rest),
        );
      yield* t3.end("A", "failed");
      yield* pass;
      expect(reading).toHaveBeenCalled();
      expect(t3.started()).toEqual(["A"]);
      reading.mockRestore();
      yield* TestClock.adjust("70 seconds");
      expect(t3.started()).toEqual(["A", "B"]);
      yield* t3.end("B", "failed");
      yield* pass;
      expect((yield* server.shows(website)).queue!.stopped?.reason).toContain('"A" and "B"');
    }),
  ),
);

it.effect("a usage limit that turns into a failure counts, unless Continue came before that", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ autoResumeLimitedThreads: true });
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      const server = yield* t3.serve;
      const stopped = Effect.map(server.shows(website), ({ queue }) => queue!.stopped);
      yield* t3.plan(website, ["Limited 1", "Limited 2", "Failed 1"]);
      yield* pass;
      for (const title of ["Limited 1", "Limited 2"]) {
        yield* t3.hitLimit(title);
        yield* t3.end(title, "failed");
      }
      yield* t3.end("Failed 1", "failed");
      yield* pass;
      expect(yield* stopped).toBeNull();
      yield* t3.dontResume("Limited 1");
      yield* pass;
      const stop = (yield* stopped)!;
      expect(stop.reason).toContain('"Limited 1"');
      expect(stop.reason).toContain('"Failed 1"');

      yield* website.continueQueue(stop.at);
      yield* t3.plan(website, ["Failed 2"]);
      yield* pass;
      yield* t3.dontResume("Limited 2");
      yield* t3.end("Failed 2", "failed");
      yield* pass;
      expect(yield* stopped).toBeNull();
    }),
  ),
);

const coordinators = McpToolkitSupport.makeScriptedProviderAdapter({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  model: "gpt-5",
  cwd: "/w/website",
  capabilities: CodexProviderCapabilities,
  turns: [],
});
/** Long enough to look for a base in one pass and to start from it in the next. */
const twoPasses = TestClock.adjust("20 seconds");
const NO_BASE = { branch: null, commit: null, pr: null };

it.effect("in a run a task starts on what it waits for, and holds up no other meanwhile", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      yield* t3.run(website);
      yield* t3.finished(website, "A");
      for (const id of ["Marked done", "Dropped"]) yield* website.create(id);
      yield* t3.plan(website, [
        proposal("On A", { waitsFor: ["Marked done", "A"] }),
        proposal("On nothing", { waitsFor: ["Marked done"] }),
        proposal("On dropped", { waitsFor: ["Dropped", "A"] }),
        "Unrelated",
      ]);
      yield* website.update("Marked done", { resolution: "done" });
      yield* website.update("Dropped", { resolution: "canceled" });
      const head = headOf("a", 1);
      const { bases } = t3.outside;
      bases.set("On A", { signature: "1", waitsFor: ["Marked done", "A"], base: on(head) });
      bases.set("On nothing", {
        signature: "1",
        waitsFor: ["Marked done"],
        base: { kind: "default" },
      });
      bases.set("On dropped", { signature: "1", waitsFor: ["Dropped", "A"], base: on(head) });
      const [onA, onNothing] = [
        yield* t3.holdAt("base: On A"),
        yield* t3.holdAt("base: On nothing"),
      ];
      const server = yield* t3.serve;
      yield* twoPasses;
      yield* onA.reached;
      yield* onNothing.reached;
      expect(t3.started()).toEqual(["Unrelated"]);
      const { tasks } = yield* server.shows(website);
      expect(tasks).toMatchObject({
        "On A": { kind: "tasks", taskIds: ["A"] },
        "On nothing": { kind: "tasks", taskIds: ["Marked done"] },
        "On dropped": { kind: "canceled-task", taskId: "Dropped" },
      });

      yield* onA.release;
      yield* onNothing.release;
      yield* twoPasses;
      const { branch, commit, pullRequest: pr } = head;
      expect(t3.starts.map(({ title, brief, base }) => [title, brief, base])).toEqual([
        ["Unrelated", "Unrelated", undefined],
        [
          "On A",
          "On A\n\nYour branch starts from `a`, the branch of pull request #1, which isn't merged yet. Open your own pull request against `a`.",
          { branch, commit },
        ],
        ["On nothing", "On nothing", undefined],
      ]);
      expect(yield* t3.savedBase("On A")).toEqual({ branch, commit, pr });
      for (const id of ["Unrelated", "On nothing"]) {
        expect(yield* t3.savedBase(id)).toEqual(NO_BASE);
      }
      expect(t3.resolved.toSorted()).toEqual(["On A", "On nothing"]);
      yield* website.update("On A", { worker: ThreadId.make("A") });
      expect(yield* t3.savedBase("On A")).toEqual(NO_BASE);
    }),
  ),
);

/** What holds each task back, as the app and the coordinator's list show it. */
const holdsOf = (list: InitiativeTaskListResult) => Object.fromEntries(taskHolds(list));

it.effect("only what just lacks a worker is Queued, and the rest says what it waits for", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const s = ThreadId.make("S");
      yield* t3.saveWorker(website.initiativeId, s, "S");
      yield* website.create("S", { worker: s });
      yield* website.propose([proposal("R")]);
      yield* t3.plan(website, [
        proposal("A", { waitsFor: ["R"] }),
        proposal("B", { waitsFor: ["A"] }),
        proposal("C", { waitsFor: ["B"] }),
        proposal("D", { waitsFor: ["S"] }),
      ]);
      yield* website.sendBack(["R"], "Split it");
      const server = yield* t3.serve;
      yield* twoPasses;
      expect(t3.started()).toEqual([]);
      const shown = yield* server.list(website);
      const user = { state: "blocked", more: 0, rootId: "R", remedy: "approve", by: "user" };
      const automatic = { state: "blocked", more: 0, remedy: "wait", by: "automatic" };
      const onS = { ...automatic, cause: "task-working", taskId: "S", rootId: "S" };
      expect(holdsOf(shown)).toEqual({
        A: { ...user, cause: "task-sent-back", taskId: "R" },
        B: { ...user, cause: "task-blocked", taskId: "A" },
        C: { ...user, cause: "task-blocked", taskId: "B" },
        D: onS,
      });
      expect(idleCapacity(shown)).toEqual({
        limit: 3,
        running: 1,
        free: 2,
        actions: [{ rootId: "R", remedy: "approve", unblocks: ["A", "B", "C"] }],
      });
      expect(yield* server.listed(website)).toEqual(shown);

      yield* website.setWorkerLimit(2);
      yield* t3.approve(website, ["R"]);
      yield* pass;
      yield* t3.plan(website, ["E"]);
      yield* pass;
      expect(t3.started()).toEqual(["R"]);
      const queued = { state: "queued", cause: "slot", more: 0, remedy: "wait", by: "automatic" };
      const full = yield* server.list(website);
      expect(holdsOf(full)).toMatchObject({
        A: { ...automatic, cause: "task-working", taskId: "R" },
        C: { ...automatic, cause: "task-blocked", rootId: "R" },
        D: onS,
        E: queued,
      });
      expect(idleCapacity(full)).toBeNull();

      // The first in order stay blocked, and the free worker goes to the one that can start.
      yield* t3.end("S", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["R", "E"]);
      expect(holdsOf(yield* server.list(website)).D).toMatchObject({
        cause: "task-unchecked",
        remedy: "mark-done",
        by: "user",
      });
      yield* website.update("S", { resolution: "done" });
      yield* pass;
      expect(holdsOf(yield* server.list(website)).D).toEqual(queued);
      yield* t3.end("R", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["R", "E", "D"]);
      yield* website.update("R", { resolution: "done" });
      yield* t3.end("E", "completed");
      yield* twoPasses;
      expect(t3.started()).toEqual(["R", "E", "D", "A"]);
      expect((yield* website.planned).tasks.find(({ id }) => id === "A")!.plan!.waitsFor).toEqual([
        "R",
      ]);
    }),
  ),
);

it.effect("nothing is said of free workers while halted, nor that one approval does for two", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.propose([proposal("R"), proposal("S")]);
      yield* t3.plan(website, [proposal("A", { waitsFor: ["R", "S"] })]);
      yield* website.pause;
      const server = yield* t3.serve;
      yield* pass;
      const idle = Effect.map(server.list(website), idleCapacity);
      expect(holdsOf(yield* server.list(website)).A).toMatchObject({ taskId: "R", more: 1 });
      expect(yield* idle).toBeNull();
      yield* website.resume;
      yield* pass;
      const approve = (rootId: string, ...unblocks: ReadonlyArray<string>) => ({
        rootId,
        remedy: "approve",
        unblocks,
      });
      expect(yield* idle).toMatchObject({ free: 3, actions: [approve("R"), approve("S")] });
      yield* website.update("S", { resolution: "done" });
      yield* pass;
      expect(yield* idle).toMatchObject({ actions: [approve("R", "A")] });

      const asking = yield* t3.create("asking");
      yield* t3.runs.open({
        runId: InitiativeRunId.make("asking"),
        initiativeId: asking.initiativeId,
        goal: "Ship it",
      });
      yield* asking.propose([proposal("P")]);
      yield* t3.plan(asking, [proposal("B", { waitsFor: ["P"] })]);
      yield* pass;
      expect(idleCapacity(yield* server.list(asking))).toBeNull();
      expect(t3.started()).toEqual([]);
    }),
  ),
);

it.effect("a full disk blocks a task also while all workers are taken, and never starts it", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(1);
      yield* t3.plan(website, ["First", "A", "B"]);
      const server = yield* t3.serve;
      const holdOf = (id: string) => Effect.map(server.list(website), (list) => holdsOf(list)[id]);
      yield* pass;
      const disk = { state: "blocked", cause: "disk-space", remedy: "free-space", by: "user" };
      const slot = { state: "queued", cause: "slot" };
      const check = Effect.fnUntraced(function* (freeGiB: number, hold: object, starts: string) {
        t3.outside.freeGiB = freeGiB;
        yield* TestClock.adjust("70 seconds");
        expect(t3.started()).toEqual(starts.split(" "));
        expect(yield* holdOf(starts === "First" ? "A" : "B")).toMatchObject(hold);
      });
      yield* check(5, disk, "First");
      yield* check(900, slot, "First");
      t3.outside.freeGiB = 5;
      yield* t3.end("First", "completed");
      yield* check(5, disk, "First");
      yield* check(900, slot, "First A");
      yield* website.setWorkerLimit(0);
      yield* t3.end("A", "completed");
      yield* check(
        900,
        { state: "blocked", cause: "worker-limit", remedy: "raise-limit" },
        "First A",
      );
      yield* website.setWorkerLimit(1);
      yield* pass;
      expect(t3.started()).toEqual(["First", "A", "B"]);
    }),
  ),
);

it.effect("no mark, reason or hold starts a task or takes away what it waits for", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(1);
      yield* website.propose([proposal("R")]);
      yield* t3.plan(website, [
        proposal("Marked", { waitsFor: ["R"] }),
        proposal("Needs it", {
          waitsFor: ["R"],
          waitReasons: [{ taskId: taskId("R"), kind: "needs-code", why: "Uses its parser." }],
        }),
        "Independent",
      ]);
      yield* website.sendBack(["R"]);
      yield* website.pause;
      const server = yield* t3.serve;
      const check = Effect.fnUntraced(function* (starts: ReadonlyArray<string>) {
        yield* twoPasses;
        expect(t3.started()).toEqual(starts);
        const list = yield* server.list(website);
        expect(Object.fromEntries(outOfDateWaits(list))).toEqual({ Marked: ["R"] });
        expect(list.tasks.find(({ id }) => id === "Marked")!.plan).toMatchObject({
          approval: "approved",
          waitsFor: ["R"],
        });
        return list;
      });
      const paused = yield* check([]);
      expect(holdsOf(paused).Independent).toMatchObject({ cause: "paused", remedy: "resume" });
      expect(idleCapacity(paused)).toBeNull();
      yield* website.resume;
      yield* check(["Independent"]);
      yield* t3.end("Independent", "completed");
      yield* check(["Independent"]);
      yield* t3.stop(website);
      // The Stop is only on paper here, so something else has the queue look.
      yield* website.create("Later");
      const stopped = yield* check(["Independent"]);
      expect(holdsOf(stopped).Marked).toMatchObject({ cause: "task-sent-back", taskId: "R" });
      expect(idleCapacity(stopped)).toBeNull();
    }),
  ),
);

it.effect("a pause during a start outlasts a restart, and resuming twice starts one worker", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const fetching = yield* t3.holdAt("fetch: A");
      yield* t3.plan(website, ["A"]);
      const first = yield* t3.serve;
      yield* pass;
      yield* fetching.reached;
      yield* website.pause;
      yield* fetching.release;
      yield* pass;
      yield* first.crash;
      const second = yield* t3.serve;
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual([]);
      expect((yield* second.shows(website)).tasks.A).toEqual({ kind: "paused" });
      yield* website.resume;
      yield* website.resume;
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual(["A"]);
      expect(t3.started()).toEqual(["A", "A"]);
    }),
  ),
);

it.effect("Continue never lifts a Stop that came after the one it was pressed for", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const saving = yield* t3.holdAt("fetch: A");
      yield* t3.plan(website, ["A"]);
      const server = yield* t3.serve;
      const stoppedAt = Effect.map(server.list(website), ({ queue }) => queue!.stopped!.at);
      yield* pass;
      yield* saving.reached;
      yield* t3.stop(website);
      yield* saving.release;
      yield* pass;
      const first = yield* stoppedAt;
      yield* website.continueQueue(first);
      yield* TestClock.adjust("1 second");
      yield* t3.stop(website);
      yield* Effect.flip(website.continueQueue(first));
      yield* twoPasses;
      const second = yield* stoppedAt;
      expect(second).not.toBe(first);
      yield* Effect.flip(website.continueQueue(first));
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual([]);
      yield* website.continueQueue(second);
      yield* pass;
      expect(yield* t3.workersOf(website)).toEqual(["A"]);
    }),
  ),
);

it.effect("a dependency removed too late, twice or during a pause gives one worker", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      for (const id of ["R", "S"]) yield* website.create(id);
      yield* t3.plan(website, [
        proposal("A", { waitsFor: ["R"] }),
        proposal("B", { waitsFor: ["S"] }),
      ]);
      const without = Effect.fnUntraced(function* (id: string, removed: string) {
        const { tasks } = yield* website.planned;
        const { fingerprint } = tasks.find((task) => task.id === id)!.plan!;
        return {
          id: taskId(id),
          fingerprint: fingerprint!,
          withoutWaitingFor: taskId(removed),
        };
      });
      const click = (input: Effect.Success<ReturnType<typeof without>>) =>
        Effect.map(website.approve([input]), ({ results }) => results[0]!.refused?.reason ?? null);
      const lateClick = yield* without("A", "R");
      const fetching = yield* t3.holdAt("fetch: A");
      const server = yield* t3.serve;
      yield* website.update("R", { resolution: "done" });
      yield* pass;
      yield* fetching.reached;
      expect(yield* click(lateClick)).toBe("has-worker");
      yield* fetching.release;
      yield* pass;
      expect(yield* t3.workersOf(website)).toEqual(["A"]);

      yield* website.pause;
      yield* t3.sql`UPDATE initiative_task_plans SET approved_by_run = 'run' WHERE task_id = 'B'`;
      const pausedClick = yield* without("B", "S");
      expect(yield* click(pausedClick)).toBeNull();
      const saved = yield* t3.sql`
        SELECT approved_by_run, approved_fingerprint FROM initiative_task_plans WHERE task_id = 'B'
      `;
      const { fingerprint } = yield* without("B", "S");
      expect(fingerprint).not.toBe(pausedClick.fingerprint);
      expect(saved).toEqual([{ approved_by_run: null, approved_fingerprint: fingerprint }]);
      // The answer was lost, so the app sends it again.
      expect(yield* click(pausedClick)).toBe("changed");
      yield* twoPasses;
      expect((yield* server.shows(website)).tasks.B).toEqual({ kind: "paused" });
      yield* website.resume;
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual(["A", "B"]);
      expect(t3.started()).toEqual(["A", "B"]);
    }),
  ),
);

it.effect("the list says what each worker that others wait for needs", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ autoResumeLimitedThreads: true });
      const website = yield* t3.create();
      const now = yield* DateTime.now;
      const messages: Array<OrchestrationV2Run> = [];
      const rows = [
        ["Asks", "running", "asks", "answer"],
        ["Works", "running", "working", "wait"],
        ["Limited", "failed", "limited", "wait"],
        ["Setup", "failed", "setup-failed", "retry-setup"],
        ["Failed", "failed", "failed", "open-worker"],
        ["Stopped", "interrupted", "stopped", "open-worker"],
        ["Finished", "completed", "finished", "mark-done"],
        ["Unreadable", "failed", undefined, "open-worker"],
      ] as const;
      for (const [id, status] of rows) {
        const threadId = ThreadId.make(id);
        const { thread } = yield* t3.saveWorker(website.initiativeId, threadId, id);
        yield* website.create(id, { worker: threadId });
        if (id === "Limited") yield* t3.hitLimit(id);
        if (id === "Setup") {
          yield* t3.hitLimit(id, "git worktree add failed");
          messages.push(
            yield* t3.createRun(thread, "queued", { id: RunId.make("held"), ordinal: 2 }),
          );
        }
        if (status !== "running") yield* t3.end(id, status);
      }
      const nodeId = NodeId.make("question");
      yield* t3.record({
        type: "runtime-request.updated",
        threadId: ThreadId.make("Asks"),
        nodeId,
        payload: {
          id: RuntimeRequestId.make("question"),
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { getLimitRecoveryCandidates } = projections;
      const reading = vi
        .spyOn(projections, "getLimitRecoveryCandidates")
        .mockImplementation((input) =>
          input.threadId === "Unreadable"
            ? new ProjectionStore.ProjectionStoreReadError({
                threadId: input.threadId,
                cause: diskError,
              })
            : getLimitRecoveryCandidates(input),
        );
      yield* website.setWorkerLimit(10);
      yield* t3.plan(website, [
        ...rows.map(([id]) => proposal(`After ${id}`, { waitsFor: [id] })),
        proposal("After two", { waitsFor: ["Works", "Failed"] }),
      ]);
      const server = yield* t3.serve;
      yield* twoPasses;
      const shown = yield* server.list(website);
      const workers = new Map(shown.tasks.map(({ id, worker }) => [String(id), worker]));
      expect(rows.map(([id]) => [id, workers.get(id)?.state])).toEqual(
        rows.map(([id, , state]) => [id, state]),
      );
      const holds = holdsOf(shown);
      expect(rows.map(([id]) => [id, holds[`After ${id}`]!.remedy])).toEqual(
        rows.map(([id, , , remedy]) => [id, remedy]),
      );
      expect(holds["After two"]).toMatchObject({ cause: "task-failed", taskId: "Failed", more: 1 });
      expect(t3.started()).toEqual([]);
      reading.mockRestore();

      const held = Effect.map(
        server.list(website),
        ({ tasks }) => tasks.find(({ id }) => id === "Setup")!.worker!.heldMessages,
      );
      expect(yield* held).toBe(1);
      const [message] = messages;
      const change = (payload: OrchestrationV2Run) =>
        t3.record({
          type: "run.updated",
          threadId: payload.threadId,
          runId: payload.id,
          payload,
        });
      yield* change({ ...message!, queueHeld: true });
      expect(yield* held).toBe(1);
      yield* change({ ...message!, status: "completed", startedAt: now, completedAt: now });
      const delivered = yield* server.list(website);
      expect(delivered.tasks.find(({ id }) => id === "Setup")!.worker).not.toHaveProperty(
        "heldMessages",
      );

      yield* website.update("Failed", { resolution: "done" });
      yield* twoPasses;
      expect(t3.started()).toEqual(["After Failed"]);
      expect(holdsOf(yield* server.list(website))["After two"]).toMatchObject({
        cause: "task-working",
        taskId: "Works",
        more: 0,
      });
    }),
  ),
);

it.effect("while workers can't be counted nothing is said of them, and then the real cause", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.create("R");
      yield* website.setWorkerLimit(1);
      yield* t3.plan(website, [proposal("A", { waitsFor: ["R"] }), "B", "C"]);
      t3.outside.uncounted.add(website.initiativeId);
      const server = yield* t3.serve;
      yield* pass;
      const unread = yield* server.list(website);
      expect(unread.queue).toEqual({ limit: 1, stopped: null });
      expect(holdsOf(unread)).toMatchObject({
        B: { state: "queued", cause: "unknown" },
        C: { state: "queued", cause: "unknown" },
      });
      expect(idleCapacity(unread)).toBeNull();
      t3.outside.uncounted.clear();
      yield* TestClock.adjust("70 seconds");
      const read = yield* server.list(website);
      expect(read.queue).toMatchObject({ running: 1 });
      expect(holdsOf(read)).toEqual({
        A: expect.objectContaining({ cause: "task-unapproved", taskId: "R" }),
        C: expect.objectContaining({ state: "queued", cause: "slot" }),
      });
    }),
  ),
);

it.effect("a task whose branch is looked for says so, and starts once when that is found", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* t3.finished(website, "P");
      yield* t3.plan(website, ["X", proposal("On P", { waitsFor: ["P"] })]);
      const base = on(headOf("p", 1));
      t3.outside.bases.set("X", { signature: "1", waitsFor: [], base });
      t3.outside.bases.set("On P", { signature: "1", waitsFor: ["P"], base });
      const looking = [yield* t3.holdAt("base: X"), yield* t3.holdAt("base: On P")];
      const server = yield* t3.serve;
      yield* twoPasses;
      const shown = yield* server.list(website);
      const finding = {
        state: "blocked",
        cause: "finding-base",
        more: 0,
        remedy: "wait",
        by: "automatic",
      };
      expect(holdsOf(shown)).toEqual({ X: finding, "On P": finding });
      expect(shown.queue!.running).toBe(0);
      expect(t3.started()).toEqual([]);
      for (const { release } of looking) yield* release;
      yield* twoPasses;
      expect(t3.started()).toEqual(["X", "On P"]);
      expect(t3.resolved).toEqual(["X", "On P"]);
    }),
  ),
);

it.effect("a stopped queue is what holds a task back while its base isn't looked for", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* website.create("A");
      yield* t3.plan(website, [proposal("On A", { waitsFor: ["A"] })]);
      yield* website.update("A", { resolution: "done" });
      t3.outside.bases.set("On A", { signature: "1", waitsFor: ["A"], base: { kind: "default" } });
      yield* t3.stop(website);
      const server = yield* t3.serve;
      yield* twoPasses;
      expect((yield* server.shows(website)).tasks["On A"]).toEqual({ kind: "queue-stopped" });
      expect(t3.resolved).toEqual([]);
    }),
  ),
);

it.effect("a base that changes while a worker starts gives no worker, problem or long wait", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      yield* t3.run(website);
      yield* t3.finished(website, "A");
      yield* t3.plan(website, [
        proposal("Saved too late", { waitsFor: ["A"] }),
        proposal("Fetched too late", { waitsFor: ["A"] }),
      ]);
      const [before, after] = [headOf("a", 1, "b".repeat(40)), headOf("a", 1, "c".repeat(40))];
      const change = (id: string, signature: string, head: StackHead) =>
        t3.outside.bases.set(id, { signature, waitsFor: ["A"], base: on(head) });
      for (const id of ["Saved too late", "Fetched too late"]) change(id, "1", before);
      const saving = yield* t3.holdAt("fetch: Saved too late");
      const fetching = yield* t3.holdAt("fetch: Fetched too late");
      t3.outside.failures.set("Fetched too late", startError("base-changed", "It changed."));
      const server = yield* t3.serve;
      yield* twoPasses;
      yield* saving.reached;
      yield* fetching.reached;

      change("Saved too late", "2", after);
      change("Fetched too late", "1", after);
      const again = [
        yield* t3.holdAt("base: Saved too late"),
        yield* t3.holdAt("base: Fetched too late"),
      ];
      yield* saving.release;
      yield* fetching.release;
      yield* twoPasses;
      for (const { reached } of again) yield* reached;
      expect(yield* t3.workersOf(website)).toEqual(["A"]);
      const waiting = { kind: "tasks", taskIds: ["A"] };
      expect((yield* server.shows(website)).tasks).toMatchObject({
        "Saved too late": waiting,
        "Fetched too late": waiting,
      });

      t3.outside.failures.clear();
      for (const { release } of again) yield* release;
      yield* twoPasses;
      expect(t3.starts.map(({ title, base }) => [title, base?.commit])).toEqual([
        ["Saved too late", before.commit],
        ["Fetched too late", before.commit],
        ["Saved too late", after.commit],
        ["Fetched too late", after.commit],
      ]);
      expect(yield* t3.workersOf(website)).toEqual(["A", "Fetched too late", "Saved too late"]);
      expect((yield* t3.savedBase("Saved too late")).commit).toBe(after.commit);
    }),
  ),
);

it.effect("a run that ends while a worker is fetched gives no worker on unmerged work", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* website.create("A");
      yield* t3.plan(website, [proposal("On A", { waitsFor: ["A"] })]);
      yield* website.update("A", { resolution: "done" });
      const { bases } = t3.outside;
      bases.set("On A", { signature: "1", waitsFor: ["A"], base: on(headOf("a", 1)) });
      const fetching = yield* t3.holdAt("fetch: On A");
      yield* t3.serve;
      yield* twoPasses;
      yield* fetching.reached;
      bases.clear();
      yield* fetching.release;
      yield* TestClock.adjust("1 second");
      expect(yield* t3.workersOf(website)).toEqual([]);
    }),
  ),
);

it.effect.each(["stop", "deadline"] as const)(
  "only the user's own approval survives a run ending during fetch: %s",
  (end) =>
    withQueue((t3) =>
      Effect.gen(function* () {
        const website = yield* t3.create();
        yield* website.setWorkerLimit(2);
        yield* t3.run(website);
        yield* t3.plan(website, ["Automatic", "Manual"]);
        const { runId } = (yield* t3.runs.current(website.initiativeId))!;
        yield* t3.sql`UPDATE initiative_task_plans SET approved_by_run = ${runId} WHERE task_id = 'Automatic'`;
        const automatic = yield* t3.holdAt("fetch: Automatic");
        const manual = yield* t3.holdAt("fetch: Manual");
        yield* t3.serve;
        yield* twoPasses;
        yield* automatic.reached;
        yield* manual.reached;
        if (end === "stop") {
          yield* t3.runs.move({
            runId,
            from: ["running"],
            to: "ended",
            values: { ended: { reason: "user" } },
          });
        } else {
          yield* t3.runs.move({
            runId,
            from: ["running"],
            to: "running",
            values: { endsAt: DateTime.formatIso(yield* DateTime.now) },
          });
        }
        yield* automatic.release;
        yield* manual.release;
        yield* twoPasses;
        expect(yield* t3.workersOf(website)).toEqual(["Manual"]);
        const automaticPlan = (yield* website.planned).tasks.find(
          ({ id }) => id === "Automatic",
        )!.plan;
        expect(automaticPlan?.approval).toBe("proposed");
        expect(
          yield* t3.sql`SELECT task_id FROM initiative_task_plans WHERE start_command_id IS NOT NULL`,
        ).toEqual([]);
      }),
    ),
);

it.effect("an approval from before a run ended is used up when its start gives no worker", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* t3.plan(website, ["Failed", "Abandoned"]);
      const failing = yield* t3.holdAt("fetch: Failed");
      const abandoned = yield* t3.holdAt("fetch: Abandoned");
      t3.outside.failures.set("Failed", startError("fetch-failed", "No network."));
      const first = yield* t3.serve;
      yield* twoPasses;
      yield* failing.reached;
      yield* abandoned.reached;
      const { runId } = (yield* t3.runs.current(website.initiativeId))!;
      yield* t3.runs.move({
        runId,
        from: ["running"],
        to: "ended",
        values: { ended: { reason: "user" } },
      });
      yield* TestClock.adjust("1 second");
      yield* failing.release;
      yield* TestClock.adjust("1 second");
      yield* first.crash;
      t3.outside.failures.clear();
      const second = yield* t3.serve;
      yield* TestClock.adjust("5 minutes");
      expect(t3.started().toSorted()).toEqual(["Abandoned", "Failed"]);
      expect((yield* second.shows(website)).tasks).toEqual({
        Failed: "proposed",
        Abandoned: "proposed",
      });
      // What the user approves after the run is theirs.
      yield* t3.approve(website, ["Failed"]);
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual(["Failed"]);
    }),
  ),
);

it.effect("nothing starts once a run is due to end, also before it was ended", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const [late, bypassed] = [yield* t3.create("late"), yield* t3.create("bypassed")];
      yield* t3.run(late);
      const { runId } = (yield* t3.runs.current(late.initiativeId))!;
      yield* t3.runs.move({
        runId,
        from: ["running"],
        to: "running",
        values: { endsAt: "1970-01-01T00:00:01.000Z" },
      });
      yield* t3.run(bypassed);
      yield* TestClock.adjust("2 seconds");
      yield* t3.runs.record({
        threadId: bypassed.initiativeId,
        source: "t3",
        kind: "problem",
        important: true,
        key: "merged:1",
        question: "#1 was merged",
      });
      yield* t3.plan(late, ["Late"]);
      yield* t3.plan(bypassed, ["Bypassed"]);
      yield* t3.serve;
      yield* TestClock.adjust("2 minutes");
      expect(t3.started()).toEqual([]);
    }),
  ),
);

it.effect("a run that starts lets work start on what was finished before it", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* website.setWorkerLimit(10);
      yield* t3.finished(website, "A");
      yield* t3.plan(website, [proposal("On A", { waitsFor: ["A"] })]);
      yield* t3.serve;
      yield* twoPasses;
      t3.outside.bases.set("On A", { signature: "1", waitsFor: ["A"], base: on(headOf("a", 1)) });
      yield* TestClock.adjust("1 minute");
      expect(t3.started()).toEqual([]);
      yield* t3.run(website);
      yield* twoPasses;
      expect(t3.started()).toEqual(["On A"]);
    }),
  ),
);

it.effect("a base that couldn't be read is looked for a minute later, also for a rework", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* t3.finished(website, "A");
      yield* website.propose([proposal("Rework", { waitsFor: ["A"], description: "Use UTC." })]);
      const own = headOf("dates", 7);
      yield* t3.sql`UPDATE initiative_task_plans SET rework_round = 1,
        rework_decision_id = 'dates', rework_pr_json = ${JSON.stringify(own.pullRequest)}
        WHERE task_id = 'Rework'`;
      yield* t3.approve(website, ["Rework"]);
      const known = { signature: "1", waitsFor: ["A"] };
      t3.outside.bases.set("Rework", { ...known, base: waitsFor("A") });
      const server = yield* t3.serve;
      yield* twoPasses;
      expect((yield* server.shows(website)).tasks).toEqual({
        A: "has a worker",
        Rework: { kind: "tasks", taskIds: ["A"] },
      });
      t3.outside.bases.set("Rework", { ...known, base: on(own), below: 6 });
      // Another pass doesn't look for it sooner.
      yield* website.create("Something else");
      yield* TestClock.adjust("30 seconds");
      expect(t3.resolved).toEqual(["Rework"]);
      yield* TestClock.adjust("40 seconds");
      expect(t3.resolved).toEqual(["Rework", "Rework"]);
      expect(t3.starts.map(({ brief, base }) => ({ brief, base }))).toEqual([
        {
          brief:
            "Rework\n\nUse UTC.\n\nUpdate pull request #7. Commit here and push with `git push origin HEAD:dates`. Don't open another one and don't force-push. First bring the current head of #6 into your branch.",
          base: { branch: own.branch, commit: own.commit },
        },
      ]);
    }),
  ),
);

it.effect("the coordinator hears once of work that isn't in one line, unless that passes", () =>
  withQueue(
    (t3) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const website = yield* t3.create();
        yield* t3.run(website);
        for (const id of ["Dates", "Export"]) yield* t3.finished(website, id);
        yield* t3.plan(website, [
          proposal("Both", { waitsFor: ["Dates", "Export"] }),
          proposal("Passing", { waitsFor: ["Dates"] }),
        ]);
        const told = Effect.map(
          orchestrator.getThreadProjection(website.initiativeId),
          ({ messages }) => messages.map(({ text }) => text),
        );
        const both = {
          kind: "base",
          reason: "not-in-line",
          taskIds: ["Dates", "Export"].map(taskId),
        } as const;
        const passing = {
          kind: "base",
          reason: "no-pull-request",
          taskIds: [taskId("Dates")],
        } as const;
        const { bases } = t3.outside;
        bases.set("Both", {
          signature: "1",
          waitsFor: both.taskIds,
          base: { kind: "wait", wait: both },
        });
        bases.set("Passing", {
          signature: "1",
          waitsFor: passing.taskIds,
          base: { kind: "wait", wait: passing },
        });
        const server = yield* t3.serve;
        yield* twoPasses;
        expect((yield* server.shows(website)).tasks).toMatchObject({
          Both: both,
          Passing: passing,
        });
        expect(yield* told).toEqual([]);
        bases.set("Passing", {
          signature: "2",
          waitsFor: passing.taskIds,
          base: on(headOf("dates", 1)),
        });
        yield* TestClock.adjust("70 seconds");
        const once = [
          '"Both" can\'t start yet: it needs "Dates" and "Export", and no branch contains all of their work. Put them in one line: have one worker bring the other\'s branch, or the default branch if that work is merged, into its own and push.',
        ];
        expect(yield* told).toEqual(once);
        // The same work, of which only the other task is in the way now.
        bases.set("Both", {
          signature: "1",
          waitsFor: both.taskIds,
          base: {
            kind: "wait",
            wait: { ...both, reason: "no-pull-request", taskIds: [taskId("Dates")] },
          },
        });
        yield* TestClock.adjust("3 minutes");
        bases.set("Both", {
          signature: "1",
          waitsFor: both.taskIds,
          base: {
            kind: "wait",
            wait: { ...both, reason: "no-pull-request", taskIds: [taskId("Export")] },
          },
        });
        yield* TestClock.adjust("3 minutes");
        const needs = (title: string) =>
          `"Both" can't start yet: it needs "${title}", whose worker has finished without a pull request. Have it push its work and open one. If the task needs no pull request, set it to done with initiative_task_update.`;
        once.push(needs("Dates"), needs("Export"));
        expect(yield* told).toEqual(once);
        yield* server.crash;
        const looks = t3.resolved.length;
        yield* t3.serve;
        yield* TestClock.adjust("3 minutes");
        expect(t3.resolved.slice(looks, looks + 2)).toEqual(["Both", "Both"]);
        expect(yield* told).toEqual(once);
        expect(t3.started()).toEqual(["Passing"]);
      }),
    { adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([coordinators]) },
  ),
);

it.effect("a worker's first turn is decided by its runs in order, not by what came later", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      type Status = OrchestrationV2Run["status"];
      type Mark = "usageLimitContinuationOfRunId" | "restartContinuationOfRunId";
      // How the first run ended, the next one, who started that, and which of them decides.
      const rows: ReadonlyArray<
        readonly [
          "failed" | "interrupted" | "limited",
          Status,
          Mark | "the user",
          readonly ["succeeded" | "failed", 0 | 1] | null,
        ]
      > = [
        ["failed", "running", "the user", ["failed", 0]],
        ["failed", "completed", "the user", ["failed", 0]],
        ["failed", "failed", "the user", ["failed", 0]],
        ["failed", "interrupted", "the user", ["failed", 0]],
        ["interrupted", "failed", "the user", ["failed", 1]],
        ["limited", "completed", "the user", ["failed", 0]],
        ["limited", "completed", "usageLimitContinuationOfRunId", ["succeeded", 1]],
        ["limited", "failed", "usageLimitContinuationOfRunId", ["failed", 1]],
        ["limited", "running", "usageLimitContinuationOfRunId", null],
        ["failed", "completed", "restartContinuationOfRunId", ["succeeded", 1]],
        ["failed", "failed", "restartContinuationOfRunId", ["failed", 1]],
        ["failed", "running", "restartContinuationOfRunId", null],
      ];
      const expected: Record<string, unknown> = {};
      for (const [first, second, by, decides] of rows) {
        const id = `${first}, then ${second} by ${by}`;
        const { thread, run } = yield* t3.saveWorker(website.initiativeId, ThreadId.make(id), id);
        const ends = [yield* DateTime.now];
        if (first === "limited") yield* t3.hitLimit(id);
        yield* t3.end(id, first === "limited" ? "failed" : first);
        yield* TestClock.adjust("1 second");
        ends.push(yield* DateTime.now);
        yield* t3.createRun(thread, second, {
          id: RunId.make(`second:${id}`),
          ordinal: 2,
          userMessageId: MessageId.make(`second:${id}`),
          completedAt: second === "running" ? null : ends[1]!,
          ...(by === "the user" ? {} : { [by]: run.id }),
        });
        yield* t3.sql`INSERT INTO initiative_worker_starts ${t3.sql.insert({
          worker_thread_id: id,
          coordinator_thread_id: website.initiativeId,
          commits_left_out: 0,
          created_at: DateTime.formatIso(ends[0]!),
        })}`;
        expected[id] =
          decides === null ? [null, null] : [decides[0], DateTime.formatIso(ends[decides[1]]!)];
      }
      // Its setup failed and was retried, and then all of it was rolled back.
      const again = ThreadId.make("rolled back, then completed");
      const { thread, run } = yield* t3.saveWorker(website.initiativeId, again, again);
      const setupAt = yield* DateTime.now;
      yield* t3.record({
        type: "turn-item.updated",
        threadId: again,
        payload: {
          id: TurnItemId.make("setup failure"),
          threadId: again,
          runId: run.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "cancelled",
          title: null,
          startedAt: setupAt,
          completedAt: setupAt,
          updatedAt: setupAt,
          type: "error",
          failure: {
            class: "unknown",
            message: "No worktree",
            code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
            retryable: null,
          },
        },
      });
      yield* t3.record({
        type: "run.updated",
        threadId: again,
        runId: run.id,
        payload: { ...run, status: "rolled_back", completedAt: setupAt },
      });
      yield* TestClock.adjust("1 second");
      const redoneAt = yield* DateTime.now;
      yield* t3.createRun(thread, "completed", {
        id: RunId.make("redone"),
        ordinal: 2,
        userMessageId: MessageId.make("redone"),
        completedAt: redoneAt,
      });
      yield* t3.sql`INSERT INTO initiative_worker_starts ${t3.sql.insert({
        worker_thread_id: again,
        coordinator_thread_id: website.initiativeId,
        commits_left_out: 0,
        created_at: DateTime.formatIso(setupAt),
      })}`;
      expected[again] = ["succeeded", DateTime.formatIso(redoneAt)];
      // By now nobody expects T3 Code to try a failed continuation again.
      yield* TestClock.adjust("1 hour");
      yield* t3.serve;
      yield* pass;
      const saved = yield* t3.sql<Record<"id" | "outcome" | "at", string>>`
        SELECT worker_thread_id AS "id", first_turn AS "outcome", first_turn_at AS "at"
        FROM initiative_worker_starts
      `;
      expect(Object.fromEntries(saved.map(({ id, outcome, at }) => [id, [outcome, at]]))).toEqual(
        expected,
      );
    }),
  ),
);

it.effect("nothing starts on a server that can't count the Stops, unless that passes", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.plan(website, ["A"]);
      const later = yield* t3.create("later");
      yield* t3.plan(later, ["B"]);
      // As if both had been approved before the feature was switched on.
      yield* t3.sql`UPDATE initiative_queues SET stops_seen = NULL`;
      const serve = Effect.gen(function* () {
        const serving = yield* Effect.forkScoped(t3.serve);
        yield* TestClock.adjust("5 minutes");
        return yield* Fiber.join(serving);
      });
      const { withTransaction } = t3.sql;
      let failures = Infinity;
      vi.spyOn(t3.sql, "withTransaction").mockImplementation(
        <A, E, R>(save: Effect.Effect<A, E, R>) =>
          Effect.suspend(() => (failures-- > 0 ? Effect.fail(diskError) : withTransaction(save))),
      );
      t3.outside.beforeFirstPass = Effect.sync(() => {
        failures = 0;
      });
      const first = yield* serve;
      yield* TestClock.adjust("11 minutes");
      expect(t3.started()).toEqual([]);
      yield* first.crash;

      failures = 1;
      t3.outside.beforeFirstPass = Effect.orDie(t3.stop(later));
      const second = yield* serve;
      yield* pass;
      expect(t3.started()).toEqual(["A"]);
      expect((yield* second.shows(later)).tasks).toEqual({ B: { kind: "queue-stopped" } });
    }),
  ),
);

it.effect("a Stop beside the second failure wins, and the coordinator isn't woken", () =>
  withQueue(
    (t3) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { dispatch } = orchestrator;
        const notices: Array<string> = [];
        let beforeNotice: Effect.Effect<void, Error> = Effect.void;
        using _dispatch = vi.spyOn(orchestrator, "dispatch").mockImplementation((command) => {
          if (!command.commandId.startsWith("initiative-queue-stopped:")) return dispatch(command);
          notices.push(command.commandId);
          return Effect.andThen(Effect.orDie(beforeNotice), dispatch(command));
        });
        const messages = ({ initiativeId }: LinkedInitiative) =>
          Effect.map(orchestrator.getThreadProjection(initiativeId), (projection) =>
            projection.messages.map(({ text }) => text),
          );
        const server = yield* t3.serve;
        const reason = (initiative: LinkedInitiative) =>
          Effect.map(server.shows(initiative), ({ queue }) => queue!.stopped?.reason);
        const failTwo = Effect.fn("failTwo")(function* (name: string, hasThird = true) {
          const initiative = yield* t3.create(name);
          yield* t3.plan(initiative, [
            `${name} 1`,
            `${name} 2`,
            ...(hasThird ? [`${name} 3`] : []),
          ]);
          yield* initiative.setWorkerLimit(2);
          yield* pass;
          yield* t3.end(`${name} 1`, "failed");
          // Workers that end at the same time come in no fixed order.
          yield* TestClock.adjust("1 millis");
          yield* t3.end(`${name} 2`, "failed");
          return initiative;
        });

        const together = yield* failTwo("together");
        yield* t3.stop(together);
        yield* pass;
        expect(yield* reason(together)).toContain("Stop was pressed");
        expect(notices).toEqual([]);

        const between = yield* failTwo("between");
        beforeNotice = Effect.suspend(() => {
          beforeNotice = Effect.void;
          return t3.stop(between);
        });
        yield* pass;
        expect(notices).toHaveLength(1);
        yield* pass;
        expect(yield* reason(between)).toContain("Stop was pressed");
        yield* TestClock.adjust("2 minutes");
        expect(yield* messages(between)).toEqual([]);

        // With nothing left to hold, the Stop only ends what the failures would have done.
        const last = yield* failTwo("last", false);
        yield* t3.stop(last);
        yield* TestClock.adjust("2 minutes");
        expect(yield* messages(last)).toEqual([]);
        expect(yield* reason(last)).toBeUndefined();
        yield* t3.plan(last, ["Approved after the Stop"]);
        yield* pass;
        expect(t3.started()).toContain("Approved after the Stop");

        // Nothing is wrong with these messages: without a Stop, one arrives.
        const alone = yield* failTwo("alone", false);
        yield* TestClock.adjust("2 minutes");
        expect(yield* messages(alone)).toEqual([
          expect.stringContaining('first turn ("alone 1" and "alone 2")'),
        ]);
      }),
    // The coordinator can be sent a message.
    { adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([coordinators]) },
  ),
);

it.effect("a refused message about a stopped queue is sent again a minute later, once", () =>
  withQueue(
    (t3) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
        const outage = vi
          .spyOn(adapters, "get")
          .mockImplementation(
            (instanceId) =>
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
          );
        const server = yield* t3.serve;
        const initiatives: Array<LinkedInitiative> = [];
        for (const name of ["waits", "stopped", "continued"]) {
          const initiative = yield* t3.create(name);
          yield* t3.plan(initiative, [`${name} 1`, `${name} 2`]);
          initiatives.push(initiative);
        }
        yield* pass;
        for (const title of t3.started()) yield* t3.end(title, "failed");
        yield* pass;
        const [, stopped, continued] = initiatives;
        expect(outage).toHaveBeenCalled();
        const { queue } = yield* server.shows(continued!);
        yield* continued!.continueQueue(queue!.stopped!.at);
        yield* t3.stop(stopped!);
        outage.mockRestore();
        const messages = Effect.forEach(initiatives, ({ initiativeId }) =>
          Effect.map(orchestrator.getThreadProjection(initiativeId), (projection) =>
            projection.messages.map(({ text }) => text),
          ),
        );
        // Another change doesn't make it try sooner.
        yield* initiatives[0]!.create("Something else");
        yield* TestClock.adjust("40 seconds");
        expect(yield* messages).toEqual([[], [], []]);
        yield* TestClock.adjust("30 seconds");
        const once = [[expect.stringContaining("two workers in a row failed")], [], []];
        expect(yield* messages).toEqual(once);
        yield* TestClock.adjust("15 minutes");
        expect(yield* messages).toEqual(once);
      }),
    { adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([coordinators]) },
  ),
);

it.effect("without Git, one queued task at a time runs in a project's folder", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const other = yield* t3.createInitiative("other", website.projectId);
      const elsewhere = yield* t3.create("elsewhere");
      t3.outside.sharesFolder = true;
      yield* t3.plan(website, ["A", "B"]);
      yield* t3.plan(elsewhere, ["D"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* t3.plan(other, ["C"]);
      yield* pass;
      const inUse = { kind: "shared-folder" };
      expect(t3.started().toSorted()).toEqual(["A", "D"]);
      expect((yield* server.shows(website)).tasks.B).toEqual(inUse);
      expect((yield* server.shows(other)).tasks.C).toEqual(inUse);
      yield* t3.end("A", "completed");
      // Another initiative's worker freed the folder, which can take a minute to notice.
      yield* TestClock.adjust("90 seconds");
      const next = t3.started().filter((title) => title !== "A" && title !== "D");
      expect(next).toHaveLength(1);
      yield* t3.end(next[0]!, "completed");
      yield* TestClock.adjust("90 seconds");
      expect(t3.started().toSorted()).toEqual(["A", "B", "C", "D"]);

      // Git couldn't be read before the claims, but each start sees that it shares the folder.
      yield* t3.end("B", "completed");
      yield* t3.end("C", "completed");
      const fetching = [yield* t3.holdAt("fetch: E"), yield* t3.holdAt("fetch: F")];
      t3.outside.foundShared = false;
      yield* t3.plan(website, ["E", "F"]);
      yield* pass;
      for (const { reached } of fetching) yield* reached;
      t3.outside.foundShared = undefined;
      for (const { release } of fetching) yield* release;
      yield* pass;
      const saved = (yield* t3.workersOf(website)).filter((title) => /^[EF]$/.test(title));
      expect(saved).toHaveLength(1);
      const last = saved[0] === "E" ? "F" : "E";
      expect((yield* server.shows(website)).tasks[last]).toEqual(inUse);

      // It takes no slot, but has left half-finished changes in the folder.
      t3.outside.limitedAndOff.add(other.initiativeId);
      yield* t3.end(saved[0]!, "completed");
      yield* TestClock.adjust("90 seconds");
      expect(yield* t3.workersOf(website)).not.toContain(last);
      expect((yield* server.shows(website)).tasks[last]).toEqual(inUse);
      t3.outside.limitedAndOff.clear();
      yield* TestClock.adjust("90 seconds");
      expect(yield* t3.workersOf(website)).toContain(last);
    }),
  ),
);

it.effect("queued work waits until the coordinator has run once", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      t3.outside.hasRun = false;
      yield* t3.plan(website, ["A"]);
      const server = yield* t3.serve;
      yield* TestClock.adjust("2 minutes");
      expect(t3.started()).toEqual([]);
      expect((yield* server.shows(website)).tasks.A).toEqual({ kind: "never-ran" });
      t3.outside.hasRun = true;
      const run = yield* t3.createRun(website.thread, "running");
      yield* t3.record({
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        payload: { ...run, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* pass;
      expect(t3.started()).toEqual(["A"]);
    }),
  ),
);

it.effect("nothing starts or stops until plan approval is switched on", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const databaseLayer = Layer.succeedContext(database);
    const [thread, stoppedThread] = yield* withQueue(
      (t3) =>
        Effect.gen(function* () {
          const tasks = yield* InitiativeTaskService.InitiativeTaskService;
          const website = yield* t3.create();
          yield* t3.plan(website, ["A", "B"]);
          const later = yield* t3.create("later");
          yield* t3.plan(later, ["C"]);
          const before = yield* t3.saved;
          const server = yield* t3.serve;
          yield* t3.stop(website);
          yield* tasks.transact(Effect.void);
          yield* TestClock.adjust("11 minutes");
          yield* website.continueQueue("1970-01-01T00:00:00.000Z");
          expect([t3.started(), t3.lookups, t3.reads()]).toEqual([[], [], 0]);
          expect(yield* t3.saved).toEqual(before);
          expect(yield* server.list(website)).toEqual(yield* website.planned);
          expect(yield* server.shows(website)).toEqual({
            queue: { limit: 3, stopped: null },
            tasks: { A: "free to start", B: "free to start" },
          });
          yield* server.crash;
          return [website.thread, later.thread] as const;
        }),
      { planApproval: false, databaseLayer },
    );
    yield* withQueue(
      (t3) =>
        Effect.gen(function* () {
          // This one is stopped after the switch, but before anything has looked at the queue.
          const later = t3.initiativeOf(stoppedThread);
          t3.outside.beforeFirstPass = t3
            .receive(later.initiativeId, "thread.stop", "after the switch")
            .pipe(Effect.orDie);
          const server = yield* t3.serve;
          yield* pass;
          expect(t3.started()).toEqual(["A", "B"]);
          expect(yield* t3.workersOf(t3.initiativeOf(thread))).toEqual(["A", "B"]);
          expect((yield* server.shows(later)).tasks).toEqual({ C: { kind: "queue-stopped" } });
        }),
      { databaseLayer },
    );
  }).pipe(Effect.scoped),
);

it.effect("the coordinator's lower limit holds back new starts only, until the user lifts it", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.plan(website, ["A", "B", "C", "D", "E", "F"]);
      const server = yield* t3.serve;
      yield* pass;
      yield* website.control({ action: "set-limit", limit: 1 });
      yield* t3.end("A", "completed");
      yield* t3.end("B", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C"]);
      expect(yield* server.shows(website)).toMatchObject({
        queue: { limit: 3, running: 1, coordinator: { limit: { value: 1 }, hold: null } },
        tasks: { C: "has a worker", D: { kind: "slot" } },
      });
      yield* t3.end("C", "completed");
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C", "D"]);
      const { queue } = yield* server.list(website);
      yield* website.lift(queue!.coordinator!.seq);
      yield* pass;
      expect(t3.started()).toEqual(["A", "B", "C", "D", "E", "F"]);
    }),
  ),
);

it.effect("a limit set while two workers are fetched lets one start, and the other after it", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      // Just enough for two, so space that stays reserved for a refused start would show.
      t3.outside.freeGiB = 13;
      const fetching = [yield* t3.holdAt("fetch: A"), yield* t3.holdAt("fetch: B")];
      yield* t3.plan(website, ["A", "B"]);
      const server = yield* t3.serve;
      yield* pass;
      for (const { reached } of fetching) yield* reached;
      // Neither counts as running yet, as one of them won't start.
      expect(yield* website.control({ action: "set-limit", limit: 1 })).toEqual({
        applied: true,
        running: 0,
        message: "At most 1 run at once. The user's limit stays 3.",
      });
      const read = yield* server.read(website);
      expect([read.running, ...read.queued.map(({ starting }) => starting)]).toEqual([
        0,
        true,
        true,
      ]);
      for (const { release } of fetching) yield* release;
      yield* TestClock.adjust("1 milli");
      expect((yield* t3.workersOf(website)).length).toBeLessThanOrEqual(1);
      yield* twoPasses;
      const [running, ...others] = yield* t3.workersOf(website);
      expect(others).toEqual([]);
      const waiting = running === "A" ? "B" : "A";
      expect((yield* server.shows(website)).tasks[waiting]).toEqual({ kind: "slot" });
      yield* t3.end(running!, "completed");
      yield* twoPasses;
      expect(yield* t3.workersOf(website)).toEqual(["A", "B"]);
    }),
  ),
);

it.effect("a coordinator's hold outlasts a restart and ends at its time without an event", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.plan(website, ["A"]);
      const until = isoAfter(yield* DateTime.now, 180_000);
      yield* website.control({ action: "hold", until });
      const first = yield* t3.serve;
      yield* pass;
      yield* first.crash;
      const second = yield* t3.serve;
      yield* TestClock.adjust("169 seconds");
      expect(t3.started()).toEqual([]);
      expect((yield* second.shows(website)).tasks.A).toEqual({ kind: "held", until });
      yield* pass;
      expect(t3.started()).toEqual(["A"]);
    }),
  ),
);

it.effect("a base that became readable during a hold is found once the hold ends", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* t3.finished(website, "A");
      yield* t3.plan(website, [proposal("On A", { waitsFor: ["A"] })]);
      const known = { signature: "1", waitsFor: ["A"] };
      const unread = { kind: "base", taskIds: [taskId("A")], reason: "unread" } as const;
      t3.outside.bases.set("On A", { ...known, base: { kind: "wait", wait: unread } });
      const server = yield* t3.serve;
      yield* pass;
      yield* website.control({
        action: "hold",
        until: isoAfter(yield* DateTime.now, 180_000),
      });
      yield* pass;
      t3.outside.bases.set("On A", { ...known, base: on(headOf("a", 1)) });
      yield* TestClock.adjust("160 seconds");
      expect(t3.started()).toEqual([]);
      // Another reason hides the hold here, and must not make the queue miss its end.
      expect((yield* server.shows(website)).tasks["On A"]).toEqual(unread);
      expect(t3.resolved).toEqual(["On A"]);
      yield* TestClock.adjust("30 seconds");
      expect(t3.resolved).toEqual(["On A", "On A"]);
      expect(t3.started()).toEqual(["On A"]);
    }),
  ),
);

it.effect("a hold shorter than the wait between two looks doesn't delay a base's next one", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      yield* t3.run(website);
      yield* t3.finished(website, "A");
      yield* t3.plan(website, [proposal("On A", { waitsFor: ["A"] })]);
      const known = { signature: "1", waitsFor: ["A"] };
      const unread = { kind: "base", taskIds: [taskId("A")], reason: "unread" } as const;
      t3.outside.bases.set("On A", { ...known, base: { kind: "wait", wait: unread } });
      yield* t3.serve;
      yield* pass;
      const until = isoAfter(yield* DateTime.now, 30_000);
      yield* website.control({ action: "hold", until });
      t3.outside.bases.set("On A", { ...known, base: on(headOf("a", 1)) });
      yield* TestClock.adjust("29 seconds");
      expect(t3.resolved).toEqual(["On A"]);
      expect(t3.started()).toEqual([]);
      yield* TestClock.adjust("12 seconds");
      expect(t3.resolved).toEqual(["On A", "On A"]);
      expect(t3.started()).toEqual(["On A"]);
    }),
  ),
);

it.effect("controls from before there was a queue let nothing start, then one at a time", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const website = yield* t3.create();
      const first = yield* t3.serve;
      yield* website.control({ action: "hold" });
      yield* website.control({ action: "set-limit", limit: 1 });
      yield* first.crash;
      yield* t3.serve;
      yield* t3.plan(website, ["A", "B"]);
      yield* TestClock.adjust("11 minutes");
      expect(t3.started()).toEqual([]);
      yield* website.control({ action: "resume" });
      yield* TestClock.adjust("11 minutes");
      expect(t3.started()).toEqual(["A"]);
    }),
  ),
);

it.effect("what clears by itself starts only what is approved and that nobody holds", () =>
  withQueue((t3) =>
    Effect.gen(function* () {
      const server = yield* t3.serve;
      const claude = t3.providers[1]!;
      const resetsAt = isoAfter(yield* DateTime.now, 86_400_000);
      const full = { id: "primary", kind: "session", label: "Session", usedPercent: 100 } as const;
      const blockers = {
        disk: {
          block: Effect.sync(() => void (t3.outside.freeGiB = 5)),
          clear: () => Effect.sync(() => void (t3.outside.freeGiB = 900)),
          shows: { kind: "retry", cause: "disk-space" },
        },
        usage: {
          block: Effect.sync(() => {
            const usageLimits = { checkedAt: resetsAt, windows: [{ ...full, resetsAt }] };
            t3.providers[1] = { ...claude, usageLimits };
          }),
          clear: () => Effect.sync(() => void (t3.providers[1] = claude)),
          shows: { kind: "retry", cause: "usage-limit" },
        },
        slot: {
          block: Effect.void,
          clear: (key: string) => t3.end(`${key} second`, "completed"),
          shows: { kind: "slot" },
        },
      };
      const holders: Record<
        string,
        Record<
          "hold" | "lift",
          (website: LinkedInitiative, id: string) => Effect.Effect<unknown, Error>
        >
      > = {
        nobody: { hold: () => Effect.void, lift: () => Effect.void },
        held: {
          hold: ({ control }) => control({ action: "hold" }),
          lift: ({ control }) => control({ action: "resume" }),
        },
        limited: {
          hold: ({ control }) => control({ action: "set-limit", limit: 1 }),
          lift: (_, key) => t3.end(`${key} first`, "completed"),
        },
        paused: { hold: ({ pause }) => pause, lift: ({ resume }) => resume },
        withdrawn: {
          hold: ({ withdraw }, key) => withdraw(key),
          lift: (website, key) => t3.approve(website, [key]),
        },
      };
      for (const [blocker, { block, clear, shows }] of Object.entries(blockers)) {
        yield* block;
        const world = yield* Effect.forEach(Object.entries(holders), ([holder, steps]) =>
          Effect.gen(function* () {
            const key = `${blocker} ${holder}`;
            const website = yield* t3.create(key.replace(" ", "-"));
            yield* website.setWorkerLimit(2);
            const busy = blocker === "slot" ? ["first", "second"] : ["first"];
            for (const name of busy) {
              const title = `${key} ${name}`;
              yield* t3.saveWorker(website.initiativeId, ThreadId.make(title), title);
            }
            yield* t3.plan(website, [
              proposal(key, { modelSelection: modelOf("claudeAgent", "opus") }),
            ]);
            return { key, holder, website, ...steps };
          }),
        );
        yield* pass;
        for (const { key, website, hold } of world) {
          expect((yield* server.shows(website)).tasks[key], key).toMatchObject(shows);
          yield* hold(website, key);
        }
        for (const { key } of world) yield* clear(key);
        // Longer than the queue ever goes without a look.
        yield* TestClock.adjust("11 minutes");
        const started = () => t3.started().filter((title) => title.startsWith(blocker));
        expect(started(), blocker).toEqual([`${blocker} nobody`]);
        for (const { key, website, lift } of world) yield* lift(website, key);
        yield* twoPasses;
        expect(started().toSorted(), blocker).toEqual(world.map(({ key }) => key).toSorted());
      }
    }),
  ),
);
