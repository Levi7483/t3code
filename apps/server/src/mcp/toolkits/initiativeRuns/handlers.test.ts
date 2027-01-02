import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  about,
  complete,
  type InitiativeRunKit,
  judged,
  projectId,
  withRuns,
} from "../../../../testkit/InitiativeRunHarness.ts";
import * as McpToolServer from "../../../../testkit/McpToolServer.ts";
import * as InitiativeRunHandlers from "./handlers.ts";
import { InitiativeRunToolkit } from "./tools.ts";

const TOOL = "initiative_run_record";
/** As the tool takes it. Its context is saved in the evidence. */
const input = { ...complete, ...about };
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
      expect(yield* lead.call(TOOL, input)).toEqual(NO_RUN);
      expect(yield* lead.call(TOOL, { none: true })).toEqual(NO_RUN);

      for (const { id: threadId } of [cleanup.thread, worker, helper]) {
        const agent = yield* agentOf(threadId);
        const saved = yield* agent.call(TOOL, input);
        const [decision] = (yield* kit.runs.decisions(cleanup.runId)).slice(-1);
        expect(decision).toMatchObject({ ...complete, threadId, source: "agent" });
        expect(saved).toEqual({ id: decision?.decisionId, note: "Saved." });
      }

      const stranger = yield* agentOf(ordinary.id);
      expect(yield* stranger.tools).toEqual([]);
      expect(yield* stranger.call(TOOL, input)).toBe(`Tool '${TOOL}' not found`);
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
          input,
        );
      expect(yield* attempt(McpToolServer.threadCaller(ordinary.id))).toMatchObject(NO_RUN);
      expect(yield* attempt(linked)).toMatchObject({ code: "capability_denied" });
      expect(yield* kit.runs.decisions(cleanup.runId)).toHaveLength(3);

      const { runs } = kit;
      const values = { ended: { reason: "user" as const } };
      yield* runs.move({ runId: cleanup.runId, from: ["first-questions"], to: "ended", values });
      yield* runs.move({ runId: cleanup.runId, from: ["ended"], to: "finished" });
      const last = yield* agentOf(cleanup.initiativeId);
      expect(yield* last.call(TOOL, { none: true })).toEqual(NO_RUN);
    }),
  ),
);

it.effect("an agent hears what was saved, what the user answered, and what to try again", () =>
  withTool((kit, agentOf) =>
    Effect.gen(function* () {
      const { sql } = kit;
      const { initiativeId, runId, thread, create } = yield* kit.openRun("cleanup");
      yield* create("dates");
      yield* kit.startTurn(thread);
      const session = Effect.fn("session")(function* (threadId: ThreadId) {
        const agent = yield* agentOf(threadId);
        return (item: object) =>
          Effect.map(agent.call(TOOL, item), (result) => result as { readonly id: string });
      });
      const save = yield* session(initiativeId);
      const decisions = kit.runs.decisions(runId);

      const first = yield* save(input);
      expect(first).toEqual({ id: expect.any(String), note: "Saved." });
      // The question makes a retry safe, also in a later session. A key can't make it another one.
      expect(yield* (yield* session(initiativeId))(input)).toEqual(first);
      yield* Effect.exit(save({ ...input, clientRequestId: "1" }));
      expect(yield* decisions).toMatchObject([{ decisionId: first.id }]);
      const forDates = yield* save({ ...input, tasks: ["dates"] });
      expect(forDates).toEqual({ id: expect.any(String), note: "Saved." });
      expect(forDates.id).not.toBe(first.id);
      expect(yield* save({ ...input, choice: "Luxon" })).toMatchObject(
        invalid("You saved this question for different tasks. Pass the id or the tasks."),
      );
      expect(yield* save({ id: first.id, choice: "Luxon" })).toEqual({
        id: first.id,
        note: 'Saved. This replaced your earlier choice "Temporal". If they are two decisions, save the earlier one again with a more specific question.',
      });
      const saved = [
        { decisionId: first.id, question: complete.question, choice: "Luxon" },
        { decisionId: forDates.id, question: complete.question, choice: "Temporal" },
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

      const other = { ...input, question: "Which test runner?" };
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

it.effect("an agent saves what can't be undone, and steps that await the user's permission", () =>
  withTool((kit, agentOf) =>
    Effect.gen(function* () {
      const { initiativeId, runId, thread } = yield* kit.openRun("cleanup");
      yield* kit.startTurn(thread);
      const agent = yield* agentOf(initiativeId);
      const save = (item: object) =>
        Effect.map(agent.call(TOOL, item), (result) => result as { readonly id: string });
      const oneWay = { ...input, question: "Sync it?", undoable: false };
      expect(yield* save(oneWay)).toEqual(invalid(expect.stringContaining("consequence")));
      expect(yield* save({ ...oneWay, consequence: "Others get it." })).toMatchObject({
        note: "Saved.",
      });
      const step = {
        kind: "permission",
        context: "The new skill is ready.",
        question: "Install the skill",
        choice: "link.sh",
        reason: "Outside my worktree",
        group: "Skill",
      };
      expect(yield* save(step)).toEqual(invalid(expect.stringContaining("undoable false")));
      const { id } = yield* save({ ...step, undoable: true });
      expect(yield* kit.runs.decisions(runId)).toMatchObject([
        { kind: "decision", reason: "Can't be undone later: Others get it.\n\nBuilt in" },
        { decisionId: id, kind: "left-for-you", header: "Skill", choice: "link.sh" },
      ]);
      // The user can still take it back, so this must not sound like a go-ahead.
      yield* kit.setDecision(id, { answer: "keep" });
      expect(yield* save({ id, choice: "other.sh" })).toEqual({
        id,
        note: "The user has allowed this as it is saved, so it can't change any more. Don't do it until T3 Code tells the coordinator to.",
      });
    }),
  ),
);

it.effect("an agent hears everything that keeps the user from deciding by the card alone", () =>
  withTool((kit, agentOf) =>
    Effect.gen(function* () {
      const { initiativeId, runId, thread } = yield* kit.openRun("cleanup");
      yield* kit.startTurn(thread);
      const agent = yield* agentOf(initiativeId);
      const options = [
        judged("Temporal", { change: "none" }),
        judged("Luxon", { recommended: true }),
      ];
      expect(yield* agent.call(TOOL, { ...complete, options: [judged("Luxon")] })).toEqual(
        invalid(
          'Missing: context. Pass 2-4 options. If there is no real alternative, leave options out and say why in context. Set recommended to true for exactly one option. choice has to be the label of one of the options, word for word: "Luxon". Put the rest in reason.',
        ),
      );
      const { risks: _, ...unjudged } = options[1]!;
      const incomplete = { ...input, options: [options[0], unjudged] };
      expect(JSON.stringify(yield* agent.call(TOOL, incomplete))).toContain("risks");
      expect(yield* kit.runs.decisions(runId)).toEqual([]);
      const said = { evidence: "Ran it", gaps: "Old browsers", options };
      expect(yield* agent.call(TOOL, { ...input, ...said })).toMatchObject({ note: "Saved." });
      expect(yield* kit.runs.decisions(runId)).toMatchObject([
        {
          options,
          evidence: `What this is about: ${about.context}\n\nNot known or not checked: Old browsers\n\nRan it`,
        },
      ]);
    }),
  ),
);
