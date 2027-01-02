import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { taskId } from "../../testkit/InitiativeLinearHarness.ts";
import {
  ABOUT_IN_EVIDENCE,
  complete,
  judged,
  follow,
  type InitiativeRunKit,
  projectId,
  runId,
  withRuns,
} from "../../testkit/InitiativeRunHarness.ts";
import { taskPlanRow } from "../../testkit/InitiativeRunRows.ts";
import {
  makeProviderThread,
  makeTurnItem,
  providerThreadUpdatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as InitiativeRunFeed from "./InitiativeRunFeed.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";

const noWorkers = () => Effect.succeed({ titles: [] });
const layerFeed = InitiativeRunFeed.layer.pipe(Layer.provide(InitiativeWorkerStart.layer));
const at = "1970-01-01T00:00:00.000Z";

const withFeed = <A, E, R>(
  body: (
    kit: InitiativeRunKit,
    feed: InitiativeRunFeed.InitiativeRunFeed["Service"],
  ) => Effect.Effect<A, E, R>,
) =>
  withRuns((kit) =>
    Effect.flatMap(InitiativeRunFeed.InitiativeRunFeed, (feed) => body(kit, feed)).pipe(
      Effect.provide(layerFeed),
    ),
  );

it.effect("a client follows the run's status, and its working workers only while it is open", () =>
  withFeed((kit, feed) =>
    Effect.gen(function* () {
      const { runs, sql, decide } = kit;
      const cleanup = yield* kit.createInitiative("cleanup");
      const { initiativeId } = cleanup;
      yield* sql`
        UPDATE initiatives
        SET goal_check = 1, goal_check_model_json = '{"instanceId":"codex","model":"gpt-5"}'
      `;
      yield* kit.startTurn(yield* kit.worker("first", initiativeId));
      const client = yield* follow(feed.subscribe(initiativeId));
      const idle = {
        run: null,
        heldPullRequests: 0,
        notReadied: 0,
        unanswered: 0,
        awaitingRework: 0,
        interviewReady: false,
        workersWorking: 0,
        goalCheck: { enabled: true, modelSelection: { instanceId: "codex", model: "gpt-5" } },
      };
      expect(yield* client.next).toEqual(idle);

      const id = runId("cleanup-run");
      yield* runs.open({ runId: id, initiativeId, goal: "Ship it" });
      const run = {
        id,
        initiativeId,
        goal: "Ship it",
        state: "first-questions",
        round: 1,
        revision: 0,
        startedAt: at,
        questionsUntil: null,
        endsAt: null,
        ended: null,
        review: null,
        finish: null,
        supervised: false,
      };
      expect(yield* client.next).toEqual({ ...idle, run, workersWorking: 1 });
      const second = yield* kit.worker("second", initiativeId);
      yield* kit.startTurn(second);
      expect(yield* client.next).toEqual({ ...idle, run, workersWorking: 2 });

      const answered = yield* decide(initiativeId, { question: "Answered?", undoable: false });
      expect(yield* client.next).toMatchObject({ unanswered: 1, run: { revision: 1 } });
      const move = (from: "first-questions" | "running" | "ended", input: object) =>
        runs.move({ runId: id, from: [from], to: "running", ...input });
      const change = (number: number, values: Parameters<typeof runs.updatePullRequest>[1]) =>
        Effect.flatMap(runs.pullRequests(id), (rows) =>
          runs.updatePullRequest(
            rows.find((row) => row.number === number)!,
            values,
          ),
        );
      // The user's answer comes with whatever is sent next.
      yield* kit.setDecision(answered.decision.decisionId, { answer: "keep" });
      const steps = [
        [decide(initiativeId, { question: "Small?", important: false }), { unanswered: 0 }],
        [
          decide(initiativeId, { question: "Small, for good?", important: false, undoable: false }),
          { unanswered: 1 },
        ],
        [decide(initiativeId, { question: "Later?", kind: "left-for-you" }), { unanswered: 1 }],
        [decide(initiativeId, { question: "Unsure?", confidence: "low" }), { unanswered: 1 }],
        [decide(initiativeId, { question: "Open?", undoable: false }), { unanswered: 2 }],
        [
          runs.record({
            threadId: null,
            runId: id,
            source: "t3",
            kind: "fundamental",
            key: "stop",
            question: "Stop?",
          }),
          { unanswered: 3 },
        ],
        [kit.join(initiativeId, 1), { heldPullRequests: 1 }],
        [kit.join(initiativeId, 2, { state: "before" }), { heldPullRequests: 1 }],
        [change(1, { userReadied: true }), { heldPullRequests: 0 }],
        [
          change(1, { state: "released", readyError: "Refused", seenState: "open" }),
          { notReadied: 1 },
        ],
        [change(1, { seenState: "closed" }), { notReadied: 0 }],
        [move("first-questions", { values: { round: 2 } }), { unanswered: 0 }],
        [decide(initiativeId, { question: "Next?", undoable: false }), { unanswered: 1 }],
      ] as const;
      for (const [step, status] of steps) {
        yield* step;
        expect(yield* client.next).toMatchObject(status);
      }
      // This tells no one by itself. A task that changes does.
      yield* sql`UPDATE initiative_run_decisions SET answer = 'keep'`;
      yield* cleanup.create("dates");
      expect(yield* client.next).toMatchObject({ unanswered: 0 });
      // Nothing a client sees, so what it is sent next is the end.
      yield* move("running", { values: { checkedCommit: "abc" } });
      yield* move("running", { to: "ended", values: { ended: { reason: "user" } } });
      expect(yield* client.next).toMatchObject({
        run: { state: "ended", ended: { at, reason: "user", detail: null } },
        interviewReady: true,
        workersWorking: 2,
      });
      yield* move("ended", {
        to: "ended",
        values: { reviewThreadId: second.id, reviewState: "running" },
      });
      expect(yield* client.next).toMatchObject({
        run: { review: { state: "running" } },
        workersWorking: 1,
      });
      yield* move("ended", { to: "finished" });
      expect(yield* client.next).toMatchObject({ run: { state: "finished" }, workersWorking: 0 });

      yield* cleanup.delete;
      expect(yield* client.ended).toMatchObject({ reason: "not-found" });
      const missing = yield* follow(feed.subscribeInterview(ThreadId.make("missing"), noWorkers));
      expect(yield* missing.ended).toMatchObject({ reason: "not-found" });
    }),
  ),
);

it.effect.each([
  "asks for a secret",
  "ends its background work",
  "ends a tool that outlived its turn",
  "has only a helper that failed",
  "is deleted",
] as const)("a worker that %s no longer counts as working", (change) =>
  withFeed((kit, feed) =>
    Effect.gen(function* () {
      const { initiativeId } = yield* kit.openRun("cleanup");
      const { initiativeId: elsewhere } = yield* kit.openRun("release");
      const worker = yield* kit.worker("worker", initiativeId);
      yield* kit.startTurn(yield* kit.worker("other", elsewhere));
      const now = yield* DateTime.now;
      let events = 0;
      const background = (...taskIds: ReadonlyArray<string>) =>
        kit.eventSink.write({
          events: [
            providerThreadUpdatedEvent(
              `background:${(events += 1)}`,
              makeProviderThread(worker.id, ProviderThreadId.make("worker-session"), now, {
                pendingBackgroundTasks: taskIds.map((taskId) => ({
                  taskId,
                  kind: "background_task",
                })),
              }),
            ),
          ],
        });
      const helperFailed = Effect.gen(function* () {
        const helper = yield* kit.worker("helper", worker.id);
        return kit.eventSink.write({
          events: [
            {
              id: EventId.make("helper-failed"),
              type: "subagent.updated",
              threadId: worker.id,
              occurredAt: now,
              payload: {
                id: NodeId.make("task:helper"),
                threadId: worker.id,
                runId: null,
                parentNodeId: NodeId.make(`node:${worker.id}`),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: helper.providerInstanceId,
                providerThreadId: null,
                childThreadId: helper.id,
                nativeTaskRef: null,
                prompt: "Help",
                title: "Helper",
                model: null,
                status: "failed",
                result: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      });
      const secret = (status: "waiting" | "completed") =>
        kit.eventSink.write({
          events: [
            turnItemUpdatedEvent(
              `secret:${status}`,
              makeTurnItem(worker.id, TurnItemId.make("secret"), now, {
                type: "secret_request",
                runId: RunId.make(`run:${worker.id}`),
                nodeId: NodeId.make("secret"),
                status,
                label: "Test credential",
                reason: "To sign in",
                secretStatus: status === "waiting" ? "pending" : "saved",
              }),
            ),
          ],
        });
      const tool = (status: "running" | "completed") =>
        kit.eventSink.write({
          events: [
            turnItemUpdatedEvent(
              `tool:${status}`,
              makeTurnItem(worker.id, TurnItemId.make("tool"), now, {
                type: "dynamic_tool",
                runId: RunId.make(`run:${worker.id}`),
                status,
                toolName: "build",
                input: {},
              }),
            ),
          ],
        });
      // Each stops the worker, and starts it again if that is possible.
      const steps = {
        "asks for a secret": [secret("waiting"), secret("completed")],
        "ends its background work": [background(), background("build")],
        "ends a tool that outlived its turn": [tool("completed")],
        "has only a helper that failed": change.includes("helper") ? [yield* helperFailed] : [],
        "is deleted": [kit.saveThread("thread.deleted", { ...worker, deletedAt: now })],
      }[change];
      if (change === "ends its background work") {
        yield* background("build");
        yield* kit.createRun(worker, "completed");
      } else if (change === "ends a tool that outlived its turn") {
        yield* kit.createRun(worker, "completed");
        yield* tool("running");
      } else if (change === "has only a helper that failed") {
        yield* background("task:helper");
        yield* kit.createRun(worker, "completed");
      } else {
        yield* kit.startTurn(worker);
      }
      const client = yield* follow(feed.subscribe(initiativeId));
      expect(yield* client.next).toMatchObject({ workersWorking: 1 });
      for (const [index, step] of steps.entries()) {
        yield* step;
        expect(yield* client.next).toMatchObject({ workersWorking: index });
      }
    }),
  ),
);

it.effect("the interview has the run's decisions with their pull requests and rework", () =>
  withFeed((kit, feed) =>
    Effect.gen(function* () {
      const { runs, sql } = kit;
      const without = yield* kit.createInitiative("without");
      const empty = yield* follow(feed.subscribeInterview(without.initiativeId, noWorkers));
      expect(yield* empty.next).toBeNull();

      const { initiativeId, runId: id, create, update } = yield* kit.openRun("cleanup");
      const { id: other } = yield* kit.worker("other", initiativeId);
      const { id: worker } = yield* kit.worker("worker", initiativeId);
      yield* create("dates", { worker });
      yield* create("by-user");
      yield* create("rework", { after: null });
      const options = [
        judged("Temporal", { change: "none" }),
        judged("Luxon", { recommended: true }),
      ];
      const { decision } = yield* kit.decide(worker, { header: "Dates", options });
      const plans = [
        { task_id: "dates", approved_by_run: id, goal_reason: "Users see wrong dates" },
        { task_id: "rework", approved_by_run: id, rework_decision_id: decision.decisionId },
        { task_id: "by-user", approved_by_run: null, goal_reason: "Not the run's" },
      ];
      yield* Effect.forEach(plans, ({ task_id: task, ...plan }) => {
        const row = taskPlanRow({ initiativeId, at }, task, plan);
        return sql`INSERT INTO initiative_task_plans ${sql.insert(row)}`;
      });
      yield* kit.join(worker, 1, { headBranch: "dates", baseBranch: "main" });
      yield* kit.join(initiativeId, 2, { headBranch: "export", baseBranch: "dates" });
      yield* kit.join(other, 3);

      const client = yield* follow(feed.subscribeInterview(initiativeId, noWorkers));
      const key = (number: number) => ({ host: "github.com", repository: "acme/web", number });
      const pullRequest = (number: number, facts: object) => ({
        ...key(number),
        url: `https://github.com/acme/web/pull/${number}`,
        projectId,
        taskId: null,
        threadId: initiativeId,
        belowNumber: null,
        belowNumbers: [],
        mergedIntoNumber: null,
        state: "held",
        notDraft: false,
        userReadied: false,
        userMerged: null,
        readyAt: null,
        readyError: null,
        headSha: null,
        seenState: null,
        seenDraft: null,
        ...facts,
      });
      const shown = {
        ...complete,
        id: decision.decisionId,
        round: 1,
        kind: "decision",
        important: true,
        source: "agent",
        threadId: worker,
        taskIds: ["dates"],
        header: "Dates",
        options,
        evidence: ABOUT_IN_EVIDENCE,
        answer: null,
        answerText: null,
        answeredAt: null,
        changedTo: null,
        reworkState: null,
        reworkTaskIds: ["rework"],
        pullRequests: [key(1), key(2)],
        pick: null,
        version: expect.any(String),
        createdAt: at,
        updatedAt: at,
      };
      const interview = {
        run: expect.objectContaining({ id, state: "first-questions", revision: 4 }),
        fingerprint: expect.any(String),
        keepAllCount: 0,
        decisions: [shown],
        pullRequests: [
          pullRequest(1, { taskId: "dates", threadId: worker }),
          pullRequest(2, { belowNumber: 1, belowNumbers: [1] }),
          pullRequest(3, { threadId: other }),
        ],
        approvedTasks: [
          { taskId: taskId("rework"), title: "rework", reason: null },
          { taskId: taskId("dates"), title: "dates", reason: "Users see wrong dates" },
        ],
      };
      expect(yield* client.next).toEqual(interview);

      const answer = { answer: "change", answer_text: "Luxon", answered_at: at };
      yield* kit.setDecision(decision.decisionId, answer);
      yield* runs.updatePullRequest({ runId: id, ...key(3) }, { state: "released" });
      const later = {
        ...interview,
        run: expect.objectContaining({ id, revision: 5 }),
        decisions: [{ ...shown, answer: "change", answerText: "Luxon", answeredAt: at }],
        pullRequests: [
          ...interview.pullRequests.slice(0, 2),
          pullRequest(3, { threadId: other, state: "released" }),
        ],
      };
      expect(yield* client.next).toEqual(later);
      yield* update("dates", { title: "Fix the dates" });
      const [rework, dates] = interview.approvedTasks;
      expect(yield* client.next).toEqual({
        ...later,
        approvedTasks: [rework, { ...dates, title: "Fix the dates" }],
      });
    }),
  ),
);

it.effect("the interview says which of the steps left for the user await a permission", () =>
  withFeed((kit, feed) =>
    Effect.gen(function* () {
      const { initiativeId } = yield* kit.openRun("cleanup");
      const permission = yield* kit.decide(initiativeId, { question: "Install the skill" });
      const password = yield* kit.decide(initiativeId, { question: "Enter the password" });
      yield* kit.decide(initiativeId, { question: "Which library?" });
      const left = { kind: "left-for-you" };
      yield* kit.setDecision(permission.decision.decisionId, { ...left, header: "Skills" });
      yield* kit.setDecision(password.decision.decisionId, { ...left, choice: null });
      const client = yield* follow(feed.subscribeInterview(initiativeId, noWorkers));
      const interview = yield* client.next;
      const shown = interview?.decisions.map((decision) => [
        decision.question,
        decision.header,
        "awaitsPermission" in decision ? decision.awaitsPermission : "not said",
      ]);
      expect(shown).toEqual([
        ["Install the skill", "Skills", true],
        ["Enter the password", "", "not said"],
        ["Which library?", "", "not said"],
      ]);
    }),
  ),
);
