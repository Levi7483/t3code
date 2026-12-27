import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIATIVE_EXPECTED_FILE_MAX_CHARS,
  INITIATIVE_EXPECTED_FILES_MAX,
  INITIATIVE_SEND_BACK_NOTE_MAX_CHARS,
  INITIATIVE_WORKER_LIMIT_MAX,
  type InitiativePlanApproveInput,
  type InitiativePlanApproveResult,
  type InitiativePlanContinueInput,
  type InitiativePlanProposeInput,
  type InitiativePlanRefusal,
  type InitiativePlanSendBackInput,
  type InitiativePlanSetWorkerLimitInput,
  type InitiativePlanWithdrawInput,
  type InitiativeTaskProposal,
} from "@t3tools/contracts/initiativePlan";
import {
  type InitiativeTask,
  InitiativeTaskError,
  type InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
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
    readonly sendBack: (
      input: InitiativePlanSendBackInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    readonly setWorkerLimit: (
      input: InitiativePlanSetWorkerLimitInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
    /** Lets the queue start tasks again after the stop the user saw. */
    readonly continueQueue: (
      input: InitiativePlanContinueInput,
    ) => Effect.Effect<void, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativePlanService") {}

type PlannedTask = InitiativeTask & { readonly plan: InitiativeTaskPlan };

const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const encodeList = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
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
    values: Record<string, string | null>,
  ) {
    const now = yield* nowIso;
    const saved = {
      model_selection_json: yield* encodeModelSelection(plan.modelSelection),
      ...values,
      updated_at: now,
    };
    yield* sql`
      INSERT INTO initiative_task_plans ${sql.insert({
        coordinator_thread_id: initiativeId,
        task_id: id,
        created_at: now,
        ...saved,
      })}
      ON CONFLICT (coordinator_thread_id, task_id)
      DO UPDATE SET ${sql.update(saved)}
    `;
  });

  /** Ends a task's approval, and with `proposed_at` its proposal. */
  const saveEnd = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    id: InitiativeTaskId,
    values: Record<string, string | null>,
  ) {
    yield* sql`
      UPDATE initiative_task_plans SET ${sql.update({
        approved_at: null,
        approved_fingerprint: null,
        problem: null,
        retry_at: null,
        ...values,
        updated_at: yield* nowIso,
      })}, ${InitiativeTaskService.endDecision(sql)}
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

    const before = yield* readPlanned(initiativeId);
    for (const proposal of proposed) {
      yield* saveTask(initiativeId, before.get(proposal.id), proposal);
    }

    const saved = yield* readPlanned(initiativeId);
    const waits = new Map([...saved].map(([id, { plan }]) => [id, plan.waitsFor]));
    for (const { id, waitsFor, expectedFiles, modelSelection } of proposed) {
      const task = saved.get(id)!;
      const values: Record<string, string | null> = {
        sent_back_at: null,
        sent_back_note: null,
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
        const once = [...new Set(waitsFor)];
        waits.set(id, once);
        values.waits_for_json = yield* encodeList(once);
      }
      if (expectedFiles !== undefined) {
        values.expected_files_json = yield* encodeList(
          yield* checkExpectedFiles(task.title, expectedFiles),
        );
      }
      if (modelSelection !== undefined) {
        values.model_selection_json = yield* encodeModelSelection(modelSelection);
      }
      yield* savePlan(initiativeId, task, values);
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

  const propose: InitiativePlanService["Service"]["propose"] = Effect.fn(
    "InitiativePlanService.propose",
  )(function* ({ initiativeId, tasks: proposed }) {
    return yield* changing(
      initiativeId,
      "Could not save the proposal. Nothing was saved.",
      Effect.gen(function* () {
        // Read once that is saved, which can end approvals and so change their fingerprints.
        yield* tasks.transact(saveProposal(initiativeId, proposed));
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
        const refusalOf = (
          task: PlannedTask | undefined,
          { fingerprint, after }: (typeof sent)[number],
        ): { readonly reason: InitiativePlanRefusal; readonly message: string } | null => {
          if (task === undefined) {
            return { reason: "not-found", message: "This task no longer exists." };
          }
          if (hasLiveWorker(task)) return { reason: "has-worker", message: HAS_WORKER };
          if (task.plan.starting) return { reason: "has-worker", message: IS_STARTING };
          if (task.plan.fingerprint === null) {
            return { reason: "finished", message: "This task is already finished." };
          }
          if (task.plan.fingerprint !== fingerprint) {
            return {
              reason: "changed",
              message: "This task changed since you last saw it. Check it and approve it again.",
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
            const { id, fingerprint, after } = approval;
            const task = saved.get(id);
            const refused = refusalOf(task, approval);
            if (task === undefined || refused !== null) return { id, refused };
            yield* savePlan(initiativeId, task, {
              approved_at: now,
              approved_fingerprint: fingerprint,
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
        yield* saveEnd(initiativeId, id, {});
      }),
    );
  });

  const sendBack: InitiativePlanService["Service"]["sendBack"] = Effect.fn(
    "InitiativePlanService.sendBack",
  )(function* ({ initiativeId, ids, note = "" }) {
    yield* changing(
      initiativeId,
      "T3 Code couldn't send the tasks back. Nothing was changed. Try again.",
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
          const { approval, starting } = task.plan;
          if (starting || (approval !== "proposed" && approval !== "changed")) {
            return yield* refuse(
              "wrong-status",
              `"${task.title}" isn't waiting for your approval.`,
            );
          }
          yield* saveEnd(initiativeId, id, {
            proposed_at: null,
            sent_back_at: now,
            sent_back_note: trimmed,
          });
        }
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
        const now = yield* nowIso;
        yield* sql`
          UPDATE initiative_queues SET ${sql.update({
            stopped_reason: null,
            stopped_at: null,
            stop_notice: null,
            updated_at: now,
          })}
          WHERE coordinator_thread_id = ${initiativeId}
        `;
        // What workers did before this never counts again, also when one fails only later.
        yield* sql`
          UPDATE initiative_worker_starts
          SET first_turn = 'ended', first_turn_at = COALESCE(first_turn_at, ${now})
          WHERE coordinator_thread_id = ${initiativeId}
        `;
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

  return InitiativePlanService.of({
    propose,
    approve,
    withdraw,
    sendBack,
    setWorkerLimit,
    continueQueue,
  });
});

export const layer = Layer.effect(InitiativePlanService, make);
