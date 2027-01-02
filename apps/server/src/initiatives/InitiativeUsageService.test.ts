import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { InitiativeUsageAmount } from "@t3tools/contracts/initiativeUsage";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type InitiativeRunKit, projectId, withRuns } from "../../testkit/InitiativeRunHarness.ts";
import * as McpToolServer from "../../testkit/McpToolServer.ts";
import * as InitiativeHandlers from "../mcp/toolkits/initiative/handlers.ts";
import { InitiativeToolkit } from "../mcp/toolkits/initiative/tools.ts";
import { DELETED_THREAD_CONTENT_TABLES } from "../orchestration-v2/ProjectionMaintenance.ts";
import saveOlderTurns from "../persistence/ForkMigrations/193_InitiativeWorkMarks.ts";
import { parseRateTable } from "../usage/usagePricing.ts";
import { inferWorkKinds, type RunEvidence } from "./inferredWorkKinds.ts";
import * as InitiativeUsageService from "./InitiativeUsageService.ts";

/**
 * Dollars per token: 10 for new input, 1 for cached and 100 for output, twice that past 1,000 or in
 * fast mode.
 */
const RATES = {
  table: parseRateTable({
    "gpt-test": {
      mode: "chat",
      input_cost_per_token: 10,
      cache_read_input_token_cost: 1,
      output_cost_per_token: 100,
      input_cost_per_token_priority: 20,
      cache_read_input_token_cost_priority: 2,
      output_cost_per_token_priority: 200,
      input_cost_per_token_above_1k_tokens: 20,
      cache_read_input_token_cost_above_1k_tokens: 2,
      output_cost_per_token_above_1k_tokens: 200,
    },
    second: {
      mode: "chat",
      input_cost_per_token: 1,
      cache_read_input_token_cost: 0.1,
      output_cost_per_token: 1,
    },
  }),
  overrides: new Map(),
  fetchedAt: "2026-03-01T00:00:00.000Z",
};

const own = (
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): TurnTokenUsage => ({
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens,
  cachedInputTokens,
  outputTokens,
});

const amount = (
  newInputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  costUsd = newInputTokens * 10 + cachedInputTokens + outputTokens * 100,
) => ({
  newInputTokens,
  cachedInputTokens,
  unsplitInputTokens: 0,
  outputTokens,
  costUsd,
  unpricedTokens: 0,
});

const sum = (parts: ReadonlyArray<{ readonly total: InitiativeUsageAmount }>) =>
  parts.reduce(
    (left, { total: right }) => ({
      newInputTokens: left.newInputTokens + right.newInputTokens,
      cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
      unsplitInputTokens: left.unsplitInputTokens + right.unsplitInputTokens,
      outputTokens: left.outputTokens + right.outputTokens,
      costUsd: left.costUsd + right.costUsd,
      unpricedTokens: left.unpricedTokens + right.unpricedTokens,
    }),
    amount(0, 0, 0),
  );

