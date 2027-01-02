import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeRunDecisionId,
  type InitiativeRunError,
  type InitiativeRunId,
  isAnswerRequired,
  isPermission,
} from "@t3tools/contracts/initiativeRun";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import { fileDatabase, taskId } from "../../testkit/InitiativeLinearHarness.ts";
import { decisionRow, taskPlanRow } from "../../testkit/InitiativeRunRows.ts";
import {
  about,
  ABOUT_IN_EVIDENCE,
  complete,
  judged,
  follow,
  type InitiativeRunKit,
  projectId,
  refusal,
  runId,
  withRuns,
} from "../../testkit/InitiativeRunHarness.ts";
import { pullRequestsTouched, reviewCovers } from "./runInterview.ts";

/** What names a question that T3 caught. */
const request = {
  requestId: "request-1",
  questionId: "question-1",
  runId: RunId.make("turn-1"),
  plainText: true,
};
const at = (second: number) => `1970-01-01T00:00:0${second}.000Z`;
const NO_RUN = {
  reason: "wrong-status",
  message: "No autonomous run is open here. Ask the user as usual.",
};
const ALREADY_OPEN = {
  reason: "wrong-status",
  message: "This initiative already has an autonomous run.",
};
const STATES = ["first-questions", "running", "ended", "rework", "finished", "closed"] as const;
type State = (typeof STATES)[number];
/** Allowed moves that lead to each state from the one before. */
const PATHS: Record<State, ReadonlyArray<State>> = {
  "first-questions": [],
  running: ["running"],
  ended: ["running", "ended"],
  rework: ["running", "ended", "rework"],
  finished: ["running", "ended", "finished"],
  closed: ["running", "ended", "closed"],
};
const endValues = (from: State, to: State) =>
  (from === "first-questions" || from === "running") && (to === "ended" || to === "rework")
    ? { ended: { reason: "user" as const } }
    : {};
const reach = Effect.fn("reach")(function* (
  { runs }: InitiativeRunKit,
  id: InitiativeRunId,
  state: State,
) {
  let from: State = "first-questions";
  for (const to of PATHS[state]) {
    expect(yield* runs.move({ runId: id, from: [from], to, values: endValues(from, to) })).toBe(
      true,
    );
    from = to;
  }
});

it.effect("workers that go on follow who answers questions now, also after a restart", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const setSupervised = ({ runs }: InitiativeRunKit, id: InitiativeRunId, supervised: boolean) =>
      runs.move({
        runId: id,
        from: ["first-questions", "running"],
        to: "running",
        values: { supervised },
      });
    const textsOf = ({ store }: InitiativeRunKit, workers: ReadonlyArray<ThreadId>) =>
      Effect.forEach(workers, (threadId) =>
        Effect.map(store.contextFor(threadId), (context) => context!.text),
      );
    const { initiativeId, id, workers } = yield* withRuns(
      (kit) =>
        Effect.gen(function* () {
          const { initiativeId, runId: id } = yield* kit.openRun("team");
          const parent = yield* kit.worker("parent", initiativeId);
          const nested = yield* kit.worker("nested", parent.id);
          const workers = [parent.id, nested.id];
          const unattended = yield* textsOf(kit, workers);
          for (const text of unattended) expect(text).toContain("Never wait for the user");
          yield* kit.store.setInstructions(initiativeId, "Another instruction");
          expect(yield* textsOf(kit, workers)).toEqual(unattended);
          yield* setSupervised(kit, id, true);
          return { initiativeId, id, workers };
        }),
      { databaseLayer },
    );
    yield* withRuns(
      (kit) =>
        Effect.gen(function* () {
          const supervised = yield* textsOf(kit, workers);
          for (const text of supervised) {
            expect(text).toContain("never answers for them");
            expect(text).not.toContain("Never wait for the user");
          }
          yield* kit.store.setInstructions(initiativeId, "A third instruction");
          expect(yield* textsOf(kit, workers)).toEqual(supervised);
          yield* setSupervised(kit, id, false);
          for (const text of yield* textsOf(kit, workers)) {
            expect(text).toContain("Never wait for the user");
            expect(text).not.toContain("never answers for them");
          }
        }),
      { databaseLayer },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an initiative has one open run at a time, and opening it again changes nothing", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, store, createInitiative } = kit;
      const { initiativeId } = yield* createInitiative("cleanup");
      const release = yield* createInitiative("release");
      expect([yield* runs.current(initiativeId), yield* runs.forThread(initiativeId)]).toEqual([
        null,
        null,
      ]);
      const open = (id: string, input: Partial<Parameters<typeof runs.open>[0]> = {}) =>
        runs.open({ runId: runId(id), initiativeId, goal: "Ship it", ...input });

      const missing = open("x", { initiativeId: ThreadId.make("missing") });
      expect(yield* refusal(missing)).toEqual({
        reason: "not-found",
        message: "Initiative not found.",
      });
      for (const [goal, message] of [
        [" \n", "Enter a goal."],
        ["g".repeat(4_001), "The goal can be at most 4,000 characters."],
      ] as const) {
        expect(yield* refusal(open("x", { goal }))).toEqual({ reason: "invalid", message });
      }
      yield* store.setArchiving(initiativeId, true);
      expect(yield* refusal(open("x"))).toEqual({
        reason: "wrong-status",
        message: "This initiative is archived. Unarchive it to continue.",
      });
      yield* store.setArchiving(initiativeId, false);
      yield* store.setPaused(initiativeId, true);
      // Its chat can be archived without the initiative having begun to.
      yield* release.archive;
      expect(yield* refusal(open("x", { initiativeId: release.initiativeId }))).toEqual({
        reason: "wrong-status",
        message: "This initiative is archived. Unarchive it to continue.",
      });

      const goal = "g".repeat(4_000);
      const first = yield* open("first", {
        goal: ` ${goal}\n`,
        questionsUntil: at(5),
        endsAt: at(9),
        defaultBranch: "main",
        startCommit: "abc",
      });
      expect(first).toEqual({
        runId: "first",
        coordinatorThreadId: initiativeId,
        goal,
        state: "first-questions",
        round: 1,
        revision: 0,
        startedAt: at(0),
        activeSince: at(0),
        questionsUntil: at(5),
        endsAt: at(9),
        endedAt: null,
        endReason: null,
        endDetail: null,
        defaultBranch: "main",
        startCommit: "abc",
        supervised: false,
        checkedCommit: null,
        checkedLocalCommit: null,
        checkedOutCommit: null,
        idleAskedAt: null,
        reviewThreadId: null,
        reviewState: null,
        reviewTries: 0,
        reviewCovers: null,
        finish: null,
        createdAt: at(0),
        updatedAt: at(0),
      });
      expect(yield* runs.current(initiativeId)).toEqual(first);

      yield* TestClock.setTime(1_000);
      yield* reach(kit, first.runId, "closed");
      const closed = yield* runs.current(initiativeId);
      expect(closed?.state).toBe("closed");
      expect(yield* open("first", { goal: "Another goal" })).toEqual(closed);
      expect(yield* refusal(open("second"))).toEqual(ALREADY_OPEN);
      const foreign = open("first", { initiativeId: release.initiativeId });
      expect((yield* refusal(foreign)).reason).toBe("invalid");
      expect(yield* runs.current(initiativeId)).toEqual(closed);
      expect(yield* runs.current(release.initiativeId)).toBeNull();

      yield* runs.move({ runId: first.runId, from: ["closed"], to: "ended" });
      yield* runs.move({ runId: first.runId, from: ["ended"], to: "finished" });
      // Of two at once, one opens.
      const attempts = yield* Effect.forEach(
        ["second", "third"],
        (id) =>
          Effect.match(open(id), { onFailure: ({ message }) => message, onSuccess: () => id }),
        { concurrency: "unbounded" },
      );
      const opened = (yield* runs.current(initiativeId))!.runId;
      expect(attempts.toSorted()).toEqual([ALREADY_OPEN.message, opened].toSorted());
      // The last finished run is the one shown, until another opens.
      yield* reach(kit, opened, "finished");
      expect(yield* runs.current(initiativeId)).toMatchObject({ runId: opened, state: "finished" });
      const same = yield* Effect.replicateEffect(open("fourth"), 2, { concurrency: "unbounded" });
      expect(same.map((run) => run.runId)).toEqual(["fourth", "fourth"]);
      expect(yield* runs.current(initiativeId)).toEqual(same[0]);
    }),
  ),
);

/** Where each move leads, to the states in the order of `STATES`. No answer waits for rework. */
const MOVES: Record<State, ReadonlyArray<State | null>> = {
  "first-questions": ["first-questions", "running", "ended", "ended", null, null],
  running: [null, "running", "ended", "ended", null, null],
  ended: [null, "running", "ended", "rework", "finished", "closed"],
  rework: [null, "running", null, "rework", "finished", "closed"],
  finished: [null, null, null, null, null, null],
  closed: [null, "running", "ended", "ended", null, "closed"],
};

it.effect("a run moves only between the states that allow it, or keeps everything", () =>
  withRuns((kit) =>
    Effect.forEach(
      STATES.flatMap((from) =>
        STATES.map((to, column) => [from, to, MOVES[from][column]!] as const),
      ),
      ([from, to, state]) =>
        Effect.gen(function* () {
          const { initiativeId, runId: id } = yield* kit.openRun(`${from} to ${to}`);
          yield* reach(kit, id, from);
          const before = yield* kit.runs.current(initiativeId);
          const values = { endsAt: at(9), ...endValues(from, to) };
          const result = yield* kit.runs
            .move({ runId: id, from: [from], to, values })
            .pipe(Effect.catch(({ reason }) => Effect.succeed(reason)));
          const after = yield* kit.runs.current(initiativeId);
          if (state === null) {
            expect([from, to, result, after]).toEqual([from, to, "wrong-status", before]);
          } else {
            const { revision } = before!;
            expect([from, to, result, after]).toMatchObject([
              from,
              to,
              true,
              { state, endsAt: at(9), revision: revision + 1 },
            ]);
          }
        }),
      { discard: true },
    ),
  ),
);

it.effect("a run that ends goes to rework while an earlier answer still waits for it", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const other = yield* kit.openRun("other");
      const waiting = yield* kit.decide(other.initiativeId);
      yield* kit.setDecision(waiting.decision.decisionId, { rework_state: "waiting" });
      for (const [reworkState, state] of [
        ["waiting", "rework"],
        ["ready", "rework"],
        ["done", "ended"],
        ["kept", "ended"],
        [null, "ended"],
      ] as const) {
        for (const from of ["first-questions", "running", "closed"] as const) {
          for (const to of ["ended", "rework"] as const) {
            const name = `${reworkState} ${from} ${to}`;
            const { initiativeId, runId: id } = yield* kit.openRun(name);
            const { decision } = yield* kit.decide(initiativeId);
            yield* reach(kit, id, from);
            yield* kit.setDecision(decision.decisionId, { rework_state: reworkState });
            const values = endValues(from, to);
            expect(yield* kit.runs.move({ runId: id, from: [from], to, values })).toBe(true);
            expect([name, (yield* kit.runs.current(initiativeId))?.state]).toEqual([name, state]);
          }
        }
      }
    }),
  ),
);

