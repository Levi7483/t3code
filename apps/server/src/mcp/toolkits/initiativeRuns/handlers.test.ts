import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  complete,
  type InitiativeRunKit,
  projectId,
  withRuns,
} from "../../../../testkit/InitiativeRunHarness.ts";
import * as McpToolServer from "../../../../testkit/McpToolServer.ts";
import * as InitiativeRunHandlers from "./handlers.ts";
import { InitiativeRunToolkit } from "./tools.ts";

const TOOL = "initiative_run_record";
const invalid = (message: unknown) => ({ code: "invalid_request", message });
const NO_RUN = invalid("No autonomous run is open here. Ask the user as usual.");

/** Runs `body` with the tool on a real `/mcp`. */
const withTool = <A, E, R>(
  body: (
    kit: InitiativeRunKit,
    /** Each call is a new session of that thread's agent. */
    agentOf: Effect.Success<
      ReturnType<typeof McpToolServer.serveTools<typeof InitiativeRunToolkit.tools, never, never>>
    >,
  ) => Effect.Effect<A, E, R>,
) =>
  withRuns((kit) =>
    McpToolServer.serveTools(InitiativeRunToolkit, InitiativeRunHandlers.layer).pipe(
      Effect.flatMap((agentOf) => body(kit, agentOf)),
      Effect.provide(NodeHttpServer.layerTest),
    ),
  );

it.effect("only agents of an initiative with an open run can save a decision", () =>
  withTool((kit, agentOf) =>
    Effect.gen(function* () {
      const release = yield* kit.createInitiative("release");
      const cleanup = yield* kit.openRun("cleanup");
      const worker = yield* kit.worker("worker", cleanup.initiativeId);
      const helper = yield* kit.worker("helper", worker.id);
      const ordinary = yield* kit.createThread("ordinary", projectId);
      const threads = [release.thread, cleanup.thread, worker, helper, ordinary];
      yield* Effect.forEach(threads, kit.startTurn);

      const lead = yield* agentOf(release.initiativeId);
      expect(yield* lead.tools).toEqual([TOOL]);
      expect(yield* lead.call(TOOL, complete)).toEqual(NO_RUN);
      expect(yield* lead.call(TOOL, { none: true })).toEqual(NO_RUN);

      for (const { id: threadId } of [cleanup.thread, worker, helper]) {
        const agent = yield* agentOf(threadId);
        const saved = yield* agent.call(TOOL, complete);
        const [decision] = (yield* kit.runs.decisions(cleanup.runId)).slice(-1);
        expect(decision).toMatchObject({ ...complete, threadId, source: "agent" });
        expect(saved).toEqual({ id: decision?.decisionId, note: "Saved." });
      }

      const stranger = yield* agentOf(ordinary.id);
      expect(yield* stranger.tools).toEqual([]);
      expect(yield* stranger.call(TOOL, complete)).toBe(`Tool '${TOOL}' not found`);
      // Hiding a tool is not what protects the run: the handler refuses these callers too.
      const linked = {
        thread: undefined,
        client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
      } as const;
      const attempt = (caller: Parameters<typeof McpToolServer.handleAs>[2]) =>
        McpToolServer.handleAs(
          InitiativeRunToolkit,
          InitiativeRunHandlers.layer,
          caller,
          TOOL,
          complete,
        );
      expect(yield* attempt(McpToolServer.threadCaller(ordinary.id))).toMatchObject(NO_RUN);
      expect(yield* attempt(linked)).toMatchObject({ code: "capability_denied" });
      expect(yield* kit.runs.decisions(cleanup.runId)).toHaveLength(3);
    }),
  ),
);

it.effect("an agent hears what was saved, what the user answered, and what to try again", () =>
  withTool((kit, agentOf) =>
    Effect.gen(function* () {
      const { sql } = kit;
      const { initiativeId, runId, thread } = yield* kit.openRun("cleanup");
      yield* kit.startTurn(thread);
      const session = Effect.fn("session")(function* (threadId: ThreadId) {
        const agent = yield* agentOf(threadId);
        return (input: object) =>
          Effect.map(agent.call(TOOL, input), (result) => result as { readonly id: string });
      });
      const save = yield* session(initiativeId);
      const decisions = kit.runs.decisions(runId);

      const retry = { ...complete, clientRequestId: "1" };
      const first = yield* save(retry);
      expect(first).toEqual({ id: expect.any(String), note: "Saved." });
      expect(yield* save({ ...retry, question: "Which date library?" })).toEqual(first);
      // A later session may use the key again for something else.
      const later = yield* (yield* session(initiativeId))({ ...retry, question: "Which format?" });
      expect(later.id).not.toBe(first.id);
      expect(yield* save({ id: first.id, choice: "Luxon" })).toEqual(first);
      const saved = [
        { decisionId: first.id, question: "Which date library?", choice: "Luxon" },
        { decisionId: later.id, question: "Which format?", choice: "Temporal" },
      ];
      expect(yield* decisions).toMatchObject(saved);

      expect(yield* save({ none: true })).toEqual({ id: null, note: "Nothing was saved." });
      expect(yield* save({ none: true, question: "Which?" })).toMatchObject(
        invalid(expect.any(String)),
      );
      expect(yield* save({ question: "Which?", choice: "A" })).toMatchObject(
        invalid(expect.stringContaining("undoable")),
      );
      for (const [values, told] of [
        [{ answer: "keep", answer_text: null }, "keep your choice."],
        [{ answer: "change", answer_text: "Use Day.js" }, "Use Day.js"],
      ] as const) {
        yield* kit.setDecision(first.id, values);
        expect(yield* save({ id: first.id, choice: "Moment" })).toEqual({
          id: first.id,
          note: `The user has already answered this: ${told}`,
        });
      }
      expect(yield* decisions).toMatchObject(saved);

      const other = { ...complete, question: "Which test runner?" };
      yield* sql`ALTER TABLE initiative_run_decisions RENAME TO moved_away`;
      expect(yield* save(other)).toEqual({
        code: "orchestration_error",
        message: "Not saved. Try again.",
      });
      yield* sql`ALTER TABLE moved_away RENAME TO initiative_run_decisions`;
      expect(yield* save(other)).toMatchObject({ note: "Saved." });
      expect(yield* decisions).toHaveLength(3);
    }),
  ),
);