const makeUsageKit = Effect.fn("makeUsageKit")(function* (kit: InitiativeRunKit) {
  const usage = yield* InitiativeUsageService.InitiativeUsageService;
  let turns = 0;
  /** What the provider reports for a turn of this run. A helper of the provider has no run. */
  const turn = Effect.fn("turn")(function* (
    { id: threadId, providerInstanceId }: OrchestrationV2AppThread,
    runId: RunId | null,
    change: Partial<OrchestrationV2ProviderTurn>,
  ) {
    const now = yield* DateTime.now;
    const name = `turn-${(turns += 1)}`;
    const attemptId = RunAttemptId.make(`attempt-${name}`);
    const providerThreadId = ProviderThreadId.make(`provider:${threadId}`);
    const nodeId = NodeId.make(`node-${name}`);
    if (runId !== null) {
      yield* kit.record({
        type: "run-attempt.created",
        threadId,
        runId,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: turns,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    yield* kit.record({
      type: "provider-turn.updated",
      threadId,
      payload: {
        id: ProviderTurnId.make(name),
        providerThreadId,
        nodeId,
        runAttemptId: runId === null ? null : attemptId,
        nativeTurnRef: null,
        ordinal: turns,
        status: "completed",
        startedAt: now,
        completedAt: now,
        model: "gpt-test",
        ...change,
      },
    });
  });
  return {
    ...kit,
    turn,
    /** A new run of the thread, the only one that is running. */
    run: (thread: OrchestrationV2AppThread, ordinal = 1) =>
      Effect.map(
        kit.createRun(thread, "running", {
          id: RunId.make(`run:${thread.id}:${ordinal}`),
          ordinal,
        }),
        ({ id }) => id,
      ),
    read: (id: ThreadId, time = false, split = true, incomplete = true, infer = false) =>
      usage.read(id, RATES, time, split, incomplete, infer),
  };
});

const withUsage = <A, E, R>(
  body: (kit: Effect.Success<ReturnType<typeof makeUsageKit>>) => Effect.Effect<A, E, R>,
) =>
  withRuns((kit) =>
    makeUsageKit(kit).pipe(
      Effect.flatMap(body),
      Effect.provide(Layer.merge(InitiativeUsageService.layer, NodeHttpServer.layerTest)),
    ),
  );

it.effect("each turn counts once, under the kind its agent named, its worker and its model", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId, thread: lead } = yield* kit.createInitiative("release");
      const other = yield* kit.createInitiative("other");
      const under = (parent: OrchestrationV2AppThread, change = {}) => ({
        lineage: {
          rootThreadId: initiativeId,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          ...change,
        },
      });
      const slow = yield* kit.worker("builder", initiativeId);
      const builder = {
        ...slow,
        modelSelection: {
          ...slow.modelSelection,
          options: [{ id: "serviceTier", value: "priority" }],
        },
      };
      const stranger = yield* kit.worker("stranger", other.initiativeId);
      const reviewer = yield* kit.createThread(
        "reviewer",
        projectId,
        builder.id,
        under(builder, { role: "review" }),
      );
      const sideChat = yield* kit.createThread(
        "side chat",
        projectId,
        lead.id,
        under(lead, { relationshipToParent: "fork", sideChat: true }),
      );
      const native = yield* kit.createThread("native helper", projectId, builder.id, {
        ...under(builder),
        creationSource: "provider",
        forkedFrom: { type: "node", nodeId: NodeId.make("spawn") },
      });
      /** The provider keeps one record of its helper, which moves to the run that last used it. */
      const helperIs = Effect.fn("helperIs")(function* (
        status: "running" | "completed",
        runId: RunId,
        serviceTier?: string,
      ) {
        const now = yield* DateTime.now;
        yield* kit.record({
          type: "subagent.updated",
          threadId: builder.id,
          payload: {
            id: NodeId.make("spawn"),
            threadId: builder.id,
            runId,
            parentNodeId: NodeId.make("root"),
            origin: "provider_native",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: builder.providerInstanceId,
            providerThreadId: null,
            childThreadId: native.id,
            nativeTaskRef: null,
            prompt: "Help",
            title: "Help",
            model: null,
            ...(serviceTier === undefined
              ? {}
              : {
                  modelSelection: {
                    ...builder.modelSelection,
                    options: [{ id: "serviceTier", value: serviceTier }],
                  },
                }),
            status,
            result: null,
            startedAt: now,
            completedAt: status === "running" ? null : now,
            updatedAt: now,
          },
        });
      });

      /** What is shown when every turn so far is from before T3 Code saved its run. */
      const readOlder = Effect.gen(function* () {
        const saved = yield* kit.sql<Record<string, string>>`SELECT * FROM initiative_turn_sources`;
        yield* kit.sql`DELETE FROM initiative_turn_sources`;
        yield* saveOlderTurns;
        const usage = yield* kit.read(initiativeId);
        yield* kit.sql`DELETE FROM initiative_turn_sources`;
        yield* Effect.forEach(
          saved,
          (row) => kit.sql`INSERT INTO initiative_turn_sources ${kit.sql.insert(row)}`,
        );
        return usage;
      });

      const agentOf = yield* McpToolServer.serveTools(InitiativeToolkit, InitiativeHandlers.layer);
      const says = (thread: OrchestrationV2AppThread, phase: string) =>
        Effect.flatMap(agentOf(thread.id), (agent) => agent.call("initiative_phase", { phase }));

      // The coordinator has no such tool, and its handler refuses too.
      const leadRun = yield* kit.run(lead);
      expect(yield* Effect.flatMap(agentOf(initiativeId), ({ tools }) => tools)).not.toContain(
        "initiative_phase",
      );
      expect(
        yield* McpToolServer.handleAs(
          InitiativeToolkit,
          InitiativeHandlers.layer,
          McpToolServer.threadCaller(initiativeId),
          "initiative_phase",
          { phase: "planning" },
        ),
      ).toMatchObject({ code: "invalid_request" });
      yield* kit.turn(lead, leadRun, { turnTokenUsage: own(100, 60, 1) });

      const first = yield* kit.run(builder);
      expect(yield* says(builder, "implementation")).toEqual({ saved: true });
      expect(yield* says(builder, "implementation")).toEqual({ saved: true });
      yield* kit.turn(builder, first, { turnTokenUsage: own(200, 150, 2) });
      // The helper has a speed of its own, which Codex may report once its turn runs.
      const helperTurn = ProviderTurnId.make("turn-native");
      yield* helperIs("running", first);
      yield* kit.turn(native, null, { id: helperTurn, status: "running", completedAt: null });
      yield* helperIs("running", first, "default");
      yield* kit.turn(native, null, { id: helperTurn, turnTokenUsage: own(20, 0, 3) });
      yield* kit.createRun(builder, "completed", { id: first });
      // The only turn of a helper is certain without what T3 Code saves now.
      expect(yield* readOlder).toEqual(yield* kit.read(initiativeId));

      // The next turn says it again, or it is unattributed. Two kinds are mixed too. While a helper of an
      // earlier turn runs, the call may be the helper's, so it is refused.
      const second = yield* kit.run(builder, 2);
      expect(yield* says(builder, "research")).toMatchObject({ code: "invalid_request" });
      yield* helperIs("completed", first, "default");
      yield* kit.turn(builder, second, { turnTokenUsage: own(300, 200, 4) });
      yield* kit.createRun(builder, "completed", { id: second, ordinal: 2 });
      const third = yield* kit.run(builder, 3);
      yield* says(builder, "testing");
      yield* says(builder, "fixing");
      yield* kit.turn(builder, third, { turnTokenUsage: own(400, 0, 5) });
      yield* helperIs("running", third);
      yield* kit.turn(native, null, { turnTokenUsage: own(10, 0, 1) });
      yield* helperIs("completed", third);
      // Steering can restart a run with another selection. Its earlier attempt keeps its price.
      yield* kit.createRun(slow, "running", { id: third, ordinal: 3 });
      yield* kit.turn(builder, third, { turnTokenUsage: own(30, 0, 1) });

      yield* kit.turn(reviewer, yield* kit.run(reviewer), { turnTokenUsage: own(500, 0, 6) });
      yield* kit.turn(sideChat, yield* kit.run(sideChat), { turnTokenUsage: own(600, 0, 7) });
      yield* kit.turn(stranger, yield* kit.run(stranger), { turnTokenUsage: own(9_000, 0, 9) });

      const usage = yield* kit.read(initiativeId);
      expect(Object.fromEntries(usage.kinds.map(({ kind, total }) => [kind, total]))).toEqual({
        coordination: amount(40, 60, 1),
        implementation: amount(70, 150, 5, 2_200),
        unattributed: amount(100, 200, 4, 3_200),
        mixed: { ...amount(440, 0, 7, 9_400), unpricedTokens: 11 },
        review: amount(500, 0, 6),
        other: amount(600, 0, 7),
      });
      expect((yield* kit.read(initiativeId, false, false)).kinds).toContainEqual({
        kind: "mixed",
        total: { ...amount(540, 200, 11, 12_600), unpricedTokens: 11 },
      });
      expect(usage.threads).toMatchObject([
        {
          threadId: builder.id,
          role: "worker",
          total: { ...amount(1_110, 350, 22, 20_400), unpricedTokens: 11 },
          helperTokens: 540,
        },
        {
          threadId: initiativeId,
          role: "coordinator",
          total: amount(640, 60, 8),
          helperTokens: 607,
        },
      ]);
      expect(usage.models).toEqual([{ model: "gpt-test", total: usage.total }]);
      expect(sum(usage.kinds)).toEqual(usage.total);
      expect(sum(usage.threads)).toEqual(usage.total);

      // Both turns of the helper could be from either run, so neither gets its kind or its speed.
      // The restarted run says only what its last attempt had selected.
      const older = yield* readOlder;
      expect(older.total).toEqual({
        ...amount(1_750, 410, 30, usage.total.costUsd - 500 - 9_000),
        unpricedTokens: 34 + 405,
      });
      expect(older.kinds).toContainEqual({
        kind: "implementation",
        total: amount(50, 150, 2, 1_700),
      });

      // A damaged record costs its turn the price, and stops nothing.
      yield* kit.sql`
        UPDATE orchestration_v2_projection_runs SET payload_json = '{' WHERE thread_id = ${reviewer.id}
      `;
      expect((yield* readOlder).kinds).toContainEqual({
        kind: "review",
        total: { ...amount(500, 0, 6, 0), unpricedTokens: 506 },
      });

      // Cleaning up a worker changes nothing about the past.
      yield* kit.saveThread("thread.deleted", { ...builder, deletedAt: yield* DateTime.now });
      yield* Effect.forEach(
        DELETED_THREAD_CONTENT_TABLES,
        (table) =>
          kit.sql`DELETE FROM ${kit.sql(table)} WHERE thread_id IN ${kit.sql.in([builder.id, native.id])}`,
      );
      const after = yield* kit.read(initiativeId);
      expect(after.total).toEqual(usage.total);
      expect(after.kinds).toEqual(usage.kinds);
      expect(after.threads).toMatchObject([{ threadId: builder.id, deleted: true }, {}]);

      expect(yield* Effect.flip(kit.read(builder.id))).toMatchObject({ reason: "not-found" });
    }),
  ),
);