it.effect("a move saves its values, clears what no longer holds, and only one of two wins", () =>
  withRuns(({ runs, openRun }) =>
    Effect.gen(function* () {
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      const current = runs.current(initiativeId);
      yield* runs.move({
        runId: id,
        from: ["first-questions"],
        to: "first-questions",
        values: { questionsUntil: at(5) },
      });
      const opened = yield* current;
      expect(opened?.questionsUntil).toBe(at(5));
      expect(yield* runs.move({ runId: runId("x"), from: [...STATES], to: "running" })).toBe(false);
      expect(yield* runs.move({ runId: id, from: ["running"], to: "ended" })).toBe(false);
      const start = { runId: id, from: ["first-questions"], to: "running" } as const;
      for (const [move, message] of [
        [{ ...start, values: { goal: " " } }, "Enter a goal."],
        [
          { ...start, values: { goal: "g".repeat(4_001) } },
          "The goal can be at most 4,000 characters.",
        ],
        [{ ...start, to: "ended" as const }, expect.any(String)],
      ] as const) {
        expect(yield* refusal(runs.move(move))).toEqual({ reason: "invalid", message });
      }
      expect(yield* current).toEqual(opened);

      yield* TestClock.setTime(1_000);
      const review = { reviewTries: 2, reviewCovers: "hash" };
      yield* runs.move({ ...start, values: { idleAskedAt: at(1), ...review } });
      expect(yield* current).toMatchObject({
        questionsUntil: null,
        idleAskedAt: at(1),
        activeSince: at(0),
        ...review,
      });
      yield* TestClock.setTime(2_000);
      const reasons = ["goal-reached", "end-time"] as const;
      const won = yield* Effect.forEach(
        reasons,
        (reason) =>
          runs.move({
            runId: id,
            from: ["running"],
            to: "ended",
            values: { ended: { reason, detail: `By ${reason}` } },
          }),
        { concurrency: "unbounded" },
      );
      expect(won.toSorted()).toEqual([false, true]);
      const reason = reasons[won.indexOf(true)];
      const ended = { endedAt: at(2), endReason: reason, endDetail: `By ${reason}` };
      expect(yield* current).toMatchObject({ state: "ended", ...ended });

      yield* TestClock.setTime(3_000);
      yield* runs.move({ runId: id, from: ["running", "ended"], to: "closed" });
      expect(yield* current).toMatchObject({ state: "closed", ...ended });
      yield* runs.move({ runId: id, from: ["closed"], to: "ended" });
      expect(yield* current).toMatchObject({ state: "ended", ...ended, activeSince: at(0) });
      yield* runs.move({ runId: id, from: ["ended"], to: "running", values: { goal: " More " } });
      expect(yield* current).toMatchObject({
        goal: "More",
        endedAt: null,
        endReason: null,
        endDetail: null,
        idleAskedAt: null,
        activeSince: at(3),
      });
      for (const [index, from] of (["rework", "closed"] as const).entries()) {
        const second = index + 4;
        yield* TestClock.setTime(second * 1_000);
        const values = endValues("running", "ended");
        yield* runs.move({ runId: id, from: ["running"], to: "ended", values });
        yield* runs.move({ runId: id, from: ["ended"], to: from });
        yield* runs.move({ runId: id, from: [from], to: "running" });
        expect(yield* current).toMatchObject({ endedAt: null, activeSince: at(second) });
      }
    }),
  ),
);

/** A coordinator with workers that have no, one and several tasks, a helper, and a reviewer. */
const withTeam = Effect.fn("withTeam")(function* (kit: InitiativeRunKit) {
  const run = yield* kit.openRun("cleanup");
  const lead = run.initiativeId;
  const idle = (yield* kit.worker("idle", lead)).id;
  const single = (yield* kit.worker("single", lead)).id;
  const several = (yield* kit.worker("several", lead)).id;
  const helper = (yield* kit.worker("helper", single)).id;
  const reviewer = (yield* kit.worker("reviewer", lead)).id;
  const reviewHelper = (yield* kit.worker("review-helper", reviewer)).id;
  yield* run.create("dates", { worker: single });
  yield* run.create("export", { worker: several });
  yield* run.create("import", { worker: several });
  yield* run.create("review", { worker: reviewer });
  yield* kit.runs.move({
    runId: run.runId,
    from: ["first-questions"],
    to: "running",
    values: { reviewThreadId: reviewer, reviewState: "running" },
  });
  return { ...run, lead, idle, single, several, helper, reviewer, reviewHelper };
});

it.effect("T3 adds the worker and its tasks to a decision, and to a pull request", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const team = yield* withTeam(kit);
      const { runs, decide, join } = kit;
      const { lead, idle, single, several, helper, reviewer, reviewHelper } = team;
      const named = (...ids: ReadonlyArray<string>) => ({ taskIds: ids.map(taskId) });
      const cases = [
        ["the coordinator", lead, named("dates", "import"), "agent", null, ["dates", "import"]],
        ["the coordinator, for all", lead, {}, "agent", null, null],
        ["the coordinator, for none", lead, named(), "agent", null, []],
        ["a worker without a task", idle, named("dates"), "agent", idle, null],
        ["a worker with a task", single, named("export", "x"), "agent", single, ["dates"]],
        ["a worker with several", several, {}, "agent", several, ["export", "import"]],
        ["a worker's helper", helper, {}, "agent", single, ["dates"]],
        ["the reviewer", reviewer, named("export"), "reviewer", null, ["export"]],
        ["the reviewer, for all", reviewer, {}, "reviewer", null, null],
        ["the reviewer's helper", reviewHelper, named("export"), "agent", null, null],
      ] as const;
      for (const [question, threadId, input, source, workerThreadId, taskIds] of cases) {
        const { outcome, decision } = yield* decide(threadId, { question, ...input });
        expect([outcome, decision]).toMatchObject([
          "added",
          { ...complete, question, runId: team.runId, threadId, source, workerThreadId, taskIds },
        ]);
      }
      const asT3 = (key: string, input: object) =>
        runs.record({
          threadId: null,
          runId: team.runId,
          source: "t3",
          kind: "problem",
          key,
          question: key,
          ...input,
        });
      expect((yield* asT3("bypassed", named("import"))).decision).toMatchObject({
        source: "t3",
        threadId: null,
        workerThreadId: null,
        taskIds: ["import"],
      });
      expect((yield* asT3("default branch", {})).decision.taskIds).toBeNull();
      const unknown = yield* refusal(
        decide(lead, { ...named("x-1", "dates", "x-2"), question: "New" }),
      );
      expect(unknown.reason).toBe("invalid");
      expect(["x-1", "x-2", "dates"].map((id) => unknown.message.includes(id))).toEqual([
        true,
        true,
        false,
      ]);
      // All at the same moment, still in the order they were made.
      const saved = yield* runs.decisions(team.runId);
      expect(saved.map(({ question }) => question)).toEqual([
        ...cases.map(([question]) => question),
        "bypassed",
        "default branch",
      ]);

      yield* join(helper, 7);
      yield* join(several, 5);
      yield* join(lead, 6);
      yield* team.create("sorting", { worker: single });
      yield* team.update("dates", { worker: null });
      const pullRequests = yield* runs.pullRequests(team.runId);
      expect(
        pullRequests.map((pr) => [pr.number, pr.threadId, pr.taskId, pr.taskIds.toSorted()]),
      ).toEqual([
        [7, single, "dates", ["dates", "sorting"]],
        [5, several, null, ["export", "import"]],
        [6, lead, null, []],
      ]);
      const decisions = yield* runs.decisions(team.runId);
      const madeAs = (question: string) => decisions.find((made) => made.question === question)!;
      expect(madeAs("a worker with a task").taskIds?.toSorted()).toEqual(["dates", "sorting"]);
      const touched = pullRequestsTouched(madeAs("the reviewer's helper"), pullRequests);
      expect(touched.map(({ number }) => number)).toEqual([7, 5, 6]);

      yield* kit.store.setPaused(lead, true);
      const ordinary = yield* kit.createThread("ordinary", projectId);
      const release = yield* kit.createInitiative("release");
      const seen = yield* Effect.forEach(
        [lead, helper, ordinary.id, release.initiativeId],
        runs.forThread,
      );
      const run = { runId: team.runId };
      expect(seen).toMatchObject([
        { run, initiativeId: lead, role: "coordinator", halt: "paused" },
        { run, initiativeId: lead, role: "worker", halt: "paused" },
        null,
        null,
      ]);
    }),
  ),
);

it.effect("a decision touches the pull requests of tasks that its worker got later", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, sql, decide, join } = kit;
      const team = yield* withTeam(kit);
      const { initiativeId, runId: id } = team;
      const reworker = (yield* kit.worker("reworker", team.lead)).id;
      const touched = Effect.fn("touched")(function* (question: string) {
        const decision = (yield* runs.decisions(id)).find((saved) => saved.question === question)!;
        const pullRequests = yield* runs.pullRequests(id);
        return {
          taskIds: decision.taskIds?.toSorted() ?? null,
          touches: pullRequestsTouched(decision, pullRequests).map(
            ({ repository, number }) => `${repository}#${number}`,
          ),
        };
      });
      // The old worker's PR with one on top, and others that a wrong match would add.
      yield* join(team.single, 1, { headBranch: "dates", baseBranch: "main" });
      yield* join(team.lead, 2, { headBranch: "more", baseBranch: "dates" });
      yield* join(team.several, 3);
      yield* join(team.several, 1, { repository: "acme/api" });

      // A new worker reworks the old one's PR, which keeps the old thread and task.
      yield* team.create("rework", { worker: reworker });
      yield* decide(reworker, { question: "How to rework?" });
      // The coordinator's own PR is nobody's, so every decision may be about it.
      expect(yield* touched("How to rework?")).toEqual({
        taskIds: ["rework"],
        touches: ["acme/web#2"],
      });
      const reworked = '{"host":"GitHub.com","repository":"Acme/Web","number":1}';
      const plan = { rework_pr_json: reworked, rework_round: 1 };
      yield* sql`INSERT INTO initiative_task_plans ${sql.insert(
        taskPlanRow({ initiativeId, at: at(0) }, "rework", plan),
      )}`;
      expect(yield* touched("How to rework?")).toEqual({
        taskIds: ["rework"],
        touches: ["acme/web#1", "acme/web#2"],
      });
      const pullRequests = yield* runs.pullRequests(id);
      expect(pullRequests.map(({ taskIds }) => taskIds.toSorted())).toEqual([
        ["dates", "rework"],
        [],
        ["export", "import"],
        ["export", "import"],
      ]);

      // Naming no task isn't the same as leaving the tasks out.
      yield* decide(team.lead, { question: "For none", taskIds: [] });
      expect(yield* touched("For none")).toEqual({ taskIds: [], touches: [] });
      yield* decide(team.lead, { question: "For all" });
      const all = ["acme/web#1", "acme/web#2", "acme/web#3", "acme/api#1"];
      expect(yield* touched("For all")).toEqual({ taskIds: null, touches: all });

      // A worker decides before it gets the task, whose PR another thread made.
      const early = { question: "Which sort order?" };
      expect((yield* decide(team.idle, early)).decision.taskIds).toBeNull();
      expect(yield* touched(early.question)).toEqual({ taskIds: null, touches: all });
      yield* team.update("dates", { worker: team.idle });
      expect(yield* touched(early.question)).toEqual({
        taskIds: ["dates"],
        touches: ["acme/web#1", "acme/web#2"],
      });
      const again = yield* decide(team.idle, early);
      expect(again).toMatchObject({ outcome: "updated", decision: { taskIds: ["dates"] } });
      // What was only read is not saved: without the link, the decision is as it was recorded.
      yield* team.update("dates", { worker: null });
      expect(yield* touched(early.question)).toEqual({ taskIds: null, touches: all });
    }),
  ),
);

it.effect("a pull request keeps every worker and task that ever joined it", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, join, revision } = kit;
      const team = yield* withTeam(kit);
      const { lead, idle, single, several, helper, runId: id } = team;
      const joined = Effect.fn("joined")(function* (threadId: ThreadId) {
        const before = (yield* revision(id))!;
        yield* join(threadId, 1);
        const pr = (yield* runs.pullRequests(id)).find(({ number }) => number === 1);
        expect([pr?.threadId, pr?.taskId]).toEqual([lead, null]);
        return [pr?.workerIds, pr?.taskIds.toSorted(), (yield* revision(id))! - before];
      });
      const three = ["dates", "export", "import"];
      yield* join(several, 3);
      // The reviewer looks at every pull request, so it doesn't count as one of its workers.
      const joiners = [lead, team.reviewer, several, helper, single, idle, lead];
      expect(yield* Effect.forEach(joiners, joined)).toEqual([
        [[], [], 1],
        [[], [], 0],
        [[several], ["export", "import"], 1],
        [[several, single], three, 1],
        [[several, single], three, 0],
        [[several, single, idle], three, 1],
        [[several, single, idle], three, 0],
      ]);
      // What a worker got after it joined counts at once, and is kept from its next join on.
      yield* team.create("sorting", { worker: idle });
      expect((yield* runs.pullRequests(id))[1]?.taskIds.toSorted()).toEqual([...three, "sorting"]);
      const kept = [
        [several, single, idle],
        [...three, "sorting"],
      ];
      expect(yield* joined(idle)).toEqual([...kept, 1]);
      for (const task of kept[1]!) yield* team.update(task, { worker: null });
      expect(yield* joined(idle)).toEqual([...kept, 0]);
      const [first] = yield* runs.pullRequests(id);
      expect([first?.workerIds, first?.taskIds.toSorted()]).toEqual([
        [several],
        ["export", "import"],
      ]);

      yield* join(single, 2);
      // Joined by the reviewer alone, so nobody knows whose it is.
      yield* join(team.reviewer, 4);
      yield* decide(idle);
      const [decision] = yield* runs.decisions(id);
      const touched = pullRequestsTouched(decision!, yield* runs.pullRequests(id));
      expect(touched.map(({ number }) => number)).toEqual([1, 4]);
    }),
  ),
);

