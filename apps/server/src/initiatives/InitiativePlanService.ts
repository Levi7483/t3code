import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIATIVE_EXPECTED_FILE_MAX_CHARS,
  INITIATIVE_EXPECTED_FILES_MAX,
  INITIATIVE_GOAL_REASON_MAX_CHARS,
  INITIATIVE_SEND_BACK_NOTE_MAX_CHARS,
  INITIATIVE_WAIT_REASON_MAX_CHARS,
  INITIATIVE_WORKER_LIMIT_DEFAULT,
  INITIATIVE_WORKER_LIMIT_MAX,
  type InitiativePlanApproveInput,
  type InitiativePlanApproveResult,
  type InitiativePlanContinueInput,
  type InitiativePlanProposeInput,
  type InitiativePlanRefusal,
  type InitiativePlanSendBackInput,
  type InitiativePlanSetWorkerLimitInput,
  type InitiativePlanTakeOffHoldInput,
  type InitiativePlanWithdrawInput,
  type InitiativeTaskProposal,
} from "@t3tools/contracts/initiativePlan";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import {
  type InitiativeTask,
  InitiativeTaskError,
  type InitiativeTaskId,
  type InitiativeTaskPlan,
  InitiativeWaitReason,
} from "@t3tools/contracts/initiativeTask";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { GoalFitBoard } from "@t3tools/provider-core/server/textGeneration";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import { liftStop, recordUserAction } from "./queueControls.ts";
import { readDueEnd } from "./runEnd.ts";
import { readInterviewFacts } from "./interviewFacts.ts";
import { checkContext, goalFingerprint, heldByRework } from "./runApproval.ts";
import { findWaitLoop, hasLiveWorker } from "./taskPlans.ts";