it.effect("what a provider leaves out is said, and never guessed or priced", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId, thread: lead } = yield* kit.createInitiative("release");
      const runId = yield* kit.run(lead);
      const claude = {
        nativeTurnRef: { driver: "claudeAgent", nativeId: "native", strength: "strong" },
      } as unknown as Partial<OrchestrationV2ProviderTurn>;
      const report = (
        turnTokenUsage: Partial<TurnTokenUsage>,
        change: Partial<OrchestrationV2ProviderTurn> = {},
      ) =>
        kit.turn(lead, runId, {
          ...change,
          turnTokenUsage: { ...own(0, 0, 0), ...turnTokenUsage } as TurnTokenUsage,
        });

      yield* kit.turn(lead, runId, { status: "running", completedAt: null });
      yield* kit.turn(lead, runId, { status: "interrupted" });
      yield* report({ usageStatus: "unavailable" });
      yield* report({ hasSubagents: true }, claude);
      yield* report({ ...own(7_000, 0, 0), localCommand: true });
      expect(yield* kit.read(initiativeId)).toMatchObject({
        total: amount(0, 0, 0),
        threads: [],
        notCounted: { runningTurns: 1, silentTurns: 2, partialTurns: 1 },
      });

      // Two requests of 900 tokens stay in the first price tier, one of 1,800 doesn't.
      const requests = (inputTokens: number) => ({
        tokenUsage: { usedTokens: 0, inputTokens, updatedAt: "2026-03-01T00:00:00.000Z" },
      });
      yield* report(own(1_800, 0, 1), requests(900));
      yield* report(own(1_800, 0, 1), requests(1_800));
      expect((yield* kit.read(initiativeId)).total).toEqual(
        amount(3_600, 0, 2, 18_100 + 2 * 18_100),
      );

      // A Claude turn by model, main agent and helpers together. Of what the main agent didn't use,
      // only a part is surely its helpers': the rest may be compaction. An older turn says neither.
      const counts = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
        inputTokens,
        cachedInputTokens,
        cacheCreationTokens: 0,
        outputTokens,
      });
      yield* report(
        {
          ...own(10, 0, 1),
          models: ["gpt-test", "second"],
          hasSubagents: true,
          otherUsage: { inputTokens: 50, outputTokens: 2, subagentTokens: 32 },
          usageByModel: [
            { model: "gpt-test", ...counts(30, 0, 1) },
            { model: "second", ...counts(30, 30, 2) },
          ],
        },
        claude,
      );
      yield* report({ hasSubagents: true, otherUsage: { inputTokens: 80, outputTokens: 3 } });
      yield* report(own(5, 0, 5), { model: "unlisted" });
      const usage = yield* kit.read(initiativeId);
      const unknown = {
        ...amount(0, 0, 3, 0),
        unsplitInputTokens: 80,
        unpricedTokens: 83,
      };
      expect(usage.models).toEqual([
        { model: "gpt-test", total: amount(3_630, 0, 3, 54_300 + 400) },
        { model: null, total: unknown },
        { model: "second", total: amount(0, 30, 2, 5) },
        { model: "unlisted", total: { ...amount(5, 0, 5, 0), unpricedTokens: 10 } },
      ]);
      expect(sum(usage.models)).toEqual(usage.total);
      expect(usage.threads).toMatchObject([{ helperTokens: 32 }]);
      expect(usage.notCounted).toMatchObject({ unclearHelperTurns: 2 });
    }),
  ),
);

