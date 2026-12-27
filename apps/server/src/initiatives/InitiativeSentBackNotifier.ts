import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as InitiativeStore from "./InitiativeStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";

const MAX_NAMED_TASKS = 30;
const LINE_BREAKS = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/gu;

export const sentBackMessage = (
  tasks: ReadonlyArray<Pick<InitiativeTask, "id" | "title">>,
  note: string,
) => {
  const more = tasks.length - MAX_NAMED_TASKS;
  return [
    tasks.length === 1
      ? "The user sent back 1 proposed task in the app; it was not approved:"
      : `The user sent back ${tasks.length} proposed tasks in the app; they were not approved:`,
    ...tasks
      .slice(0, MAX_NAMED_TASKS)
      .map(({ id, title }) => `- "${title.replaceAll(LINE_BREAKS, " ")}" (${id})`),
    ...(more > 0 ? [`- and ${more} more; initiative_task_list shows them all`] : []),
    "",
    ...(note === ""
      ? [
          "They left no note. Ask the user what should change before proposing again. Skip any task you have already proposed again.",
        ]
      : [
          "Their note:",
          ...note.split(LINE_BREAKS).map((line) => `> ${line}`),
          "",
          "Change what the note asks for and propose them again with initiative_task_propose, using the same ids. To drop a task, set it to canceled with initiative_task_update. Skip any task you have already proposed again.",
        ]),
  ].join("\n");
};

