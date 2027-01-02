import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PLAIN_TEXT_QUESTION_REQUEST_PREFIX } from "@t3tools/shared/plainTextQuestion";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as InitiativeRunHarness from "../../testkit/InitiativeRunHarness.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as CoordinatorQuestionReactor from "./CoordinatorQuestionReactor.ts";
import { decisionId } from "./runInterview.ts";
import * as RunQuestionReactor from "./RunQuestionReactor.ts";

const codex = ProviderDriverKind.make("codex");
const QUESTION: OrchestrationV2UserInputQuestion = {
  id: "format",
  header: "Files",
  question: "Which format?",
  options: [
    { label: "JSON", description: "Text", value: "json" },
    { label: "SQLite (Recommended)", description: "A database", value: "sqlite" },
    { label: "CSV", description: "A table", value: "csv" },
  ],
};
const OPTIONS_ONLY = { ...QUESTION, id: "pick", allowCustomAnswer: false };

interface Asking {
  readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly kind?: OrchestrationV2RuntimeRequest["kind"];
  readonly capability?: "live" | "message" | "not_resumable";
  readonly sessionGone?: true;
  readonly plainText?: true;
  /** Its agent addressed the question to the coordinator. */
  readonly forCoordinator?: true;
  /** Runs between the request and its questions. */
  readonly beforeItem?: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
}

