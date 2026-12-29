// oxlint-disable-next-line effecttsgo/node-builtin-import -- A sync hash of saved facts, so callers need no Crypto service.
import * as NodeCrypto from "node:crypto";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import {
  InitiativeTaskError,
  type InitiativeTaskId,
  type InitiativeTaskWorker,
} from "@t3tools/contracts/initiativeTask";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { hasThreadStopped } from "../orchestration-v2/DelegatedWork.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestKeysEqual } from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import { type AwaitedPullRequest, type AwaitedTask, baseOf, type StackBase } from "./stackBase.ts";

const REMOTE = "origin";
const RESOLVE_LIMIT = "2 minutes";

interface PullRequestName {
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/** Asks the host. Null means that it couldn't be read. */
export type ReadPullRequest = (
  pullRequest: PullRequestName,
) => Effect.Effect<Pick<
  PullRequestSummary,
  "state" | "headBranch" | "headSha" | "baseBranch"
> | null>;

/** Finds the branch that a task of an autonomous run starts from. */
export class InitiativeStackBase extends Context.Service<
  InitiativeStackBase,
  {
    /**
     * The queued tasks that may start on work that isn't merged yet, and what each waits for. The
     * signature changes with whatever was saved that could change its base. Empty while no run is
     * going, except for the reworks of an open one. Reads only the database.
     */
    readonly bases: (
      initiativeId: ThreadId,
    ) => Effect.Effect<
      ReadonlyMap<
        InitiativeTaskId,
        { readonly signature: string; readonly waitsFor: ReadonlyArray<InitiativeTaskId> }
      >,
      InitiativeTaskError
    >;
    /** Asks Git and the host. What can't be read makes the task wait. */
    readonly resolve: (input: {
      readonly initiativeId: ThreadId;
      readonly taskId: InitiativeTaskId;
      readonly readPullRequest: ReadPullRequest;
    }) => Effect.Effect<{
      /** Of what `base` was worked out from. */
      readonly signature: string;
      readonly base: StackBase;
      /** The number of the pull request that the one a rework updates stands on. */
      readonly below: number | null;
      readonly runId: InitiativeRunId | null;
      /** Names the awaited tasks and the commits that were found, whatever the run does. */
      readonly situation: string;
    }>;
  }
>()("t3/initiatives/InitiativeStackBase") {}

const hashOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const readFailed = (cause: unknown) =>
  new InitiativeTaskError({
    reason: "failed",
    message: "Could not read what the tasks build on.",
    cause,
  });

const isInRepositoryOf = (
  { host, repository }: Pick<PullRequestName, "host" | "repository">,
  other: Omit<PullRequestName, "projectId">,
) => threadPullRequestKeysEqual({ host, repository, number: other.number }, other);

const ReworkedPullRequest = Schema.fromJsonString(
  Schema.Struct({ host: Schema.String, repository: Schema.String, number: Schema.Int }),
);
const decodeReworked = Schema.decodeUnknownEffect(ReworkedPullRequest);

const waitForTasks = (taskIds: ReadonlyArray<InitiativeTaskId>): StackBase => ({
  kind: "wait",
  wait: { kind: "tasks", taskIds },
});
const unreadBase = (taskIds: ReadonlyArray<InitiativeTaskId>): StackBase => ({
  kind: "wait",
  wait: { kind: "base", reason: "unread", taskIds },
});

/** Git's answers in one project, each asked for once. Whatever can't be read is `unread` or null. */
const makeGit = Effect.fnUntraced(function* (cwd: string) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const run = (args: ReadonlyArray<string>, folder = cwd) =>
    git
      .execute({
        operation: "InitiativeStackBase",
        cwd: folder,
        args,
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
  const answer = (args: ReadonlyArray<string>, folder?: string) =>
    Effect.map(run(args, folder), (result) =>
      result !== null && result.exitCode === 0 ? result.stdout.trim() : null,
    );
  const commitOf = (revision: string, folder?: string) =>
    answer(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], folder);
  const heads = new Map<string, string | "unread" | null>();

  /** The commit a branch has on origin, which is then also here. Null when the branch is gone. */
  const remoteHead = Effect.fnUntraced(function* (branch: string) {
    const known = heads.get(branch);
    if (known !== undefined) return known;
    const read = Effect.gen(function* () {
      const ref = `refs/heads/${branch}`;
      const listed = yield* answer(["ls-remote", "--", REMOTE, ref]);
      if (listed === null) return "unread" as const;
      // `ls-remote` also answers with refs that only end in the wanted name.
      const commit = listed
        .split("\n")
        .map((line) => line.split("\t"))
        .find(([, name]) => name === ref)?.[0];
      if (commit === undefined) return null;
      if ((yield* commitOf(commit)) !== null) return commit;
      const fetched = yield* git
        .fetchWorktreeBaseCommit({
          cwd,
          refName: branch,
          remote: { remoteName: REMOTE, branchName: branch },
        })
        .pipe(Effect.orElseSucceed(() => null));
      return fetched?.commitSha === commit ? commit : ("unread" as const);
    });
    const head = yield* read;
    heads.set(branch, head);
    return head;
  });

  /** Null when Git can't tell, for example because it doesn't have one of the commits. */
  const isAncestor = (ancestor: string, commit: string) =>
    Effect.map(run(["merge-base", "--is-ancestor", ancestor, commit]), (result) =>
      result?.exitCode === 0 ? true : result?.exitCode === 1 ? false : null,
    );

  /** Whether `head` has the changes of a merged pull request, which a squash gives new commits. */
  const hasMerged = Effect.fnUntraced(function* (
    head: string,
    commit: string,
    defaultBranch: string | null,
  ) {
    const landed = defaultBranch === null ? null : yield* remoteHead(defaultBranch);
    const hasDefault =
      landed === null || landed === "unread" ? null : yield* isAncestor(landed, head);
    if (hasDefault === true) return true;
    if ((yield* commitOf(commit)) === null) {
      yield* run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", REMOTE, commit]);
      // Gone from origin too, so only the default branch could show that its work is there.
      if ((yield* commitOf(commit)) === null) return hasDefault;
    }
    const patches = yield* answer(["cherry", head, commit]);
    if (
      patches !== null &&
      patches !== "" &&
      patches.split("\n").every((line) => line.startsWith("-"))
    ) {
      return true;
    }
    const tree = yield* answer(["rev-parse", "--verify", "--quiet", `${head}^{tree}`]);
    const merged = yield* answer(["merge-tree", "--write-tree", head, commit]);
    return tree !== null && merged === tree;
  });

  return {
    commitOf,
    remoteHead,
    isAncestor,
    contains: Effect.fnUntraced(function* (
      head: string,
      commit: string,
      isMerged: boolean,
      defaultBranch: string | null,
    ) {
      const isIn = yield* isAncestor(commit, head);
      return isIn !== true && isMerged ? yield* hasMerged(head, commit, defaultBranch) : isIn;
    }),
    isDirty: (folder: string) =>
      Effect.map(answer(["status", "--porcelain", "--untracked-files=no"], folder), (status) =>
        status === null ? null : status !== "",
      ),
  };
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const taskFolders = yield* TaskFolders.TaskFolders;

  /** In one of these threads, the user is asked something and can still answer. */
  const hasOpenRequest = (threadId: ThreadId) =>
    Effect.map(
      sql`
        WITH RECURSIVE family(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT task.child_thread_id FROM family
          JOIN orchestration_v2_projection_subagents task ON task.thread_id = family.thread_id
          WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
        )
        SELECT 1 FROM family
        JOIN orchestration_v2_projection_threads t ON t.thread_id = family.thread_id
        JOIN orchestration_v2_projection_runtime_requests request
          ON request.thread_id = family.thread_id
        WHERE request.status = 'pending' AND request.kind <> 'auth_refresh'
          AND t.archived_at IS NULL AND t.deleted_at IS NULL
        LIMIT 1
      `,
      (rows) => rows.length > 0,
    );

  const workerState = Effect.fnUntraced(function* (
    worker: InitiativeTaskWorker | null,
    lastTurn: InitiativeTaskService.StackTask["lastTurn"],
    reads: Parameters<typeof hasThreadStopped>[0],
  ) {
    if (worker === null || worker.gone === "deleted") return "none" as const;
    const { threadId } = worker;
    if (worker.gone === "archived") {
      const { runs: live } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      });
      if (live.length > 0) return "active" as const;
    } else if (
      (yield* hasOpenRequest(threadId)) ||
      !(yield* hasThreadStopped(reads, threadId, "worker"))
    ) {
      return "active" as const;
    }
    return worker.unfinished || lastTurn?.status === "failed"
      ? ("cut-short" as const)
      : ("stopped" as const);
  });