export class InitiativePlanService extends Context.Service<
  InitiativePlanService,
  {
    /** Adds or changes tasks and proposes them: all or none. Returns them in the order sent. */
    readonly propose: (
      input: InitiativePlanProposeInput,
    ) => Effect.Effect<ReadonlyArray<InitiativeTask>, InitiativeTaskError>;
    /** Approves each task that is still what the user saw. Only for calls a person makes. */
    readonly approve: (
      input: InitiativePlanApproveInput,
    ) => Effect.Effect<InitiativePlanApproveResult, InitiativeTaskError>;
    readonly withdraw: (
      input: InitiativePlanWithdrawInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** Declines proposals: asks the coordinator for changes, or puts them on hold in silence. */
    readonly sendBack: (
      input: InitiativePlanSendBackInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** Has the task wait for approval again, as before the hold. */
    readonly takeOffHold: (
      input: InitiativePlanTakeOffHoldInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    readonly setWorkerLimit: (
      input: InitiativePlanSetWorkerLimitInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** Lets the queue start tasks again after the stop the user saw. */
    readonly continueQueue: (
      input: InitiativePlanContinueInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /**
     * Approves for the user what the goal of a run covers. Only the run's own sweep may call it.
     * Returns what a second model has to be asked first; `saveGoalCheck` saves its answer.
     */
    readonly approveForRun: (input: {
      readonly initiativeId: ThreadId;
      readonly runId: InitiativeRunId;
      /** Whether the answer for this context is on its way. */
      readonly isChecking: (context: string) => boolean;
    }) => Effect.Effect<
      {
        readonly checks: ReadonlyArray<GoalCheck>;
        /** When a check that failed is to be asked again. */
        readonly retryAt: string | null;
        /** The proposals whose check isn't over. */
        readonly unchecked: ReadonlyArray<InitiativeTaskId>;
      },
      InitiativeTaskError
    >;
    /** Whether a second model still has to say something about the run's proposals. */
    readonly isBeingChecked: (
      run: InitiativeRunStore.StoredRun,
      isChecking: (context: string) => boolean,
    ) => Effect.Effect<boolean, InitiativeTaskError>;
    /** Saves the answer to a check, or null when there was none. */
    readonly saveGoalCheck: (
      check: Pick<GoalCheck, "initiativeId" | "id" | "context"> & {
        readonly answer: { readonly inside: boolean; readonly reason: string } | null;
      },
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** The user goes on deciding about these. */
    readonly leaveToUser: (
      initiativeId: ThreadId,
      ids: ReadonlyArray<InitiativeTaskId>,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** Has every approval from before `until` that hasn't started wait for the user again. */
    readonly endApprovals: (
      initiativeId: ThreadId,
      until: string,
    ) => Effect.Effect<void, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativePlanService") {}

export interface GoalCheck {
  readonly initiativeId: ThreadId;
  readonly id: InitiativeTaskId;
  readonly context: string;
  readonly goal: string;
  readonly title: string;
  readonly description: string;
  readonly board: GoalFitBoard | null;
  readonly modelSelection: ModelSelection;
}

const MAX_CHECK_TRIES = 2;
const CHECK_RETRY = "1 minute";
const CHECK_FAILED = "The second model couldn't check this.";

type PlannedTask = InitiativeTask & { readonly plan: InitiativeTaskPlan };

const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const decodeModelSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const encodeList = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeKey = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ host: Schema.String, repository: Schema.String, number: Schema.Int }),
  ),
);
const isInitiativeTaskError = Schema.is(InitiativeTaskError);

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeTaskError(error) && error.reason !== "failed"
    ? error
    : new InitiativeTaskError({ reason: "failed", message, cause: error });

const refuse = (reason: InitiativeTaskError["reason"], message: string) =>
  new InitiativeTaskError({ reason, message });

const HAS_WORKER = "This task already has a worker.";
const IS_STARTING = "A worker is already being started for this task.";

const checkExpectedFiles = Effect.fnUntraced(function* (
  title: string,
  input: ReadonlyArray<string>,
) {
  const files = [...new Set(input.map((file) => file.trim()).filter((file) => file !== ""))];
  if (files.length > INITIATIVE_EXPECTED_FILES_MAX) {
    return yield* refuse("invalid", `"${title}" can list at most 50 expected files.`);
  }
  if (files.some((file) => file.length > INITIATIVE_EXPECTED_FILE_MAX_CHARS)) {
    return yield* refuse(
      "too-long",
      `An expected file of "${title}" is longer than 500 characters.`,
    );
  }
  return files;
});

/** The reasons to save for a task that waits for `waitsFor`: those given replace the saved ones. */
const checkWaitReasons = Effect.fnUntraced(function* (
  title: string,
  waitsFor: ReadonlyArray<InitiativeTaskId>,
  saved: ReadonlyArray<InitiativeWaitReason>,
  given: ReadonlyArray<InitiativeWaitReason>,
) {
  const reasons = new Map(saved.map((reason) => [reason.taskId, reason]));
  const seen = new Set<InitiativeTaskId>();
  for (const reason of given) {
    const { taskId } = reason;
    if (seen.has(taskId) || !waitsFor.includes(taskId)) {
      return yield* refuse(
        "invalid",
        seen.has(taskId)
          ? `"${title}" has more than one reason in waitReasons for "${taskId}".`
          : `"${title}" has a reason in waitReasons for "${taskId}", which it doesn't wait for.`,
      );
    }
    seen.add(taskId);
    if (reason.kind === "same-files") {
      const files = yield* checkExpectedFiles(title, reason.files);
      if (files.length === 0) {
        return yield* refuse("invalid", `Name the files that "${title}" shares with "${taskId}".`);
      }
      reasons.set(taskId, { ...reason, files });
      continue;
    }
    const why = reason.why.trim();
    if (why === "") {
      return yield* refuse("invalid", `Say why "${title}" needs the code of "${taskId}".`);
    }
    if (why.length > INITIATIVE_WAIT_REASON_MAX_CHARS) {
      return yield* refuse(
        "too-long",
        `The reason why "${title}" waits for "${taskId}" is over 500 characters.`,
      );
    }
    reasons.set(taskId, { ...reason, why });
  }
  return waitsFor.flatMap((id) => reasons.get(id) ?? []);
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const { planApproval } = yield* InitiativeStore.InitiativeStore;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const requireOpen = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly archived: number }>`
      SELECT i.archive_started_at IS NOT NULL OR t.archived_at IS NOT NULL AS "archived"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    if (row === undefined) return yield* refuse("not-found", "Initiative not found.");
    if (row.archived === 1) {
      return yield* refuse("wrong-status", InitiativeStore.INITIATIVE_HALT_MESSAGES.archived);
    }
  });

  /** Runs `change` in one transaction, all or nothing, on an initiative that isn't archived. */
  const changing = <A, E>(initiativeId: ThreadId, message: string, change: Effect.Effect<A, E>) =>
    tasks.transact(Effect.andThen(requireOpen(initiativeId), change)).pipe(
      // SQLite can end the whole transaction itself, as on a full disk. Undoing a part of it
      // then fails too, which Effect reports as a defect.
      Effect.catchDefect((defect) =>
        SqlError.isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect),
      ),
      Effect.mapError(failed(message)),
    );

  const readPlanned = (initiativeId: ThreadId) =>
    Effect.map(
      tasks.list(initiativeId, { plans: true }),
      (list) => new Map(list.tasks.map((task) => [task.id, task as PlannedTask])),
    );

  /** Saves a proposal or an approval, with the model the task has now unless `values` has one. */
  const savePlan = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    { id, plan }: PlannedTask,
    values: Record<string, string | number | null>,
  ) {
    const now = yield* nowIso;
    const saved: Record<string, string | number | null> = {
      model_selection_json: yield* encodeModelSelection(plan.modelSelection),
      ...values,
      updated_at: now,
    };
    yield* sql`
      INSERT INTO initiative_task_plans ${sql.insert({
        coordinator_thread_id: initiativeId,
        task_id: id,
        wait_details_json: InitiativeTaskService.NO_WAIT_DETAILS,
        created_at: now,
        ...saved,
      })}
      ON CONFLICT (coordinator_thread_id, task_id)
      DO UPDATE SET ${sql.update(saved)}
    `;
  });

  /** What an approval saves of the dependencies it is given with. */
  const approvedWaitValues = Effect.fnUntraced(function* (
    waitsFor: ReadonlyArray<InitiativeTaskId>,
    { waitReasons = [] }: InitiativeTaskPlan,
  ) {
    return {
      waits_for_json: yield* encodeList(waitsFor),
      wait_details_json: yield* InitiativeTaskService.encodeWaitDetails({
        reasons: waitReasons.filter(({ taskId }) => waitsFor.includes(taskId)),
        approvedWaits: waitsFor,
      }),
    };
  });

  /** Ends a task's approval, and with `proposed_at` its proposal. */
  const saveEnd = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    id: InitiativeTaskId,
    values: Record<string, string | number | null>,
    options?: { readonly keepsModel: boolean },
  ) {
    yield* sql`
      UPDATE initiative_task_plans SET ${sql.update({
        approved_at: null,
        approved_fingerprint: null,
        approved_by_run: null,
        problem: null,
        retry_at: null,
        ...values,
        updated_at: yield* nowIso,
      })}, ${InitiativeTaskService.endDecision(sql, options)}
      WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
    `;
  });

  /** Adds the task or changes its text. */
  const saveTask = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    existing: PlannedTask | undefined,
    { id, title, description }: InitiativeTaskProposal,
  ) {
    const named = <A>(save: Effect.Effect<A, InitiativeTaskError>) =>
      Effect.mapError(save, (error) =>
        error.reason === "failed"
          ? error
          : refuse(
              error.reason,
              `Task "${title?.trim() || existing?.title || id}": ${error.message}`,
            ),
      );
    if (existing === undefined) {
      yield* named(
        tasks.create({
          initiativeId,
          id,
          title: title ?? "",
          ...(description === undefined ? {} : { description }),
        }),
      );
      return;
    }
    if (hasLiveWorker(existing)) {
      return yield* refuse("wrong-status", `"${existing.title}" already has a worker.`);
    }
    if (existing.plan.starting) {
      return yield* refuse(
        "wrong-status",
        `A worker is already being started for "${existing.title}".`,
      );
    }
    if (existing.plan.fingerprint === null) {
      return yield* refuse("wrong-status", `"${existing.title}" is already finished.`);
    }
    const saved =
      description === undefined ? undefined : yield* tasks.details({ initiativeId, id });
    yield* named(
      tasks.update({
        initiativeId,
        id,
        ...(title === undefined || title.trim() === existing.title ? {} : { title }),
        ...(description === undefined || description === saved?.description ? {} : { description }),
      }),
    );
  });

  const readOpenRun = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const run = yield* runs.current(initiativeId);
    return run === null || run.state === "finished" ? null : run;
  });

  /** Which changed answer a task carries out, and on which of the run's pull requests. */
  const reworkValues = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    title: string,
    { reworks, reworksPullRequest: updates }: InitiativeTaskProposal,
  ) {
    if (reworks === undefined) {
      return updates === undefined
        ? {}
        : yield* refuse("invalid", `"${title}" names a pull request to rework, but no decision.`);
    }
    const run = yield* readOpenRun(initiativeId);
    const facts = run === null ? null : yield* readInterviewFacts(sql, runs, run);
    const decision = facts?.decisions.find(({ decisionId }) => decisionId === reworks);
    if (run === null || decision?.reworkState !== "waiting") {
      return yield* refuse(
        "wrong-status",
        `"${title}" can't be rework: no changed answer with the id "${reworks}" waits for any.`,
      );
    }
    const values = { rework_decision_id: reworks, rework_round: run.round };
    if (updates === undefined) return { ...values, rework_pr_json: null };
    const pr = decision.pullRequests.find(
      ({ repository, number }) =>
        number === updates.number && repository === updates.repository.toLowerCase(),
    );
    if (pr === undefined) {
      return yield* refuse(
        "invalid",
        `Pull request #${updates.number} of "${title}" isn't one that this decision affects.`,
      );
    }
    if (pr.state !== "held" || pr.seenState === "merged" || pr.seenState === "closed") {
      return yield* refuse(
        "invalid",
        `Pull request #${updates.number} of "${title}" is already out, merged or closed. Leave out reworksPullRequest, so that the rework opens a new one.`,
      );
    }
    const { host, repository, number } = pr;
    return { ...values, rework_pr_json: yield* encodeKey({ host, repository, number }) };
  });

  /** Refuses tasks that the user put on hold and hasn't brought up again in the coordinator's chat. */
  const requireRaised = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    proposed: ReadonlyArray<InitiativeTaskProposal>,
    saved: ReadonlyMap<InitiativeTaskId, PlannedTask>,
  ) {
    const held = proposed.flatMap(({ id, userRaised = false }) => {
      const task = saved.get(id);
      const since = task?.plan.onHold?.at;
      return task === undefined || since === undefined ? [] : [{ task, since, userRaised }];
    });
    if (held.length === 0) return;
    // Schedules, guests, agents, T3 itself and the app by itself (`idleCompaction`) can also write
    // messages that count as the user's. One that a turn ended without reading is saved again with
    // a newer time, so the time it was first saved with counts, for as long as that is kept.
    const [last] = yield* sql<{ readonly at: string | null }>`
      WITH written AS MATERIALIZED (
        SELECT message_id, created_at FROM orchestration_v2_projection_messages
        WHERE thread_id = ${initiativeId} AND role = 'user'
          AND created_at > ${held.map(({ since }) => since).toSorted()[0]!}
          AND payload_json ->> '$.createdBy' = 'user'
          AND payload_json ->> '$.creationSource' IN ('web', 'mobile')
          AND payload_json ->> '$.context.guest' IS NULL
          AND payload_json ->> '$.scheduledTaskId' IS NULL
          AND payload_json ->> '$.senderThreadId' IS NULL
          AND payload_json ->> '$.linkedSender' IS NULL
          AND payload_json ->> '$.notification' IS NULL
          AND payload_json ->> '$.delegatedCompletion' IS NULL
          AND payload_json ->> '$.workflowScript' IS NULL
          AND payload_json ->> '$.idleCompaction' IS NULL
      ), first_saved AS MATERIALIZED (
        -- SQLite takes the other columns from the row with the MIN.
        SELECT payload_json ->> '$.id' AS message_id, payload_json ->> '$.createdAt' AS created_at,
          MIN(sequence)
        FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${initiativeId}
          AND application_event_version = 2 AND event_type = 'message.updated'
          AND payload_json ->> '$.id' IN (SELECT message_id FROM written)
        GROUP BY 1
      )
      SELECT MAX(COALESCE(first_saved.created_at, written.created_at)) AS "at"
      FROM written LEFT JOIN first_saved USING (message_id)
    `;
    const writtenAt = last?.at ?? "";
    const refused = held.filter(({ since, userRaised }) => !userRaised || writtenAt <= since);
    if (refused.length === 0) return;
    const names = refused.map(({ task }) => `"${task.title}" (${task.id})`).join(", ");
    return yield* refuse(
      "wrong-status",
      `The user put these tasks on hold: ${names}. Nothing was saved. Leave them alone and propose the other tasks without them. Once the user has written here after the hold and brought one up, propose it again with userRaised set to true.`,
    );
  });

  const saveProposal = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    proposed: ReadonlyArray<InitiativeTaskProposal>,
  ) {
    if (proposed.length === 0) return yield* refuse("invalid", "Propose at least one task.");
    const ids = new Set<InitiativeTaskId>();
    for (const { id } of proposed) {
      if (ids.has(id)) {
        return yield* refuse("invalid", `Task "${id}" is in the proposal more than once.`);
      }
      ids.add(id);
    }

    // Before the text changes, which can end an approval.
    yield* sql`
      UPDATE initiative_task_plans
      SET wait_details_json = ${InitiativeTaskService.keptWaitDetails(sql)}
      WHERE coordinator_thread_id = ${initiativeId} AND task_id IN ${sql.in([...ids])}
    `;
    const before = yield* readPlanned(initiativeId);
    yield* requireRaised(initiativeId, proposed, before);
    for (const proposal of proposed) {
      yield* saveTask(initiativeId, before.get(proposal.id), proposal);
    }

    const saved = yield* readPlanned(initiativeId);
    const waits = new Map([...saved].map(([id, { plan }]) => [id, plan.waitsFor]));
    for (const proposal of proposed) {
      const { id, waitsFor, waitReasons, expectedFiles, modelSelection } = proposal;
      const task = saved.get(id)!;
      const values: Record<string, string | number | null> = {
        sent_back_at: null,
        sent_back_note: null,
        // No run approves it by itself after that, as after a send-back.
        ...(task.plan.onHold === undefined ? {} : { on_hold_at: null, user_decides: 1 }),
        ...(yield* reworkValues(initiativeId, task.title, proposal)),
      };
      if (waitsFor !== undefined) {
        if (waitsFor.includes(id)) {
          return yield* refuse("invalid", `"${task.title}" can't wait for itself.`);
        }
        const unknown = waitsFor.find((other) => !saved.has(other));
        if (unknown !== undefined) {
          return yield* refuse(
            "invalid",
            `"${task.title}" waits for "${unknown}", which isn't a task of this initiative.`,
          );
        }
        waits.set(id, [...new Set(waitsFor)]);
      }
      const awaited = waits.get(id)!;
      const reasons = yield* checkWaitReasons(
        task.title,
        awaited,
        task.plan.waitReasons ?? [],
        waitReasons ?? [],
      );
      values.waits_for_json = yield* encodeList(awaited);
      if (expectedFiles !== undefined) {
        values.expected_files_json = yield* encodeList(
          yield* checkExpectedFiles(task.title, expectedFiles),
        );
      }
      if (modelSelection !== undefined) {
        values.model_selection_json = yield* encodeModelSelection(modelSelection);
      }
      yield* savePlan(initiativeId, task, values);
      // Nobody was shown a fingerprint of a task that this call adds.
      const known = before.get(id)?.plan.waitsFor ?? awaited;
      const isSameSet =
        known.length === awaited.length && known.every((other) => awaited.includes(other));
      // Written whole: a record that can't be read says nothing of what was approved.
      const [record] = yield* sql<{ readonly details: string | null }>`
        SELECT wait_details_json AS details FROM initiative_task_plans
        WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
      `;
      const details = yield* InitiativeTaskService.decodeWaitDetails(record?.details).pipe(
        Effect.orElseSucceed(() => ({})),
      );
      // A fingerprint from before never fits again, also once the dependencies are the same again.
      yield* sql`
        UPDATE initiative_task_plans
        SET wait_details_json = ${yield* InitiativeTaskService.encodeWaitDetails({ ...details, reasons })},
          decision = decision + ${isSameSet ? 0 : 1}
        WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
      `;
    }
    const loop = findWaitLoop(waits, [...ids]);
    if (loop !== null) {
      const names = loop.map((id) => `"${saved.get(id)!.title}"`).join(", ");
      return yield* refuse("invalid", `These tasks wait for each other in a loop: ${names}.`);
    }
    yield* sql`
      UPDATE initiative_task_plans SET proposed_at = ${yield* nowIso}
      WHERE coordinator_thread_id = ${initiativeId} AND proposed_at IS NULL
        AND task_id IN ${sql.in([...ids])}
    `;
  });

  /** What T3 approved for the goal waits for the user once the coordinator takes that back. */
  const endOutsideGoal = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    proposed: ReadonlyArray<InitiativeTaskProposal>,
  ) {
    const outside = proposed.flatMap(({ id, insideGoal }) => (insideGoal === false ? [id] : []));
    if (outside.length === 0) return;
    const approved = yield* sql<{ readonly id: InitiativeTaskId }>`
      SELECT task_id AS "id" FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND ${sql.in("task_id", outside)}
        AND approved_by_run IS NOT NULL AND approved_at IS NOT NULL
    `;
    for (const { id } of approved) yield* saveEnd(initiativeId, id, {});
  });

  /** Saves how the coordinator judged each task by the goal, for exactly the version saved now. */
  const saveGoalFit = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    proposed: ReadonlyArray<InitiativeTaskProposal>,
    saved: ReadonlyMap<InitiativeTaskId, PlannedTask>,
  ) {
    const run = yield* readOpenRun(initiativeId);
    for (const { id, insideGoal, goalReason = "" } of proposed) {
      if (insideGoal === undefined) continue;
      const { title, plan } = saved.get(id)!;
      const reason = goalReason.trim();
      if (insideGoal && reason === "") {
        return yield* refuse("invalid", `Say in goalReason why "${title}" is inside the goal.`);
      }
      if (reason.length > INITIATIVE_GOAL_REASON_MAX_CHARS) {
        return yield* refuse("too-long", `The goalReason of "${title}" is over 500 characters.`);
      }
      if (run === null || plan.fingerprint === null) continue;
      yield* sql`
        UPDATE initiative_task_plans SET ${sql.update({
          goal_fit: insideGoal ? "inside" : "outside",
          goal_reason: reason === "" ? null : reason,
          goal_fingerprint: goalFingerprint(plan.fingerprint, run.goal),
        })}
        WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
      `;
    }
  });

  const propose: InitiativePlanService["Service"]["propose"] = Effect.fn(
    "InitiativePlanService.propose",
  )(function* ({ initiativeId, tasks: proposed }) {
    return yield* changing(
      initiativeId,
      "Could not save the proposal. Nothing was saved.",
      Effect.gen(function* () {
        // Read once that is saved, which can end approvals and so change their fingerprints.
        yield* tasks.transact(saveProposal(initiativeId, proposed));
        yield* endOutsideGoal(initiativeId, proposed);
        yield* saveGoalFit(initiativeId, proposed, yield* readPlanned(initiativeId));
        const saved = yield* readPlanned(initiativeId);
        return proposed.map(({ id }) => saved.get(id)!);
      }),
    );
  });

  const approve: InitiativePlanService["Service"]["approve"] = Effect.fn(
    "InitiativePlanService.approve",
  )(function* ({ initiativeId, tasks: sent }) {
    return yield* changing(
      initiativeId,
      "T3 Code couldn't save the approval. Nothing was approved. Try again.",
      Effect.gen(function* () {
        const saved = yield* readPlanned(initiativeId);
        const now = yield* nowIso;
        /** Approved by this call for what is left of it, which the other fingerprints aren't of. */
        const reduced = new Set<InitiativeTaskId>();
        const removals = new Set(
          sent.flatMap(({ id, withoutWaitingFor }) =>
            withoutWaitingFor === undefined ? [] : [id],
          ),
        );
        const refusalOf = (
          task: PlannedTask | undefined,
          { fingerprint, after, withoutWaitingFor }: (typeof sent)[number],
        ): { readonly reason: InitiativePlanRefusal; readonly message: string } | null => {
          if (task === undefined) {
            return { reason: "not-found", message: "This task no longer exists." };
          }
          if (hasLiveWorker(task)) return { reason: "has-worker", message: HAS_WORKER };
          if (task.plan.starting) return { reason: "has-worker", message: IS_STARTING };
          if (task.plan.fingerprint === null) {
            return { reason: "finished", message: "This task is already finished." };
          }
          if (task.plan.fingerprint !== fingerprint || reduced.has(task.id)) {
            return {
              reason: "changed",
              message: "This task changed since you last saw it. Check it and approve it again.",
            };
          }
          if (withoutWaitingFor !== undefined && !task.plan.waitsFor.includes(withoutWaitingFor)) {
            return {
              reason: "changed",
              message: "This task no longer waits for that one. Nothing was changed.",
            };
          }
          return after == null || saved.has(after)
            ? null
            : {
                reason: "not-found",
                message: "The task to place this one after no longer exists.",
              };
        };
        const results = yield* Effect.forEach(
          sent,
          Effect.fnUntraced(function* (approval) {
            const { id, after, withoutWaitingFor } = approval;
            const task = saved.get(id);
            const refused = refusalOf(task, approval);
            if (task === undefined || refused !== null) return { id, refused };
            let { fingerprint } = approval;
            const left = task.plan.waitsFor.filter((other) => other !== withoutWaitingFor);
            const waitValues = yield* approvedWaitValues(left, task.plan);
            if (withoutWaitingFor !== undefined) {
              yield* savePlan(initiativeId, task, waitValues);
              fingerprint = (yield* readPlanned(initiativeId)).get(id)!.plan.fingerprint!;
            }
            if (removals.has(id)) reduced.add(id);
            yield* savePlan(initiativeId, task, {
              ...waitValues,
              approved_at: now,
              approved_fingerprint: fingerprint,
              approved_by_run: null,
              user_decides: 0,
              // Otherwise withdrawing it would leave it neither proposed nor on hold.
              ...(task.plan.onHold === undefined ? {} : { proposed_at: now, on_hold_at: null }),
              sent_back_at: null,
              sent_back_note: null,
              problem: null,
              retry_at: null,
            });
            if (after !== undefined) yield* tasks.update({ initiativeId, id, after }, "user");
            return { id, refused: null };
          }),
        );
        return { results };
      }),
    );
  });

  const withdraw: InitiativePlanService["Service"]["withdraw"] = Effect.fn(
    "InitiativePlanService.withdraw",
  )(function* ({ initiativeId, id }) {
    yield* changing(
      initiativeId,
      "T3 Code couldn't withdraw the approval. Try again.",
      Effect.gen(function* () {
        const task = (yield* readPlanned(initiativeId)).get(id);
        if (task === undefined) return yield* refuse("not-found", "Task not found.");
        if (hasLiveWorker(task)) return yield* refuse("wrong-status", HAS_WORKER);
        if (task.plan.starting) return yield* refuse("wrong-status", IS_STARTING);
        // Another window may have withdrawn it already.
        if (task.plan.approval !== "approved" && task.plan.approval !== "changed") return;
        yield* saveEnd(initiativeId, id, { user_decides: 1 });
      }),
    );
  });

  const sendBack: InitiativePlanService["Service"]["sendBack"] = Effect.fn(
    "InitiativePlanService.sendBack",
  )(function* ({ initiativeId, ids, note = "", hold = false }) {
    yield* changing(
      initiativeId,
      hold
        ? "T3 Code couldn't put the tasks on hold. Nothing was changed. Try again."
        : "T3 Code couldn't send the tasks back. Nothing was changed. Try again.",
      Effect.gen(function* () {
        const trimmed = note.trim();
        if (trimmed.length > INITIATIVE_SEND_BACK_NOTE_MAX_CHARS) {
          return yield* refuse("too-long", "The note can be at most 2,000 characters.");
        }
        const saved = yield* readPlanned(initiativeId);
        const now = yield* nowIso;
        for (const id of ids) {
          const task = saved.get(id);
          if (task === undefined) return yield* refuse("not-found", "Task not found.");
          const { approval, starting, fingerprint } = task.plan;
          const isFinished = hold && fingerprint === null;
          if (starting || isFinished || (approval !== "proposed" && approval !== "changed")) {
            return yield* refuse(
              "wrong-status",
              `"${task.title}" isn't waiting for your approval.`,
            );
          }
          const values = {
            proposed_at: null,
            sent_back_note: trimmed,
            // The coordinator is told of every `sent_back_at`.
            ...(hold
              ? { on_hold_at: now, sent_back_at: null }
              : { sent_back_at: now, user_decides: 1 }),
          };
          // Off hold, the task is what it was.
          yield* saveEnd(initiativeId, id, values, { keepsModel: hold });
        }
      }),
    );
  });

  const takeOffHold: InitiativePlanService["Service"]["takeOffHold"] = Effect.fn(
    "InitiativePlanService.takeOffHold",
  )(function* ({ initiativeId, id }) {
    yield* changing(
      initiativeId,
      "T3 Code couldn't take the task off hold. Try again.",
      Effect.gen(function* () {
        const task = (yield* readPlanned(initiativeId)).get(id);
        if (task === undefined) return yield* refuse("not-found", "Task not found.");
        // Another window may have taken it off already.
        if (task.plan.onHold === undefined) return;
        const now = yield* nowIso;
        yield* sql`
          UPDATE initiative_task_plans SET ${sql.update({
            proposed_at: now,
            on_hold_at: null,
            sent_back_note: null,
            updated_at: now,
          })}
          WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
        `;
      }),
    );
  });

  const setWorkerLimit: InitiativePlanService["Service"]["setWorkerLimit"] = Effect.fn(
    "InitiativePlanService.setWorkerLimit",
  )(function* ({ initiativeId, limit }) {
    yield* changing(
      initiativeId,
      "T3 Code couldn't save the limit. Try again.",
      Effect.gen(function* () {
        if (!Number.isInteger(limit) || limit < 0 || limit > INITIATIVE_WORKER_LIMIT_MAX) {
          return yield* refuse("invalid", "Choose a whole number from 0 to 10.");
        }
        const now = yield* nowIso;
        const [before] = yield* sql<{ readonly limit: number }>`
          SELECT worker_limit AS "limit" FROM initiative_queues
          WHERE coordinator_thread_id = ${initiativeId}
        `;
        yield* sql`
          INSERT INTO initiative_queues ${sql.insert({
            coordinator_thread_id: initiativeId,
            worker_limit: limit,
            created_at: now,
            updated_at: now,
          })}
          ON CONFLICT (coordinator_thread_id)
          DO UPDATE SET worker_limit = excluded.worker_limit, updated_at = excluded.updated_at
        `;
        // The same number again can be a late copy, which must not lift a hold that came after it.
        if (limit !== (before?.limit ?? INITIATIVE_WORKER_LIMIT_DEFAULT)) {
          yield* recordUserAction(sql, { initiativeId, action: "set-limit", workerLimit: limit });
        }
      }),
    );
  });

  const continueQueue: InitiativePlanService["Service"]["continueQueue"] = Effect.fn(
    "InitiativePlanService.continueQueue",
  )(function* ({ initiativeId, stoppedAt }) {
    const isOlderStop = yield* changing(
      initiativeId,
      "T3 Code couldn't continue the queue. Try again.",
      Effect.gen(function* () {
        const [queue] = yield* sql<{ readonly stoppedAt: string }>`
          SELECT stopped_at AS "stoppedAt" FROM initiative_queues
          WHERE coordinator_thread_id = ${initiativeId} AND stopped_at IS NOT NULL
        `;
        if (!planApproval || queue === undefined) return false;
        if (queue.stoppedAt !== stoppedAt) return true;
        yield* liftStop(sql, initiativeId);
        yield* recordUserAction(sql, { initiativeId, action: "continue" });
        return false;
      }),
    );
    // Refused only now, because a newer stop may have been found and saved by the same change.
    if (isOlderStop) {
      return yield* refuse(
        "wrong-status",
        "The queue stopped again since you last looked. Check the new reason, then continue.",
      );
    }
  });

  const readHeld = Effect.fnUntraced(function* (run: InitiativeRunStore.StoredRun) {
    const { decisions } = yield* readInterviewFacts(sql, runs, run);
    return heldByRework(decisions, yield* tasks.facts(run.coordinatorThreadId), run.round);
  });

  /** What T3 itself knows of a task's place on the board when the run started. */
  const readBoard = Effect.fnUntraced(function* (
    run: InitiativeRunStore.StoredRun,
    id: InitiativeTaskId,
  ) {
    const [row] = yield* sql<{
      readonly createdAt: string;
      readonly title: string | null;
      readonly description: string | null;
      readonly isUnchanged: number | null;
    }>`
      SELECT t.created_at AS "createdAt", b.title, b.description,
        b.title = t.title AND b.description = t.description AS "isUnchanged"
      FROM initiative_tasks t
      LEFT JOIN initiative_run_board_tasks b ON b.run_id = ${run.runId} AND b.task_id = t.task_id
      WHERE t.coordinator_thread_id = ${run.coordinatorThreadId} AND t.task_id = ${id}
    `;
    if (row === undefined) return null;
    const { createdAt, title, description, isUnchanged } = row;
    let board: GoalFitBoard | null = null;
    if (title !== null && description !== null) {
      board = isUnchanged === 1 ? { state: "unchanged" } : { state: "changed", title, description };
    } else if (createdAt >= run.startedAt) {
      board = { state: "added-later" };
    }
    return board;
  });

  const approveForRun: InitiativePlanService["Service"]["approveForRun"] = Effect.fn(
    "InitiativePlanService.approveForRun",
  )(function* ({ initiativeId, runId, isChecking }) {
    const checks: Array<GoalCheck> = [];
    const unchecked: Array<InitiativeTaskId> = [];
    let retryAt: string | null = null;
    yield* changing(
      initiativeId,
      "Could not approve tasks for an autonomous run.",
      Effect.gen(function* () {
        const run = yield* runs.current(initiativeId);
        const [initiative] = yield* sql<{
          readonly paused: number;
          readonly enabled: number;
          readonly model: string | null;
        }>`
          SELECT paused_at IS NOT NULL AS "paused", goal_check AS "enabled",
            goal_check_model_json AS "model"
          FROM initiatives WHERE coordinator_thread_id = ${initiativeId}
        `;
        if (run?.runId !== runId || run.state !== "running" || initiative?.paused !== 0) return;
        if ((yield* readDueEnd(runs, run)) !== null) return;
        const rows = yield* sql<{
          readonly id: InitiativeTaskId;
          readonly goalFingerprint: string;
          readonly context: string | null;
          readonly state: "agreed" | "outside" | "failed" | null;
          readonly tries: number;
          readonly retryAt: string | null;
        }>`
          SELECT task_id AS "id", goal_fingerprint AS "goalFingerprint",
            check_context AS "context", check_state AS "state", check_tries AS "tries",
            check_retry_at AS "retryAt"
          FROM initiative_task_plans
          WHERE coordinator_thread_id = ${initiativeId} AND goal_fit = 'inside'
            AND goal_fingerprint IS NOT NULL AND user_decides = 0 AND rework_decision_id IS NULL
            AND proposed_at IS NOT NULL AND start_command_id IS NULL
        `;
        if (rows.length === 0) return;
        const planned = yield* readPlanned(initiativeId);
        const held = yield* readHeld(run);
        if (held === "all") return;
        const modelSelection =
          initiative.model === null ? null : yield* decodeModelSelection(initiative.model);
        const now = yield* nowIso;
        for (const row of rows) {
          const task = planned.get(row.id);
          if (task === undefined || held.has(row.id)) continue;
          const { approval, fingerprint } = task.plan;
          if (approval !== "proposed" && approval !== "changed") continue;
          if (task.plan.run?.userDecides !== false) continue;
          if (fingerprint === null) continue;
          if (row.goalFingerprint !== goalFingerprint(fingerprint, run.goal)) continue;
          const save = (values: Record<string, string | number | null>) =>
            savePlan(initiativeId, task, values);
          const approveTask = save({
            ...(yield* approvedWaitValues(task.plan.waitsFor, task.plan)),
            approved_at: now,
            approved_fingerprint: fingerprint,
            approved_by_run: runId,
            sent_back_at: null,
            sent_back_note: null,
            problem: null,
            retry_at: null,
          });
          if (initiative.enabled !== 1) {
            yield* approveTask;
            continue;
          }
          const board = yield* readBoard(run, row.id);
          const context =
            modelSelection === null ? "" : checkContext(row.goalFingerprint, modelSelection, board);
          const known = row.context === context ? row : { state: null, tries: 0, retryAt: null };
          if (known.state === "agreed") yield* approveTask;
          if (known.state !== null) continue;
          if (isChecking(context)) {
            unchecked.push(row.id);
            continue;
          }
          if (known.retryAt !== null && known.retryAt > now) {
            unchecked.push(row.id);
            if (retryAt === null || known.retryAt < retryAt) retryAt = known.retryAt;
            continue;
          }
          const asked = { check_context: context, check_retry_at: null };
          if (modelSelection === null || known.tries >= MAX_CHECK_TRIES) {
            yield* save({ ...asked, check_state: "failed", check_note: CHECK_FAILED });
            continue;
          }
          // Counted before it is asked, so a check that ends T3 isn't repeated for ever.
          yield* save({
            ...asked,
            check_state: null,
            check_note: null,
            check_tries: known.tries + 1,
          });
          const { title, description } = yield* tasks.details({ initiativeId, id: row.id });
          unchecked.push(row.id);
          checks.push({
            initiativeId,
            id: row.id,
            context,
            goal: run.goal,
            title,
            description,
            board,
            modelSelection,
          });
        }
      }),
    );
    return { checks, retryAt, unchecked };
  });

  const isBeingChecked: InitiativePlanService["Service"]["isBeingChecked"] = Effect.fn(
    "InitiativePlanService.isBeingChecked",
  )(
    function* (run, isChecking) {
      const initiativeId = run.coordinatorThreadId;
      const rows = yield* sql<{
        readonly id: InitiativeTaskId;
        readonly goalFingerprint: string;
        readonly context: string | null;
        readonly state: string | null;
        readonly tries: number;
        readonly model: string;
      }>`
      SELECT p.task_id AS "id", p.goal_fingerprint AS "goalFingerprint",
        p.check_context AS "context", p.check_state AS "state", p.check_tries AS "tries",
        i.goal_check_model_json AS "model"
      FROM initiative_task_plans p
      JOIN initiatives i ON i.coordinator_thread_id = p.coordinator_thread_id
      WHERE p.coordinator_thread_id = ${initiativeId} AND i.goal_check = 1
        AND i.goal_check_model_json IS NOT NULL
        AND p.goal_fit = 'inside' AND p.goal_fingerprint IS NOT NULL AND p.user_decides = 0
        AND p.rework_decision_id IS NULL AND p.proposed_at IS NOT NULL
        AND p.start_command_id IS NULL
    `;
      if (rows.length === 0) return false;
      // The second model isn't asked about these, so there is nothing to wait for.
      const held = yield* readHeld(run);
      if (held === "all") return false;
      const planned = yield* readPlanned(initiativeId);
      for (const row of rows) {
        const plan = planned.get(row.id)?.plan;
        if (plan === undefined || plan.fingerprint === null || held.has(row.id)) continue;
        if (plan.approval !== "proposed" && plan.approval !== "changed") continue;
        if (plan.run?.userDecides !== false) continue;
        if (row.goalFingerprint !== goalFingerprint(plan.fingerprint, run.goal)) continue;
        const context = checkContext(
          row.goalFingerprint,
          yield* decodeModelSelection(row.model),
          yield* readBoard(run, row.id),
        );
        if (isChecking(context) || row.context !== context) return true;
        if (row.state === null && row.tries < MAX_CHECK_TRIES) return true;
      }
      return false;
    },
    Effect.mapError(failed("Could not read what the second model still checks.")),
  );

  const saveGoalCheck: InitiativePlanService["Service"]["saveGoalCheck"] = Effect.fn(
    "InitiativePlanService.saveGoalCheck",
  )(function* ({ initiativeId, id, context, answer }) {
    yield* changing(
      initiativeId,
      "Could not save what the second model said.",
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const retryAt = DateTime.formatIso(DateTime.addDuration(now, CHECK_RETRY));
        yield* answer === null
          ? sql`
              UPDATE initiative_task_plans SET
                check_state = CASE WHEN check_tries >= ${MAX_CHECK_TRIES} THEN 'failed' END,
                check_note = CASE WHEN check_tries >= ${MAX_CHECK_TRIES} THEN ${CHECK_FAILED} END,
                check_retry_at = CASE WHEN check_tries < ${MAX_CHECK_TRIES} THEN ${retryAt} END
              WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
                AND check_context = ${context} AND check_state IS NULL
            `
          : sql`
              UPDATE initiative_task_plans SET ${sql.update({
                check_state: answer.inside ? "agreed" : "outside",
                check_note: answer.reason === "" ? null : answer.reason,
                check_retry_at: null,
              })}
              WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
                AND check_context = ${context} AND check_state IS NULL
            `;
      }),
    );
  });

  const leaveToUser: InitiativePlanService["Service"]["leaveToUser"] = Effect.fn(
    "InitiativePlanService.leaveToUser",
  )(function* (initiativeId, ids) {
    if (ids.length === 0) return;
    yield* changing(
      initiativeId,
      "Could not save which tasks wait for you.",
      sql`
        UPDATE initiative_task_plans SET user_decides = 1
        WHERE coordinator_thread_id = ${initiativeId} AND ${sql.in("task_id", ids)}
      `,
    );
  });

  // An archive ends a run too, so this has to work on an archived initiative.
  const endApprovals: InitiativePlanService["Service"]["endApprovals"] = Effect.fn(
    "InitiativePlanService.endApprovals",
  )(function* (initiativeId, until) {
    const approved = yield* sql`
      SELECT 1 FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND approved_at <= ${until}
        AND start_command_id IS NULL
      LIMIT 1
    `.pipe(Effect.mapError(failed("Could not read the approvals of an autonomous run.")));
    // This is asked again and again, and every save has all the tasks read again.
    if (approved.length === 0) return;
    yield* tasks
      .transact(
        Effect.flatMap(nowIso, (now) =>
          InitiativeTaskService.endUnstarted(sql, { initiativeId, until, now }),
        ),
      )
      .pipe(Effect.mapError(failed("Could not end the approvals of an autonomous run.")));
  });

  return InitiativePlanService.of({
    approveForRun,
    isBeingChecked,
    saveGoalCheck,
    leaveToUser,
    endApprovals,
    propose,
    approve,
    withdraw,
    sendBack,
    takeOffHold,
    setWorkerLimit,
    continueQueue,
  });
});

export const layer = Layer.effect(InitiativePlanService, make);