it.effect("the same question for other tasks is another decision", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide } = kit;
      const team = yield* withTeam(kit);
      const { lead, idle, single, reviewer, runId: id } = team;
      const of = (question: string) =>
        Effect.map(runs.decisions(id), (all) => all.filter((made) => made.question === question));
      const keyOf = (tasks: ReadonlyArray<string> | null | undefined) =>
        tasks == null ? "all" : tasks.toSorted().join("+") || "none";
      const tasks = (names: ReadonlyArray<string> | null | undefined) =>
        names == null ? {} : { taskIds: names.map(taskId) };
      const sets = [null, [], ["dates"], ["dates", "export"]];
      const cases = [lead, reviewer].flatMap((caller) =>
        Array.from({ length: 2 ** sets.length }, (_, mask) =>
          sets.filter((__, bit) => (mask & (1 << bit)) !== 0),
        ).flatMap((saved) =>
          [undefined, [], ["dates"], ["export", "dates"]].map(
            (passed) => [caller, saved, passed] as const,
          ),
        ),
      );
      const outcomes: Array<unknown> = [];
      const expected: Array<unknown> = [];
      for (const [caller, saved, passed] of cases) {
        const name = `${caller}: [${saved.map(keyOf).join(", ")}], ${passed && keyOf(passed)}`;
        for (const names of saved) {
          yield* decide(caller, { question: name, choice: "Old", ...tasks(names) });
        }
        const result = yield* decide(caller, {
          question: name,
          choice: "New",
          ...tasks(passed),
        }).pipe(
          Effect.map(({ outcome, replaced }) => [outcome, replaced]),
          Effect.catch(({ reason, message }) => Effect.succeed([reason, message])),
        );
        const rows = (yield* of(name)).map(({ taskIds, choice }) => `${keyOf(taskIds)}: ${choice}`);
        outcomes.push([name, result, rows]);

        const before = saved.map(keyOf);
        const target = passed === undefined && before.length === 1 ? before[0]! : keyOf(passed);
        const old = before.map((key) => `${key}: Old`);
        const several = "You saved this question for different tasks. Pass the id or the tasks.";
        expected.push(
          passed === undefined && before.length > 1
            ? [name, ["invalid", several], old]
            : before.includes(target)
              ? [
                  name,
                  ["updated", "Old"],
                  before.map((key) => `${key}: ${key === target ? "New" : "Old"}`),
                ]
              : [name, ["added", null], [...old, `${target}: New`]],
        );
      }
      expect(outcomes).toEqual(expected);

      // What a worker names is ignored, so it can't make another decision of it.
      for (const names of [undefined, [], ["export"], ["dates"]]) {
        yield* decide(single, { question: "By a worker", ...tasks(names) });
      }
      expect(yield* of("By a worker")).toMatchObject([{ taskIds: ["dates"] }]);
      // An agent that answers a question T3 caught often repeats its text instead of its id.
      const ask = (threadId: ThreadId, question: string, requestId: string) =>
        runs.record({
          threadId,
          source: "question",
          request: { ...request, requestId },
          question,
        });
      const shownFor = (question: string) =>
        Effect.map(of(question), (all) =>
          all.map(({ source, taskIds, choice }) => `${source}, ${keyOf(taskIds)}: ${choice}`),
        );
      yield* ask(single, "Caught?", "1");
      yield* decide(single, { question: " caught? ", choice: "A" });
      expect(yield* shownFor("Caught?")).toEqual(["question, dates: A"]);
      yield* ask(lead, "Led?", "2");
      yield* decide(lead, { question: "Led?", choice: "A", ...tasks(["dates"]) });
      yield* decide(lead, { question: "Led?", choice: "B", ...tasks(["export"]) });
      yield* decide(lead, { question: "Led?", choice: "C", ...tasks(["dates"]) });
      expect(yield* shownFor("Led?")).toEqual(["question, dates: C", "agent, export: B"]);
      yield* ask(lead, "Twice?", "3");
      yield* ask(lead, "Twice?", "4");
      yield* decide(lead, { question: "Twice?", choice: "A" });
      expect(yield* shownFor("Twice?")).toEqual(["question, all: null", "question, all: A"]);
      // Leaving it to the user takes no choice, and is an item of its own.
      yield* ask(lead, "Publish it?", "6");
      const leave = { threadId: lead, source: "agent", question: "Publish it?" } as const;
      for (const outcome of ["added", "updated"]) {
        const left = yield* runs.record({ ...leave, kind: "left-for-you" });
        expect([left.outcome, left.decision.kind]).toEqual([outcome, "left-for-you"]);
      }
      expect(yield* shownFor("Publish it?")).toEqual(["question, all: null", "agent, all: null"]);
      // With its id, the question itself becomes the user's.
      yield* ask(lead, "Which key?", "8");
      const [secret] = yield* of("Which key?");
      const needsUser = yield* runs.record({
        threadId: lead,
        source: "agent",
        id: secret!.decisionId,
        kind: "left-for-you",
      });
      expect([needsUser.outcome, needsUser.decision.kind]).toEqual(["updated", "left-for-you"]);
      expect(yield* shownFor("Which key?")).toEqual(["question, all: null"]);
      // Deciding in the same words means the question, whatever was left to the user before.
      const publish = (choice: string) => decide(lead, { question: "Publish it?", choice });
      expect((yield* publish("A")).decision.source).toBe("question");
      expect((yield* publish("B")).replaced).toBe("A");
      yield* runs.record({ ...leave, kind: "left-for-you" });
      expect(yield* shownFor("Publish it?")).toEqual(["question, all: B", "agent, all: null"]);
      const [asked, left] = yield* of("Publish it?");
      yield* kit.setDecision(asked!.decisionId, { answer: "keep" });
      expect((yield* publish("C")).outcome).toBe("answered");
      expect(yield* of("Publish it?")).toMatchObject([{ choice: "B" }, left!]);
      // The item left to the user doesn't hide that a decision for other tasks could be meant.
      yield* runs.record({ ...leave, question: "Which?", kind: "left-for-you" });
      yield* decide(lead, { question: "Which?", choice: "A", ...tasks(["dates"]) });
      yield* ask(lead, "Which?", "7");
      const unclear = yield* Effect.flip(decide(lead, { question: "Which?", choice: "B" }));
      expect(unclear.reason).toBe("invalid");
      expect(yield* shownFor("Which?")).toEqual([
        "agent, all: null",
        "agent, dates: A",
        "question, all: null",
      ]);
      yield* ask(lead, "Elsewhere?", "5");
      yield* decide(idle, { question: "Elsewhere?", choice: "A" });
      expect(yield* shownFor("Elsewhere?")).toEqual(["question, all: null", "agent, all: A"]);
      // The reviewer's thread may have decided before it became the reviewer.
      yield* decide(idle, { question: "Before the review" });
      const values = { reviewThreadId: idle };
      yield* runs.move({ runId: id, from: ["running"], to: "running", values });
      expect((yield* decide(idle, { question: "Before the review" })).outcome).toBe("updated");
    }),
  ),
);

it.effect("a new decision never takes the place of one whose question or tasks were changed", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide } = kit;
      const { lead, runId: id } = yield* withTeam(kit);
      const named = (task: string) => ({ taskIds: [taskId(task)] });
      const save = (choice: string) => decide(lead, { ...named("dates"), choice });
      const change = (
        { decision }: Effect.Success<ReturnType<typeof decide>>,
        input: Partial<Parameters<typeof runs.record>[0]>,
      ) => runs.record({ threadId: lead, source: "agent", id: decision.decisionId, ...input });
      const first = yield* save("A");
      yield* change(first, named("export"));
      const second = yield* save("B");
      yield* change(second, named("import"));
      const third = yield* save("C");
      yield* change(third, { question: "Which calendar?" });
      const fourth = yield* save("D");
      const again = yield* save("E");
      expect([second, third, fourth, again].map(({ outcome }) => outcome)).toEqual([
        "added",
        "added",
        "added",
        "updated",
      ]);
      const ids = [first, second, third, fourth].map(({ decision }) => decision.decisionId);
      expect(again.decision.decisionId).toBe(ids[3]);
      expect(new Set(ids).size).toBe(4);
      const { question } = complete;
      expect(yield* runs.decisions(id)).toMatchObject([
        { decisionId: ids[0], question, choice: "A", ...named("export") },
        { decisionId: ids[1], question, choice: "B", ...named("import") },
        { decisionId: ids[2], question: "Which calendar?", choice: "C", ...named("dates") },
        { decisionId: ids[3], question, choice: "E", ...named("dates") },
      ]);
    }),
  ),
);

it.effect("saving a decision again changes what was passed, until the user answered it", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, revision } = kit;
      const team = yield* withTeam(kit);
      const added = yield* decide(team.single, { evidence: "Ran it" });
      const { decision } = added;
      expect(added).toMatchObject({
        outcome: "added",
        decision: { round: 1, important: true, kind: "decision", answer: null, createdAt: at(0) },
      });
      const before = (yield* revision(team.runId))!;
      yield* TestClock.setTime(1_000);
      const again = { question: " WHICH library\nparses dates? " };
      const same = yield* decide(team.single, { question: complete.question });
      expect([same, yield* revision(team.runId)]).toEqual([
        { outcome: "updated", decision, replaced: null },
        before,
      ]);
      yield* runs.move({
        runId: team.runId,
        from: ["running"],
        to: "running",
        values: { round: 2 },
      });
      // Only a change brings it into the round whose questions the user is asked.
      expect((yield* decide(team.single)).decision.round).toBe(1);
      const byText = yield* runs.record({
        threadId: team.single,
        source: "agent",
        ...again,
        choice: "Luxon",
      });
      expect(byText).toMatchObject({ outcome: "updated", replaced: "Temporal" });
      expect(byText.decision).toMatchObject({
        ...complete,
        question: byText.decision.question,
        choice: "Luxon",
        decisionId: decision.decisionId,
        evidence: `${ABOUT_IN_EVIDENCE}\n\nRan it`,
        round: 2,
        createdAt: at(0),
        updatedAt: at(1),
      });
      // Another thread may change it by its id, and it stays the first thread's.
      const id = decision.decisionId;
      const byId = yield* runs.record({
        threadId: team.idle,
        source: "agent",
        id,
        important: false,
      });
      expect(byId).toEqual({
        outcome: "updated",
        decision: { ...byText.decision, important: false },
        replaced: null,
      });
      expect(yield* revision(team.runId)).toBe(before + 3);

      yield* kit.setDecision(id, { answer: "change", answer_text: "Day.js" });
      const answered = yield* decide(team.single, { id, choice: "Moment" });
      expect(answered).toEqual({
        outcome: "answered",
        decision: { ...byId.decision, answer: "change", answerText: "Day.js" },
        replaced: null,
      });
      expect(yield* runs.decisions(team.runId)).toEqual([answered.decision]);
      expect(yield* revision(team.runId)).toBe(before + 3);

      const unknownId = {
        reason: "not-found",
        message: "There is no decision with this id in this run.",
      };
      const other = yield* kit.openRun("release");
      expect(yield* refusal(decide(other.initiativeId, { id }))).toEqual(unknownId);
      const invented = InitiativeRunDecisionId.make("x");
      expect(yield* refusal(decide(team.single, { id: invented }))).toEqual(unknownId);
      expect(yield* runs.decisions(other.runId)).toEqual([]);

      const retry = decide(team.single, { question: "Which format?" });
      const twice = yield* Effect.replicateEffect(retry, 2, { concurrency: "unbounded" });
      expect(twice.map(({ outcome }) => outcome).toSorted()).toEqual(["added", "updated"]);
      expect((yield* decide(team.several)).outcome).toBe("added");
      expect(yield* runs.decisions(team.runId)).toHaveLength(3);
    }),
  ),
);

it.effect("an unanswered item that changes belongs to the round it changed in", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const question = "Which?";
      const sources = [
        { ...complete, ...about, threadId, source: "agent" },
        { threadId, source: "question", request, question },
        { threadId: null, runId: id, source: "t3", kind: "problem", key: "bypassed", question },
      ] as const;
      for (const [index, source] of sources.entries()) {
        const round = Effect.fn("round")(function* (evidence: string, now: number) {
          const from = ["first-questions"] as const;
          yield* runs.move({ runId: id, from, to: from[0], values: { round: now } });
          return (yield* runs.record({ ...source, evidence })).decision;
        });
        const first = 3 * index + 1;
        const { decisionId } = yield* round("Seen", first);
        expect((yield* round("Seen", first + 1)).round).toBe(first);
        expect((yield* round("Seen again", first + 2)).round).toBe(first + 2);
        yield* kit.setDecision(decisionId, { answer: "keep" });
        expect((yield* round("Once more", first + 3)).round).toBe(first + 2);
      }
    }),
  ),
);