  /** The run, its tasks and what each task awaits, from one view of the database. */
  const readSaved = Effect.fn("InitiativeStackBase.readSaved")(function* (initiativeId: ThreadId) {
    // Before anything else is read, as in `InitiativeWorkerStart.countRunning`.
    const before = yield* serverSettings.getSettings;
    const reads: Parameters<typeof hasThreadStopped>[0] = {
      projections,
      orchestrator,
      limitSettings: Effect.map(serverSettings.getSettings, (after) => ({
        snoozeLimitedThreads: after.snoozeLimitedThreads,
        autoResumeLimitedThreads: before.autoResumeLimitedThreads || after.autoResumeLimitedThreads,
      })),
      isProviderEnabled: ({ projectId, instanceId }) =>
        Effect.map(serverSettings.getSettings, (settings) =>
          resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
        ),
    };
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [run] = yield* sql<{
            readonly runId: InitiativeRunId;
            readonly state: string;
            readonly round: number;
            readonly defaultBranch: string | null;
            readonly paused: number;
            readonly archived: number;
          }>`
            SELECT r.run_id AS "runId", r.state, r.round, r.default_branch AS "defaultBranch",
              i.paused_at IS NOT NULL AS "paused",
              i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
            FROM initiative_runs r
            JOIN initiatives i ON i.coordinator_thread_id = r.coordinator_thread_id
            JOIN orchestration_v2_projection_threads t ON t.thread_id = r.coordinator_thread_id
            WHERE r.coordinator_thread_id = ${initiativeId} AND r.state <> 'finished'
          `;
          if (run === undefined) return null;
          const all = yield* tasks.facts(initiativeId);
          const isGoing = run.state === "running" && run.paused === 0 && run.archived === 0;
          const decided = all.filter(
            (task) =>
              task.isQueued &&
              (task.waitsFor.length > 0 || task.reworkPullRequest !== null) &&
              (isGoing || (task.reworkDecisionId !== null && task.reworkRound === run.round)),
          );
          const awaitedIds = new Set(decided.flatMap(({ waitsFor }) => waitsFor));
          const awaited = new Map(
            yield* Effect.forEach(
              all.filter(({ task }) => awaitedIds.has(task.id)),
              (entry) =>
                Effect.map(
                  workerState(entry.task.worker, entry.lastTurn, reads),
                  (worker) => [entry.task.id, { ...entry, worker }] as const,
                ),
            ),
          );
          return {
            run,
            awaited,
            bases: new Map(
              decided.map((entry) => {
                const { waitsFor } = entry;
                const signature = hashOf([
                  run,
                  [entry.reworkDecisionId, entry.reworkPullRequest, entry.reworkRound],
                  waitsFor.map((id) => {
                    const other = awaited.get(id);
                    return other === undefined
                      ? [id]
                      : [
                          id,
                          other.outcomeForWaiting,
                          other.task.worker?.threadId ?? null,
                          other.lastTurn,
                          other.worker,
                          other.reworkPullRequest,
                          other.task.worker?.pullRequests ?? [],
                        ];
                  }),
                ]);
                return [entry.task.id, { ...entry, signature }] as const;
              }),
            ),
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
  });

  const bases: InitiativeStackBase["Service"]["bases"] = Effect.fn("InitiativeStackBase.bases")(
    function* (initiativeId) {
      const saved = yield* readSaved(initiativeId);
      return saved?.bases ?? new Map();
    },
    Effect.mapError(readFailed),
  );

  type Saved = NonNullable<Effect.Success<ReturnType<typeof readSaved>>>;

  const lookAt = Effect.fn("InitiativeStackBase.lookAt")(function* (
    initiativeId: ThreadId,
    taskId: InitiativeTaskId,
    { run, awaited: awaitedTasks, bases: decided }: Saved,
    readPullRequest: ReadPullRequest,
  ) {
    const task = decided.get(taskId)!;
    const { projectId } = yield* projections.getThread(initiativeId);
    const folders = yield* taskFolders.plan({ projectId, uncapped: true });
    if (
      (folders?.trackedRepositories.length ?? 0) > 0 ||
      (yield* threadLaunch.isNonGitProject(projectId))
    ) {
      // Without one repository there is no branch to build on, so only what is done counts.
      const open = task.waitsFor.filter((id) => awaitedTasks.get(id)?.outcomeForWaiting !== "done");
      return {
        base: open.length === 0 ? ({ kind: "default" } as const) : waitForTasks(open),
        below: null,
        heads: [],
      };
    }
    const project = Option.getOrThrow(yield* projects.getById(projectId));
    const cwd = project.workspaceRoot;
    const repository = yield* makeGit(cwd).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
    );
    const defaultBranch =
      run.defaultBranch ??
      (yield* git.resolveDefaultBranchName(cwd, REMOTE).pipe(Effect.orElseSucceed(() => null)));
    const rows = yield* runs.pullRequests(run.runId);
    const heads: Array<readonly [number, string]> = [];
    /** The branches that merged commits went into for good: the default one, or one like it. */
    const landedIn = new Map<string, string>();

    const readOne = Effect.fnUntraced(function* (ref: PullRequestName, isSavedAsMerged = false) {
      const unread = { found: null, pullRequest: { state: null, head: null } };
      const row = rows.find((candidate) => threadPullRequestKeysEqual(candidate, ref));
      const found =
        (yield* readPullRequest(ref)) ??
        // A merge is final, so what was saved of it will do.
        (isSavedAsMerged &&
        row?.seenState === "merged" &&
        row.headBranch &&
        row.baseBranch &&
        row.headSha
          ? {
              state: "merged" as const,
              headBranch: row.headBranch,
              headSha: row.headSha,
              baseBranch: row.baseBranch,
            }
          : null);
      if (found === null) return unread;
      const { state, headBranch: branch, headSha } = found;
      const { host, repository: name, number } = ref;
      const headAt = (commit: string): AwaitedPullRequest => {
        heads.push([number, commit]);
        return {
          state,
          head: { pullRequest: { host, repository: name, number }, branch, commit },
        };
      };
      const withoutHead = { found, pullRequest: { state, head: null } };
      if (row?.headBranch === null && row.seenAt === null) return unread;
      // The run knows that the branch isn't in this repository.
      if (state === "closed" || row?.headBranch === null) return withoutHead;
      if (state === "merged") {
        const commit = headSha ?? row?.headSha ?? null;
        return commit === null ? withoutHead : { found, pullRequest: headAt(commit) };
      }
      const commit = yield* repository.remoteHead(branch);
      if (commit === null) return withoutHead;
      if (commit === "unread" || (headSha !== undefined && headSha !== commit)) return unread;
      return { found, pullRequest: headAt(commit) };
    });

    /** Also reads where a merged one's work went, which can be the branch of another one. */
    const readHeld = Effect.fnUntraced(function* (
      ref: PullRequestName,
      isSavedAsMerged = false,
      above: ReadonlyArray<number> = [],
    ): Effect.fn.Return<Effect.Success<ReturnType<typeof readOne>>> {
      const read = yield* readOne(ref, isSavedAsMerged);
      const { found, pullRequest } = read;
      if (found?.state !== "merged") return read;
      const seen = [...above, ref.number];
      const below =
        found.baseBranch === defaultBranch
          ? undefined
          : rows.findLast(
              (row) =>
                row.headBranch === found.baseBranch &&
                isInRepositoryOf(row, ref) &&
                !seen.includes(row.number),
            );
      if (below === undefined) {
        if (pullRequest.head !== null) landedIn.set(pullRequest.head.commit, found.baseBranch);
        return read;
      }
      const { host, repository: name, number } = below;
      const lower = yield* readHeld({ projectId, host, repository: name, number }, true, seen);
      return { found, pullRequest: { ...pullRequest, into: lower.pullRequest } };
    });

    const readReworked = (saved: string) =>
      Effect.flatMap(decodeReworked(saved), (key) => readHeld({ projectId, ...key }));

    /** What the worker has that may not be on origin. */
    const readLocal = Effect.fnUntraced(function* (
      threadId: ThreadId | undefined,
      pullRequests: ReadonlyArray<AwaitedPullRequest>,
    ): Effect.fn.Return<AwaitedTask["local"], ProjectionStore.ProjectionStoreV2Error> {
      const thread = threadId === undefined ? null : yield* projections.findThread(threadId);
      if (thread === null) return { commits: [], isDirty: false };
      const localHead = (branch: string) => repository.commitOf(`refs/heads/${branch}`);
      if (thread.worktreePath === null) {
        const isDirty = yield* repository.isDirty(cwd);
        if (isDirty === null) return null;
        const branches = pullRequests.flatMap(({ state, head }) =>
          state === "open" && head !== null ? [head.branch] : [],
        );
        const commits = yield* Effect.forEach(branches, localHead);
        return { commits: commits.flatMap((commit) => commit ?? []), isDirty };
      }
      const onBranch = thread.branch === null ? null : yield* localHead(thread.branch);
      const commits = onBranch === null ? [] : [onBranch];
      const folder = thread.worktreePath;
      const exists = yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => null));
      if (exists === null) return null;
      if (!exists) return { commits, isDirty: false };
      const isDirty = yield* repository.isDirty(folder);
      const head = yield* repository.commitOf("HEAD", folder);
      return isDirty === null || head === null
        ? null
        : { commits: [...new Set([head, ...commits])], isDirty };
    });

