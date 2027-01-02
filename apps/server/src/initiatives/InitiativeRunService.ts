import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeRunControlInput,
  type InitiativeRunDecisionId,
  type InitiativeRunEndReason,
  InitiativeRunError,
  type InitiativeRunId,
  type InitiativeRunOption,
  type InitiativeRunStartInput,
} from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { hasThreadStopped, listUnfinishedWorkers } from "../orchestration-v2/DelegatedWork.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as InitiativePlanService from "./InitiativePlanService.ts";
import * as InitiativeQueueService from "./InitiativeQueueService.ts";
import { InitiativeRuns } from "./InitiativeRuns.ts";
import { coordinatorRunRules } from "./initiativeRunRules.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { readInterviewFacts } from "./interviewFacts.ts";
import { wasStoppedSince } from "./queueStop.ts";
import { isReworkApproved, reworkGaps, reworkTasks } from "./runApproval.ts";
import { isRunWorking, readDueEnd } from "./runEnd.ts";
import { hasOpenRequest } from "./openRequests.ts";
import * as RunMessages from "./runMessages.ts";
import { queueProgress } from "./runProgress.ts";
import { dropAskedTry, makeRunReviewer } from "./runReviewer.ts";
import { hasLiveWorker } from "./taskPlans.ts";

type StoredRun = InitiativeRunStore.StoredRun;

const MINUTE = 60_000;
const QUESTIONS_MS = 15 * MINUTE;
/** A question in plain text is only found some time after its turn. */
const TURN_CHECKED_MS = 30_000;
const IDLE_MS = MINUTE;
const RETRY_MS = 10_000;
/** Backstop for anything that was missed. */
const RECHECK_MS = MINUTE;
const CHECK_TIMEOUT = "60 seconds";

/** What only the coordinator can say of its run. */
export type InitiativeRunReport =
  | { readonly report: "no-questions" }
  | { readonly report: "goal-reached" }
  | { readonly report: "rework-reviewed"; readonly decision: InitiativeRunDecisionId }
  | {
      readonly report: "fundamental-problem";
      readonly question: string;
      readonly context: string;
      readonly options: ReadonlyArray<InitiativeRunOption>;
      readonly reason: string;
      /** Those that depend on the answer. Their workers are stopped. */
      readonly tasks: ReadonlyArray<InitiativeTaskId>;
    };

/** Starts and ends autonomous runs, and does for the user what a run needs in between. */
export class InitiativeRunService extends Context.Service<
  InitiativeRunService,
  {
    /** Starts nothing while autonomous runs are off. */
    readonly work: () => Effect.Effect<void, never, Scope.Scope>;
    /** Opens a run or goes on with the open one, with all that the user chose, or changes nothing. */
    readonly start: (input: InitiativeRunStartInput) => Effect.Effect<void, InitiativeRunError>;
    readonly stop: (input: InitiativeRunControlInput) => Effect.Effect<void, InitiativeRunError>;
    readonly skipQuestions: (
      input: InitiativeRunControlInput,
    ) => Effect.Effect<void, InitiativeRunError>;
    /** Returns what the coordinator is told. */
    readonly report: (
      threadId: ThreadId,
      report: InitiativeRunReport,
    ) => Effect.Effect<string, InitiativeRunError>;
    /** Looks at every open run now. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/initiatives/InitiativeRunService") {}

const isInitiativeRunError = Schema.is(InitiativeRunError);
const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

const refuse = (reason: InitiativeRunError["reason"], message: string) =>
  new InitiativeRunError({ reason, message });

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeRunError(error)
    ? error
    : new InitiativeRunError({ reason: "failed", message, cause: error });
const startFailed = failed("Couldn't start the autonomous run. Nothing was changed. Try again.");
const saveFailed = failed("Could not save this. Try again.");
const checkFailed = failed("T3 Code couldn't check this, so nothing was changed. Try again.");

const later = (at: string | null) => (at === null ? Infinity : Date.parse(at));
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const goingOn = (run: StoredRun) =>
  `This goes on with the earlier run${run.supervised ? "" : ", without first questions"}. The goal may have changed, so propose again what still waits and belongs to it.`;

const startText = (run: StoredRun) =>
  [
    run.supervised
      ? "The user has switched on supervised autonomous mode for this initiative. They stay available, and answer the questions that you and the workers ask."
      : "The user has switched on autonomous mode for this initiative and is about to leave.",
    `The goal:\n${run.goal}`,
    ...(run.endsAt === null ? [] : [`The run ends at ${run.endsAt}.`]),
    ...(run.state === "first-questions"
      ? [
          "First, ask your fundamental questions now, all at once, with your question tool: only those whose answer changes what gets built. The user is still here for them. Nothing starts until they are over: they are answered, or T3 tells you to decide. If you have none, call initiative_run_report with no-questions.",
          "Then go on without the user.",
        ]
      : run.supervised && run.activeSince === run.startedAt
        ? [
            "Start now: propose the tasks that the goal needs. Ask when a question comes up, and go on with everything that doesn't depend on the answer.",
          ]
        : [goingOn(run)]),
    `Until the run ends:\n${coordinatorRunRules(run).join("\n")}`,
  ].join("\n\n");

const idleText = (run: StoredRun, stuck: ReadonlyArray<string>) =>
  [
    "Nothing is going on in this autonomous run: no worker works and no task can start.",
    ...(stuck.length === 0
      ? []
      : [`These don't go on:\n${stuck.map((line) => `- ${line}`).join("\n")}`]),
    `The goal:\n${run.goal}`,
    "If the goal needs more, or you can free something of this, do it now: propose it with initiative_task_propose. If the goal is reached, call initiative_run_report with goal-reached. If nothing starts after this turn, the run ends and the user goes through the decisions.",
  ].join("\n\n");

/** Not for what the coordinator reports itself. */
const END_TEXTS: Partial<Record<InitiativeRunEndReason, string>> = {
  "nothing-left": "nothing more could start.",
  "end-time": "the time that the user set is over.",
  user: "the user turned autonomous mode off.",
  archived: "the initiative was archived.",
  "workers-failed": "workers kept failing.",
  bypassed: "a pull request was marked ready or merged without the user.",
};

const REMINDER =
  "Before you are done: your work belongs to an autonomous run, and the user goes through its decisions later. Save each important decision that you made for them with initiative_run_record. If you made none, call it with none: true.";

const affectsRuns = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "run.updated":
      return !["preparing", "starting", "running"].includes(event.payload.status);
    case "runtime-request.updated":
    case "run.background-work-cancelled":
      return true;
    default:
      return event.type.startsWith("thread.") && event.type !== "thread.visit-recorded";
  }
};