it.effect("a decision about one pull request keeps which, however it was written", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const team = yield* withTeam(kit);
      const url = "https://git.acme.dev:8443/acme/web/pulls/7";
      const cases = [
        [{ host: " GitHub.com", repository: "Acme/Web" }, "github.com"],
        [{ host: "git.acme.dev", repository: "acme/web", url }, "git.acme.dev:8443"],
      ] as const;
      yield* kit.join(team.single, 7);
      yield* kit.join(team.several, 5);
      for (const [key, host] of cases) {
        const { decision } = yield* runs.record({
          threadId: null,
          runId: team.runId,
          source: "t3",
          kind: "problem",
          key: host,
          question: "Could not mark it ready",
          pullRequestKey: { ...key, number: 7 },
        });
        expect(decision.prKey).toEqual({ host, repository: "acme/web", number: 7 });
      }
      const [first] = yield* runs.decisions(team.runId);
      const touched = pullRequestsTouched(first!, yield* runs.pullRequests(team.runId));
      expect(touched.map(({ number }) => number)).toEqual([7]);
    }),
  ),
);

it.effect("a pull request stays above every one it ever stood on", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, join } = kit;
      const team = yield* withTeam(kit);
      const key = { runId: team.runId, host: "github.com", repository: "acme/web" };
      yield* join(team.idle, 1, { headBranch: "one", baseBranch: "main" });
      yield* join(team.single, 2, { headBranch: "two", baseBranch: "one" });
      yield* join(team.several, 3, { headBranch: "three", baseBranch: "two" });
      yield* decide(team.single);
      const touched = Effect.gen(function* () {
        const [decision] = yield* runs.decisions(team.runId);
        const prs = yield* runs.pullRequests(team.runId);
        return pullRequestsTouched(decision!, prs).map(({ number }) => number);
      });
      expect(yield* touched).toEqual([2, 3]);
      // The host moves what stood on a merged pull request to that one's base.
      for (const [baseBranch, belowNumber] of [
        ["one", 1],
        ["two", 2],
        ["one", 1],
        ["main", 1],
      ] as const) {
        const moved = yield* runs.updatePullRequest({ ...key, number: 3 }, { baseBranch });
        expect(moved).toMatchObject({ belowNumber, belowNumbers: [2, 1] });
        expect(yield* touched).toEqual([2, 3]);
      }
      // Two can come from one branch, so a third on it can have the work of either.
      yield* join(team.lead, 4, { headBranch: "one", baseBranch: "main" });
      const both = yield* join(team.lead, 5, { headBranch: "five", baseBranch: "one" });
      expect(both).toMatchObject({ belowNumber: 4, belowNumbers: [1, 4] });
    }),
  ),
);

it.effect("an agent can't move a decision out of sight whose rework waits for the user", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, setDecision } = kit;
      const { lead, idle, single, runId: id } = yield* withTeam(kit);
      const named = { taskIds: [taskId("dates")] };
      const { decision } = yield* decide(lead, named);
      const states = [null, "waiting", "ready"] as const;
      for (const [index, rework] of states.entries()) {
        const { decisionId } = decision;
        yield* setDecision(decisionId, {
          rework_state: rework,
          important: "1",
          task_ids_json: JSON.stringify(named.taskIds),
        });
        const change = { id: decisionId, choice: `Rework ${index}`, important: false, taskIds: [] };
        const hidden = { choice: change.choice, important: false, taskIds: [] };
        const kept = { choice: change.choice, important: true, ...named };
        expect((yield* decide(lead, change)).decision).toMatchObject(
          rework === null ? hidden : kept,
        );
      }
      // Another agent can't either, and its choice is still saved.
      const other = { id: decision.decisionId, choice: "Luxon", important: false };
      for (const threadId of [idle, single]) {
        expect((yield* decide(threadId, other)).decision).toMatchObject({
          choice: "Luxon",
          important: true,
          ...named,
        });
      }
      // It can still bring a small one to the user.
      for (const raised of [{ important: true }, { confidence: "low" }] as const) {
        const { decisionId } = decision;
        yield* setDecision(decisionId, { important: "0", confidence: "high" });
        const surer = yield* decide(lead, { id: decisionId, choice: "Surer", important: false });
        expect(surer.decision.important).toBe(false);
        const saved = yield* decide(lead, { id: decisionId, choice: "Day.js", ...raised });
        expect(saved.decision.important).toBe(true);
      }
      expect(yield* runs.decisions(id)).toHaveLength(1);
    }),
  ),
);

it.effect("a pull request on a host with a port is found by its URL", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, join } = kit;
      const { initiativeId, runId: id } = yield* kit.openRun("cleanup");
      const url = "https://git.acme.dev:8443/acme/web/pulls/7";
      const repository = { host: "git.acme.dev", repository: "acme/web" };
      const ported = { ...repository, host: "git.acme.dev:8443" };
      expect(yield* join(initiativeId, 7, { ...repository, url })).toMatchObject(ported);
      const outcomes = yield* Effect.forEach([ported, { ...repository, url }, repository], (key) =>
        Effect.all([
          Effect.map(runs.held(key), (held) => held.map(({ number }) => number)),
          Effect.map(
            runs.updatePullRequest({ runId: id, number: 7, ...key }, { userReadied: true }),
            (updated) => updated?.host ?? null,
          ),
        ]),
      );
      expect(outcomes).toEqual([
        [[7], ported.host],
        [[7], ported.host],
        [[], null],
      ]);
    }),
  ),
);

it.effect("an agent can turn what is left for the user into a decision, but not back", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId: initiativeId, source: "agent", ...about } as const;
      const gone = "Nobody can bring it back.";
      const others = {
        reason: "New",
        confidence: "low",
        undoable: false,
        consequence: gone,
      } as const;
      const { reason: _, ...noReason } = others;
      const { confidence: __, ...noConfidence } = others;
      const { undoable: ___, consequence: ____, ...noUndoable } = others;
      const known = { reason: "Old", confidence: "medium", undoable: true } as const;
      const existing = [
        { ...complete, kind: "decision" },
        { kind: "left-for-you" },
        { kind: "left-for-you", ...known },
      ] as const;
      const kinds = [{}, { kind: "decision" }, { kind: "left-for-you" }] as const;
      const choices = [{}, { choice: " " }, { choice: "Luxon" }] as const;
      const cases = existing.flatMap((saved) =>
        kinds.flatMap((kind) =>
          choices.flatMap((choice) =>
            [others, {}, noReason, noConfidence, noUndoable].map(
              (rest) => [saved, { ...kind, ...choice, ...rest }] as const,
            ),
          ),
        ),
      );
      const fields = ["choice", "reason", "confidence", "undoable"] as const;
      const nothing = { choice: null, reason: null, confidence: null, undoable: null };
      for (const [index, [saved, input]] of cases.entries()) {
        const { choice, ...rest } = { kind: undefined, choice: undefined, ...input };
        // Whether a blank choice counts as passed makes no difference to a finished decision.
        if (choice === " " && rest.kind === undefined && saved.kind === "left-for-you") continue;
        const { decision } = yield* runs.record({
          ...agent,
          ...saved,
          question: `Question ${index}`,
        });
        const before = yield* runs.decisions(id);
        const result = yield* runs
          .record({ ...agent, id: decision.decisionId, ...input })
          .pipe(Effect.catch(({ reason, message }) => Effect.succeed({ reason, message })));
        const after = (yield* runs.decisions(id)).at(-1)!;

        const { kind: _kind, consequence, ...given } = { consequence: undefined, ...rest };
        const merged = {
          ...nothing,
          ...saved,
          ...given,
          ...(choice === "Luxon" ? { choice } : {}),
        };
        const missing = fields.filter((field) => merged[field] === null);
        const decides = rest.kind === "decision" || (rest.kind === undefined && choice === "Luxon");
        const name = JSON.stringify([saved, input]);
        if (saved.kind === "decision" && rest.kind === "left-for-you") {
          const message =
            "A decision can't become something left for the user. Save that as a new item with a differently worded question.";
          expect([name, result]).toEqual([name, { reason: "invalid", message }]);
          expect([name, after]).toEqual([name, before.at(-1)]);
        } else if (saved.kind === "left-for-you" && decides && missing.length > 0) {
          expect([name, result]).toMatchObject([name, { reason: "invalid" }]);
          const { message } = result as { readonly message: string };
          expect([name, fields.filter((field) => message.includes(field))]).toEqual([
            name,
            missing,
          ]);
          expect([name, after]).toEqual([name, before.at(-1)]);
        } else {
          const kind = decides ? "decision" : saved.kind;
          const { question } = decision;
          const start = consequence === undefined ? [] : [`Can't be undone later: ${gone}`];
          const reason = [...start, ...(merged.reason === null ? [] : [merged.reason])].join(
            "\n\n",
          );
          expect([name, after]).toMatchObject([
            name,
            { ...merged, reason: reason || null, question, kind },
          ]);
        }
      }
    }),
  ),
);

const CONSEQUENCE = "Everyone gets it, and nobody can take it back.";
const withStart = (reason: string, consequence = CONSEQUENCE) =>
  `Can't be undone later: ${consequence}\n\n${reason}`;
/** A reversible step that its agent wasn't allowed to take. */
const step = {
  kind: "permission",
  question: "Install the skill on this computer",
  choice: "skill.patch in my worktree",
  reason: "The skill folder is outside my worktree",
  undoable: true,
} as const;

it.effect("E2: a one-way decision is saved only with what can't be undone later", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, setDecision } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId, source: "agent", ...about } as const;
      const { undoable: _, ...unsaid } = complete;
      const said = { consequence: CONSEQUENCE };
      type Input = Parameters<typeof runs.record>[0];
      type Case = readonly [
        saved: "new" | "two-way" | "one-way" | "one-way, saved before this was asked",
        input: Partial<Input>,
        result:
          | { readonly missing: string }
          | { readonly reason: string; readonly required: boolean },
      ];
      const oneWay = { ...complete, undoable: false };
      const before = "one-way, saved before this was asked";
      const cases: ReadonlyArray<Case> = [
        ["new", oneWay, { missing: "consequence" }],
        ["new", { ...oneWay, consequence: " \n" }, { missing: "consequence" }],
        ["new", { ...oneWay, ...said }, { reason: withStart("Built in"), required: true }],
        ["new", complete, { reason: "Built in", required: false }],
        ["new", { ...complete, consequence: " " }, { reason: "Built in", required: false }],
        // It can't be both.
        ["new", { ...complete, ...said }, { missing: "undoable" }],
        ["new", unsaid, { missing: "undoable" }],
        ["new", { ...complete, reason: withStart("Small") }, { missing: "undoable" }],
        ["new", { ...unsaid, ...said }, { missing: "undoable" }],
        ["one-way", { choice: "Luxon" }, { reason: withStart("Built in"), required: true }],
        ["one-way", { reason: "Small" }, { missing: "consequence" }],
        ["one-way", { reason: "Small", ...said }, { reason: withStart("Small"), required: true }],
        [
          "one-way",
          { consequence: "Old\n\nlinks  break." },
          { reason: withStart("Built in", "Old links break."), required: true },
        ],
        ["one-way", { undoable: true }, { reason: "Built in", required: false }],
        ["one-way", { undoable: true, reason: "Small" }, { reason: "Small", required: false }],
        ["two-way", { undoable: false }, { missing: "consequence" }],
        [
          "two-way",
          { undoable: false, ...said },
          { reason: withStart("Built in"), required: true },
        ],
        [before, { choice: "Luxon" }, { missing: "consequence" }],
        [before, { choice: "Luxon", ...said }, { reason: withStart("Built in"), required: true }],
      ];
      for (const [index, [saved, input, result]] of cases.entries()) {
        const question = `Question ${index}?`;
        const isNew = saved === "new";
        const first = isNew
          ? undefined
          : yield* runs.record({
              ...agent,
              ...complete,
              question,
              ...(saved === "one-way" ? { undoable: false, ...said } : {}),
            });
        const of = first?.decision.decisionId;
        if (saved === before) yield* setDecision(of!, { undoable: "0" });
        const had = yield* runs.decisions(id);
        const change = runs.record({
          ...agent,
          ...input,
          ...(of === undefined ? { question } : { id: of }),
        });
        const name = `${index}: ${saved}`;
        if ("missing" in result) {
          const refused = yield* refusal(change);
          expect([name, refused]).toEqual([
            name,
            { reason: "invalid", message: expect.stringContaining(result.missing) },
          ]);
          expect([name, yield* runs.decisions(id)]).toEqual([name, had]);
          continue;
        }
        const { decision } = yield* change;
        expect([name, decision.reason]).toEqual([name, result.reason]);
        expect([name, isAnswerRequired(decision)]).toEqual([name, result.required]);
      }
      const long = { ...oneWay, question: "Long?", consequence: "x".repeat(2_001) };
      expect(yield* refusal(runs.record({ ...agent, ...long }))).toMatchObject({
        message: "The consequence can be at most 2,000 characters.",
      });
    }),
  ),
);

