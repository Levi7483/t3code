import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeRunDecisionId,
  type InitiativeRunError,
  type InitiativeRunId,
} from "@t3tools/contracts/initiativeRun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { fileDatabase, taskId } from "../../testkit/InitiativeLinearHarness.ts";
import { decisionRow, taskPlanRow } from "../../testkit/InitiativeRunRows.ts";
import {
  complete,
  follow,
  type InitiativeRunKit,
  projectId,
  refusal,
  runId,
  withRuns,
} from "../../testkit/InitiativeRunHarness.ts";
import { pullRequestsTouched } from "./runInterview.ts";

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
        checkedCommit: null,
        idleAskedAt: null,
        reviewThreadId: null,
        reviewState: null,
        reviewTries: 0,
        reviewCovers: null,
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
  return { ...run, lead, idle, single, several, helper, reviewer };
});

it.effect("T3 adds the worker and its tasks to a decision, and to a pull request", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const team = yield* withTeam(kit);
      const { runs, decide, join } = kit;
      const { lead, idle, single, several, helper, reviewer } = team;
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
      const [, , , , ofWorker] = yield* runs.decisions(team.runId);
      expect(ofWorker?.taskIds?.toSorted()).toEqual(["dates", "sorting"]);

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
      expect(yield* touched("How to rework?")).toEqual({ taskIds: ["rework"], touches: [] });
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
      expect(yield* touched("For all")).toEqual({
        taskIds: null,
        touches: ["acme/web#1", "acme/web#2", "acme/web#3", "acme/api#1"],
      });

      // A worker decides before it gets the task, whose PR another thread made.
      const early = { question: "Which sort order?" };
      expect((yield* decide(team.idle, early)).decision.taskIds).toBeNull();
      expect(yield* touched(early.question)).toEqual({ taskIds: null, touches: [] });
      yield* team.update("dates", { worker: team.idle });
      expect(yield* touched(early.question)).toEqual({
        taskIds: ["dates"],
        touches: ["acme/web#1", "acme/web#2"],
      });
      const again = yield* decide(team.idle, early);
      expect(again).toMatchObject({ outcome: "updated", decision: { taskIds: ["dates"] } });
      // What was only read is not saved: without the link, the decision is as it was recorded.
      yield* team.update("dates", { worker: null });
      expect(yield* touched(early.question)).toEqual({ taskIds: null, touches: [] });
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
        { outcome: "updated", decision },
        before,
      ]);
      yield* runs.move({
        runId: team.runId,
        from: ["running"],
        to: "running",
        values: { round: 2 },
      });
      const byText = yield* runs.record({
        threadId: team.single,
        source: "agent",
        ...again,
        choice: "Luxon",
      });
      expect(byText.outcome).toBe("updated");
      expect(byText.decision).toMatchObject({
        ...complete,
        question: byText.decision.question,
        choice: "Luxon",
        decisionId: decision.decisionId,
        evidence: "Ran it",
        round: 1,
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
      });
      expect(yield* revision(team.runId)).toBe(before + 3);

      yield* kit.setDecision(id, { answer: "change", answer_text: "Day.js" });
      const answered = yield* decide(team.single, { id, choice: "Moment" });
      expect(answered).toEqual({
        outcome: "answered",
        decision: { ...byId.decision, answer: "change", answerText: "Day.js" },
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

      // A retry key counts, not the text, which counts for another thread as another decision.
      const retry = { clientRequestId: "1", question: "Which format?" };
      const twice = yield* Effect.replicateEffect(decide(team.single, retry), 2, {
        concurrency: "unbounded",
      });
      expect(twice.map(({ outcome }) => outcome).toSorted()).toEqual(["added", "updated"]);
      const renamed = yield* decide(team.single, { ...retry, question: "Which date format?" });
      expect(renamed.decision).toMatchObject({
        decisionId: twice[0]?.decision.decisionId,
        question: "Which date format?",
        round: 2,
      });
      expect((yield* decide(team.several)).outcome).toBe("added");
      expect(yield* runs.decisions(team.runId)).toHaveLength(3);
    }),
  ),
);

it.effect("an agent's incomplete, foreign or oversized decision is refused, T3's is cut", () =>
  withRuns((kit) =>
    Effect.gen(function* () {
      const { runs, decide, openRun } = kit;
      const { initiativeId, runId: id } = yield* openRun("cleanup");
      const text = (letter: string, max: number) => letter.repeat(max);
      const option = { label: text("l", 300), description: text("d", 300) };
      const full = {
        question: text("q", 1_000),
        options: Array.from({ length: 10 }, () => option),
        choice: text("c", 2_000),
        reason: text("r", 2_000),
        evidence: text("e", 2_000),
      };
      const tooLong = {
        question: `${full.question}q`,
        options: [
          { label: `${option.label}l`, description: `${option.description}d` },
          ...full.options,
        ],
        choice: `${full.choice}c`,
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
        [{ options: [...full.options, option] }, "option", "10"],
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
      const required = ["question", "choice", "reason", "confidence", "undoable"];
      for (const [input, missing] of [
        [{}, required],
        [{ question: "Which?", choice: "A", undoable: false }, ["reason", "confidence"]],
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
      expect(kept).toMatchObject({ outcome: "added", decision: full });
      const left = yield* runs.record({ ...agent, kind: "left-for-you", question: "Buy a domain" });
      expect(left.decision).toMatchObject({ kind: "left-for-you", choice: null, undoable: null });

      const cut = (letter: string, max: number) => `${letter.repeat(max - 1)}…`;
      const shortened = {
        question: cut("q", 1_000),
        options: [
          { label: cut("l", 300), description: cut("d", 300) },
          ...Array.from({ length: 9 }, () => option),
        ],
        choice: cut("c", 2_000),
        reason: cut("r", 2_000),
        evidence: cut("e", 2_000),
      };
      const request = {
        requestId: "request-1",
        questionId: "question-1",
        runId: RunId.make("turn-1"),
        plainText: true,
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
      const askedOf = { source: "question", questionState: "saved", threadId: initiativeId };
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
      expect((yield* refusal(change(problem.decision, { choice: "Fine" }))).reason).toBe("invalid");
      // The agent can say more about a question T3 caught, but can't move it out of sight.
      const hidden = { choice: "Temporal", important: false, kind: "left-for-you" };
      expect((yield* change(caught.decision, hidden)).decision).toMatchObject({
        choice: "Temporal",
        important: true,
        kind: "decision",
      });
      expect(yield* runs.decisions(id)).toHaveLength(4);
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
        expect(yield* kit.join(run.initiativeId, 1)).toBeNull();
        expect(yield* runs.decisions(run.runId)).toHaveLength(1);
      }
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
      const again = { ...known, state: "before", notDraft: true } as const;
      expect(yield* join(team.several, 1, again)).toMatchObject({ ...joined, ...known });
      const later = { headBranch: "other", baseBranch: "other", headSha: "def" };
      expect(yield* join(team.several, 1, later)).toMatchObject({ ...joined, ...known });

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
      yield* runs.updatePullRequest(key(2), { baseBranch: "main" });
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
        2,
        3,
        0,
      ]);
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

it.effect("two servers on one database save a decision once, and a third has all of it", () =>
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
              Effect.forEach([kit, second], ({ decide }) => decide(team.single), {
                concurrency: "unbounded",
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