const make = Effect.gen(function* () {
  const store = yield* InitiativeStore.InitiativeStore;
  if (!store.planApproval) return;

  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  /** Send-backs whose message was refused for good, until the next start. */
  const givenUp = new Set<string>();
  /** Coordinators that were paused or archived while a send-back waited: resuming releases it. */
  const halted = new Set<ThreadId>();

  /** Whether the provider took a prompt for this run. A run can be started, or even fail, without. */
  const wasPrompted = Effect.fn("InitiativeSentBackNotifier.wasPrompted")(function* (
    run: OrchestrationV2Run,
  ) {
    if (run.activeAttemptId === null) return false;
    const { providerTurns } = yield* projections.getThreadRecords(run.threadId, ["providerTurns"], {
      providerTurnAttemptId: run.activeAttemptId,
    });
    return providerTurns.some(isDeliveredProviderTurn);
  });

  /** Whether the agent got the message: with its own turn, now or soon, or with a Continue of it. */
  const reachedAgent = Effect.fn("InitiativeSentBackNotifier.reachedAgent")(function* (
    run: OrchestrationV2Run,
  ) {
    if (!ThreadManagementService.isTerminalRunStatus(run.status)) return true;
    // By rolling the turn back the user dropped the message, as when they take it off the queue.
    if (run.status === "completed" || run.status === "rolled_back") return true;
    if (yield* wasPrompted(run)) return true;
    const records = yield* projections.getThreadRecords(run.threadId, [
      "runs",
      "attempts",
      "providerTurns",
    ]);
    const prompted = new Set(
      records.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
    );
    const promptedRuns = new Set(
      records.attempts.filter(({ id }) => prompted.has(id)).map((attempt) => attempt.runId),
    );
    return records.runs.some(
      (other) =>
        promptedRuns.has(other.id) &&
        (other.id === run.id || unsentManualContinuationSource(other, records)?.id === run.id),
    );
  });

  /** The ID to send this send-back with, or null once the coordinator was told of it. */
  const findUnusedId = Effect.fn("InitiativeSentBackNotifier.findUnusedId")(function* (
    initiativeId: ThreadId,
    at: string,
  ) {
    const first = `initiative-sent-back:${initiativeId}:${at}`;
    for (let retry = 0; ; retry += 1) {
      const id = retry === 0 ? first : `${first}:retry-${retry}`;
      const receipt = yield* receipts.getByCommandId(CommandId.make(id));
      if (Option.isNone(receipt)) return id;
      if (receipt.value.status === "rejected") continue;
      const messageId = MessageId.make(`message:${id}`);
      const {
        runs: [run],
        turnItems,
      } = yield* projections.getThreadRecords(initiativeId, ["runs", "turnItems"], {
        runForMessageId: messageId,
        turnItemId: derive.userTurnItem({ messageId }),
      });
      // Without a turn item it never left the queue, so someone removed it there.
      if (run === undefined || turnItems.length === 0) return null;
      if (yield* reachedAgent(run)) return null;
    }
  });

  const wasStopped = Effect.fn("InitiativeSentBackNotifier.wasStopped")(function* (
    run: OrchestrationV2Run,
  ) {
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
      turnItemTypes: ["run_interrupt_request"],
    });
    return turnItems.length > 0;
  });

  /** Waits for a turn that a restart still owes the coordinator, since a new one would cancel it. */
  const isIdle = Effect.fn("InitiativeSentBackNotifier.isIdle")(function* (
    initiativeId: ThreadId,
    lastSentBackAt: string,
  ) {
    for (;;) {
      const { runs } = yield* projections.getThreadRecords(initiativeId, ["runs"], {
        runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
        includeLatestExecutedRun: true,
      });
      if (runs.some((run) => run.status === "queued" || ThreadManagementService.isActiveRun(run))) {
        return false;
      }
      const latest = latestExecutedRun(runs);
      if (latest === null) return true;
      // A message after a failure, such as a usage limit, would only fail as well.
      if (latest.status === "failed") return false;
      // What was sent back before a Stop would undo it, so that waits until another turn has run.
      if (
        latest.status === "interrupted" &&
        latest.completedAt !== null &&
        Date.parse(lastSentBackAt) <= DateTime.toEpochMillis(latest.completedAt) &&
        !halted.has(initiativeId) &&
        ((yield* wasStopped(latest)) || !(yield* wasPrompted(latest)))
      ) {
        return false;
      }
      if (!(yield* orchestrator.restartContinuationPending(latest))) return true;
      yield* orchestrator.awaitRestartContinuation(latest);
    }
  });

  /** Tells an idle coordinator of the oldest send-back it doesn't know about. */
  const look = Effect.fn("InitiativeSentBackNotifier.look")(function* (initiativeId: ThreadId) {
    const sentBack = yield* sql<{ readonly at: string }>`
      SELECT DISTINCT sent_back_at AS at FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND sent_back_at IS NOT NULL
      ORDER BY sent_back_at
    `;
    for (const { at } of sentBack) {
      if (givenUp.has(`${initiativeId}:${at}`)) continue;
      const id = yield* findUnusedId(initiativeId, at);
      if (id === null) continue;
      const membership = yield* store.membershipOf(initiativeId);
      if (membership?.role !== "coordinator") return;
      if (membership.halt !== null) {
        halted.add(initiativeId);
        return;
      }
      if (!(yield* isIdle(initiativeId, sentBack.at(-1)!.at))) return;
      const list = yield* tasks.list(initiativeId, { plans: true });
      // A task that has a worker or is finished has no fingerprint.
      const open = list.tasks.filter(
        ({ plan }) => plan?.sentBack?.at === at && plan.fingerprint !== null,
      );
      if (open.length === 0) continue;
      halted.delete(initiativeId);
      const commandId = CommandId.make(id);
      const sent = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: initiativeId,
          messageId: MessageId.make(`message:${id}`),
          text: sentBackMessage(open, open[0]!.plan!.sentBack!.note),
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary:
              open.length === 1
                ? "1 proposed task was sent back"
                : `${open.length} proposed tasks were sent back`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
              yield* Effect.logWarning("Could not tell a coordinator what the user sent back", {
                threadId: initiativeId,
                commandId,
                cause,
              });
              const receipt = yield* receipts.getByCommandId(commandId);
              if (!Option.exists(receipt, ({ status }) => status === "rejected")) return true;
              givenUp.add(`${initiativeId}:${at}`);
              return false;
            }),
          ),
        );
      if (sent) return;
    }
  });

  const lookFailed = (threadId?: ThreadId) => (cause: Cause.Cause<unknown>) =>
    Effect.logWarning("Could not check what the user sent back", { threadId, cause });

  const watch = Effect.gen(function* () {
    const looks = yield* KeyedLock.makeRunner<ThreadId>();
    // A look that hasn't begun covers every signal until it does.
    const waiting = new Set<ThreadId>();
    const lookAt = (initiativeId: ThreadId) =>
      Effect.suspend(() => {
        if (waiting.has(initiativeId)) return Effect.void;
        waiting.add(initiativeId);
        return looks.run(
          initiativeId,
          Effect.sync(() => waiting.delete(initiativeId)).pipe(
            Effect.andThen(look(initiativeId)),
            Effect.catchCause(lookFailed(initiativeId)),
          ),
        );
      });
    const lookAtAll = sql<{ readonly id: ThreadId }>`
      SELECT DISTINCT coordinator_thread_id AS id FROM initiative_task_plans
      WHERE sent_back_at IS NOT NULL
    `.pipe(
      Effect.flatMap(Effect.forEach(({ id }) => lookAt(id), { discard: true })),
      Effect.catchCause(lookFailed()),
    );

    // All start before the first look, so nothing between the two is lost.
    const changes = Stream.merge(yield* tasks.changes, yield* store.subscribeChanges);
    const afterSequence = yield* eventSink.latestSequence();
    yield* lookAtAll;
    yield* Effect.all(
      [
        Stream.runForEach(changes, () => lookAtAll),
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle", afterSequence), (event) =>
          event.type === "thread.unarchived" ||
          (event.type === "run.updated" &&
            ThreadManagementService.isTerminalRunStatus(event.payload.status))
            ? lookAt(event.threadId)
            : Effect.void,
        ),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });
  yield* forkParked(Effect.scoped(watch).pipe(Effect.catchCause(lookFailed())));
});

/** Tells coordinators which proposed tasks the user sent back, and why. */
export const layer = Layer.effectDiscard(make);