it.effect("E3 and E6: only a prepared step that can be undone is saved as a permission", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId, source: "agent", ...about } as const;
      const { undoable: _, ...unsaid } = step;
      const oneWay = expect.stringMatching(/decision with undoable false and consequence/u);
      for (const [input, message] of [
        [{ ...step, undoable: false }, oneWay],
        [unsaid, oneWay],
        [{ ...step, undoable: false, consequence: CONSEQUENCE, group: "Skills" }, oneWay],
        [{ ...step, consequence: CONSEQUENCE }, oneWay],
        [{ ...step, choice: " " }, expect.stringContaining("choice")],
        [{ ...step, reason: "" }, expect.stringContaining("reason")],
        [{ ...step, group: "g".repeat(301) }, expect.stringContaining("300")],
        // A group is allowed with one click, so nothing else can be in one.
        [
          { ...complete, undoable: false, consequence: CONSEQUENCE, group: "Skills" },
          expect.stringContaining("group"),
        ],
      ] as const) {
        expect(yield* refusal(runs.record({ ...agent, ...input }))).toEqual({
          reason: "invalid",
          message,
        });
      }
      expect(yield* runs.decisions(id)).toEqual([]);

      const { decision } = yield* runs.record({ ...agent, ...step, group: "  Skills \n" });
      const { kind: __, ...prepared } = step;
      expect(decision).toMatchObject({ ...prepared, header: "Skills" });
      const { decision: alone } = yield* runs.record({ ...agent, ...step, question: "Link it" });
      for (const saved of [decision, alone]) {
        expect(isPermission(saved)).toBe(true);
        expect(isAnswerRequired(saved)).toBe(false);
      }

      // Updated by id or by its question, it stays one, also when only its choice is passed.
      const again = { id: decision.decisionId } as const;
      for (const [input, saved] of [
        [
          { ...again, choice: "link.sh" },
          { choice: "link.sh", header: "Skills" },
        ],
        [{ question: step.question, choice: "link2.sh" }, { choice: "link2.sh" }],
        [
          { ...again, kind: "permission", reason: "New" },
          { choice: "link2.sh", reason: "New" },
        ],
        [{ ...again, group: "Tools" }, { header: "Tools" }],
      ] as const) {
        const updated = yield* runs.record({ ...agent, ...input });
        expect(updated.outcome).toBe("updated");
        expect(updated.decision).toMatchObject({ decisionId: decision.decisionId, ...saved });
        expect(isPermission(updated.decision)).toBe(true);
      }
      const kept = yield* runs.decisions(id);
      for (const input of [
        { ...again, undoable: false },
        { ...again, undoable: false, consequence: CONSEQUENCE },
        { ...again, kind: "decision" },
        { ...complete, question: step.question, kind: "decision" },
      ] as const) {
        expect((yield* refusal(runs.record({ ...agent, ...input }))).reason).toBe("invalid");
      }
      expect(yield* runs.decisions(id)).toEqual(kept);
      // It turns out to need a password.
      const left = yield* runs.record({ ...agent, ...again, kind: "left-for-you" });
      expect(left.decision.kind).toBe("left-for-you");
      expect(isPermission(left.decision)).toBe(false);
    }),
  ),
);

it.effect("what is left for the user never becomes a permission by itself", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId, source: "agent", ...about } as const;
      // As an agent could save it before there were permissions, and still can.
      const { decision } = yield* runs.record({ ...agent, ...step, kind: "left-for-you" });
      yield* runs.record({
        ...agent,
        id: decision.decisionId,
        kind: "left-for-you",
        reason: "New",
      });
      const [left] = yield* runs.decisions(id);
      expect(left).toMatchObject({ kind: "left-for-you", choice: step.choice, undoable: true });
      expect(isPermission(left!)).toBe(false);
      // What can't be undone isn't lost when it is the user's to do.
      const sent = { ...agent, kind: "left-for-you", question: "Send the email" } as const;
      expect(
        (yield* runs.record({ ...sent, consequence: "Mail stays sent." })).decision.reason,
      ).toBe("Can't be undone later: Mail stays sent.");
    }),
  ),
);

it.effect("a decision, or a question T3 caught, can't become a permission", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId, source: "agent", ...about } as const;
      const question = "May I install the skill?";
      const caught = { threadId, source: "question", request, question } as const;
      const asked = (yield* runs.record(caught)).decision;
      const decided = (yield* runs.record({ ...agent, ...complete })).decision;
      const saved = yield* runs.decisions(id);
      for (const input of [
        { id: asked.decisionId },
        { question },
        { id: decided.decisionId },
        { question: complete.question },
      ]) {
        const { question: _, ...rest } = step;
        expect(yield* refusal(runs.record({ ...agent, ...rest, ...input }))).toEqual({
          reason: "invalid",
          message: expect.stringContaining("new item"),
        });
      }
      expect(yield* runs.decisions(id)).toEqual(saved);
      // E10: nobody said whether it can be undone.
      expect(isAnswerRequired(saved[0]!)).toBe(true);
      // Nor after its agent left it to the user.
      const left = { id: asked.decisionId, kind: "left-for-you" } as const;
      expect((yield* runs.record({ ...agent, ...left })).decision.kind).toBe("left-for-you");
      const { question: _, ...rest } = step;
      const again = runs.record({ ...agent, ...rest, id: asked.decisionId });
      expect(yield* refusal(again)).toMatchObject({ reason: "invalid" });
    }),
  ),
);

it.effect("E9: only the independent check can weaken what it found", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { lead, single, reviewer, runId: id } = yield* withTeam(kit);
      const found = (yield* runs.record({
        ...complete,
        ...about,
        threadId: reviewer,
        source: "agent",
        undoable: false,
        consequence: CONSEQUENCE,
        taskIds: [taskId("dates")],
      })).decision;
      expect(found).toMatchObject({ source: "reviewer", undoable: false });
      const change = (threadId: ThreadId, input: object) =>
        runs.record({ threadId, source: "agent", id: found.decisionId, ...input });
      const weaker = [
        { undoable: true },
        { kind: "left-for-you" },
        { kind: "permission", undoable: true },
        { question: "Which color?" },
        { choice: "Luxon" },
        { consequence: "Nothing much." },
        { options: [judged(complete.choice, { recommended: true }), judged("Luxon")] },
        { reason: "Fine", consequence: "Nothing much." },
      ];
      for (const threadId of [lead, single]) {
        for (const input of weaker) {
          const name = JSON.stringify(input);
          expect([name, (yield* refusal(change(threadId, input))).reason]).toEqual([
            name,
            "invalid",
          ]);
        }
      }
      expect((yield* refusal(change(lead, { taskIds: [] }))).reason).toBe("invalid");
      expect(yield* runs.decisions(id)).toEqual([found]);
      expect(isAnswerRequired(found)).toBe(true);

      // What takes nothing away is still saved.
      const same = { choice: complete.choice, undoable: false, taskIds: [taskId("dates")] };
      expect((yield* change(lead, { ...same, evidence: "Checked" })).decision).toEqual({
        ...found,
        evidence: `${ABOUT_IN_EVIDENCE}\n\nChecked`,
        updatedAt: expect.any(String),
      });
      expect((yield* change(reviewer, { undoable: true })).decision).toMatchObject({
        undoable: true,
        reason: complete.reason,
      });
    }),
  ),
);

it.effect("E6: options are saved only when the user can choose among them", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const temporal = judged("Temporal", { change: "none" });
      const luxon = judged("Luxon", { recommended: true });
      const two = [temporal, luxon];
      const counts = "Pass 2-4 options.";
      const recommends = "Set recommended to true for exactly one option.";
      const notListed = "choice has to be the label of one of the options";
      const cases: ReadonlyArray<
        readonly [
          name: string,
          input: Parameters<typeof decide>[1],
          refusals: ReadonlyArray<string>,
        ]
      > = [
        ["two", { options: two }, []],
        ["none", { options: [] }, []],
        ["one", { options: [{ ...temporal, recommended: true }] }, [counts]],
        ["four", { options: [...two, judged("A"), judged("B")] }, []],
        ["five", { options: [...two, judged("A"), judged("B"), judged("C")] }, [counts]],
        ["none recommended", { options: [temporal, judged("Luxon")] }, [recommends]],
        ["two recommended", { options: [{ ...temporal, recommended: true }, luxon] }, [recommends]],
        ["recommended by name", { options: [temporal, judged("Luxon (Recommended)")] }, []],
        ["the same twice", { options: [...two, judged("Luxon (Recommended)")] }, ["its own label"]],
        ["another choice", { options: two, choice: "Moment" }, [notListed]],
        ["a longer choice", { options: two, choice: "Temporal, for now" }, [notListed]],
        ["the choice in capitals", { options: two, choice: "TEMPORAL" }, [notListed]],
        [
          "two that differ in case",
          {
            options: [judged("rm -r", { recommended: true }), judged("rm -R", { change: "none" })],
            choice: "rm -R",
          },
          [],
        ],
        [
          "a size for what is built",
          { options: [{ ...temporal, change: "small" }, luxon] },
          ['change of "Temporal" has to be none'],
        ],
        ...(["rationale", "pros", "cons", "risks", "assumptions"] as const).map(
          (field) =>
            [
              `no ${field}`,
              { options: [temporal, { ...luxon, [field]: " " }] },
              [`Option "Luxon" has no ${field}.`],
            ] as const,
        ),
        [
          "older ones without details",
          { options: [{ label: "Temporal", description: "" }, luxon] },
          ['Option "Temporal" has no change, verdict, rationale, pros, cons, risks, assumptions.'],
        ],
        // All at once, so that the next try can be the last.
        [
          "everything wrong",
          { context: "", reason: " ", options: [{ ...temporal, cons: "" }], choice: "Moment" },
          [
            "Missing: context, reason.",
            counts,
            'Option "Temporal" has no cons.',
            recommends,
            notListed,
          ],
        ],
      ];
      for (const [name, input, refusals] of cases) {
        const before = yield* runs.decisions(id);
        const saving = decide(threadId, { question: `${name}?`, ...input });
        if (refusals.length === 0) {
          expect((yield* saving).decision.options).toEqual(input!.options);
          continue;
        }
        const { reason, message } = yield* refusal(saving);
        expect([name, reason]).toEqual([name, "invalid"]);
        for (const part of refusals)
          expect([name, message]).toEqual([name, expect.stringContaining(part)]);
        // And nothing that isn't wrong.
        const others = [counts, recommends, notListed, "Missing:"].filter(
          (part) => !refusals.some((refused) => refused.startsWith(part)),
        );
        for (const part of others)
          expect([name, message]).not.toEqual([name, expect.stringContaining(part)]);
        expect(yield* runs.decisions(id)).toEqual(before);
      }

      const agent = { threadId, source: "agent" } as const;
      const { decision } = yield* decide(threadId, {
        options: two,
        evidence: "Ran it",
        gaps: "Size",
      });
      const again = { ...agent, id: decision.decisionId };
      expect((yield* refusal(runs.record({ ...again, choice: "Moment" }))).message).toContain(
        notListed,
      );
      expect((yield* runs.record({ ...again, choice: "Luxon" })).decision).toMatchObject({
        choice: "Luxon",
        options: two,
      });
      // Each of these three stays until it is passed itself.
      const parts = (context: string, gaps: string | null, evidence: string) =>
        [
          `What this is about: ${context}`,
          ...(gaps === null ? [] : [`Not known or not checked: ${gaps}`]),
          evidence,
        ].join("\n\n");
      for (const [input, evidence] of [
        [{}, parts(about.context, "Size", "Ran it")],
        [{ context: "New." }, parts("New.", "Size", "Ran it")],
        [{ evidence: "Read it" }, parts("New.", "Size", "Read it")],
        [{ gaps: "Speed" }, parts("New.", "Speed", "Read it")],
        [{ gaps: "" }, parts("New.", null, "Read it")],
      ] as const) {
        expect((yield* runs.record({ ...again, ...input })).decision.evidence).toBe(evidence);
      }

      // What an older build saved without any of this can still be changed.
      const older = yield* decide(threadId, { question: "Older?" });
      yield* kit.setDecision(older.decision.decisionId, {
        evidence: null,
        options_json: '[{"label":"Home","description":""}]',
      });
      const change = { ...agent, id: older.decision.decisionId, choice: "Anything" };
      expect((yield* runs.record(change)).decision).toMatchObject({
        choice: "Anything",
        evidence: null,
        options: [{ label: "Home", description: "" }],
      });
      // A step left for the user needs neither.
      const left = { ...agent, kind: "left-for-you", question: "Sign in" } as const;
      expect((yield* runs.record(left)).outcome).toBe("added");
      const asks = { ...agent, ...step, question: "Link it" };
      expect((yield* refusal(runs.record(asks))).message).toBe("Missing: context.");
    }),
  ),
);