    /** Leaves out what is on the default branch, which a worker may have checked out since. */
    const withoutLanded = Effect.fnUntraced(function* (
      local: AwaitedTask["local"],
      pullRequests: ReadonlyArray<AwaitedPullRequest>,
    ) {
      if (local === null || defaultBranch === null) return local;
      const isHead = (commit: string) => pullRequests.some(({ head }) => head?.commit === commit);
      if (local.commits.every(isHead)) return local;
      const landed = yield* repository.remoteHead(defaultBranch);
      if (landed === null || landed === "unread") return local;
      const commits = yield* Effect.filter(local.commits, (commit) =>
        Effect.map(repository.isAncestor(commit, landed), (hasLanded) => hasLanded !== true),
      );
      return { ...local, commits };
    });

    const readAwaited = Effect.fnUntraced(function* (id: InitiativeTaskId) {
      const entry = awaitedTasks.get(id);
      const isRework = (entry?.reworkDecisionId ?? null) !== null;
      const outcome = entry?.outcomeForWaiting ?? null;
      const known = { id, outcome, isRework };
      // The host needn't be asked about what is still going on.
      if (entry === undefined || (outcome === null && entry.worker !== "stopped")) {
        const worker = entry?.worker ?? "none";
        return { ...known, worker, pullRequests: [], local: null } satisfies AwaitedTask;
      }
      const { worker } = entry.task;
      const pullRequests =
        entry.reworkPullRequest === null
          ? yield* Effect.forEach(
              (worker?.pullRequests ?? []).filter(({ stacked }) => stacked !== true),
              Effect.fnUntraced(function* (shown) {
                const { host } = new URL(shown.url);
                const { pullRequest } = yield* readHeld(
                  { ...shown, host },
                  shown.state === "merged",
                );
                if (pullRequest.state === "merged" && shown.state !== "merged") {
                  yield* tasks.noteMerged(shown);
                }
                return pullRequest;
              }),
            )
          : [(yield* readReworked(entry.reworkPullRequest)).pullRequest];
      const local = yield* withoutLanded(
        yield* readLocal(worker?.threadId, pullRequests),
        pullRequests,
      );
      return { ...known, worker: entry.worker, pullRequests, local } satisfies AwaitedTask;
    });

