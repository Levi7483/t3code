import { queueLimitInEffect } from "@t3tools/contracts/initiativeQueue";
import {
  type InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { outOfDateWaits, type TaskHold, taskHolds } from "@t3tools/shared/initiativeHolds";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as Tool from "effect/ai/Tool";

import * as InitiativePlanService from "../../../initiatives/InitiativePlanService.ts";
import * as InitiativeQueueService from "../../../initiatives/InitiativeQueueService.ts";
import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as InitiativeTaskService from "../../../initiatives/InitiativeTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { callingInitiative, toFailure } from "../initiative/handlers.ts";
import {
  InitiativePlannedTaskToolkit,
  InitiativeTaskToolkit,
  PROPOSED_NOTE,
  runNote,
} from "./tools.ts";

const PAGE_TASKS = 100;

/** The agent gets only the message, so the cause of a failure is logged here. */
const orFailure = <A, R>(effect: Effect.Effect<A, InitiativeTaskError, R>) =>
  effect.pipe(
    Effect.tapError(({ reason, message, cause }) =>
      reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
    ),
    Effect.mapError(toFailure),
  );

const readable = Effect.gen(function* () {
  const { id: initiativeId, role } = yield* callingInitiative;
  return { tasks: yield* InitiativeTaskService.InitiativeTaskService, initiativeId, role };
});

const writable = Effect.gen(function* () {
  const initiative = yield* readable;
  if (initiative.role !== "coordinator") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Only the initiative's coordinator can change its tasks. Say in your result what should change.",
    });
  }
  return initiative;
});

/** The same id for a retry in this session. A later session may reuse the key for another task. */
const newTaskId = Effect.fn("mcp.initiativeTaskId")(function* (clientRequestId?: string) {
  if (clientRequestId === undefined) {
    const random = yield* SecureRandom.SecureRandom;
    return InitiativeTaskId.make(yield* random.uuidV4());
  }
  const { requestNamespace } = yield* McpInvocationContext.McpInvocationContext;
  const digest = yield* Digest.Digest;
  const hash = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`${requestNamespace}\0${clientRequestId}`))
    .pipe(Effect.mapError(unavailable));
  return InitiativeTaskId.make(Hex.encode(hash).slice(0, 32));
});

const linkedCallers = { refused: "change this environment's initiatives" };

/** One page of the list. */
const page = <Task>(all: ReadonlyArray<Task>, offset: number) => {
  const end = offset + PAGE_TASKS;
  return {
    tasks: all.slice(offset, end),
    total: all.length,
    ...(end < all.length ? { nextOffset: end } : {}),
  };
};

const initiative_task_read = McpToolAccess.reads(
  ({ id }: Tool.Parameters<typeof InitiativeTaskToolkit.tools.initiative_task_read>) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* readable;
      return yield* orFailure(tasks.details({ initiativeId, id }));
    }),
);

const initiative_task_create = McpToolAccess.writes(
  ({
    clientRequestId,
    ...task
  }: Tool.Parameters<typeof InitiativeTaskToolkit.tools.initiative_task_create>) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* writable;
      const id = yield* newTaskId(clientRequestId);
      return yield* orFailure(tasks.create({ initiativeId, id, ...task }));
    }),
  { linkedCallers },
);

const initiative_task_update = McpToolAccess.writes(
  (change: Tool.Parameters<typeof InitiativeTaskToolkit.tools.initiative_task_update>) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* writable;
      return yield* orFailure(tasks.update({ initiativeId, ...change }));
    }),
  { linkedCallers },
);

export const layer = McpToolAccess.toLayer(InitiativeTaskToolkit, {
  initiative_task_list: McpToolAccess.reads(({ offset = 0 }) =>
    Effect.gen(function* () {
      const { tasks, initiativeId } = yield* readable;
      return page((yield* orFailure(tasks.list(initiativeId))).tasks, offset);
    }),
  ),
  initiative_task_read,
  initiative_task_create,
  initiative_task_update,
});