it.effect("says what ran each incomplete turn, in which conversation, and counts it once", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId, thread: lead } = yield* kit.createInitiative("release");
      const worker = yield* kit.worker("builder", initiativeId);
      const reviewer = yield* kit.createThread("reviewer", projectId, worker.id, {
        lineage: {
          rootThreadId: initiativeId,
          parentThreadId: worker.id,
          relationshipToParent: "subagent" as const,
          role: "review" as const,
        },
      });
      yield* kit.turn(lead, yield* kit.run(lead), { turnTokenUsage: own(100, 0, 1) });
      expect((yield* kit.read(initiativeId)).incomplete).toMatchObject({
        total: { turns: 0 },
        sources: [],
        threads: [],
      });

      // This account differs from the one the run selected.
      yield* kit.sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${`provider:${worker.id}`}, ${worker.id}, 'codex', 'idle', '',
          ${JSON.stringify({ providerInstanceId: "codex_work" })})
      `;
      const first = yield* kit.run(worker);
      yield* kit.turn(worker, first, { status: "interrupted", model: undefined });
      yield* kit.turn(worker, first, {
        turnTokenUsage: { ...own(10, 0, 1), usageStatus: "partial" },
        model: "unlisted",
      });
      yield* kit.turn(worker, first, { turnTokenUsage: { ...own(5, 0, 0), localCommand: true } });
      yield* kit.turn(worker, first, { status: "running", completedAt: null });
      const counts = (inputTokens: number) => ({
        inputTokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1,
      });
      yield* kit.turn(reviewer, yield* kit.run(reviewer), {
        turnTokenUsage: {
          ...own(20, 0, 2),
          usageByModel: [
            { model: "gpt-test", ...counts(5) },
            { model: "unlisted", ...counts(5) },
            { model: "nameless", ...counts(10) },
          ],
        },
      });
      yield* kit.turn(lead, yield* kit.run(lead, 2), {
        turnTokenUsage: {
          ...own(1, 0, 1),
          hasSubagents: true,
          otherUsage: { inputTokens: 80, outputTokens: 3 },
        },
      });

      const gaps = (turns: number, change = {}) => ({
        turns,
        silentTurns: 0,
        partialTurns: 0,
        unclearHelperTurns: 0,
        unpricedTurns: 0,
        unattributedTurns: 0,
        ...change,
      });
      const usage = yield* kit.read(initiativeId);
      const { instanceId, model } = worker.modelSelection;
      const { incomplete } = usage;
      expect(incomplete?.total).toEqual(
        gaps(4, {
          silentTurns: 1,
          partialTurns: 1,
          unclearHelperTurns: 1,
          unpricedTurns: 3,
          unattributedTurns: 2,
        }),
      );
      expect(usage.notCounted).toEqual({
        runningTurns: 1,
        silentTurns: 1,
        partialTurns: 1,
        unclearHelperTurns: 1,
      });
      const source = (providerInstanceId: string, name: string | null) => ({
        providerInstanceId,
        model: name,
      });
      const partial = { partialTurns: 1, unpricedTurns: 1, unattributedTurns: 1 };
      const silent = { silentTurns: 1, unattributedTurns: 1 };
      expect(incomplete?.sources).toHaveLength(6);
      expect(incomplete?.sources).toEqual(
        expect.arrayContaining([
          { ...source("codex_work", model), gaps: gaps(1, silent) },
          { ...source("codex_work", "unlisted"), gaps: gaps(1, partial) },
          { ...source(instanceId, "unlisted"), gaps: gaps(1, { unpricedTurns: 1 }) },
          { ...source(instanceId, "nameless"), gaps: gaps(1, { unpricedTurns: 1 }) },
          { ...source(instanceId, "gpt-test"), gaps: gaps(1, { unclearHelperTurns: 1 }) },
          { ...source(instanceId, null), gaps: gaps(1, { unpricedTurns: 1 }) },
        ]),
      );
      expect(incomplete?.threads).toMatchObject([
        {
          threadId: worker.id,
          gaps: gaps(3, {
            silentTurns: 1,
            partialTurns: 1,
            unpricedTurns: 2,
            unattributedTurns: 2,
          }),
          helpers: [
            {
              threadId: reviewer.id,
              title: "reviewer",
              gaps: gaps(1, { unpricedTurns: 1 }),
              sources: [source(instanceId, "unlisted"), source(instanceId, "nameless")],
            },
          ],
          otherHelpers: 0,
        },
        { threadId: initiativeId, gaps: gaps(1, { unpricedTurns: 1, unclearHelperTurns: 1 }) },
      ]);

      // Without a reported model every gap is the requested model's. With two, it is both of theirs.
      const other = yield* kit.worker("other", initiativeId);
      const run = yield* kit.run(other);
      yield* kit.turn(other, run, {
        turnTokenUsage: { ...own(10, 0, 1), usageStatus: "partial" },
        model: undefined,
      });
      yield* kit.turn(other, run, {
        turnTokenUsage: { ...own(10, 0, 1), models: ["second", "unlisted"] },
      });
      const more = (yield* kit.read(initiativeId)).incomplete;
      expect(more?.total.turns).toBe(6);
      const lacking = { unpricedTurns: 1, unattributedTurns: 1 };
      expect(more?.sources).toEqual(
        expect.arrayContaining([
          { ...source(instanceId, model), gaps: gaps(1, partial) },
          { ...source(instanceId, "second"), gaps: gaps(1, lacking) },
          {
            ...source(instanceId, "unlisted"),
            gaps: gaps(2, { ...lacking, unpricedTurns: 2 }),
          },
        ]),
      );
      expect((yield* kit.read(initiativeId, false, true, false)).incomplete).toBeUndefined();
      expect((yield* kit.read(initiativeId, true)).incomplete).toBeUndefined();
      expect((yield* kit.read(initiativeId, false, false)).incomplete).toBeUndefined();
    }),
  ),
);

it.effect("counts overlapping waits once and omits restart gaps and incomplete turns", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId, thread } = yield* kit.createInitiative("timing");
      const worker = yield* kit.worker("worker", initiativeId);
      const base = DateTime.toEpochMillis(yield* DateTime.now);
      const at = (seconds: number) => DateTime.makeUnsafe(base + seconds * 1000);
      const run = yield* kit.createRun(thread, "completed", {
        requestedAt: at(0),
        startedAt: at(2),
        completedAt: at(12),
      });
      yield* kit.turn(thread, run.id, { startedAt: at(2), completedAt: at(12) });
      for (const [index, kind] of [
        "live",
        "live",
        "message",
        "dynamic_tool_call",
        "auth_refresh",
      ].entries()) {
        yield* kit.record({
          type: "runtime-request.updated",
          threadId: thread.id,
          runId: run.id,
          payload: {
            id: RuntimeRequestId.make("question-" + index),
            nodeId: NodeId.make("node-turn-1"),
            providerTurnId: ProviderTurnId.make("turn-1"),
            nativeRequestRef: null,
            kind: index === 3 ? "dynamic_tool_call" : index === 4 ? "auth_refresh" : "user_input",
            status: "resolved",
            responseCapability:
              kind !== "message"
                ? { type: "live", providerSessionId: ProviderSessionId.make("session") }
                : { type: "message" },
            createdAt: at(5 + index),
            resolvedAt: at(7 + index),
          },
        });
      }
      yield* kit.turn(worker, null, { startedAt: at(6), completedAt: at(14) });
      yield* kit.turn(thread, null, {
        status: "cancelled",
        startedAt: at(14),
        completedAt: at(30),
      });
      yield* kit.turn(worker, null, { startedAt: at(30), completedAt: at(34) });
      yield* kit.turn(worker, null, { status: "running", startedAt: at(34), completedAt: null });
      const usage = yield* kit.read(initiativeId, true);
      expect(usage.total.time).toEqual({
        agentMs: 24000,
        activeMs: 19000,
        waitingMs: 5000,
        elapsedMs: 18000,
        unknownTurns: 2,
      });
      expect(usage.models).toEqual([{ model: "gpt-test", total: usage.total }]);
      expect(usage.kinds.find((row) => row.kind === "coordination")?.total.time).toMatchObject({
        activeMs: 7000,
        waitingMs: 5000,
        elapsedMs: 12000,
        unknownTurns: 1,
      });
      expect(usage.threads.find((row) => row.threadId === worker.id)?.total.time).toMatchObject({
        activeMs: 12000,
        waitingMs: 0,
        elapsedMs: 12000,
        unknownTurns: 1,
      });

      yield* kit.turn(thread, null, {
        runAttemptId: RunAttemptId.make("attempt-turn-1"),
        startedAt: at(12),
        completedAt: at(13),
      });
      expect((yield* kit.read(initiativeId, true)).total.time).toMatchObject({
        agentMs: 25000,
        waitingMs: 5000,
        activeMs: 20000,
      });
      yield* kit.sql`UPDATE orchestration_v2_projection_runtime_requests SET payload_json = '{' WHERE runtime_request_id = 'question-0'`;
      yield* kit.sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{' WHERE run_id = ${run.id}`;
      const damaged = yield* kit.read(initiativeId, true);
      expect(damaged.total.time).toMatchObject({
        agentMs: 23000,
        waitingMs: 0,
        activeMs: 13000,
        elapsedMs: 16000,
        unknownTurns: 3,
      });
      yield* kit.saveThread("thread.deleted", { ...worker, deletedAt: yield* DateTime.now });
      const deleted = yield* kit.read(initiativeId, true);
      expect(deleted.threads.find((row) => row.threadId === worker.id)?.total.time).toMatchObject({
        agentMs: 12000,
        activeMs: 0,
        waitingMs: 0,
        elapsedMs: 12000,
        unknownTurns: 3,
      });
    }),
  ),
);