const makeWorld = Effect.fn("makeWorld")(function* (kit: InitiativeRunHarness.InitiativeRunKit) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const reactor = yield* RunQuestionReactor.RunQuestionReactor;
  yield* kit.createProject("web", null);
  const team = yield* kit.openRun("team");
  const start = kit.runs.move({
    runId: team.runId,
    from: ["first-questions", "ended"],
    to: "running",
  });
  yield* start;
  const worker = yield* kit.worker("worker", team.initiativeId);

  /** A turn of `thread` in which its agent asks, as the provider reports it. */
  const ask = Effect.fn("ask")(function* (thread: OrchestrationV2AppThread, input: Asking = {}) {
    const now = yield* DateTime.now;
    const latest = (yield* orchestrator.getThreadProjection(thread.id)).runs.at(-1);
    // An answer has started the turn that asks next.
    const started = latest !== undefined && latest.completedAt === null ? latest : undefined;
    const ordinal = started?.ordinal ?? (latest?.ordinal ?? 0) + 1;
    const runId = started?.id ?? RunId.make(`run:${thread.id}:${ordinal}`);
    const requestId = RuntimeRequestId.make(
      `${input.plainText ? PLAIN_TEXT_QUESTION_REQUEST_PREFIX : "request:"}${runId}`,
    );
    const nodeId = NodeId.make(`node:${requestId}`);
    const sessionId = ProviderSessionId.make(`session:${thread.id}`);
    yield* kit.createRun(thread, "completed", {
      ...started,
      id: runId,
      ordinal,
      status: "completed",
      completedAt: now,
      delegatedTaskId: NodeId.make(`task:${thread.id}`),
    });
    if (input.capability === "live" && !input.sessionGone) {
      yield* kit.record({
        type: "provider-session.attached",
        threadId: thread.id,
        payload: {
          id: sessionId,
          driver: codex,
          providerInstanceId: thread.providerInstanceId,
          status: "running",
          cwd: "/w/web",
          model: null,
          capabilities: CodexProviderCapabilities,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const scope = { threadId: thread.id, runId, nodeId };
    yield* kit.record({
      type: "node.updated",
      ...scope,
      payload: {
        id: nodeId,
        threadId: thread.id,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    const capability = input.capability ?? "message";
    const payload: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: input.kind ?? "user_input",
      status: "pending",
      responseCapability:
        capability === "live"
          ? { type: "live", providerSessionId: sessionId }
          : capability === "message"
            ? { type: "message" }
            : { type: "not_resumable", reason: "Its session ended." },
      createdAt: now,
      resolvedAt: null,
      ...(input.forCoordinator ? { askedOf: "coordinator" } : {}),
    };
    const event = {
      ...scope,
      id: EventId.make(`event:${requestId}`),
      occurredAt: now,
      type: "runtime-request.updated" as const,
      payload,
    };
    yield* kit.record({ type: "runtime-request.updated", ...scope, payload });
    if (input.beforeItem !== undefined) yield* input.beforeItem(event);
    yield* kit.record({
      type: "turn-item.updated",
      ...scope,
      payload: {
        ...scope,
        id: TurnItemId.make(`item:${requestId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: ordinal * 100,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [...(input.questions ?? [QUESTION])],
      },
    });
    return { requestId, threadId: thread.id, event };
  });
  type Asked = Effect.Success<ReturnType<typeof ask>>;
  const requestOf = ({ threadId, requestId }: Asked) =>
    Effect.map(orchestrator.getThreadProjection(threadId), ({ runtimeRequests }) =>
      runtimeRequests.find(({ id }) => id === requestId)!,
    );
  const rows = Effect.map(kit.runs.decisions(team.runId), (decisions) =>
    decisions.map(({ question, choice, questionState }) => ({ question, choice, questionState })),
  );
  let replies = 0;
  return {
    ...team,
    worker,
    orchestrator,
    reactor,
    start,
    end: kit.runs.move({
      runId: team.runId,
      from: ["running"],
      to: "ended",
      values: { ended: { reason: "user" } },
    }),
    ask,
    requestOf,
    rows,
    states: Effect.map(rows, (all) => all.map(({ questionState }) => questionState)),
    /** Asks, and lets T3 Code look at it. Returns whether the question is still open. */
    isLeftOpen: Effect.fn("isLeftOpen")(function* (
      input: Asking = {},
      thread: OrchestrationV2AppThread = worker,
    ) {
      const asked = yield* ask(thread, input);
      yield* reactor.sweep;
      return (yield* requestOf(asked)).status === "pending";
    }),
    respond: ({ threadId, requestId }: Asked, answeredBy?: ThreadId) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`respond:${(replies += 1)}`),
        threadId,
        requestId,
        answers: { format: "csv" },
        ...(answeredBy === undefined
          ? { createdBy: "user", creationSource: "web" }
          : {
              createdBy: "agent",
              creationSource: "mcp",
              answeredBy: { threadId: answeredBy, title: "Another" },
            }),
      }),
    say: Effect.fn("say")(function* (threadId: ThreadId, text: string) {
      const id = MessageId.make(`said:${text}`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: id,
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }),
  };
});

const withRun = <A, E, R>(
  body: (
    world: Effect.Success<ReturnType<typeof makeWorld>>,
    kit: InitiativeRunHarness.InitiativeRunKit,
  ) => Effect.Effect<A, E, R>,
) =>
  InitiativeRunHarness.withRuns(
    (kit) =>
      makeWorld(kit).pipe(
        Effect.flatMap((world) => body(world, kit)),
        Effect.provide(
          Layer.mergeAll(
            RunQuestionReactor.layer,
            DelegatedTaskQuestionReactor.layer,
            CoordinatorQuestionReactor.layer,
          ),
        ),
      ),
    {
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: codex,
          model: "gpt-test",
          cwd: "/w/web",
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ]),
    },
  );

it.effect(
  "a question is answered for the user, and the coordinator hears of it only outside a run",
  () =>
    withRun(({ worker, initiativeId, runId, ask, requestOf, rows, reactor, orchestrator, end }) =>
      Effect.gen(function* () {
        const wakes = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        const heard = Effect.map(
          orchestrator.getThreadProjection(initiativeId),
          ({ messages }) => messages.length,
        );
        const asked = yield* ask(worker);
        yield* wakes.handle(asked.event);
        expect(yield* heard).toBe(0);
        yield* reactor.handle(asked.event);

        expect(yield* rows).toEqual([
          { question: "Which format?", choice: null, questionState: "answered" },
        ]);
        expect((yield* requestOf(asked)).status).toBe("resolved");
        const { messages } = yield* orchestrator.getThreadProjection(worker.id);
        const answer = messages.find(({ id }) => id === `async-answer:${asked.requestId}`)!;
        expect(answer).toMatchObject({ createdBy: "agent", creationSource: "server" });
        const id = decisionId(runId, { requestId: asked.requestId, questionId: "format" });
        expect(answer.text).toContain(`id "${id}"`);

        yield* end;
        yield* wakes.handle((yield* ask(worker)).event);
        expect(yield* heard).toBe(1);
      }),
    ),
);

it.effect("a supervised run never answers, and what it left open is answered once it isn't", () =>
  withRun(({ worker, runId, ask, requestOf, reactor, rows, respond }, kit) =>
    Effect.gen(function* () {
      const supervise = (supervised: boolean) =>
        kit.runs.move({ runId, from: ["running"], to: "running", values: { supervised } });
      yield* supervise(true);
      const statusOf = (asked: Effect.Success<ReturnType<typeof ask>>) =>
        Effect.map(requestOf(asked), ({ status }) => status);
      for (const questions of [[QUESTION], [{ ...QUESTION, allowCustomAnswer: false }]]) {
        const asked = yield* ask(worker, { questions });
        yield* reactor.handle(asked.event);
        yield* TestClock.adjust("2 days");
        yield* reactor.sweep;
        expect(yield* statusOf(asked)).toBe("pending");
        yield* respond(asked);
        yield* reactor.sweep;
        expect(yield* statusOf(asked)).toBe("resolved");
      }
      expect(yield* rows).toEqual([]);

      const open = yield* ask(worker);
      yield* reactor.sweep;
      expect(yield* statusOf(open)).toBe("pending");
      yield* supervise(false);
      yield* reactor.sweep;
      expect(yield* statusOf(open)).toBe("resolved");
    }),
  ),
);

it.effect("in a supervised run no agent answers a worker, with or without the question tool", () =>
  withRun(({ worker, initiativeId, runId, ask, requestOf, respond, say, orchestrator }, kit) =>
    Effect.gen(function* () {
      yield* kit.runs.move({
        runId,
        from: ["running"],
        to: "running",
        values: { supervised: true },
      });
      const helper = yield* kit.worker("helper", worker.id);
      const refused = { _tag: "OrchestratorOnlyUserAnswersError" };
      const fromAgent = (threadId: ThreadId, senderThreadId: ThreadId, name: string) => {
        const id = MessageId.make(`from-agent:${name}`);
        return orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: id,
          text: "Use CSV.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId,
        });
      };
      for (const [asking, parent] of [
        [worker, initiativeId],
        [helper, worker.id],
      ] as const) {
        const asked = yield* ask(asking);
        for (const answeredBy of [parent, asking.id]) {
          expect(yield* Effect.flip(respond(asked, answeredBy))).toMatchObject(refused);
        }
        expect(yield* Effect.flip(fromAgent(asking.id, parent, `tool:${asking.id}`))).toMatchObject(
          refused,
        );
        expect((yield* requestOf(asked)).status).toBe("pending");
        yield* respond(asked);
        expect((yield* requestOf(asked)).status).toBe("resolved");
      }

      const written = yield* ask(worker, { plainText: true });
      expect(yield* Effect.flip(fromAgent(worker.id, initiativeId, "text"))).toMatchObject(refused);
      expect((yield* requestOf(written)).status).toBe("pending");
      yield* say(worker.id, "The user writes instead");

      yield* kit.runs.move({
        runId,
        from: ["running"],
        to: "running",
        values: { supervised: false },
      });
      const unattended = yield* ask(helper);
      yield* respond(unattended, worker.id);
      expect((yield* requestOf(unattended)).status).toBe("resolved");
    }),
  ),
);

it.effect("a request reported before its questions is answered once they are there", () =>
  withRun(({ worker, ask, requestOf, reactor }) =>
    Effect.gen(function* () {
      let handled: Fiber.Fiber<void> | undefined;
      const asked = yield* ask(worker, {
        beforeItem: (event) =>
          Effect.gen(function* () {
            handled = yield* Effect.forkDetach(reactor.handle(event));
            yield* TestClock.adjust("1 second");
          }),
      });
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(handled!);
      expect((yield* requestOf(asked)).status).toBe("resolved");
    }),
  ),
);

it.effect("a question that only takes options gets the recommended ones, by their value", () =>
  withRun(({ worker, ask, requestOf, reactor, rows }) =>
    Effect.gen(function* () {
      const some = { ...OPTIONS_ONLY, multiSelect: true, required: true, minSelections: 2 };
      const asked = yield* ask(worker, {
        capability: "live",
        questions: [
          OPTIONS_ONLY,
          { ...OPTIONS_ONLY, id: "first", options: [QUESTION.options[2]!, QUESTION.options[0]!] },
          { ...some, id: "several" },
          { ...some, id: "typing-does-not-count", allowCustomAnswer: true },
          { ...QUESTION, id: "typed", multiSelect: true },
        ],
      });
      yield* reactor.sweep;
      expect((yield* requestOf(asked)).answers).toEqual({
        pick: "sqlite",
        first: "csv",
        several: ["json", "sqlite"],
        "typing-does-not-count": ["json", "sqlite"],
        typed: expect.stringContaining("decide this yourself"),
      });
      expect((yield* rows).map(({ choice }) => choice)).toEqual([
        "SQLite (Recommended)",
        "CSV",
        "JSON, SQLite (Recommended)",
        "JSON, SQLite (Recommended)",
        null,
      ]);
    }),
  ),
);

it.effect.each([
  { what: "a question", question: "Which format?", context: "The import waits for this." },
  {
    what: "a long question",
    question: `${"Which of these? ".repeat(62)}JSON?`,
    context: `${"c".repeat(399)}.`,
  },
])(
  "the interview keeps the context of $what, which its agent may leave out",
  ({ question, context }) =>
    withRun(({ worker, isLeftOpen, rows }, kit) =>
      Effect.gen(function* () {
        yield* isLeftOpen({ plainText: true, questions: [{ ...QUESTION, question, context }] });
        yield* kit.runs.record({
          threadId: worker.id,
          source: "agent",
          question,
          choice: "JSON",
          reason: "Easy to read",
          confidence: "high",
          undoable: true,
        });
        const saved = yield* rows;
        expect(saved).toMatchObject([{ choice: "JSON", questionState: "answered" }]);
        const [shown, background] = saved[0]!.question.split("\n\n");
        expect(background).toBe(context);
        expect(question.startsWith(shown!.replace(/…$/, ""))).toBe(true);
        expect(shown!.length).toBeGreaterThanOrEqual(Math.min(question.length, 590));
      }),
    ),
);

it.effect("two questions in the same words stay apart in their answer and in the interview", () =>
  withRun(({ worker, runId, ask, reactor, orchestrator, rows }, kit) =>
    Effect.gen(function* () {
      const two = [
        { ...QUESTION, id: "old", context: "Old files." },
        { ...QUESTION, id: "new", context: "New files." },
      ];
      const { requestId } = yield* ask(worker, { plainText: true, questions: two });
      yield* reactor.sweep;
      const { messages } = yield* orchestrator.getThreadProjection(worker.id);
      const { text } = messages.find(({ id }) => id === `async-answer:${requestId}`)!;
      expect(text).toContain("Old files. Which format?");
      expect(text).toContain("New files. Which format?");

      const decided = {
        threadId: worker.id,
        source: "agent",
        choice: "JSON",
        reason: "Easy to read",
        confidence: "high",
        undoable: true,
      } as const;
      const unclear = kit.runs.record({ ...decided, question: QUESTION.question });
      expect((yield* Effect.flip(unclear)).message).toContain("Pass the id");
      yield* kit.runs.record({ ...decided, question: "Old files. Which format?" });
      yield* kit.runs.record({
        ...decided,
        id: decisionId(runId, { requestId, questionId: "new" }),
        choice: "CSV",
      });
      expect((yield* rows).map(({ choice }) => choice)).toEqual(["JSON", "CSV"]);
    }),
  ),
);

it.effect("what T3 Code can't or shouldn't answer waits for the user, unsaved", () =>
  withRun(({ isLeftOpen, rows }, kit) =>
    Effect.gen(function* () {
      const noOptions = { ...OPTIONS_ONLY, id: "none", options: [] };
      const tooFew = { ...OPTIONS_ONLY, multiSelect: true, required: true, minSelections: 4 };
      const outside = yield* kit.createThread("outside", InitiativeRunHarness.projectId);
      const left = {
        approval: yield* isLeftOpen({ kind: "command" }),
        outside: yield* isLeftOpen({}, outside),
        "not resumable": yield* isLeftOpen({ capability: "not_resumable" }),
        "maybe secret": yield* isLeftOpen({ questions: [{ ...QUESTION, maybeSecret: true }] }),
        "one part without an answer": yield* isLeftOpen({ questions: [QUESTION, noOptions] }),
        "too few options": yield* isLeftOpen({ questions: [tooFew] }),
      };
      expect(Object.entries(left).filter(([, isOpen]) => !isOpen)).toEqual([]);
      expect(yield* rows).toEqual([]);
    }),
  ),
);

it.effect("the user is asked after ten answers without a word from anybody else", () =>
  withRun(({ worker, isLeftOpen, ask, requestOf, reactor, say }) =>
    Effect.gen(function* () {
      const answered = yield* Effect.forEach(Array.from({ length: 10 }), () => isLeftOpen());
      expect(answered).toEqual(answered.map(() => false));
      const eleventh = yield* ask(worker);
      yield* reactor.sweep;
      expect((yield* requestOf(eleventh)).status, "the eleventh").toBe("pending");
      yield* TestClock.adjust("1 second");
      yield* say(worker.id, "Go on");
      yield* reactor.sweep;
      expect((yield* requestOf(eleventh)).status, "still the user's").toBe("pending");
      expect(yield* isLeftOpen(), "after a message").toBe(false);
    }),
  ),
);

it.effect("a third plain text question in a row waits for the user, also through later turns", () =>
  withRun(({ isLeftOpen, ask, requestOf, reactor, orchestrator, initiativeId }, kit) =>
    Effect.gen(function* () {
      const { thread } = yield* orchestrator.getThreadProjection(initiativeId);
      yield* isLeftOpen({ plainText: true }, thread);
      yield* isLeftOpen({ plainText: true }, thread);
      const third = yield* ask(thread, { plainText: true });
      yield* reactor.sweep;
      yield* kit.createRun(thread, "completed", { id: RunId.make("run:report"), ordinal: 4 });
      yield* reactor.sweep;
      expect((yield* requestOf(third)).status).toBe("pending");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("joined"),
        threadId: thread.id,
        requestId: third.requestId,
        decision: "decline",
      });
      const other = { ...QUESTION, id: "other", question: "Which port?" };
      expect(yield* isLeftOpen({ plainText: true, questions: [QUESTION, other] }, thread)).toBe(
        true,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* isLeftOpen({ plainText: true }, thread), "asked again later").toBe(false);

      const asks = [{ plainText: true }, { plainText: true }, { plainText: true }, {}] as const;
      expect(yield* Effect.forEach(asks, (input) => isLeftOpen(input))).toEqual([
        false,
        false,
        true,
        false,
      ]);
    }),
  ),
);

it.effect(
  "a restart after accepting the second plain text answer leaves the third for the user",
  () =>
    withRun(({ worker, ask, isLeftOpen, requestOf, states, orchestrator, reactor }) =>
      Effect.gen(function* () {
        expect(yield* isLeftOpen({ plainText: true })).toBe(false);
        const second = yield* ask(worker, { plainText: true });
        const context = yield* Layer.build(
          Layer.fresh(RunQuestionReactor.layer).pipe(
            Layer.provide(
              Layer.succeed(Orchestrator.OrchestratorV2, {
                ...orchestrator,
                dispatch: (command) =>
                  orchestrator.dispatch(command).pipe(Effect.andThen(Effect.interrupt)),
              }),
            ),
          ),
        );
        yield* Effect.exit(
          Context.get(context, RunQuestionReactor.RunQuestionReactor).handle(second.event),
        );
        expect((yield* requestOf(second)).status).toBe("resolved");
        expect(yield* states).toEqual(["answered", "saved"]);

        const third = yield* ask(worker, { plainText: true });
        yield* reactor.handle(third.event);
        expect((yield* requestOf(third)).status).toBe("pending");
        yield* reactor.sweep;
        expect(yield* states).toEqual(["answered", "answered"]);
        expect((yield* requestOf(third)).status).toBe("pending");
      }),
    ),
);

const PORT = { ...QUESTION, id: "port", question: "Which port?" };
const COLOR = { ...QUESTION, id: "color", question: "Which color?" };
it.effect.each([
  ["is worded differently", [[QUESTION], [PORT, { ...QUESTION, question: "Which one, A or B?" }]]],
  ["makes way for a new one under its id", [[QUESTION], [{ ...PORT, id: QUESTION.id }]]],
  [
    "gets a new number, and its old one goes to another",
    [
      [{ ...PORT, id: "2" }],
      [
        { ...PORT, id: "1" },
        { ...COLOR, id: "2" },
      ],
      [{ ...PORT, id: "1" }],
    ],
  ],
  ["is settled beside another", [[QUESTION], [QUESTION, COLOR], [COLOR]]],
] as const)("what is left for the user stays theirs when a question %s", ([, requests]) =>
  withRun(({ isLeftOpen, ask, requestOf, reactor, orchestrator, initiativeId }) =>
    Effect.gen(function* () {
      const { thread } = yield* orchestrator.getThreadProjection(initiativeId);
      yield* isLeftOpen({ plainText: true }, thread);
      yield* isLeftOpen({ plainText: true }, thread);
      const open: Array<boolean> = [];
      for (const questions of requests) {
        const asked = yield* ask(thread, { plainText: true, questions });
        yield* reactor.sweep;
        open.push((yield* requestOf(asked)).status === "pending");
        yield* TestClock.adjust("1 second");
        if (!open.at(-1)) break;
        // The next check replaces it.
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`joined:${asked.requestId}`),
          threadId: thread.id,
          requestId: asked.requestId,
          decision: "decline",
        });
      }
      expect(open).toEqual(requests.map(() => true));
    }),
  ),
);

it.effect("neither a lost answer nor a new run takes a question from the user", () =>
  withRun(({ worker, initiativeId, ask, requestOf, reactor, orchestrator, isLeftOpen }, kit) =>
    Effect.gen(function* () {
      const answered = yield* Effect.forEach(Array.from({ length: 10 }), () =>
        Effect.tap(ask(worker, { capability: "live" }), () => reactor.sweep),
      );
      const eleventh = yield* ask(worker);
      const { thread } = yield* orchestrator.getThreadProjection(initiativeId);
      yield* isLeftOpen({ plainText: true }, thread);
      yield* isLeftOpen({ plainText: true }, thread);
      const third = yield* ask(thread, { plainText: true });
      const statuses = Effect.forEach([eleventh, third], (asked) =>
        Effect.map(requestOf(asked), ({ status }) => status),
      );
      yield* orchestrator.dispatch({
        type: "runtime-request.delivery.fail",
        commandId: CommandId.make("fail"),
        threadId: worker.id,
        requestId: answered[0]!.requestId,
      });
      yield* reactor.sweep;
      yield* reactor.sweep;
      expect(yield* statuses, "a lost answer").toEqual(["pending", "pending"]);
      yield* kit.sql`UPDATE initiative_run_decisions SET run_id = 'run:before'`;
      yield* reactor.sweep;
      expect(yield* statuses, "a new run").toEqual(["pending", "pending"]);
    }),
  ),
);

it.effect("nothing is answered while the run is paused or over, and it is caught up after", () =>
  withRun(({ worker, ask, requestOf, reactor, states, pause, resume, end, start }) =>
    Effect.gen(function* () {
      const asked = yield* ask(worker);
      const status = Effect.map(requestOf(asked), (request) => request.status);
      yield* pause;
      yield* reactor.sweep;
      expect(yield* status, "paused").toBe("pending");
      yield* resume;
      yield* end;
      yield* reactor.sweep;
      expect([yield* status, yield* states], "over").toEqual(["pending", []]);
      yield* start;
      yield* reactor.sweep;
      expect([yield* status, yield* states]).toEqual(["resolved", ["answered"]]);
    }),
  ),
);

it.effect("nothing is answered from the end time on, although T3 hasn't ended the run yet", () =>
  withRun(({ worker, runId, ask, requestOf, reactor, states }, kit) =>
    Effect.gen(function* () {
      const asked = yield* ask(worker);
      yield* TestClock.adjust("1 second");
      yield* kit.sql`
        UPDATE initiative_runs SET ends_at = '1970-01-01T00:00:01.000Z' WHERE run_id = ${runId}
      `;
      yield* reactor.sweep;
      expect([(yield* requestOf(asked)).status, yield* states]).toEqual(["pending", []]);
    }),
  ),
);

it.effect("a pause between saving and answering leaves the question for after the resume", () =>
  withRun((world, kit) =>
    Effect.gen(function* () {
      const { worker, ask, requestOf, states, pause, resume, reactor, orchestrator } = world;
      const asked = yield* ask(worker, { capability: "live" });
      let isFirst = true;
      const context = yield* Layer.build(
        Layer.fresh(RunQuestionReactor.layer).pipe(
          Layer.provide(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              ...orchestrator,
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (isFirst) yield* pause.pipe(Effect.orDie);
                  isFirst = false;
                  return yield* orchestrator.dispatch(command);
                }),
            }),
          ),
        ),
      );
      yield* Context.get(context, RunQuestionReactor.RunQuestionReactor).sweep;
      expect([(yield* requestOf(asked)).status, yield* states]).toEqual(["pending", ["saved"]]);

      yield* resume;
      yield* reactor.sweep;
      expect([(yield* requestOf(asked)).status, yield* states]).toEqual(["resolved", ["answered"]]);
      const revision = yield* kit.revision(world.runId);
      yield* reactor.sweep;
      expect(yield* kit.revision(world.runId), "nothing left to save").toBe(revision);
    }),
  ),
);

it.effect("who answers first decides, and only the user's own answer is forgotten", () =>
  withRun((world, kit) =>
    Effect.gen(function* () {
      const { worker, ask, respond, rows, orchestrator, initiativeId } = world;
      /** The provider ends the question's item without a word about the answer. */
      const complete = Effect.fnUntraced(function* (requestId: RuntimeRequestId) {
        const { turnItems } = yield* orchestrator.getThreadProjection(worker.id);
        for (const item of turnItems) {
          if (item.type !== "user_input_request" || item.requestId !== requestId) continue;
          const { questionAnswer: _answer, answeredBy: _by, ...payload } = item;
          yield* kit.record({
            type: "turn-item.updated",
            threadId: worker.id,
            runId: item.runId!,
            nodeId: item.nodeId!,
            payload,
          });
        }
      });
      const answeredFirst = Effect.fn("answeredFirst")(function* (by?: ThreadId) {
        const asked = yield* ask(worker, { capability: "live" });
        const context = yield* Layer.build(
          Layer.fresh(RunQuestionReactor.layer).pipe(
            Layer.provide(
              Layer.succeed(Orchestrator.OrchestratorV2, {
                ...orchestrator,
                dispatch: (command) =>
                  respond(asked, by).pipe(
                    Effect.andThen(Effect.orDie(complete(asked.requestId))),
                    Effect.andThen(orchestrator.dispatch(command)),
                  ),
              }),
            ),
          ),
        );
        yield* Context.get(context, RunQuestionReactor.RunQuestionReactor).sweep;
      });
      yield* answeredFirst();
      expect(yield* rows).toEqual([]);
      yield* answeredFirst(initiativeId);
      expect(yield* rows).toEqual([
        { question: "Which format?", choice: "CSV", questionState: "answered" },
      ]);
    }),
  ),
);

it.effect("an answer that T3 Code couldn't give is the user's again, and isn't tried twice", () =>
  withRun(({ worker, initiativeId, ask, requestOf, reactor, states, orchestrator }, kit) =>
    Effect.gen(function* () {
      const other = yield* kit.worker("other", initiativeId);
      const lost = yield* ask(worker, { capability: "live" });
      yield* reactor.sweep;
      yield* orchestrator.dispatch({
        type: "runtime-request.delivery.fail",
        commandId: CommandId.make("fail"),
        threadId: worker.id,
        requestId: lost.requestId,
      });
      yield* reactor.sweep;
      expect(yield* states).toEqual(["not-answered"]);

      const refused = yield* ask(other, { capability: "live", sessionGone: true });
      yield* reactor.sweep;
      yield* reactor.sweep;
      const open = yield* requestOf(refused);
      expect(open.status).toBe("pending");
      expect(yield* states).toEqual(["not-answered", "not-answered"]);
      // A restart lets it be answered with a message.
      yield* kit.record({
        ...refused.event,
        payload: { ...open, responseCapability: { type: "message" } },
      });
      yield* reactor.sweep;
      expect((yield* requestOf(refused)).status).toBe("resolved");
      expect(yield* states).toEqual(["not-answered", "answered"]);
    }),
  ),
);

it.effect("an answer that a restart dropped on its way counts as not given", () =>
  withRun(({ worker, ask, reactor, states }) =>
    Effect.gen(function* () {
      yield* ask(worker, { capability: "live" });
      yield* reactor.sweep;
      expect(yield* states).toEqual(["answered"]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'cancelled'
        WHERE effect_type = 'runtime-request.respond'
      `;
      yield* reactor.sweep;
      expect(yield* states).toEqual(["not-answered"]);
      // Old effects are cleaned up.
      yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
      yield* reactor.sweep;
      expect(yield* states).toEqual(["not-answered"]);
    }),
  ),
);

it.effect("an answer that failed on a read is tried again", () =>
  withRun(({ worker, ask, requestOf, states, orchestrator, reactor }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const asked = yield* ask(worker);
      const context = yield* Layer.build(
        Layer.fresh(RunQuestionReactor.layer).pipe(
          Layer.provide(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              ...orchestrator,
              dispatch: (command) =>
                Effect.acquireUseRelease(
                  sql`ALTER TABLE orchestration_v2_projection_nodes RENAME TO away`,
                  () => orchestrator.dispatch(command),
                  () => sql`ALTER TABLE away RENAME TO orchestration_v2_projection_nodes`,
                ).pipe(Effect.catchTags({ SqlError: Effect.die })),
            }),
          ),
        ),
      );
      yield* Context.get(context, RunQuestionReactor.RunQuestionReactor).sweep;
      expect([(yield* requestOf(asked)).status, yield* states]).toEqual(["pending", ["saved"]]);
      yield* reactor.sweep;
      expect([(yield* requestOf(asked)).status, yield* states]).toEqual(["resolved", ["answered"]]);
    }),
  ),
);

/** A worker's question for its coordinator, outside a run. */
const withCoordinatorQuestions = <A, E, R>(
  body: (
    world: Effect.Success<ReturnType<typeof makeWorld>> & {
      readonly questions: CoordinatorQuestionReactor.CoordinatorQuestionReactor["Service"];
      /** Who is asked now: the user as every client sees it, the coordinator, or nobody. */
      readonly asks: (threadId: ThreadId) => Effect.Effect<"user" | "coordinator" | null>;
      readonly told: Effect.Effect<ReadonlyArray<string>>;
      /** Saves how the coordinator's turn with the message about this question went. */
      readonly endTurn: (
        requestId: RuntimeRequestId,
        status: OrchestrationV2Run["status"],
      ) => Effect.Effect<void>;
    },
    kit: InitiativeRunHarness.InitiativeRunKit,
  ) => Effect.Effect<A, E, R>,
) =>
  withRun((world, kit) =>
    Effect.gen(function* () {
      yield* world.end;
      const { orchestrator, initiativeId } = world;
      const questions = yield* CoordinatorQuestionReactor.CoordinatorQuestionReactor;
      const coordinator = Effect.orDie(orchestrator.getThreadProjection(initiativeId));
      return yield* body(
        {
          ...world,
          questions,
          asks: (threadId) =>
            Effect.gen(function* () {
              const shell = (yield* orchestrator.getThreadShell(threadId))!;
              const detail = ProjectionStore.threadShellFromProjection(
                yield* orchestrator.getThreadProjection(threadId),
              );
              const askedBy = ({
                pendingRuntimeRequest,
                asksCoordinator,
              }: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "asksCoordinator">) =>
                pendingRuntimeRequest !== null ? "user" : asksCoordinator ? "coordinator" : null;
              expect(askedBy(detail), "both ways to read a thread agree").toBe(askedBy(shell));
              return askedBy(shell);
            }).pipe(Effect.orDie),
          told: Effect.map(coordinator, ({ messages }) => messages.map(({ text }) => text)),
          endTurn: (requestId, status) =>
            Effect.gen(function* () {
              const { messages, runs, thread } = yield* coordinator;
              const { runId } = messages.find(({ text }) => text.includes(requestId))!;
              const run = runs.find(({ id }) => id === runId)!;
              yield* kit.createRun(thread, status, {
                ...run,
                status,
                completedAt: yield* DateTime.now,
              });
            }).pipe(Effect.orDie),
        },
        kit,
      );
    }),
  );

it.effect.each([{ plainText: true }, { capability: "live" }] as const)(
  "a question for the coordinator reaches it once, and its answer spares the user: %j",
  (input) =>
    withCoordinatorQuestions(
      ({ worker, initiativeId, ask, asks, told, questions, requestOf, respond, endTurn }) =>
        Effect.gen(function* () {
          const wakes = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
          const asked = yield* ask(worker, { ...input, forCoordinator: true });
          expect(yield* asks(worker.id)).toBe("coordinator");
          yield* wakes.handle(asked.event);
          yield* questions.handle(asked.event);
          yield* questions.sweep;
          expect(yield* told).toEqual([
            CoordinatorQuestionReactor.coordinatorQuestionNotice({
              childThreadId: worker.id,
              requestId: asked.requestId,
            }),
          ]);

          yield* respond(asked, initiativeId);
          yield* endTurn(asked.requestId, "completed");
          yield* questions.sweep;
          expect(yield* requestOf(asked)).toMatchObject({ status: "resolved" });
          expect(yield* asks(worker.id)).toBe(null);
          expect(yield* told).toHaveLength(1);
        }),
    ),
);

it.effect("a question the coordinator passes on reaches the user once, for good", () =>
  withCoordinatorQuestions(
    ({ worker, ask, asks, told, questions, requestOf, orchestrator, endTurn }, kit) =>
      Effect.gen(function* () {
        const wakes = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        const asked = yield* ask(worker, { plainText: true, forCoordinator: true });
        yield* questions.handle(asked.event);
        const passOn = (name: string) =>
          orchestrator.dispatch({
            type: "runtime-request.ask-user",
            commandId: CommandId.make(`pass-on:${name}`),
            threadId: worker.id,
            requestId: asked.requestId,
          });
        yield* passOn("first");
        expect(yield* asks(worker.id)).toBe("user");

        // The agent's own copy of the request must not take it back.
        yield* kit.record({
          type: "runtime-request.updated",
          threadId: worker.id,
          payload: asked.event.payload,
        });
        yield* passOn("again");
        yield* endTurn(asked.requestId, "completed");
        yield* questions.sweep;
        const passedOn = yield* requestOf(asked);
        expect(passedOn).toMatchObject({ status: "pending", askedOf: "user" });
        yield* wakes.handle({ ...asked.event, payload: passedOn });
        expect(yield* asks(worker.id)).toBe("user");
        expect(yield* told).toHaveLength(1);
      }),
  ),
);

it.effect.each(["completed", "failed", "interrupted", "cancelled"] as const)(
  "a question the coordinator left when its turn was %s goes to the user",
  (status) =>
    withCoordinatorQuestions(({ worker, ask, asks, questions, endTurn }) =>
      Effect.gen(function* () {
        const { event, requestId } = yield* ask(worker, { plainText: true, forCoordinator: true });
        yield* questions.handle(event);
        expect(yield* asks(worker.id)).toBe("coordinator");
        yield* endTurn(requestId, status);
        yield* questions.sweep;
        expect(yield* asks(worker.id)).toBe("user");
      }),
    ),
);

it.effect(
  "a question goes to the user after ten minutes, without a message left in the queue",
  () =>
    withCoordinatorQuestions(({ worker, initiativeId, orchestrator, ask, asks, questions }) =>
      Effect.gen(function* () {
        const { event } = yield* ask(worker, { plainText: true, forCoordinator: true });
        yield* questions.handle(event);
        yield* TestClock.adjust("9 minutes");
        yield* questions.sweep;
        expect(yield* asks(worker.id)).toBe("coordinator");
        yield* TestClock.adjust("1 minute");
        yield* questions.sweep;
        expect(yield* asks(worker.id)).toBe("user");
        const { runs } = yield* orchestrator.getThreadProjection(initiativeId);
        expect(runs.map(({ status }) => status)).not.toContain("queued");
      }),
    ),
);

it.effect.each(["paused", "archived", "deleted", "unattended"] as const)(
  "a question for a coordinator that can't act goes on at once: %s",
  (how) =>
    withCoordinatorQuestions(
      ({ worker, initiativeId, start, orchestrator, ask, asks, questions }, kit) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const stop = {
            paused: sql`UPDATE initiatives SET paused_at = '2027-01-01T00:00:00.000Z'`,
            archived: sql`
              UPDATE orchestration_v2_projection_threads SET archived_at = '2027-01-01T00:00:00.000Z'
              WHERE thread_id = ${initiativeId}
            `,
            deleted: sql`
              UPDATE orchestration_v2_projection_threads SET deleted_at = '2027-01-01T00:00:00.000Z'
              WHERE thread_id = ${initiativeId}
            `,
            unattended: start,
          }[how];
          const before = yield* ask(worker, { plainText: true, forCoordinator: true });
          yield* questions.handle(before.event);
          expect(yield* asks(worker.id)).toBe("coordinator");
          yield* stop;
          yield* questions.sweep;
          expect(yield* asks(worker.id)).toBe("user");

          const other = yield* kit.worker("other", initiativeId);
          const after = yield* ask(other, { plainText: true, forCoordinator: true });
          yield* questions.handle(after.event);
          expect(yield* asks(other.id)).toBe("user");
          if (how !== "deleted") {
            const { messages } = yield* orchestrator.getThreadProjection(initiativeId);
            expect(messages.filter(({ text }) => text.includes(after.requestId))).toEqual([]);
          }
        }),
    ),
);

it.effect("the coordinator is still told when the worker's task ends with the question", () =>
  withCoordinatorQuestions(({ worker, initiativeId, orchestrator, ask, asks, questions }) =>
    Effect.gen(function* () {
      const wakes = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const { event } = yield* ask(worker, { plainText: true, forCoordinator: true });
      yield* questions.handle(event);
      const { subagents } = yield* orchestrator.getThreadProjection(initiativeId);
      yield* wakes.handle({
        id: EventId.make("task-ended"),
        type: "subagent.updated",
        threadId: initiativeId,
        occurredAt: event.occurredAt,
        payload: { ...subagents[0]!, status: "completed" },
      });
      yield* questions.sweep;
      expect(yield* asks(worker.id)).toBe("coordinator");
    }),
  ),
);

it.effect("a worker can wait for the coordinator and the user at the same time", () =>
  withCoordinatorQuestions(({ worker, orchestrator, ask, asks, questions, requestOf }) =>
    Effect.gen(function* () {
      const first = yield* ask(worker, { plainText: true, forCoordinator: true });
      yield* questions.handle(first.event);
      const second = yield* ask(worker, { capability: "live" });
      yield* questions.handle(second.event);
      yield* questions.sweep;
      expect(yield* asks(worker.id)).toBe("user");
      expect((yield* requestOf(first)).askedOf).toBe("coordinator");
      const { pendingRuntimeRequest } = (yield* orchestrator.getThreadShell(worker.id))!;
      expect(pendingRuntimeRequest?.id, "the user sees only their own").toBe(second.requestId);
    }),
  ),
);

it.effect("settling a worker can't cancel a question that the user hasn't seen", () =>
  withCoordinatorQuestions(({ worker, orchestrator, ask, questions, requestOf }) =>
    Effect.gen(function* () {
      const asked = yield* ask(worker, { plainText: true, forCoordinator: true });
      yield* questions.handle(asked.event);
      yield* Effect.flip(
        orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle"),
          threadId: worker.id,
        }),
      );
      expect(yield* requestOf(asked)).toMatchObject({ status: "pending", askedOf: "coordinator" });
    }),
  ),
);

it.effect("a question goes on at once when the coordinator's queue is held", () =>
  withCoordinatorQuestions(({ worker, initiativeId, orchestrator, ask, asks, questions }, kit) =>
    Effect.gen(function* () {
      const { event, requestId } = yield* ask(worker, { plainText: true, forCoordinator: true });
      yield* questions.handle(event);
      const { messages, runs, thread } = yield* orchestrator.getThreadProjection(initiativeId);
      const { runId } = messages.find(({ text }) => text.includes(requestId))!;
      const run = runs.find(({ id }) => id === runId)!;
      yield* kit.createRun(thread, "queued", { ...run, status: "queued", queueHeld: true });
      yield* questions.sweep;
      expect(yield* asks(worker.id)).toBe("user");
    }),
  ),
);

it.effect("only a thread that a coordinator delegated to can ask it first", () =>
  withCoordinatorQuestions(({ worker, orchestrator, ask, asks, questions }, kit) =>
    Effect.gen(function* () {
      const helper = yield* kit.worker("helper", worker.id);
      const { event, requestId } = yield* ask(helper, {
        capability: "live",
        forCoordinator: true,
      });
      expect(yield* asks(helper.id), "its parent isn't the coordinator").toBe("user");
      yield* questions.handle(event);
      yield* (yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor).handle(event);
      const { messages } = yield* orchestrator.getThreadProjection(worker.id);
      expect(
        messages.filter(({ text }) => text.includes(requestId)),
        "its parent hears of it as before",
      ).toHaveLength(1);

      const alone = yield* kit.createThread("alone", InitiativeRunHarness.projectId, null);
      yield* ask(alone, { plainText: true, forCoordinator: true });
      expect(yield* asks(alone.id), "nobody is above it").toBe("user");
    }),
  ),
);

it.effect("in a supervised run the coordinator settles only what is addressed to it", () =>
  withRun(({ worker, initiativeId, runId, ask, requestOf, respond, reactor }, kit) =>
    Effect.gen(function* () {
      const questions = yield* CoordinatorQuestionReactor.CoordinatorQuestionReactor;
      yield* kit.runs.move({
        runId,
        from: ["running"],
        to: "running",
        values: { supervised: true },
      });
      const sibling = yield* kit.worker("sibling", initiativeId);
      const first = yield* ask(worker, { forCoordinator: true });
      yield* questions.handle(first.event);
      yield* reactor.sweep;
      for (const another of [worker.id, sibling.id]) {
        expect(yield* Effect.flip(respond(first, another))).toMatchObject({
          _tag: "OrchestratorOnlyUserAnswersError",
        });
      }
      yield* respond(first, initiativeId);
      expect((yield* requestOf(first)).status).toBe("resolved");

      const second = yield* ask(worker, { forCoordinator: true });
      yield* questions.handle(second.event);
      yield* TestClock.adjust("10 minutes");
      yield* questions.sweep;
      expect(yield* Effect.flip(respond(second, initiativeId))).toMatchObject({
        _tag: "OrchestratorOnlyUserAnswersError",
      });
    }),
  ),
);