const agentPlan = (
  plan: InitiativeTaskPlan,
  hold: TaskHold | undefined,
  mayBeOutOfDate: ReadonlyArray<InitiativeTaskId> | undefined,
) => ({
  approval: plan.approval,
  waitsFor: plan.waitsFor,
  ...(plan.waitReasons === undefined ? {} : { waitReasons: plan.waitReasons }),
  ...(mayBeOutOfDate === undefined ? {} : { mayBeOutOfDate }),
  ...(plan.expectedFiles.length === 0 ? {} : { expectedFiles: plan.expectedFiles }),
  queued: plan.queued,
  ...(plan.starting ? { starting: true as const } : {}),
  ...(plan.waiting === undefined ? {} : { waiting: plan.waiting }),
  ...(hold === undefined ? {} : { hold }),
  ...(plan.problem === undefined ? {} : { problem: plan.problem }),
  ...(plan.sentBack === undefined ? {} : { sentBack: plan.sentBack }),
  ...(plan.onHold === undefined ? {} : { onHold: plan.onHold }),
  ...(plan.run === undefined ? {} : { run: plan.run }),
});

/** A task proposed again without a change keeps the user's approval. */
const proposedNote = (tasks: ReadonlyArray<{ readonly id: string; readonly approval: string }>) => {
  const ids = (approved: boolean) =>
    tasks.filter(({ approval }) => (approval === "approved") === approved).map(({ id }) => id);
  const approved = ids(true);
  const waiting = ids(false);
  if (approved.length === 0) return PROPOSED_NOTE;
  return waiting.length === 0
    ? "Saved. The user has already approved these, so don't ask again. T3 starts each one when its turn comes. End your turn."
    : `Saved. Waiting for the user's approval in the app: ${waiting.join(", ")}. Already approved, so don't ask again: ${approved.join(", ")}. Tell the user what waits for them, then end your turn.`;
};

export const layerPlanned = McpToolAccess.toLayer(InitiativePlannedTaskToolkit, {
  initiative_task_list: McpToolAccess.reads(({ offset = 0 }) =>
    Effect.gen(function* () {
      const { initiativeId } = yield* readable;
      const queue = yield* InitiativeQueueService.InitiativeQueueService;
      const list = yield* orFailure(queue.listWithReasons(initiativeId));
      // From the whole list, since a page can hold a task back from another page.
      const holds = taskHolds(list);
      const outOfDate = outOfDateWaits(list);
      const shown = page(
        list.tasks.map(({ plan, ...task }) =>
          plan === undefined
            ? task
            : { ...task, plan: agentPlan(plan, holds.get(task.id), outOfDate.get(task.id)) },
        ),
        offset,
      );
      if (list.queue?.running === undefined) return shown;
      const { running } = list.queue;
      const limit = queueLimitInEffect(list.queue);
      return { ...shown, workers: { limit, running, free: Math.max(0, limit - running) } };
    }),
  ),
  initiative_task_read,
  initiative_task_create,
  initiative_task_update,
  initiative_task_propose: McpToolAccess.writes(
    ({ tasks: proposals }) =>
      Effect.gen(function* () {
        const { tasks, initiativeId } = yield* writable;
        const plans = yield* InitiativePlanService.InitiativePlanService;
        const known = new Set(
          (yield* orFailure(tasks.list(initiativeId))).tasks.map(({ id }) => id),
        );
        const empty = proposals.find(({ id, description }) =>
          description === undefined ? !known.has(id) : description.trim() === "",
        );
        if (empty !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `"${empty.title?.trim() || empty.id}" needs a description: it is the worker's whole brief.`,
          });
        }
        const saved = yield* orFailure(plans.propose({ initiativeId, tasks: proposals }));
        const proposed = saved.map(({ id, title, plan }) => ({
          id,
          title,
          approval: plan?.approval ?? ("none" as const),
          waitsFor: plan?.waitsFor ?? [],
        }));
        const run = yield* (yield* InitiativeRunStore.InitiativeRunStore)
          .current(initiativeId)
          .pipe(Effect.orElseSucceed(() => null));
        const note =
          run?.state === "first-questions" || run?.state === "running"
            ? runNote(
                saved.map(({ id, plan }) => ({
                  id,
                  approval: plan?.approval ?? "none",
                  isJudged:
                    plan?.run?.fit === "inside" && !plan.run.userDecides && !plan.run.reworks,
                })),
                run.supervised,
              )
            : proposedNote(proposed);
        return { tasks: proposed, note };
      }),
    { linkedCallers },
  ),
});