it.effect("E7: an agent adds to the options of a caught question what it knows of them", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId } = yield* kit.openRun("cleanup");
      const question = "Which library?";
      const asked = [
        { label: "Temporal (Recommended)", description: "Built in" },
        { label: "Luxon", description: "Known" },
      ];
      const caught = { threadId, source: "question", request, question, options: asked } as const;
      const { decision } = yield* runs.record(caught);
      const answer = {
        ...complete,
        threadId,
        source: "agent",
        id: decision.decisionId,
        question: "Something else?",
        choice: "Both, by turns",
        options: [judged("Temporal", { change: "none", description: "Mine" }), judged("Moment")],
      } as const;
      expect((yield* refusal(runs.record(answer))).message).toBe("Missing: context.");
      const { decision: saved } = yield* runs.record({ ...answer, ...about });
      const { label: _, description: __, ...details } = judged("Temporal", { change: "none" });
      expect(saved).toMatchObject({
        question,
        choice: "Both, by turns",
        evidence: ABOUT_IN_EVIDENCE,
      });
      expect(saved.options).toEqual([{ ...asked[0], ...details }, asked[1]]);

      const sized = { ...answer, ...about, choice: "Temporal", options: [judged("Temporal")] };
      expect((yield* refusal(runs.record(sized))).message).toBe(
        'change of "Temporal" has to be none: it is your choice, and the others are compared with it.',
      );

      // Those of one option must not show with another that only looks alike.
      for (const [labels, passed, expected] of [
        [
          ["rm -r", "rm -R"],
          ["rm -R", "rm -r"],
          ["rm -r", "rm -R"],
        ],
        [["rm -r", "rm -R"], ["rm -R"], [undefined, "rm -R"]],
        [["A (Recommended)", "A"], ["A"], [undefined, "A"]],
        [["B", "B"], ["B"], [undefined, undefined]],
      ] as const) {
        const other = yield* runs.record({
          ...caught,
          question: `${labels.join()} ${passed.join()}?`,
          options: labels.map((label) => ({ label, description: "" })),
        });
        const { decision: known } = yield* runs.record({
          ...answer,
          ...about,
          id: other.decision.decisionId,
          options: passed.map((label) => judged(label, { pros: label })),
        });
        expect(known.options.map(({ pros }) => pros)).toEqual(expected);
      }

      // Details can come for one option at a time, and the choice may be another one.
      const similar = yield* runs.record({
        ...caught,
        question: "One at a time?",
        options: ["A (Recommended)", "A"].map((label) => ({ label, description: "" })),
      });
      const adds = { ...answer, ...about, id: similar.decision.decisionId, choice: "A" };
      const marked = judged("A (Recommended)");
      yield* runs.record({ ...adds, options: [marked, judged("A", { change: "none" })] });
      const more = { ...adds, options: [{ ...marked, pros: "New" }] };
      expect((yield* runs.record(more)).decision.options).toMatchObject([
        { pros: "New", change: "small" },
        { change: "none" },
      ]);
    }),
  ),
);

it.effect("the independent check turns a mislabeled permission into a one-way decision", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { lead, single, reviewer, runId: id } = yield* withTeam(kit);
      const save = (question: string) =>
        runs.record({
          ...about,
          ...step,
          threadId: single,
          source: "agent",
          question,
          group: "Skills",
        });
      const wrong = [
        (yield* save("Sync the skill?")).decision,
        (yield* save("Sync the config?")).decision,
      ];
      const { decision: fine } = yield* save("Install the skill?");
      const { decision: told } = yield* save("Install the config?");
      yield* kit.setDecision(told.decisionId, { answer: "keep", round: "0" });
      // Allowed before the check was done, and nobody was told yet.
      yield* kit.setDecision(wrong[1]!.decisionId, { answer: "keep", answered_at: at(1) });
      const covers = Effect.gen(function* () {
        return reviewCovers(yield* runs.pullRequests(id), yield* runs.decisions(id));
      });
      const saveCovers = (value: string) =>
        runs.move({ runId: id, from: ["running"], to: "running", values: { reviewCovers: value } });
      const savedCovers = Effect.map(runs.current(lead), (run) => run?.reviewCovers);

      const correct = (threadId: ThreadId, decisionId: InitiativeRunDecisionId) =>
        runs.record({
          threadId,
          source: "agent",
          id: decisionId,
          kind: "decision",
          undoable: false,
          consequence: CONSEQUENCE,
          confidence: "high",
        });
      expect((yield* refusal(correct(lead, wrong[0]!.decisionId))).reason).toBe("invalid");
      expect((yield* correct(reviewer, told.decisionId)).outcome).toBe("answered");
      // Without the id it would become another item, and the user could still allow this one.
      const repeated = { ...complete, question: "Sync the skill?", undoable: false } as const;
      const missed = yield* refusal(
        runs.record({
          ...repeated,
          threadId: reviewer,
          source: "agent",
          consequence: CONSEQUENCE,
        }),
      );
      expect(missed.message).toContain(wrong[0]!.decisionId);
      for (const [index, { decisionId, question }] of wrong.entries()) {
        // The first time, something else changed that the check hasn't seen.
        const isSeen = index > 0;
        yield* saveCovers(isSeen ? yield* covers : "older");
        const { decision } = yield* correct(reviewer, decisionId);
        // Its own correction is nothing new to check.
        expect(yield* savedCovers).toBe(isSeen ? yield* covers : "older");
        expect(decision).toMatchObject({
          question,
          kind: "decision",
          source: "reviewer",
          header: "",
          undoable: false,
          answer: null,
          answeredAt: null,
        });
        expect(isPermission(decision)).toBe(false);
        expect(isAnswerRequired(decision)).toBe(true);
        const weaken = {
          threadId: single,
          source: "agent",
          id: decisionId,
          undoable: true,
        } as const;
        expect((yield* refusal(runs.record(weaken))).reason).toBe("invalid");
      }
      expect((yield* runs.decisions(id)).filter(isPermission)).toEqual([
        fine,
        expect.objectContaining({ decisionId: told.decisionId, answer: "keep" }),
      ]);
    }),
  ),
);

it.effect("a corrected action needs context, and what was saved with the permission counts", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { single, reviewer } = yield* withTeam(kit);
      const save = (question: string) =>
        runs.record({ ...step, ...about, threadId: single, source: "agent", question });
      const correct = (id: InitiativeRunDecisionId, more = {}) =>
        runs.record({
          threadId: reviewer,
          source: "agent",
          id,
          kind: "decision",
          undoable: false,
          consequence: CONSEQUENCE,
          confidence: "high",
          ...more,
        });
      const { decision } = yield* save("Sync the skill?");
      expect((yield* correct(decision.decisionId)).decision).toMatchObject({
        kind: "decision",
        undoable: false,
        evidence: ABOUT_IN_EVIDENCE,
      });

      // An older build saved this one without.
      const { decision: older } = yield* save("Sync the config?");
      yield* kit.setDecision(older.decisionId, { evidence: null });
      const { message } = yield* refusal(correct(older.decisionId));
      expect(message).toBe("Missing: context.");
      expect((yield* correct(older.decisionId, about)).decision).toMatchObject({
        kind: "decision",
        undoable: false,
        evidence: ABOUT_IN_EVIDENCE,
      });
    }),
  ),
);

it.effect("the independent check changes no decision that others could weaken again", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { single, reviewer, runId: id } = yield* withTeam(kit);
      const { decision } = yield* runs.record({
        ...complete,
        ...about,
        threadId: single,
        source: "agent",
      });
      const label = { source: "agent", threadId: reviewer, undoable: false } as const;
      const said = { consequence: CONSEQUENCE, confidence: "high" } as const;
      const { decision: oneWay } = yield* runs.record({
        ...complete,
        ...about,
        ...label,
        ...said,
        threadId: single,
        question: "Drop the old column?",
      });
      const saved = yield* runs.decisions(id);
      for (const { decisionId } of [decision, oneWay]) {
        for (const change of [
          { ...label, ...said },
          { ...label, choice: "Luxon", ...said },
        ]) {
          const refused = yield* refusal(runs.record({ ...change, id: decisionId }));
          expect(refused).toMatchObject({ reason: "invalid" });
          expect(refused.message).toContain("finding of its own");
        }
      }
      expect(yield* runs.decisions(id)).toEqual(saved);

      // Another agent can't touch a finding of its own.
      const { decision: found } = yield* runs.record({
        ...complete,
        ...about,
        ...label,
        ...said,
        question: "Can the date library be replaced later?",
      });
      const weaken = { threadId: single, source: "agent", undoable: true } as const;
      const weakened = yield* refusal(runs.record({ ...weaken, id: found.decisionId }));
      expect(weakened.reason).toBe("invalid");
      expect((yield* runs.decisions(id)).filter(isAnswerRequired)).toEqual([oneWay, found]);
    }),
  ),
);

it.effect("a permission that the user allowed stays as they saw it", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs } = kit;
      const { initiativeId: threadId, runId: id } = yield* kit.openRun("cleanup");
      const agent = { threadId, source: "agent", ...about } as const;
      const { decision } = yield* runs.record({ ...agent, ...step });
      yield* kit.setDecision(decision.decisionId, { answer: "keep" });
      const saved = yield* runs.decisions(id);
      for (const input of [
        { choice: "rm -rf" },
        { undoable: false },
        { kind: "decision" },
      ] as const) {
        const again = yield* runs.record({ ...agent, id: decision.decisionId, ...input });
        expect(again.outcome).toBe("answered");
      }
      expect(yield* runs.decisions(id)).toEqual(saved);
    }),
  ),
);

