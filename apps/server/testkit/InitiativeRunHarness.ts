import { EventId, NodeId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeRunError, InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as InitiativeRunStore from "../src/initiatives/InitiativeRunStore.ts";
import * as InitiativeLinearHarness from "./InitiativeLinearHarness.ts";

export const projectId = ProjectId.make("web");
export const runId = (id: string) => InitiativeRunId.make(id);

/** A decision with everything an agent must pass. */
export const complete = {
  question: "Which library parses dates?",
  choice: "Temporal",
  reason: "Built in",
  confidence: "high",
  undoable: true,
} as const;

const makeRunKit = Effect.fn("makeRunKit")(function* (
  kit: InitiativeLinearHarness.InitiativeLinearKit,
) {
  const { sql } = kit;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  type RecordInput = Parameters<typeof runs.record>[0];
  type JoinInput = Parameters<typeof runs.joinPullRequest>[0];

  /** A thread that `parent` delegated to, with the parent's record of it. */
  const worker = Effect.fn("worker")(function* (name: string, parent: ThreadId) {
    const thread = yield* kit.createThread(name, projectId, parent);
    const now = yield* DateTime.now;
    yield* kit.eventSink.write({
      events: [
        {
          id: EventId.make(`delegated:${name}`),
          type: "subagent.updated",
          threadId: parent,
          occurredAt: now,
          payload: {
            id: NodeId.make(`task:${name}`),
            threadId: parent,
            runId: null,
            parentNodeId: NodeId.make(`node:${parent}`),
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: thread.providerInstanceId,
            providerThreadId: null,
            childThreadId: thread.id,
            nativeTaskRef: null,
            prompt: name,
            title: name,
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ],
    });
    return thread;
  });
  /** An initiative without a run. */
  const createInitiative = (name: string) => kit.createInitiative(name, projectId);
  /** An initiative with the run `<name>-run` in its first questions. */
  const openRun = Effect.fn("openRun")(function* (name: string) {
    const initiative = yield* createInitiative(name);
    const id = runId(`${name}-run`);
    yield* runs.open({ runId: id, initiativeId: initiative.initiativeId, goal: "Ship it" });
    return { ...initiative, runId: id };
  });
  const decide = (threadId: ThreadId, input: Partial<RecordInput> = {}) =>
    runs.record({ threadId, source: "agent", ...complete, ...input });
  const join = (threadId: ThreadId, number: number, input: Partial<JoinInput> = {}) =>
    runs.joinPullRequest({
      threadId,
      projectId,
      host: "github.com",
      repository: "acme/web",
      number,
      url: `https://github.com/${input.repository ?? "acme/web"}/pull/${number}`,
      ...input,
    });
  return {
    ...kit,
    runs,
    worker,
    createInitiative,
    openRun,
    decide,
    join,
    /** The turn an agent needs before its tools may save anything. */
    startTurn: (thread: OrchestrationV2AppThread) => kit.createRun(thread, "running"),
    /** What later milestones will write. */
    setDecision: (id: string, values: Record<string, string | null>) =>
      sql`UPDATE initiative_run_decisions SET ${sql.update(values)} WHERE decision_id = ${id}`,
    revision: (id: InitiativeRunId) =>
      Effect.map(
        sql<{ readonly revision: number }>`
          SELECT revision FROM initiative_runs WHERE run_id = ${id}
        `,
        ([row]) => row?.revision,
      ),
  };
});
export type InitiativeRunKit = Effect.Success<ReturnType<typeof makeRunKit>>;

/** Runs `body` on a server of its own, with its store of runs. */
export const withRuns = <A, E, R>(
  body: (kit: InitiativeRunKit) => Effect.Effect<A, E, R>,
  options?: Parameters<typeof InitiativeLinearHarness.withServer>[1],
) =>
  InitiativeLinearHarness.withServer(
    (kit) =>
      makeRunKit(kit).pipe(
        Effect.flatMap(body),
        Effect.provide(Layer.fresh(InitiativeRunStore.layer)),
      ),
    options,
  );

export const refusal = <A, R>(change: Effect.Effect<A, InitiativeRunError, R>) =>
  Effect.map(Effect.flip(change), ({ reason, message }) => ({ reason, message }));

/** A client that stays subscribed: `next` is each value it is sent, `ended` why it stopped. */
export const follow = Effect.fn("follow")(function* <A, E, R>(stream: Stream.Stream<A, E, R>) {
  const received = yield* Queue.unbounded<A>();
  const reading = yield* stream.pipe(
    Stream.runForEach((value) => Queue.offer(received, value)),
    Effect.forkScoped,
  );
  return {
    next: Queue.take(received),
    waiting: Queue.size(received),
    ended: Effect.flip(Fiber.join(reading)),
  };
});
