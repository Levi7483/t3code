import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tool from "effect/ai/Tool";

import {
  type InitiativeLinearKit,
  taskId,
  withServer,
} from "../../../../testkit/InitiativeLinearHarness.ts";
import * as McpToolServer from "../../../../testkit/McpToolServer.ts";
import * as InitiativeQueueHandlers from "./handlers.ts";
import { InitiativeQueueToolkit } from "./tools.ts";

const READ = "initiative_queue_read";
const CONTROL = "initiative_queue_control";
const AT = "1970-01-01T00:00:00.000Z";

/** Runs `body` with the tools on a real `/mcp`. Each agent is a new session of that thread's. */
const withTools = <A, E, R>(
  body: (
    kit: InitiativeLinearKit,
    agentOf: Effect.Success<
      ReturnType<typeof McpToolServer.serveTools<typeof InitiativeQueueToolkit.tools, never, never>>
    >,
  ) => Effect.Effect<A, E, R>,
) =>
  withServer(
    (kit) =>
      McpToolServer.serveTools(InitiativeQueueToolkit, InitiativeQueueHandlers.layer).pipe(
        Effect.flatMap((agentOf) => body(kit, agentOf)),
        Effect.provide(NodeHttpServer.layerTest),
      ),
    { planApproval: true },
  );

// A plain number also allows text like "NaN", and a model then sends the limit as text.
it("the limit is offered to the model as a whole number only", () => {
  expect(Tool.getJsonSchema(InitiativeQueueToolkit.tools[CONTROL])).toMatchObject({
    properties: { limit: { type: "integer", description: expect.any(String) } },
  });
});

it.effect("the coordinator reads what holds its queue, and who can clear it", () =>
  withTools((kit, agentOf) =>
    Effect.gen(function* () {
      const projectId = yield* kit.createProject("website", "github.com/acme/website");
      const website = yield* kit.createInitiative("website", projectId);
      yield* kit.createRun(website.thread, "running");
      const agent = yield* agentOf(website.initiativeId);
      expect(yield* agent.tools).toEqual([CONTROL, READ]);
      expect(yield* agent.call(READ, {})).toEqual({
        limit: { user: 3, coordinator: null, inEffect: 3 },
        running: null,
        holders: [],
        stoppedAt: null,
        queued: [],
        queuedTotal: 0,
        actions: [],
        note: expect.stringContaining("couldn't read how many workers run"),
      });

      yield* website.propose(["Parser", "Docs"].map((id) => ({ id: taskId(id), title: id })));
      const { tasks } = yield* website.planned;
      yield* website.approve([{ id: tasks[0]!.id, fingerprint: tasks[0]!.plan!.fingerprint! }]);
      yield* website.setWorkerLimit(2);
      const control = (input: object) => agent.call(CONTROL, { reason: "Disk is low", ...input });
      expect(yield* control({ action: "set-limit", limit: 1, requestId: "1" })).toEqual({
        applied: true,
        message: "At most 1 run at once. The user's limit stays 2.",
        running: 0,
      });
      const hold = { action: "hold", requestId: "2" };
      const held = {
        applied: true,
        message: "No new worker starts until you resume.",
        running: 0,
      };
      expect(yield* control(hold)).toEqual(held);
      expect(yield* control(hold)).toEqual({ ...held, replayed: true });
      expect(yield* control({ ...hold, until: "2027-01-01T18:00:00Z" })).toEqual({
        code: "invalid_request",
        message:
          "You used this requestId for another request. Nothing was changed. Pass a new requestId.",
      });
      const refusal = "The queue isn't stopped, so there is nothing to continue.";
      expect(yield* control({ action: "continue", stoppedAt: AT, requestId: "3" })).toEqual({
        applied: false,
        message: refusal,
        running: 0,
      });

      const reason = "Stop was pressed on the coordinator.";
      yield* kit.sql`UPDATE initiative_queues SET stopped_at = ${AT}, stopped_reason = ${reason}`;
      const action = { actor: "coordinator", reason: "Disk is low", limit: null, until: null };
      expect(yield* agent.call(READ, {})).toMatchObject({
        limit: { user: 2, coordinator: 1, inEffect: 1 },
        holders: [
          { kind: "stopped", by: "user", clearedBy: ["user"], reason, since: AT },
          {
            kind: "coordinator-hold",
            by: "coordinator",
            clearedBy: ["user"],
            reason: "You hold the queue: Disk is low",
            since: AT,
          },
        ],
        stoppedAt: AT,
        queued: [
          {
            id: "Parser",
            title: "Parser",
            hold: { state: "blocked", cause: "queue-stopped", remedy: "continue", by: "user" },
          },
        ],
        queuedTotal: 1,
        actions: [
          { ...action, action: "continue", refusal },
          { ...action, action: "hold", refusal: null },
          { ...action, action: "set-limit", limit: 1, refusal: null },
        ],
      });
    }),
  ),
);

it.effect("nobody else can read or change the queue, and what they try leaves nothing behind", () =>
  withTools((kit, agentOf) =>
    Effect.gen(function* () {
      const projectId = yield* kit.createProject("website", "github.com/acme/website");
      const website = yield* kit.createInitiative("website", projectId);
      const release = yield* kit.createInitiative("release", projectId);
      const worker = yield* kit.createThread("worker", projectId, website.initiativeId);
      const ordinary = yield* kit.createThread("ordinary", projectId);
      yield* Effect.forEach([website.thread, release.thread, worker, ordinary], (thread) =>
        kit.createRun(thread, "running"),
      );
      const hold = { action: "hold", reason: "Disk is low", requestId: "1" };
      const linked = {
        thread: undefined,
        client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
      } as const;
      const attempt = (
        caller: Parameters<typeof McpToolServer.handleAs>[2],
        tool: typeof READ | typeof CONTROL,
      ) =>
        McpToolServer.handleAs(
          InitiativeQueueToolkit,
          InitiativeQueueHandlers.layer,
          caller,
          tool,
          tool === READ ? {} : hold,
        );
      for (const { id } of [worker, ordinary]) {
        const agent = yield* agentOf(id);
        expect(yield* agent.tools).toEqual([]);
        // Hiding a tool is not what protects the queue: the handler refuses these callers too.
        for (const tool of [READ, CONTROL] as const) {
          expect(yield* agent.call(tool, hold)).toBe(`Tool '${tool}' not found`);
          expect(yield* attempt(McpToolServer.threadCaller(id), tool)).toMatchObject({
            code: id === worker.id ? "capability_denied" : "invalid_request",
          });
        }
      }
      expect(yield* attempt(linked, CONTROL)).toMatchObject({ code: "capability_denied" });
      expect(yield* kit.sql`SELECT seq FROM initiative_queue_actions`).toEqual([]);

      // Another coordinator reaches its own queue only, also when it names this one.
      const other = yield* agentOf(release.initiativeId);
      yield* other.call(CONTROL, { ...hold, initiativeId: website.initiativeId });
      expect(yield* website.queueHistory).toEqual([]);
      expect((yield* website.planned).queue?.coordinator).toBeUndefined();
    }),
  ),
);