const make = Effect.gen(function* () {
  const isOn = yield* InitiativeRuns;
  const sql = yield* SqlClient.SqlClient;
  const store = yield* InitiativeStore.InitiativeStore;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const plans = yield* InitiativePlanService.InitiativePlanService;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const queue = yield* InitiativeQueueService.InitiativeQueueService;
  const workerStart = yield* InitiativeWorkerStart.InitiativeWorkerStart;
  const watch = yield* InitiativeRunWatch.InitiativeRunWatch;
  const messages = yield* RunMessages.RunMessages;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const scheduler = yield* Scheduler.Scheduler;
  const reviewer = yield* makeRunReviewer;
  const scope = yield* Effect.scope;

  const locks = yield* KeyedLock.make<ThreadId>();
  /** What a second model is being asked, by its context. */
  const checking = new Set<string>();
  /** Since when nothing goes on in a run. */
  const idleSince = new Map<InitiativeRunId, number>();
  /** The workers that were asked for their decisions, or can't be. */
  const reminded = new Set<string>();
  let isWanted = true;
  let nextAt = 0;
  const want = Effect.sync(() => {
    isWanted = true;
  });

  const reading = <A, E>(read: Effect.Effect<A, E>) =>
    sql.withTransaction(read).pipe(NodeSqliteClient.readOnly);

  const work = {
    projections,
    orchestrator,
    limitSettings: serverSettings.getSettings,
    isProviderEnabled: ({
      projectId,
      instanceId,
    }: {
      readonly projectId: ProjectId;
      readonly instanceId: ModelSelection["instanceId"];
    }) =>
      Effect.map(serverSettings.getSettings, (settings) =>
        resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
      ),
  };
  const readUnfinished = (initiativeId: ThreadId) =>
    reading(listUnfinishedWorkers(work, initiativeId));

  const readRun = Effect.fnUntraced(function* ({ initiativeId, runId }: InitiativeRunControlInput) {
    const run = yield* runs.current(initiativeId);
    return run?.runId === runId
      ? run
      : yield* refuse("not-found", "This autonomous run is no longer the current one.");
  });

  const readCoordinator = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [row] = yield* sql<{
      readonly projectId: ProjectId;
      readonly archivedAt: string | null;
    }>`
      SELECT project_id AS "projectId", archived_at AS "archivedAt"
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${initiativeId} AND deleted_at IS NULL
    `;
    return row ?? (yield* refuse("not-found", "Initiative not found."));
  });

  /** Where the default branch is now. Both are null without Git, and when origin has none yet. */
  const readMainline = Effect.fnUntraced(function* (projectId: ProjectId) {
    const none = { defaultBranch: null, startCommit: null };
    const project = Option.getOrNull(yield* projects.getShell(projectId));
    if (project === null) return none;
    const cwd = project.workspaceRoot;
    const remote = project.repositoryIdentity?.locator.remoteName ?? null;
    const defaultBranch =
      remote === null
        ? yield* git.readCurrentBranch(cwd).pipe(Effect.orElseSucceed(() => null))
        : yield* git.resolveDefaultBranchName(cwd, remote);
    if (defaultBranch === null) return none;
    const revision =
      remote === null ? `refs/heads/${defaultBranch}` : `refs/remotes/${remote}/${defaultBranch}`;
    const startCommit = yield* git.resolveCommit({ cwd, revision }).pipe(
      Effect.map(({ commitSha }) => commitSha),
      Effect.orElseSucceed(() => null),
    );
    return { defaultBranch, startCommit };
  });

  /**
   * Keeps the open tasks as they are when a run starts. Never again for the same run, also when
   * its goal changes: tasks that agents added since would count as the user's.
   */
  const saveBoard = Effect.fnUntraced(function* (runId: InitiativeRunId, initiativeId: ThreadId) {
    yield* sql`
      INSERT INTO initiative_run_board_tasks (run_id, task_id, title, description)
      SELECT ${runId}, task_id, title, description FROM initiative_tasks
      WHERE coordinator_thread_id = ${initiativeId} AND resolution IS NULL
    `;
  });

  const start: InitiativeRunService["Service"]["start"] = Effect.fn("InitiativeRunService.start")(
    function* (input) {
      if (!isOn) return yield* refuse("wrong-status", "Autonomous mode isn't available here.");
      const { initiativeId, runId, goalCheck, approve, leave } = input;
      const goal = input.goal.trim();
      const now = yield* Clock.currentTimeMillis;
      const endsAt = input.endsAt === null ? null : isoAt(Date.parse(input.endsAt));
      if (goal === "") return yield* refuse("invalid", "Enter a goal.");
      if (later(endsAt) <= now) return yield* refuse("invalid", "The end time has passed.");
      if (goalCheck.enabled && goalCheck.modelSelection === null) {
        return yield* refuse("invalid", "Choose the second model, or switch the check off.");
      }
      const known = yield* runs.current(initiativeId);
      const isNew = known === null || known.state === "finished";
      if (known?.runId === runId && isRunWorking(known)) return;
      const isMeant = isNew
        ? known?.runId !== runId && input.continues === undefined
        : known.runId === runId && known.endedAt === (input.continues ?? null);
      if (!isMeant) {
        return yield* refuse(
          "changed",
          "The autonomous run has changed since you opened this. Look at it again.",
        );
      }
      const { projectId } = yield* readCoordinator(initiativeId);
      const mainline = isNew ? yield* readMainline(projectId) : null;
      const opening = { runId, initiativeId, defaultBranch: mainline?.defaultBranch ?? null };
      const existing = isNew ? yield* watch.readExisting(opening) : null;
      // What the end still has to stop would be forgotten once the run goes on.
      if (!isNew && known.endReason === "fundamental") {
        yield* locks.withLock(initiativeId, stopDependents(known));
      }
      const model =
        goalCheck.modelSelection === null
          ? null
          : yield* encodeModelSelection(goalCheck.modelSelection);
      yield* runs.transact(
        runId,
        Effect.gen(function* () {
          const last = yield* runs.current(initiativeId);
          if (last?.runId === runId && isRunWorking(last)) return;
          const changed = refuse(
            "changed",
            "The autonomous run has changed since you opened this. Look at it again.",
          );
          if (mainline !== null && existing !== null) {
            const left =
              last === null
                ? []
                : (yield* runs.pullRequests(last.runId)).filter(
                    ({ state, readyAt }) => state === "released" && readyAt === null,
                  );
            if (left.length > 0) {
              const names = left.map(({ number }) => `#${number}`).join(", ");
              return yield* refuse(
                "wrong-status",
                `The last run isn't done: ${names} couldn't be marked ready yet. Open its interview and try again there first.`,
              );
            }
            yield* runs.open({
              runId,
              initiativeId,
              goal,
              supervised: input.supervised,
              endsAt,
              questionsUntil: isoAt(now + QUESTIONS_MS),
              ...mainline,
            });
            yield* watch.joinExisting(opening, existing);
            yield* saveBoard(runId, initiativeId);
          } else {
            const membership = yield* store.membershipOf(initiativeId);
            if (membership?.halt === "archived") {
              return yield* refuse(
                "wrong-status",
                InitiativeStore.INITIATIVE_HALT_MESSAGES.archived,
              );
            }
            if (last === null || last.endedAt !== input.continues) return yield* changed;
            const starting = yield* sql`
              SELECT 1 FROM initiative_task_plans
              WHERE coordinator_thread_id = ${initiativeId} AND start_command_id IS NOT NULL
                AND approved_at <= ${last.endedAt}
              LIMIT 1
            `;
            if (starting.length > 0) {
              return yield* refuse(
                "wrong-status",
                "A worker is just being started from before the run ended. Try again in a moment.",
              );
            }
            // Of a start that failed since the end. The queue and the sweep may not have seen it yet.
            yield* plans.endApprovals(initiativeId, last.endedAt);
            yield* dropAskedTry(sql, runs, last);
            const isMoved = yield* runs.move({
              runId,
              from: ["ended", "rework", "closed"],
              to: "running",
              values: {
                goal,
                endsAt,
                ...(input.supervised === undefined ? {} : { supervised: input.supervised }),
              },
            });
            if (!isMoved) return yield* changed;
          }
          yield* sql`
            UPDATE initiatives SET goal_check = ${goalCheck.enabled ? 1 : 0},
              goal_check_model_json = ${model}
            WHERE coordinator_thread_id = ${initiativeId}
          `;
          if (approve.length > 0) {
            const { results } = yield* plans.approve({ initiativeId, tasks: approve });
            if (results.some(({ refused }) => refused !== null)) {
              return yield* refuse(
                "changed",
                "A task has changed since you opened this. Look at the tasks again.",
              );
            }
          }
          yield* plans.leaveToUser(initiativeId, leave);
        }),
      );
      yield* want;
    },
    Effect.mapError(startFailed),
  );

  const end = Effect.fnUntraced(function* (
    { runId, coordinatorThreadId }: StoredRun,
    reason: InitiativeRunEndReason,
    detail: string | null = null,
  ) {
    const isEnded = yield* runs.transact(
      runId,
      Effect.gen(function* () {
        const moved = yield* runs.move({
          runId,
          from: ["first-questions", "running"],
          to: "ended",
          values: { ended: { reason, detail } },
        });
        // What the user approved for this time doesn't start after it.
        if (moved)
          yield* plans.endApprovals(coordinatorThreadId, isoAt(yield* Clock.currentTimeMillis));
        return moved;
      }),
    );
    idleSince.delete(runId);
    yield* want;
    return isEnded;
  });

  const stop: InitiativeRunService["Service"]["stop"] = Effect.fn("InitiativeRunService.stop")(
    function* (input) {
      const run = yield* readRun(input);
      if (isRunWorking(run)) yield* end(run, "user");
    },
    Effect.mapError(saveFailed),
  );

  const endQuestions = (runId: InitiativeRunId) =>
    runs.move({ runId, from: ["first-questions"], to: "running" }).pipe(Effect.tap(() => want));

  const skipQuestions: InitiativeRunService["Service"]["skipQuestions"] = Effect.fn(
    "InitiativeRunService.skipQuestions",
  )(function* (input) {
    const run = yield* readRun(input);
    if (run.state === "running" || (yield* endQuestions(run.runId))) return;
    return yield* refuse("wrong-status", "This run has already ended.");
  }, Effect.mapError(saveFailed));

  /** Asks the second model. Its answer is saved, so a restart after it doesn't ask again. */
  const askSecondModel = Effect.fnUntraced(
    function* (check: InitiativePlanService.GoalCheck) {
      const { initiativeId, id, context, modelSelection, goal, title, description, board } = check;
      const answer = yield* readCoordinator(initiativeId).pipe(
        Effect.flatMap(({ projectId }) =>
          Effect.flatMap(projects.getShell(projectId), (project) =>
            textGeneration.judgeGoalFit({
              cwd: Option.isSome(project) ? project.value.workspaceRoot : process.cwd(),
              goal,
              title,
              description,
              board,
              modelSelection,
              projectId,
            }),
          ),
        ),
        Effect.timeout(CHECK_TIMEOUT),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("A second model couldn't check a task", {
                initiativeId,
                taskId: id,
                cause,
              }).pipe(Effect.as(null)),
        ),
      );
      yield* plans.saveGoalCheck({ initiativeId, id, context, answer });
    },
    (effect, { context }) =>
      effect.pipe(
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => checking.delete(context)),
            want,
          ),
        ),
      ),
  );

  const approve = Effect.fnUntraced(function* ({ runId, coordinatorThreadId }: StoredRun) {
    const result = yield* plans.approveForRun({
      initiativeId: coordinatorThreadId,
      runId,
      isChecking: (context) => checking.has(context),
    });
    for (const check of result.checks) {
      checking.add(check.context);
      yield* Effect.forkIn(askSecondModel(check), scope);
    }
    return result;
  });

  const tellStart = (run: StoredRun) =>
    messages.tell({
      runId: run.runId,
      key: `start:${run.activeSince}`,
      threadId: run.coordinatorThreadId,
      text: startText(run),
      summary: "Autonomous mode is on",
    });

  /** When the coordinator's turn with its first questions, or the last one after it, ended. */
  const readFirstTurnEnd = Effect.fnUntraced(function* (run: StoredRun) {
    const threadId = run.coordinatorThreadId;
    const messageId = `message:initiative-run:${run.runId}:start:${run.activeSince}`;
    const [row] = yield* sql<{ readonly status: string; readonly at: string | null }>`
      SELECT r.status, r.completed_at AS "at" FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = ${threadId}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs active
          WHERE active.thread_id = ${threadId}
            AND active.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND r.ordinal >= (
          SELECT MIN(started.ordinal) FROM orchestration_v2_projection_runs started
          WHERE started.thread_id = ${threadId}
            AND substr(json_extract(started.payload_json, '$.userMessageId'), 1, ${messageId.length})
              = ${messageId}
        )
      ORDER BY r.ordinal DESC LIMIT 1
    `;
    return row?.status === "completed" && row.at !== null ? Date.parse(row.at) : null;
  });

  /** Each of these returns when to look again, if nothing will tell of it. */
  const goThroughQuestions = Effect.fnUntraced(function* (run: StoredRun, isHalted: boolean) {
    const { runId, coordinatorThreadId: threadId } = run;
    const keepUntil = (questionsUntil: string | null) =>
      run.questionsUntil === questionsUntil
        ? Effect.void
        : runs.move({
            runId,
            from: ["first-questions"],
            to: "first-questions",
            values: { questionsUntil },
          });
    if (isHalted) return yield* Effect.as(keepUntil(null), Infinity);
    const outcome = yield* tellStart(run);
    const now = yield* Clock.currentTimeMillis;
    const asked = yield* sql<{
      readonly status: string;
      readonly createdAt: string;
      readonly resolvedAt: string | null;
    }>`
      SELECT status, created_at AS "createdAt", resolved_at AS "resolvedAt"
      FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId} AND kind = 'user_input'
        AND (status = 'pending' OR created_at >= ${run.activeSince})
    `;
    const until = Math.max(
      run.questionsUntil === null ? now + QUESTIONS_MS : Date.parse(run.questionsUntil),
      ...asked.map(
        ({ createdAt, resolvedAt }) => Date.parse(resolvedAt ?? createdAt) + QUESTIONS_MS,
      ),
    );
    if (until <= now) return yield* Effect.as(endQuestions(runId), now);
    yield* keepUntil(isoAt(until));
    if (asked.some(({ status }) => status === "pending")) return until;
    const endedAt = yield* readFirstTurnEnd(run);
    if (endedAt === null) return outcome === "later" ? Math.min(until, now + RETRY_MS) : until;
    const checkedAt =
      Math.max(endedAt, ...asked.map(({ resolvedAt }) => later(resolvedAt))) + TURN_CHECKED_MS;
    return checkedAt <= now
      ? yield* Effect.as(endQuestions(runId), now)
      : Math.min(until, checkedAt);
  });

  const isAsked = Effect.fnUntraced(function* (run: StoredRun) {
    const start = `message:initiative-run:${run.runId}:idle:${run.idleAskedAt}`;
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_messages
      WHERE thread_id = ${run.coordinatorThreadId}
        AND substr(message_id, 1, ${start.length}) = ${start}
      LIMIT 1
    `;
    return rows.length > 0;
  });

  /** The user pressed Stop, and neither wrote to the coordinator nor let a worker start since. */
  const isStoppedByUser = Effect.fnUntraced(function* (run: StoredRun) {
    const { coordinatorThreadId: initiativeId, activeSince } = run;
    const [last] = yield* sql<{ readonly written: string | null; readonly started: string | null }>`
      SELECT
        (
          SELECT MAX(created_at) FROM orchestration_v2_projection_messages
          WHERE thread_id = ${initiativeId} AND role = 'user'
            AND json_extract(payload_json, '$.createdBy') = 'user'
        ) AS "written",
        (
          SELECT MAX(created_at) FROM initiative_worker_starts
          WHERE coordinator_thread_id = ${initiativeId}
        ) AS "started"
    `;
    const since = [activeSince, last?.written ?? "", last?.started ?? ""].toSorted().at(-1)!;
    return yield* wasStoppedSince(sql, initiativeId, since);
  });

  /** With no worker working: something is asked of the user, or a worker can't go on without them. */
  const isUserNeeded = Effect.fnUntraced(function* (run: StoredRun) {
    const { coordinatorThreadId: initiativeId, reviewThreadId } = run;
    return (
      (yield* hasOpenRequest(sql, initiativeId)) ||
      (yield* readUnfinished(initiativeId)).some((threadId) => threadId !== reviewThreadId)
    );
  });

  /**
   * Asks the coordinator once for more work when nothing goes on, and ends the run after that. A
   * supervised run stays on for as long as something waits for the user.
   */
  const lookForWork = Effect.fnUntraced(function* (run: StoredRun, isBeingChecked: boolean) {
    const { runId, coordinatorThreadId: initiativeId } = run;
    const list = yield* queue.list(initiativeId);
    const facts = yield* tasks.facts(initiativeId);
    const { isGoing, isHeld, awaitsUser, stuck } = queueProgress(list, facts);
    const working = yield* workerStart.countRunning(initiativeId, { except: run.reviewThreadId });
    if (run.idleAskedAt !== null && working > 0) {
      yield* runs.move({
        runId,
        from: ["running"],
        to: "running",
        values: { idleAskedAt: null },
      });
    }
    const isIdle =
      working === 0 &&
      !isGoing &&
      !isHeld &&
      !isBeingChecked &&
      (yield* reading(
        hasThreadStopped(work, initiativeId, "coordinator", { ignoresWaiting: true }),
      )) &&
      !(run.supervised && (yield* isUserNeeded(run))) &&
      !(yield* isStoppedByUser(run));
    if (!isIdle) {
      idleSince.delete(runId);
      return Infinity;
    }
    const now = yield* Clock.currentTimeMillis;
    const since = idleSince.get(runId) ?? now;
    idleSince.set(runId, since);
    // A worker that ended a moment ago, or a proposal, can still lead to something.
    if (now < since + IDLE_MS) return since + IDLE_MS;
    const giveUp = (...why: ReadonlyArray<string>) => {
      const notDone = stuck.length === 0 ? [] : ["Not done:", ...stuck.map((line) => `- ${line}`)];
      return Effect.as(end(run, "nothing-left", [...why, ...notDone].join("\n") || null), now);
    };
    if (run.idleAskedAt !== null && (yield* isAsked(run))) {
      if (!run.supervised || !awaitsUser) return yield* giveUp();
      // What the user decides takes a moment to reach the coordinator.
      idleSince.delete(runId);
      return Infinity;
    }
    const shell = yield* projections.getThreadShell(initiativeId);
    if (shell?.lastErrorClass === "usage_limit") {
      return yield* giveUp(
        "The coordinator has reached its usage limit and doesn't go on by itself.",
      );
    }
    const idleAskedAt = run.idleAskedAt ?? isoAt(now);
    if (run.idleAskedAt === null) {
      yield* runs.move({ runId, from: ["running"], to: "running", values: { idleAskedAt } });
    }
    const outcome = yield* messages.tell({
      runId,
      key: `idle:${idleAskedAt}`,
      threadId: initiativeId,
      text: idleText(run, stuck),
      summary: "Nothing is going on in the autonomous run",
    });
    if (outcome === "refused") return yield* giveUp();
    if (outcome === "later") return now + RETRY_MS;
    idleSince.delete(runId);
    return Infinity;
  });

  /** Asks each worker once for the decisions it didn't save. Returns whether one was asked now. */
  const remind = Effect.fnUntraced(function* (run: StoredRun) {
    const { runId, coordinatorThreadId: initiativeId } = run;
    const done = (yield* tasks.facts(initiativeId)).flatMap(({ task: { worker }, lastTurn }) =>
      worker !== null && worker.gone === null && lastTurn?.status === "completed"
        ? [{ threadId: worker.threadId, turnId: lastTurn.id }]
        : [],
    );
    if (done.length === 0) return false;
    const silent = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT r.thread_id AS "threadId" FROM orchestration_v2_projection_runs r
      WHERE ${sql.in(
        "r.run_id",
        done.map(({ turnId }) => turnId),
      )}
        AND r.completed_at > ${run.activeSince}
        AND NOT EXISTS (
          SELECT 1 FROM initiative_run_decisions d
          WHERE d.run_id = ${runId} AND d.worker_thread_id = r.thread_id
        )
    `;
    const unasked = silent.filter(({ threadId }) => !reminded.has(`${runId} ${threadId}`));
    if (unasked.length === 0) return false;
    const unfinished = yield* readUnfinished(initiativeId);
    let isAskedNow = false;
    for (const { threadId } of unasked) {
      if (unfinished.includes(threadId)) continue;
      const outcome = yield* messages.tell({
        runId,
        key: `remind:${threadId}`,
        threadId,
        text: REMINDER,
        summary: "Asked for the decisions it made for you",
      });
      if (outcome !== "later") reminded.add(`${runId} ${threadId}`);
      if (outcome === "sent") isAskedNow = true;
    }
    return isAskedNow;
  });

  /**
   * Stops the workers whose tasks depend on a fundamental question, also after a restart. Each task
   * once, and never a worker from after the end, which the user started.
   */
  const stopDependents = Effect.fnUntraced(function* (run: StoredRun) {
    const fundamental = (yield* runs.decisions(run.runId)).filter(
      ({ kind, createdAt }) => kind === "fundamental" && createdAt >= run.activeSince,
    );
    const named = fundamental.flatMap(({ decisionId, taskIds }) =>
      (taskIds ?? []).map((taskId) => ({ decisionId, taskId })),
    );
    if (named.length === 0 || run.endedAt === null) return;
    const facts = yield* tasks.facts(run.coordinatorThreadId);
    for (const { decisionId, taskId } of named) {
      const worker = facts.find(({ task }) => task.id === taskId)?.task.worker;
      if (worker == null || worker.gone !== null) continue;
      const commandId = CommandId.make(`initiative-run-stop:${run.runId}:${decisionId}:${taskId}`);
      if (Option.isSome(yield* receipts.getByCommandId(commandId))) continue;
      const earlier = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${worker.threadId} AND created_at <= ${run.endedAt}
      `;
      if (earlier.length === 0) continue;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId,
        threadId: worker.threadId,
        reason: "The autonomous run ended with a question that this work depends on.",
      });
    }
  });

  const goOn = Effect.fnUntraced(function* (run: StoredRun) {
    const outcome = yield* tellStart(run);
    const { unchecked, retryAt } = yield* approve(run);
    yield* remind(run);
    const now = yield* Clock.currentTimeMillis;
    return Math.min(
      outcome === "later" ? now + RETRY_MS : Infinity,
      later(retryAt),
      outcome === "later" ? Infinity : yield* lookForWork(run, unchecked.length > 0),
    );
  });

  /** Tells the coordinator that the run's rules are over, unless it ended the run itself. */
  const tellEnd = Effect.fnUntraced(function* (run: StoredRun) {
    const { runId, coordinatorThreadId: threadId, endedAt, endReason } = run;
    const why = endReason === null ? undefined : END_TEXTS[endReason];
    if (endedAt === null || why === undefined) return;
    yield* messages.tell({
      runId,
      key: `ended:${endedAt}`,
      threadId,
      text: `The autonomous run has ended: ${why} Its rules are over and the usual ones apply again. Workers that still work finish. The user goes through the decisions next. Unless the user has asked for something since, start and propose nothing now. Answer this in one sentence.`,
      summary: "The autonomous run has ended",
    });
  });

  /** After a run, nothing starts by itself but the check of what it made. */
  const windDown = Effect.fnUntraced(function* (run: StoredRun, isHalted: boolean) {
    const { runId, coordinatorThreadId: initiativeId } = run;
    // A start that failed after the end would otherwise be tried again.
    if (run.endedAt !== null) yield* plans.endApprovals(initiativeId, run.endedAt);
    if (run.endReason === "fundamental") yield* stopDependents(run);
    if (isHalted) return Infinity;
    // Tried again with the next look when it can't be sent yet.
    yield* tellEnd(run);
    if (run.state === "closed") return Infinity;
    if (yield* remind(run)) return Infinity;
    const list = yield* tasks.list(initiativeId, { plans: true });
    if (list.tasks.some(({ plan }) => plan?.starting === true)) return Infinity;
    return yield* reviewer.review(
      run,
      yield* readUnfinished(initiativeId),
      watch.check(runId),
      scope,
    );
  });

  /** What has ended a run that still works. */
  const readEnd = Effect.fnUntraced(function* (run: StoredRun, archivedAt: string | null) {
    if (archivedAt !== null) return { reason: "archived", detail: null } as const;
    const due = yield* readDueEnd(runs, run);
    if (due !== null || run.state === "first-questions") return due;
    const [stopped] = yield* sql<{ readonly reason: string }>`
      SELECT stopped_reason AS "reason" FROM initiative_queues
      WHERE coordinator_thread_id = ${run.coordinatorThreadId} AND stopped_at > ${run.activeSince}
    `;
    return stopped?.reason.startsWith(InitiativeQueueService.TWO_FAILURES)
      ? ({ reason: "workers-failed", detail: stopped.reason } as const)
      : null;
  });

  const pass = Effect.fn("InitiativeRunService.pass")(function* (initiativeId: ThreadId) {
    const run = yield* runs.current(initiativeId);
    if (run === null || run.state === "finished") return Infinity;
    const { archivedAt } = yield* readCoordinator(initiativeId);
    const isHalted = ((yield* store.membershipOf(initiativeId))?.halt ?? null) !== null;
    if (!isRunWorking(run)) return yield* windDown(run, isHalted);
    const ended = yield* readEnd(run, archivedAt);
    if (ended !== null) {
      yield* end(run, ended.reason, ended.detail);
      return 0;
    }
    const next =
      run.state === "first-questions"
        ? yield* goThroughQuestions(run, isHalted)
        : isHalted
          ? Infinity
          : yield* goOn(run);
    return Math.min(next, later(run.endsAt));
  });

  const sweepRuns = Effect.fnUntraced(function* () {
    isWanted = false;
    const startedAt = yield* Clock.currentTimeMillis;
    const open = yield* sql<{ readonly initiativeId: ThreadId }>`
      SELECT r.coordinator_thread_id AS "initiativeId" FROM initiative_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.coordinator_thread_id
      WHERE r.state <> 'finished' AND t.deleted_at IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    const dues = yield* Effect.forEach(
      open,
      ({ initiativeId }) =>
        locks.withLock(initiativeId, pass(initiativeId)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Could not go through an autonomous run", {
                  initiativeId,
                  cause,
                }).pipe(Effect.as(startedAt + RETRY_MS)),
          ),
        ),
      { concurrency: 4 },
    );
    nextAt = Math.min(startedAt + RECHECK_MS, ...dues);
  });

  const sweep = sweepRuns().pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not look for autonomous runs", { cause }).pipe(
            Effect.andThen(want),
          ),
    ),
  );

  /**
   * A pull request above one that was reworked has to contain the rework too. Both heads have to be
   * the ones that the host names now.
   */
  const checkStacked = Effect.fnUntraced(function* (
    projectId: ProjectId,
    reworked: ReadonlyArray<InitiativeRunStore.StoredRunPullRequest>,
  ) {
    const project = Option.getOrNull(yield* projects.getShell(projectId));
    const isOpen = ({ state, seenState }: (typeof reworked)[number]) =>
      state !== "before" && seenState !== "merged" && seenState !== "closed";
    for (const pr of reworked.filter(isOpen)) {
      const below = reworked.find(
        (other) =>
          isOpen(other) &&
          other.host === pr.host &&
          other.repository === pr.repository &&
          other.number === pr.belowNumber,
      );
      if (below === undefined) continue;
      const unread = refuse(
        "failed",
        `T3 Code couldn't check whether #${pr.number} contains the rework of #${below.number}. Try again.`,
      );
      if (project === null || pr.headSha === null || below.headSha === null) return yield* unread;
      for (const row of [pr, below]) {
        if ((yield* watch.readHead(row)) !== row.headSha) return yield* unread;
      }
      const { exitCode } = yield* git
        .execute({
          operation: "InitiativeRunService.checkStacked",
          cwd: project.workspaceRoot,
          args: ["merge-base", "--is-ancestor", below.headSha, pr.headSha],
          allowNonZeroExit: true,
        })
        .pipe(Effect.mapError(() => unread));
      if (exitCode === 0) continue;
      return yield* exitCode === 1
        ? refuse(
            "wrong-status",
            `#${pr.number} builds on #${below.number} but doesn't contain its rework yet. Propose a rework task for #${pr.number} too.`,
          )
        : unread;
    }
  });

  const stackOf = (rows: ReadonlyArray<InitiativeRunStore.StoredRunPullRequest>) =>
    JSON.stringify(
      rows.map(({ host, repository, number, belowNumber, headSha, state, seenState }) => [
        host,
        repository,
        number,
        belowNumber,
        headSha,
        state,
        seenState,
      ]),
    );

  const finishRework = Effect.fnUntraced(function* (
    { runId, coordinatorThreadId: initiativeId }: StoredRun,
    id: InitiativeRunDecisionId,
  ) {
    yield* watch.check(runId);
    const { projectId } = yield* readCoordinator(initiativeId);
    const readDecision = Effect.gen(function* () {
      const run = yield* runs.current(initiativeId);
      if (
        run === null ||
        run.runId !== runId ||
        run.state === "finished" ||
        run.state === "closed"
      ) {
        return yield* refuse("wrong-status", "This run isn't waiting for rework.");
      }
      const { decisions } = yield* readInterviewFacts(sql, runs, run);
      const decision = decisions.find(({ decisionId }) => decisionId === id);
      if (decision?.reworkState !== "waiting") {
        return yield* refuse("wrong-status", "No changed answer with this id waits for rework.");
      }
      return { run, decision };
    });
    const { decision: before } = yield* reading(readDecision);
    yield* checkStacked(projectId, before.pullRequests);
    const unfinished = yield* readUnfinished(initiativeId);
    yield* runs.transact(
      runId,
      Effect.gen(function* () {
        const { run, decision } = yield* readDecision;
        if (stackOf(decision.pullRequests) !== stackOf(before.pullRequests)) {
          return yield* refuse(
            "changed",
            "The pull requests of this answer changed just now. Try again.",
          );
        }
        const facts = yield* tasks.facts(initiativeId);
        const reworks = reworkTasks(id, facts, run.round);
        if (reworks.length === 0) {
          return yield* refuse(
            "wrong-status",
            "No rework was proposed for this answer. Propose it with initiative_task_propose and reworks.",
          );
        }
        for (const fact of reworks) {
          const { task, lastTurn, outcome } = fact;
          if (outcome === "done") continue;
          if (!isReworkApproved(fact) || !hasLiveWorker(task)) {
            return yield* refuse("wrong-status", `The rework task "${task.title}" hasn't started.`);
          }
          if (lastTurn?.status !== "completed" || unfinished.includes(task.worker!.threadId)) {
            return yield* refuse("wrong-status", `The rework task "${task.title}" isn't finished.`);
          }
        }
        const gaps = reworkGaps(decision, facts, run.round);
        if (gaps.length > 0) {
          return yield* refuse(
            "wrong-status",
            `No rework task covers ${gaps.map(({ number }) => `#${number}`).join(", ")}. Propose one for each with reworksPullRequest.`,
          );
        }
        yield* runs.updateDecision(runId, id, {
          reworkState: "ready",
          round: run.round,
          answer: null,
          answerText: null,
          answeredAt: null,
        });
      }),
    );
  });

  const report: InitiativeRunService["Service"]["report"] = Effect.fn(
    "InitiativeRunService.report",
  )(function* (threadId, input) {
    const member = yield* runs.forThread(threadId);
    if (member === null || member.run.state === "finished") {
      return yield* InitiativeRunStore.noOpenRun();
    }
    if (member.role !== "coordinator") {
      return yield* refuse("invalid", "Only the coordinator reports this. Tell it in your result.");
    }
    const { run, initiativeId } = member;
    const notRunning = refuse("wrong-status", "The run isn't running now.");
    switch (input.report) {
      case "no-questions":
        if (run.state !== "running" && !(yield* endQuestions(run.runId))) return yield* notRunning;
        return run.supervised
          ? "The run goes on. Propose the tasks that the goal needs."
          : "The run goes on without the user now. Propose the tasks that the goal needs.";
      case "goal-reached": {
        const isEnded = yield* runs.transact(
          run.runId,
          Effect.gen(function* () {
            const now = yield* runs.current(initiativeId);
            if (now?.runId !== run.runId || now.state !== "running") return false;
            if (yield* plans.isBeingChecked(now, (context) => checking.has(context))) {
              return yield* refuse(
                "wrong-status",
                "A second model still checks a task that you marked as inside the goal. Report this again when that is over, or cancel the task.",
              );
            }
            if (now.supervised && (yield* hasOpenRequest(sql, initiativeId))) {
              return yield* refuse(
                "wrong-status",
                "A question or a permission request still waits for the user. Go on with what doesn't depend on it, or end your turn, and report this again after the answer. Stop the agent that asked if its work is no longer needed.",
              );
            }
            return yield* end(now, "goal-reached");
          }),
        );
        if (!isEnded) return yield* notRunning;
        return "The run has ended, so the usual rules apply again. Workers that still work finish. The user goes through the decisions next.";
      }
      case "fundamental-problem": {
        const isEnded = yield* runs.transact(
          run.runId,
          Effect.gen(function* () {
            const now = yield* runs.current(initiativeId);
            if (now?.runId !== run.runId || now.state !== "running") return false;
            if (now.supervised) {
              return yield* refuse(
                "wrong-status",
                "The user is available in this run, so it doesn't end for a question. Ask them with your question tool, and go on with what doesn't depend on the answer.",
              );
            }
            yield* runs.record({
              threadId,
              source: "t3",
              kind: "fundamental",
              key: `fundamental:${now.activeSince}`,
              question: input.question,
              context: input.context,
              options: input.options,
              reason: input.reason,
              taskIds: input.tasks,
            });
            // A start under way for one of these gives no worker any more.
            if (input.tasks.length > 0) {
              yield* sql`
                UPDATE initiative_task_plans SET start_command_id = NULL
                WHERE coordinator_thread_id = ${initiativeId} AND ${sql.in("task_id", input.tasks)}
              `;
            }
            return yield* end(now, "fundamental", input.question);
          }),
        );
        if (!isEnded) return yield* notRunning;
        return "The run has ended with this question, so the usual rules apply again. T3 Code stops the workers of the tasks you named; the others finish. The user answers it in the interview.";
      }
      case "rework-reviewed":
        yield* finishRework(run, input.decision);
        return "Saved. The user looks at the rework in the next interview.";
    }
  }, Effect.mapError(checkFailed));

  const startWork: InitiativeRunService["Service"]["work"] = Effect.fn("InitiativeRunService.work")(
    function* () {
      if (!isOn) return;
      yield* forkParked(Stream.runForEach(yield* tasks.changes, () => want));
      yield* forkParked(Stream.runForEach(yield* store.subscribeChanges, () => want));
      yield* forkParked(Stream.runForEach(yield* runs.changes, () => want));
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
          affectsRuns(event) ? want : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Autonomous runs are now only looked at once a minute", { cause }),
          ),
        ),
      );
      yield* scheduler.register(
        "initiative-run",
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          isWanted || now >= nextAt ? sweep : Effect.void,
        ),
      );
    },
  );

  return InitiativeRunService.of({
    work: startWork,
    start,
    stop,
    skipQuestions,
    report,
    sweep,
  });
});

export const layer = Layer.effect(InitiativeRunService, make);