it.effect("an older review assignment identifies only its own run, even outside the plan", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId } = yield* kit.createInitiative("release");
      const worker = yield* kit.worker("check", initiativeId);
      const run = yield* kit.run(worker);
      const message = JSON.stringify({
        creationSource: "mcp",
        senderThreadId: initiativeId,
        text: "Act as the review sub-agent for this task.\n\nCheck this.",
      });
      yield* kit.sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${`message:${worker.id}`}, ${worker.id}, ${run}, 'user', 0, '', '', ${message})
      `;
      yield* kit.turn(worker, run, { turnTokenUsage: own(200, 100, 2) });
      yield* kit.turn(worker, yield* kit.run(worker, 2), { turnTokenUsage: own(10, 0, 1) });
      const result = yield* kit.read(initiativeId);
      expect(result.kinds).toEqual([
        { kind: "review", total: amount(100, 100, 2) },
        { kind: "unattributed", total: amount(10, 0, 1) },
      ]);
      expect(sum(result.kinds)).toEqual(result.total);
      expect((yield* kit.read(initiativeId, true)).total).toEqual(
        (yield* kit.read(initiativeId, true, false)).total,
      );
    }),
  ),
);

it.effect("infers a missing kind from the conversation, and never replaces a recorded one", () =>
  withUsage((kit) =>
    Effect.gen(function* () {
      const { initiativeId } = yield* kit.createInitiative("release");
      const builder = yield* kit.worker("Landing page", initiativeId);
      const reviewer = yield* kit.worker("Review of the landing page", initiativeId);
      let ordinal = 0;
      const say = Effect.fn("say")(function* (
        text: string,
        /** Null when no snapshot of the folder was saved. */
        {
          files = [],
          ...message
        }: { readonly files?: readonly string[] | null } & Record<string, unknown> = {},
      ) {
        const run = yield* kit.run(builder, (ordinal += 1));
        yield* kit.sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (
            ${`say:${ordinal}`}, ${builder.id}, ${run}, 'user', 0, '', '',
            ${JSON.stringify({ text, ...message })}
          )
        `;
        yield* kit.sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.userMessageId', ${`say:${ordinal}`})
          WHERE run_id = ${run}
        `;
        if (files !== null) {
          yield* kit.sql`
            INSERT INTO orchestration_v2_projection_checkpoints (
              checkpoint_id, thread_id, scope_id, run_id, node_id, ordinal_within_scope, status,
              captured_at, payload_json
            ) VALUES (
              ${`saved:${ordinal}`}, ${builder.id}, 'inferred', ${run}, '', ${ordinal}, 'ready', '',
              ${JSON.stringify({ files })}
            )
          `;
        }
        // Each turn costs another power of two, so a sum names its turns.
        yield* kit.turn(builder, run, { turnTokenUsage: own(2 ** (ordinal - 1), 0, 0) });
        return run;
      });
      const ended = { notification: { source: { kind: "background_command" } } };
      const helper = { delegatedCompletion: { taskIds: [`task:${reviewer.title}`] } };

      yield* say("Add a landing page for spring.", { files: ["a.ts"] }); // 1: implementation
      yield* say('Background command "vp test" completed', ended); // 2: goes on with it
      yield* say("**Needs changes.** The form loses its text.", helper); // 4: fixing
      yield* say('Background command "vp test" completed', ended); // 8: goes on with that
      yield* say("The branch is called spring.", { files: ["a.ts"] }); // 16: nothing says what for
      yield* say('Background command "vp test" completed', ended); // 32: nor what this went on with
      yield* say("Thanks.", { files: null }); // 64: nor whether it changed anything
      const asked = yield* say("The slot is free, go ahead."); // 128: started a reviewer
      yield* kit.sql`
        UPDATE orchestration_v2_projection_subagents
        SET run_id = ${asked}, thread_id = ${builder.id}
        WHERE child_thread_id = ${reviewer.id}
      `;
      const marked = yield* say("Fix the two bugs below.", { files: ["a.ts"] }); // 256: recorded as testing
      const mixed = yield* say("Fix the last bug.", { files: ["a.ts"] }); // 512: recorded as two kinds
      for (const [run, kind] of [
        [marked, "testing"],
        [mixed, "fixing"],
        [mixed, "review"],
      ]) {
        yield* kit.sql`
          INSERT INTO initiative_work_marks (run_id, kind, coordinator_thread_id, created_at)
          VALUES (${run}, ${kind}, ${initiativeId}, '')
        `;
      }

      const result = yield* kit.read(initiativeId, false, true, true, true);
      expect(
        result.kinds.map(({ kind, total, inferred }) => [
          kind,
          total.newInputTokens,
          inferred?.newInputTokens,
        ]),
      ).toEqual([
        ["mixed", 512, undefined],
        ["testing", 256, undefined],
        ["review", 128, 128],
        ["unattributed", 112, undefined],
        ["fixing", 12, 12],
        ["implementation", 3, 3],
      ]);
      expect(result.incomplete?.total.unattributedTurns).toBe(3);

      const { kinds, incomplete: _, ...rest } = result;
      const plain = yield* kit.read(initiativeId);
      expect(plain).toMatchObject(rest);
      expect(sum(kinds)).toEqual(plain.total);
      expect(plain.kinds).toEqual([
        { kind: "mixed", total: amount(512, 0, 0) },
        { kind: "testing", total: amount(256, 0, 0) },
        { kind: "unattributed", total: amount(255, 0, 0) },
      ]);
      // A client that can't tell them apart gets no inferred kind.
      expect((yield* kit.read(initiativeId, false, false, true, true)).kinds).not.toContainEqual(
        expect.objectContaining({ kind: "implementation" }),
      );
      expect(
        (yield* kit.read(initiativeId, true, true, false, true)).kinds.find(
          ({ kind }) => kind === "fixing",
        )?.inferred?.time,
      ).toBeDefined();
    }),
  ),
);

it("infers no kind that the turn itself doesn't support", () => {
  const thread = (title: string) => [ThreadId.make(title), { title, role: null }] as const;
  const threads = new Map(
    ["Landing page", "Code review screen", "Review of the landing page"].map(thread),
  );
  const turn = (
    title: string,
    ordinal: number,
    text: string,
    rest: Partial<RunEvidence> = {},
  ): RunEvidence => ({
    runId: RunId.make(`${title}:${ordinal}`),
    threadId: ThreadId.make(title),
    ordinal,
    text,
    hasMessage: true,
    source: "message",
    helperIds: [],
    startedIds: [],
    changedFiles: true,
    ...rest,
  });
  const afterPlanning = (next: RunEvidence) =>
    inferWorkKinds(
      [turn("Landing page", 1, "Plan it."), next],
      threads,
      new Map([[RunId.make("Landing page:1"), "planning"]]),
    ).get(next.runId);

  expect(afterPlanning(turn("Landing page", 2, "The branch is called spring."))).toBeUndefined();
  expect(
    afterPlanning(turn("Landing page", 2, "Background command", { source: "continuation" })),
  ).toBeUndefined();
  const verdict = {
    source: "helper-result",
    helperIds: [ThreadId.make("Review of the landing page")],
  } as const;
  expect(
    afterPlanning(turn("Landing page", 2, "Needs changes. Fix the form.", verdict)),
  ).toBeUndefined();
  expect(
    afterPlanning(
      turn("Landing page", 2, "Needs changes. Step 2 is missing.", {
        ...verdict,
        changedFiles: false,
      }),
    ),
  ).toBe("planning");

  // Its title and its order disagree.
  const screen = turn("Code review screen", 1, "Implement the code review screen.");
  expect(inferWorkKinds([screen], threads, new Map()).get(screen.runId)).toBeUndefined();

  const ended = turn("Landing page", 3, "Background command", { source: "continuation" });
  const afterCleanup = inferWorkKinds(
    [turn("Landing page", 1, "Add it."), turn("Landing page", 2, "Please delete it."), ended],
    threads,
    new Map([[RunId.make("Landing page:2"), "other"]]),
  );
  expect(afterCleanup.get(RunId.make("Landing page:1"))).toBe("implementation");
  expect(afterCleanup.get(ended.runId)).toBeUndefined();
});