it.effect("an agent's incomplete, foreign or oversized decision is refused, T3's is cut", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, openRun } = kit;
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      const text = (letter: string, max: number) => letter.repeat(max);
      const option = judged(text("l", 300), { description: text("d", 300), pros: text("p", 400) });
      const full = {
        question: text("q", 1_000),
        options: ["n", "o", "p", "l"].map((letter, index) =>
          judged(text(letter, 300), {
            description: text("d", 300),
            pros: text("p", 400),
            recommended: index === 3,
            change: index === 3 ? "none" : "small",
          }),
        ),
        choice: text("l", 300),
        reason: text("r", 2_000),
        evidence: text("e", 2_000),
      };
      const tooLong = {
        question: `${full.question}q`,
        options: [
          {
            ...option,
            label: `${option.label}l`,
            description: `${option.description}d`,
            pros: `${option.pros}p`,
          },
          ...Array.from({ length: 10 }, () => option),
        ],
        choice: text("c", 2_001),
        reason: `${full.reason}r`,
        evidence: `${full.evidence}e`,
      };
      const limits = [
        [{ question: tooLong.question }, "question", "1000"],
        [{ options: [{ ...option, label: tooLong.options[0]!.label }] }, "option", "300"],
        [
          { options: [{ ...option, description: tooLong.options[0]!.description }] },
          "option",
          "300",
        ],
        [{ options: [...full.options, option] }, "option", "4"],
        [{ options: [{ ...option, pros: `${option.pros}p` }] }, "pros", "400"],
        [{ context: text("x", 2_001) }, "context", "2000"],
        [{ gaps: text("x", 2_001) }, "gaps", "2000"],
        [{ choice: tooLong.choice }, "choice", "2000"],
        [{ reason: tooLong.reason }, "reason", "2000"],
        [{ evidence: tooLong.evidence }, "evidence", "2000"],
      ] as const;
      for (const [input, field, limit] of limits) {
        const { reason, message } = yield* refusal(decide(initiativeId, input));
        expect(reason).toBe("invalid");
        expect(message.toLowerCase()).toContain(field);
        expect(message.replaceAll(",", "")).toMatch(new RegExp(`\\b${limit}\\b`));
      }
      const agent = { threadId: initiativeId, source: "agent" } as const;
      const required = ["question", "context", "choice", "reason", "confidence", "undoable"];
      for (const [input, missing] of [
        [{}, required],
        [{ question: "Which?", choice: "A", undoable: false }, ["context", "reason", "confidence"]],
        [{ ...complete, context: " ", choice: " \n", reason: "" }, ["context", "choice", "reason"]],
        [{ kind: "left-for-you" as const }, ["question"]],
      ] as const) {
        const { reason, message } = yield* refusal(runs.record({ ...agent, ...input }));
        expect(reason).toBe("invalid");
        expect(required.filter((field) => message.includes(field))).toEqual(missing);
      }
      for (const kind of ["problem", "fundamental"] as const) {
        expect((yield* refusal(decide(initiativeId, { kind }))).reason).toBe("invalid");
      }
      expect(yield* runs.decisions(id)).toEqual([]);

      const kept = yield* decide(initiativeId, full);
      expect(kept).toMatchObject({
        outcome: "added",
        decision: { ...full, evidence: `${ABOUT_IN_EVIDENCE}\n\n${full.evidence}` },
      });
      const left = yield* runs.record({ ...agent, kind: "left-for-you", question: "Buy a domain" });
      expect(left.decision).toMatchObject({ kind: "left-for-you", choice: null, undoable: null });

      const cut = (letter: string, max: number) => `${letter.repeat(max - 1)}…`;
      const shortened = {
        question: cut("q", 1_000),
        options: [
          { ...option, label: cut("l", 300), description: cut("d", 300), pros: cut("p", 400) },
          ...Array.from({ length: 9 }, () => option),
        ],
        choice: cut("c", 2_000),
        reason: cut("r", 2_000),
        evidence: cut("e", 2_000),
      };
      const caught = yield* runs.record({
        ...tooLong,
        threadId: initiativeId,
        source: "question",
        request,
        questionState: "saved",
      });
      const problem = yield* runs.record({
        ...tooLong,
        threadId: null,
        runId: id,
        source: "t3",
        kind: "problem",
        key: "bypassed",
      });
      const fundamental = yield* runs.record({
        threadId: null,
        runId: id,
        source: "t3",
        kind: "fundamental",
        key: "stop",
        question: "Stop?",
      });
      const askedOf = {
        source: "question",
        questionState: "saved",
        threadId: initiativeId,
        requestId: "request-1",
        askedRunId: "turn-1",
        plainText: true,
      };
      expect(caught.decision).toMatchObject({ ...shortened, ...askedOf, important: true });
      expect(problem.decision).toMatchObject({ ...shortened, kind: "problem", threadId: null });
      const givenUp = yield* runs.record({
        threadId: initiativeId,
        source: "question",
        request,
        questionState: "not-answered",
      });
      expect(givenUp).toMatchObject({
        outcome: "updated",
        decision: { ...shortened, questionState: "not-answered" },
      });

      const change = (decision: { readonly decisionId: InitiativeRunDecisionId }, input: object) =>
        runs.record({ ...agent, id: decision.decisionId, ...input });
      for (const { decision } of [problem, fundamental]) {
        expect((yield* refusal(change(decision, { choice: "Fine" }))).reason).toBe("invalid");
      }
      // The agent can say more about a question T3 caught, but can't move it out of sight.
      const { reason, confidence, undoable } = complete;
      const said = { ...about, choice: "Temporal", reason, confidence, undoable };
      const hidden = { ...said, important: false, kind: "left-for-you" };
      expect((yield* change(caught.decision, hidden)).decision).toMatchObject({
        choice: "Temporal",
        important: true,
        kind: "decision",
      });
      expect(yield* runs.decisions(id)).toHaveLength(5);
    }),
  ),
);

it.effect("a choice an agent wasn't sure about is important, whatever it says", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, openRun } = kit;
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      const levels = ["low", "medium", "high"] as const;
      const isImportant = Effect.fn("isImportant")(function* (
        question: string,
        input: Partial<Parameters<typeof runs.record>[0]>,
      ) {
        return (yield* decide(initiativeId, { question, ...input })).decision.important;
      });
      const small = yield* Effect.forEach(levels, (confidence) =>
        isImportant(confidence, { confidence, important: false }),
      );
      expect(small).toEqual([true, false, false]);
      const again = { choice: "Other", reason: undefined, undoable: undefined };
      expect(yield* isImportant("high", { ...again, confidence: "low" })).toBe(true);
      expect(yield* isImportant("low", { ...again, confidence: undefined, important: false })).toBe(
        true,
      );
      const surer = { ...again, confidence: "high", important: false } as const;
      expect(yield* isImportant("low", surer)).toBe(false);
      // What T3 saves of its own keeps what T3 says.
      const { decision } = yield* runs.record({
        threadId: null,
        runId: id,
        source: "t3",
        kind: "problem",
        key: "auto-merge",
        question: "Auto-merge stayed on",
        confidence: "low",
        important: false,
      });
      expect(decision.important).toBe(false);
    }),
  ),
);

it.effect("decisions are saved as long as the run is open and has fewer than 500", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, sql, decide } = kit;
      const { id: ordinary } = yield* kit.createThread("ordinary", projectId);
      const { initiativeId: without } = yield* kit.createInitiative("without");
      expect(yield* refusal(decide(ordinary))).toEqual(NO_RUN);
      expect(yield* refusal(decide(without))).toEqual(NO_RUN);
      expect(yield* kit.join(without, 1)).toBeNull();

      const cleanup = yield* kit.openRun("cleanup");
      const { initiativeId, runId: id } = cleanup;
      const owner = { runId: id, initiativeId, at: at(0) };
      const filler = Arr.makeBy(499, (n) => decisionRow(owner, `filler-${n}`));
      yield* sql`INSERT INTO initiative_run_decisions ${sql.insert(filler)}`;
      expect((yield* decide(initiativeId)).outcome).toBe("added");
      expect(yield* refusal(decide(initiativeId, { question: "One more?" }))).toEqual({
        reason: "invalid",
        message: "This run already has 500 saved items.",
      });
      expect((yield* decide(initiativeId, { choice: "Luxon" })).outcome).toBe("updated");
      for (const kind of ["problem", "fundamental"] as const) {
        const item = { threadId: null, runId: id, source: "t3", kind, key: kind } as const;
        expect((yield* runs.record({ ...item, question: "Stop?" })).outcome).toBe("added");
      }
      const halts = [
        ["paused", kit.store.setPaused],
        ["archived", kit.store.setArchiving],
        ["closed", (_: ThreadId, __: boolean) => Effect.void],
      ] as const;
      for (const [name, halt] of halts) {
        const run = yield* kit.openRun(name);
        yield* halt(run.initiativeId, true);
        yield* reach(kit, run.runId, "closed");
        expect((yield* decide(run.initiativeId)).outcome).toBe("added");
        yield* runs.move({ runId: run.runId, from: ["closed"], to: "ended" });
        yield* runs.move({ runId: run.runId, from: ["ended"], to: "finished" });
        expect(yield* refusal(decide(run.initiativeId, { question: "Late?" }))).toEqual(NO_RUN);
        const byT3 = { threadId: null, runId: run.runId, source: "t3", kind: "problem" } as const;
        const late = runs.record({ ...byT3, key: "late", question: "Late?" });
        expect(yield* refusal(late)).toEqual(NO_RUN);
        expect(yield* kit.join(run.initiativeId, 1)).toBeNull();
        expect(yield* runs.decisions(run.runId)).toHaveLength(1);
      }
    }),
  ),
);

it.effect(
  "a question T3 caught is saved however many there are, and an agent can't reword it",
  () =>
    withRuns((kit) =>
      Effect.gen(function* () {
        const { runs, sql } = kit;
        const { initiativeId, runId: id } = yield* kit.openRun("cleanup");
        const options = [{ label: "Temporal", description: "Built in" }];
        const asked = { question: "Which?", header: "Dates", options };
        const question = { threadId: initiativeId, source: "question", request, ...asked } as const;
        const { decision } = yield* runs.record(question);
        const filler = Arr.makeBy(499, (n) =>
          decisionRow({ runId: id, initiativeId, at: at(0) }, `filler-${n}`),
        );
        yield* sql`INSERT INTO initiative_run_decisions ${sql.insert(filler)}`;
        const { reason, confidence, undoable } = complete;
        const said = { choice: "Temporal", reason, confidence, undoable };
        const answer = {
          threadId: initiativeId,
          source: "agent",
          id: decision.decisionId,
        } as const;
        for (const [input, missing] of [
          [{ choice: "Temporal" }, "Missing: context, reason, confidence, undoable."],
          [{ evidence: "The docs" }, "Missing: context, choice, reason, confidence, undoable."],
          [said, "Missing: context."],
          [{ ...said, ...about, reason: " " }, "Missing: reason."],
        ] as const) {
          expect((yield* refusal(runs.record({ ...answer, ...input }))).message).toBe(missing);
        }
        expect(yield* runs.decisions(id)).toHaveLength(500);
        for (const input of [
          { question: "Never mind?", header: "Other", options: [], ...said, ...about },
          {
            question: "q".repeat(1_001),
            options: Array.from({ length: 11 }, () => judged("Another one")),
          },
        ]) {
          const saved = yield* runs.record({ ...answer, ...input });
          expect(saved.decision).toEqual({ ...decision, ...said, evidence: ABOUT_IN_EVIDENCE });
        }
        // An agent waits for the answer to it, all night if this were refused.
        const next = yield* runs.record({ ...question, request: { ...request, requestId: "2" } });
        expect(next.outcome).toBe("added");
      }),
    ),
);

it.effect("a pull request joins once, stays held until released, and knows what it stands on", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, join } = kit;
      const team = yield* withTeam(kit);
      const key = (number: number) => ({
        runId: team.runId,
        host: "github.com",
        repository: "acme/web",
        number,
      });
      const joined = yield* join(team.single, 1, { host: " GitHub.com", repository: "Acme/Web" });
      expect(joined).toMatchObject({
        ...key(1),
        projectId,
        threadId: team.single,
        taskId: "dates",
        state: "held",
        notDraft: false,
        userReadied: false,
        userMerged: null,
        headBranch: null,
        baseBranch: null,
        headSha: null,
        belowNumber: null,
        releasedAt: null,
      });
      const known = { headBranch: "one", baseBranch: "main", headSha: "abc" };
      const kept = { threadId: team.single, taskId: "dates", state: "held", ...known };
      const again = { ...known, state: "before", notDraft: true, userReadied: true } as const;
      const later = { headBranch: "other", baseBranch: "other", headSha: "def" };
      for (const input of [again, later]) {
        expect(yield* join(team.several, 1, input)).toMatchObject({
          ...kept,
          notDraft: false,
          userReadied: false,
        });
      }

      const branches = (headBranch: string, baseBranch: string) => ({ headBranch, baseBranch });
      const below = Effect.map(runs.pullRequests(team.runId), (all) =>
        Object.fromEntries(
          all.map((pr) => [`${pr.repository}#${pr.number}`, pr.belowNumber] as const),
        ),
      );
      yield* join(team.lead, 2, branches("two", "one"));
      yield* join(team.lead, 4, branches("four", "three"));
      yield* join(team.lead, 8, branches("loop", "loop"));
      yield* join(team.lead, 1, { repository: "acme/api", ...branches("api", "three") });
      const apart = { "acme/web#1": null, "acme/web#8": null, "acme/api#1": null };
      expect(yield* below).toEqual({ ...apart, "acme/web#2": 1, "acme/web#4": null });
      // The lower one joins later. Of two with the same branch, the newer one counts.
      yield* join(team.lead, 3, branches("three", "main"));
      yield* join(team.lead, 6, branches("three", "main"));
      yield* join(team.lead, 5, branches("three", "main"));
      const stacked = { ...apart, "acme/web#3": null, "acme/web#5": null, "acme/web#6": null };
      expect(yield* below).toEqual({ ...stacked, "acme/web#2": 1, "acme/web#4": 6 });
      // The host moves a PR to `main` when the one below it is merged.
      const typed = { ...key(2), host: " GitHub.com", repository: "Acme/Web" };
      expect(yield* runs.updatePullRequest(typed, { baseBranch: "main" })).toMatchObject({
        ...key(2),
        baseBranch: "main",
      });
      expect((yield* below)["acme/web#2"]).toBe(1);
      yield* runs.updatePullRequest(key(2), { baseBranch: "four" });
      expect((yield* below)["acme/web#2"]).toBe(4);

      yield* join(team.lead, 9, { state: "before", notDraft: true, userReadied: true });
      yield* TestClock.setTime(1_000);
      const release = (number: number) =>
        runs.updatePullRequest(key(number), { state: "released" });
      expect(yield* release(1)).toMatchObject({ state: "released", releasedAt: at(1) });
      yield* TestClock.setTime(2_000);
      expect(yield* release(1)).toMatchObject({ state: "released", releasedAt: at(1) });
      expect(yield* release(9)).toMatchObject({
        state: "before",
        notDraft: true,
        userReadied: true,
        releasedAt: null,
      });
      expect(yield* join(team.single, 1, { state: "held" })).toMatchObject({ state: "released" });
      expect(yield* release(99)).toBeNull();
      expect(yield* join(team.lead, 9, { userReadied: false })).toMatchObject({
        state: "before",
        userReadied: true,
      });

      const other = yield* kit.openRun("release");
      yield* join(other.initiativeId, 20);
      const numbers = (rows: ReadonlyArray<{ readonly runId: string; readonly number: number }>) =>
        rows.map((row) => `${row.runId}#${row.number}`).toSorted();
      const mine = [2, 3, 4, 5, 6, 8].map((number) => `${team.runId}#${number}`);
      const theirs = `${other.runId}#20`;
      const web = yield* runs.held({ host: "GitHub.com", repository: "Acme/Web" });
      expect(numbers(web)).toEqual([...mine, theirs]);
      expect(numbers(yield* runs.held())).toEqual([...mine, `${team.runId}#1`, theirs].toSorted());
    }),
  ),
);