    const awaited = yield* Effect.forEach(task.waitsFor, readAwaited);
    const own =
      task.reworkPullRequest === null ? undefined : yield* readReworked(task.reworkPullRequest);

    const answers = new Map<string, boolean | null>();
    for (;;) {
      const asked: Array<readonly [head: string, commit: string, isMerged: boolean]> = [];
      const base = baseOf({
        taskId,
        awaited,
        named: own?.pullRequest,
        contains: (...question) => {
          const answer = answers.get(question.join());
          if (answer === undefined) asked.push(question);
          return answer ?? null;
        },
      });
      if (asked.length === 0) {
        const below =
          own?.found == null
            ? undefined
            : rows.findLast((row) => {
                const name = own.pullRequest.head?.pullRequest;
                return (
                  name !== undefined &&
                  row.headBranch === own.found.baseBranch &&
                  isInRepositoryOf(row, name) &&
                  row.number !== name.number
                );
              });
        return { base, below: below?.number ?? null, heads };
      }
      for (const question of asked) {
        const landed = landedIn.get(question[1]) ?? null;
        answers.set(question.join(), yield* repository.contains(...question, landed));
      }
    }
  });

  const resolve: InitiativeStackBase["Service"]["resolve"] = Effect.fn(
    "InitiativeStackBase.resolve",
  )(function* ({ initiativeId, taskId, readPullRequest }) {
    const unread = (cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.as(
            Effect.logWarning("Could not find what a task builds on", {
              initiativeId,
              taskId,
              cause,
            }),
            null,
          );
    const saved = yield* readSaved(initiativeId).pipe(Effect.catchCause(unread));
    const task = saved?.bases.get(taskId);
    if (saved === null || task === undefined) {
      return {
        signature: "",
        base: unreadBase([taskId]),
        below: null,
        runId: saved?.run.runId ?? null,
        situation: "",
      };
    }
    const found = yield* lookAt(initiativeId, taskId, saved, readPullRequest).pipe(
      Effect.timeout(RESOLVE_LIMIT),
      Effect.catchCause(unread),
    );
    const { waitsFor, signature } = task;
    return {
      signature,
      base: found?.base ?? unreadBase(waitsFor.length === 0 ? [taskId] : waitsFor),
      below: found?.below ?? null,
      runId: saved.run.runId,
      situation: hashOf([waitsFor, found?.heads ?? []]),
    };
  });

  return InitiativeStackBase.of({ bases, resolve });
});

export const layer = Layer.effect(InitiativeStackBase, make);