it.effect("the revision goes up once for each change that the interview shows", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, join, revision } = kit;
      const { initiativeId, runId: id } = yield* kit.openRun("cleanup");
      const other = yield* kit.openRun("release");
      type Values = Parameters<typeof runs.updatePullRequest>[1];
      const update = (values: Values) =>
        runs.updatePullRequest(
          { runId: id, host: "github.com", repository: "acme/web", number: 2 },
          values,
        );
      const save = (values: NonNullable<Parameters<typeof runs.move>[0]["values"]>) =>
        runs.move({ runId: id, from: ["running"], to: "running", values });
      const start = runs.move({ runId: id, from: ["first-questions"], to: "running" });
      const together = { question: "From there?" };
      const steps: ReadonlyArray<
        readonly [string, Effect.Effect<unknown, InitiativeRunError>, number]
      > = [
        ["run starts", start, 1],
        ["no such state", start, 0],
        ["same values", save({}), 0],
        ["end time", save({ endsAt: at(9) }), 1],
        ["same end time", save({ endsAt: at(9) }), 0],
        ["checked commit", save({ checkedCommit: "abc", startCommit: "a", defaultBranch: "b" }), 0],
        ["idle question", save({ idleAskedAt: at(1) }), 0],
        ["review", save({ reviewState: "running" }), 1],
        ["review start", save({ reviewTries: 1, reviewCovers: "hash" }), 0],
        ["decision", decide(initiativeId), 1],
        ["same decision", decide(initiativeId), 0],
        ["changed decision", decide(initiativeId, { confidence: "low" }), 1],
        ["new PR", join(initiativeId, 2), 1],
        ["same PR", join(initiativeId, 2), 0],
        ["lower PR", join(initiativeId, 1, { headBranch: "one" }), 1],
        ["head", update({ headBranch: "two", headSha: "abc", seenDraft: true, seenAt: at(1) }), 0],
        ["base of no other PR", update({ baseBranch: "main" }), 0],
        ["base that is another PR", update({ baseBranch: "one" }), 1],
        ["state on the host", update({ seenState: "open", seenAt: at(2) }), 1],
        ["seen again", update({ seenState: "open", seenAt: at(3) }), 0],
        ["readied by the user", update({ userReadied: true, notDraft: true }), 1],
        ["readied again", update({ userReadied: true }), 0],
        ["merged by the user", update({ userMerged: "auto-merge" }), 1],
        ["merge taken back", update({ userMerged: null }), 1],
        ["released", update({ state: "released" }), 1],
        ["released again", update({ state: "released" }), 0],
        ["ready", update({ readyAt: at(1) }), 1],
        ["another run", decide(other.initiativeId), 0],
        [
          "saved together with another run's",
          runs.transact(other.runId, decide(initiativeId, together)),
          1,
        ],
        ["only another run's", runs.transact(other.runId, decide(initiativeId, together)), 0],
      ];
      for (const [name, step, rises] of steps) {
        const before = (yield* revision(id))!;
        yield* step;
        expect([name, (yield* revision(id))! - before]).toEqual([name, rises]);
      }

      const { next, waiting } = yield* follow(yield* runs.changes);
      const before = (yield* revision(id))!;
      const both = (last: Effect.Effect<unknown, Effect.Error<ReturnType<typeof decide>>>) =>
        runs.transact(
          id,
          Effect.gen(function* () {
            yield* decide(initiativeId, { question: "Together?" });
            yield* join(initiativeId, 3);
            yield* last;
            yield* TestClock.adjust("1 second");
            expect(yield* waiting).toBe(0);
          }),
        );
      const saved = Effect.all([
        runs.current(initiativeId),
        runs.decisions(id),
        runs.pullRequests(id),
      ]);
      const state = yield* saved;
      const nothing = { question: "Without a choice?", kind: "problem" } as const;
      expect((yield* refusal(both(decide(initiativeId, nothing)))).reason).toBe("invalid");
      yield* TestClock.adjust("1 second");
      expect([yield* saved, yield* waiting]).toEqual([state, 0]);
      yield* both(Effect.void);
      yield* next;
      yield* TestClock.adjust("1 second");
      const [run, decisions, pullRequests] = yield* saved;
      expect([run?.revision, decisions.length, pullRequests.length, yield* waiting]).toEqual([
        before + 1,
        3,
        3,
        0,
      ]);
    }),
  ),
);

it.effect("a save that fails halfway leaves nothing behind", () =>
  withRuns(({ runs, sql, openRun, decide, join }) =>
    Effect.gen(function* () {
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      yield* decide(initiativeId);
      const saved = Effect.all([
        runs.current(initiativeId),
        runs.decisions(id),
        runs.pullRequests(id),
      ]);
      const before = yield* saved;
      // The revision is raised last.
      yield* sql`
        CREATE TRIGGER refuse_revision BEFORE UPDATE OF revision ON initiative_runs
        BEGIN SELECT RAISE(ABORT, 'refused'); END
      `;
      const added = decide(initiativeId, { question: "Halfway?" });
      const changed = decide(initiativeId, { choice: "Luxon" });
      expect((yield* refusal(added)).reason).toBe("failed");
      expect((yield* refusal(changed)).reason).toBe("failed");
      expect((yield* refusal(join(initiativeId, 1))).reason).toBe("failed");
      expect(yield* saved).toEqual(before);
      yield* sql`DROP TRIGGER refuse_revision`;
      expect((yield* added).outcome).toBe("added");
    }),
  ),
);

it.effect("a disk that fills up during a larger save is an ordinary failure", () =>
  withRuns(({ runs, sql, openRun, decide }) =>
    Effect.gen(function* () {
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      yield* sql`
        CREATE TRIGGER disk_full BEFORE INSERT ON initiative_run_decisions
        BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END
      `;
      const save = runs.transact(id, decide(initiativeId));
      expect((yield* refusal(save)).reason).toBe("failed");
      yield* sql`DROP TRIGGER disk_full`;
      expect(yield* runs.decisions(id)).toEqual([]);
      // Another mistake beside it isn't taken for a full disk.
      const full = Cause.die(
        new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
      );
      const both = Cause.combine(full, Cause.die("a mistake"));
      const mixed = yield* Effect.exit(runs.transact(id, Effect.failCause(both)));
      expect(Exit.isFailure(mixed) && Cause.hasDies(mixed.cause)).toBe(true);
      expect((yield* save).outcome).toBe("added");
    }),
  ),
);

it.effect("deleting an initiative removes its run with all that belongs to it, or nothing", () =>
  withRuns(({ runs, sql, store, openRun, decide, join }) =>
    Effect.gen(function* () {
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      yield* decide(initiativeId);
      yield* join(initiativeId, 1);
      const saved = Effect.all([
        runs.current(initiativeId),
        runs.decisions(id),
        runs.pullRequests(id),
      ]);
      const before = yield* saved;
      for (const table of ["initiative_run_decisions", "initiative_run_pull_requests"]) {
        yield* sql`
          CREATE TRIGGER refuse_delete BEFORE DELETE ON ${sql(table)}
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `;
        expect((yield* Effect.flip(store.deleteForThread(initiativeId))).reason).toBe("failed");
        expect(yield* saved).toEqual(before);
        yield* sql`DROP TRIGGER refuse_delete`;
      }
      yield* store.deleteForThread(initiativeId);
      expect(yield* saved).toEqual([null, [], []]);
    }),
  ),
);

it.effect("a run opens together with what else is saved at its start, or not at all", () =>
  withRuns(({ runs, createInitiative, decide, join }) =>
    Effect.gen(function* () {
      const cleanup = yield* createInitiative("cleanup");
      const { initiativeId } = cleanup;
      const start = (
        id: string,
        last: Effect.Effect<unknown, Effect.Error<ReturnType<typeof decide>>>,
      ) =>
        runs.transact(
          runId(id),
          Effect.gen(function* () {
            yield* runs.open({ runId: runId(id), initiativeId, goal: "Ship it" });
            yield* join(initiativeId, 1, { state: "before" });
            yield* Effect.orDie(cleanup.create("dates"));
            yield* last;
          }),
        );
      const refused = start("first", decide(initiativeId, { kind: "problem" }));
      expect((yield* refusal(refused)).reason).toBe("invalid");
      expect(yield* runs.current(initiativeId)).toBeNull();
      expect(yield* runs.pullRequests(runId("first"))).toEqual([]);
      expect(yield* cleanup.tasks).toEqual([]);

      yield* start("first", Effect.void);
      expect(yield* runs.current(initiativeId)).toMatchObject({ runId: "first", revision: 1 });
      expect(yield* runs.pullRequests(runId("first"))).toMatchObject([{ state: "before" }]);
      expect(yield* cleanup.tasks).toHaveLength(1);
      expect((yield* refusal(runs.transact(runId("other"), Effect.void))).reason).toBe("not-found");
    }),
  ),
);

it.effect("two servers on one database save and move once, and a third has all of it", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const read = ({ runs }: InitiativeRunKit, initiativeId: ThreadId, id: InitiativeRunId) =>
      Effect.all([runs.current(initiativeId), runs.decisions(id), runs.pullRequests(id)]);
    const { team, before } = yield* withRuns(
      (kit) =>
        Effect.gen(function* () {
          const team = yield* withTeam(kit);
          const outcomes = yield* withRuns(
            (second) =>
              Effect.gen(function* () {
                const both = [kit, second];
                const values = { ended: { reason: "user" as const } };
                // One race can come out right by chance.
                for (const _ of Arr.range(1, 25)) {
                  for (const [from, to] of [
                    ["running", "ended"],
                    ["ended", "running"],
                  ] as const) {
                    const won = yield* Effect.forEach(
                      both,
                      ({ runs }) => runs.move({ runId: team.runId, from: [from], to, values }),
                      { concurrency: "unbounded" },
                    );
                    expect(won.toSorted()).toEqual([false, true]);
                  }
                }
                return yield* Effect.forEach(both, ({ decide }) => decide(team.single), {
                  concurrency: "unbounded",
                });
              }),
            { databaseLayer },
          );
          expect(outcomes.map(({ outcome }) => outcome).toSorted()).toEqual(["added", "updated"]);
          yield* kit.join(team.single, 1, { headBranch: "one", baseBranch: "main" });
          return { team, before: yield* read(kit, team.lead, team.runId) };
        }),
      { databaseLayer },
    );
    const [run, decisions, pullRequests] = before;
    expect([run?.state, decisions.length, pullRequests.length]).toEqual(["running", 1, 1]);
    const after = withRuns((kit) => read(kit, team.lead, team.runId), { databaseLayer });
    expect(yield* after).toEqual(before);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
