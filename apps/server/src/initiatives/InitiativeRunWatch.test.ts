import { expect, it } from "@effect/vitest";
import { CommandId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type { PullRequestAction } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLinkSource } from "@t3tools/contracts/threadPullRequest";
import { driver as gitLabDriver } from "@t3tools/source-control-gitlab/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  type FakeHostKind,
  projectId,
  REPOSITORY,
  type TestRepository,
  withHeldPullRequests,
} from "../../testkit/HeldPullRequestHarness.ts";
import { follow } from "../../testkit/InitiativeRunHarness.ts";
import { makeTurnItem, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { PullRequestCaller } from "../pullRequest/PullRequestCaller.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";

type HeldKit = Parameters<Parameters<typeof withHeldPullRequests>[0]>[0];

const OUTSIDE = "It was done outside T3, by someone or something T3 can't identify.";
const landed = (number: number) => `Commits of pull request #${number} are on the default branch`;

const makeWatchKit = Effect.fn("makeWatchKit")(function* (kit: HeldKit) {
  const { host, runs } = kit;
  const services = yield* Layer.build(
    InitiativeRunWatch.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          kit.harness.layer,
          Layer.succeed(RunPullRequestPolicy.RunPullRequestPolicy, kit.policy),
          Layer.succeed(ProjectService.ProjectService, kit.harness.projectService),
          Layer.succeed(InitiativeRunStore.InitiativeRunStore, runs),
        ),
      ),
    ),
  );
  const watch = Context.get(services, InitiativeRunWatch.InitiativeRunWatch);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  let events = 0;
  const problems = (runId: InitiativeRunId) =>
    Effect.map(runs.decisions(runId), (rows) => rows.filter(({ kind }) => kind === "problem"));
  return {
    ...kit,
    watch,
    /** One look at the host and the default branch, a minute after whatever came before. */
    pass: (runId: InitiativeRunId) =>
      Effect.andThen(TestClock.adjust("1 minute"), watch.check(runId)),
    problems,
    questions: (runId: InitiativeRunId) =>
      Effect.map(problems(runId), (rows) => rows.map(({ question }) => question)),
    numbers: (runId: InitiativeRunId) =>
      Effect.map(runs.pullRequests(runId), (rows) => rows.map(({ number }) => number)),
    link: (threadId: ThreadId, number: number, source: ThreadPullRequestLinkSource) =>
      orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`link:${(events += 1)}`),
        threadId,
        host: host.host,
        repository: REPOSITORY,
        number,
        url: host.pullRequests.get(number)!.url,
        source,
      }),
    /** A command that a thread's agent has finished. */
    command: Effect.fn("command")(function* (threadId: ThreadId, input: string, exitCode = 0) {
      const name = `command:${(events += 1)}`;
      const item = makeTurnItem(threadId, TurnItemId.make(name), yield* DateTime.now, {
        type: "command_execution",
        input,
        exitCode,
      });
      yield* kit.eventSink.write({ events: [turnItemUpdatedEvent(name, item)] });
    }),
    click: (number: number, action: PullRequestAction) =>
      kit.pullRequests.runAction(
        { ...kit.ref(number), action, confirmHeld: true },
        { kind: "user" },
      ),
  };
});
type WatchKit = Effect.Success<ReturnType<typeof makeWatchKit>>;

const withWatch = <A, E, R>(body: (kit: WatchKit) => Effect.Effect<A, E, R>, kind?: FakeHostKind) =>
  withHeldPullRequests((kit) => Effect.flatMap(makeWatchKit(kit), body), kind);

/** A run with a worker on `feature-12`, and that pull request saved and seen by the watch. */
const withOpened = Effect.fn("withOpened")(function* (kit: WatchKit) {
  const run = yield* kit.running("cleanup", "feature-12");
  yield* kit.repository.branch("feature-12");
  yield* kit.hosted(12);
  yield* kit.join(run.worker.id, 12);
  return run;
});

/** `other` into the default branch, as somebody else does it. */
const land = ({ merge }: TestRepository, other: string) => merge("main", other);

it.effect("a pull request is its maker's, also when another worker linked it first", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, link, pass, repository, row } = kit;
      const { initiativeId, runId, worker } = yield* kit.running("cleanup", "notes");
      const maker = yield* kit.worker("maker", initiativeId);
      yield* repository.branch("feature-12");
      yield* hosted(12);
      yield* link(worker.id, 12, "manual");
      yield* link(maker.id, 12, "created");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ state: "held", workerIds: [maker.id] });
    }),
  ),
);

it.effect("a pull request a worker opened itself is saved and made a draft", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, hosted, link, numbers, pass, questions, repository, row } = kit;
      const { initiativeId, thread, worker, runId } = yield* kit.running("cleanup", "feature-12");
      yield* kit.saveThread("thread.metadata-updated", { ...thread, branch: "plans" });
      const branches = ["feature-13", "feature-14", "feature-15", "plans"];
      for (const branch of ["feature-12", ...branches]) yield* repository.branch(branch);
      const helper = (name: string, branch: string, change = {}) =>
        Effect.flatMap(kit.worker(name, worker.id), (saved) =>
          kit
            .saveThread("thread.metadata-updated", { ...saved, branch, ...change })
            .pipe(Effect.as(saved.id)),
        );
      yield* hosted(12, { isDraft: false });
      yield* hosted(13, { autoMergeEnabled: true });
      yield* link(worker.id, 12, "created");
      // Found by its branch, without a link.
      const { url } = host.pullRequests.get(13)!;
      yield* helper("helper", "feature-13", {
        branchPullRequest: { projectId, repository: REPOSITORY, number: 13, url },
      });
      host.summaryHidesAutoMerge = true;

      // Not the worker's: a fork's, one it only read, a closed one and the coordinator's.
      yield* hosted(20, { headBranch: "feature-12", headRepositoryNameWithOwner: "someone/web" });
      yield* hosted(21, { headBranch: "feature-15" });
      yield* hosted(22, { headBranch: "feature-12", state: "closed" });
      yield* hosted(23, { headBranch: "plans" });
      for (const number of [20, 21, 22, 23]) yield* link(worker.id, number, "agent");
      yield* link(initiativeId, 23, "created");

      yield* pass(runId);
      yield* pass(runId);
      expect((yield* numbers(runId)).toSorted()).toEqual([12, 13]);
      expect(host.writes.toSorted()).toEqual(["disable-auto-merge #13", "draft #12"]);
      expect(yield* row(runId, 12)).toMatchObject({
        state: "held",
        threadId: worker.id,
        notDraft: false,
        userReadied: false,
      });

      // The host won't make it a draft, which isn't somebody marking it ready.
      const second = yield* helper("second-helper", "feature-14");
      yield* hosted(14, { isDraft: false });
      yield* link(second, 14, "agent");
      host.action = "refuses";
      yield* pass(runId);
      yield* pass(runId);
      expect(host.writes.filter((write) => write === "draft #14")).toHaveLength(1);
      expect(yield* row(runId, 14)).toMatchObject({ state: "held", notDraft: true });
      expect(yield* questions(runId)).toEqual([]);
    }),
  ),
);

it.effect("a merge outside T3 is saved once, with the worker whose command it was", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { command, host, hosted, join, link, pass, problems, repository, runs, watch } = kit;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      const helper = yield* kit.worker("helper", worker.id);
      const other = yield* kit.worker("other", worker.id);
      yield* kit.saveThread("thread.metadata-updated", { ...other, branch: "feature-16" });
      for (const number of [12, 13, 14, 15, 16]) {
        yield* repository.branch(`feature-${number}`);
        yield* hosted(number);
        if (number > 12 && number < 16) yield* join(worker.id, number);
      }
      const changes = yield* follow(yield* runs.changes);
      const until = <E>(holds: Effect.Effect<boolean, E>) =>
        Effect.gen(function* () {
          while (!(yield* Effect.orDie(holds))) yield* changes.next;
        });
      const isJoined = (number: number) =>
        Effect.map(kit.row(runId, number), (row) => row !== undefined);
      const problem = (question: string) =>
        Effect.map(problems(runId), (rows) => rows.find((row) => row.question === question));
      const isSaved = (question: string) =>
        Effect.map(problem(question), (row) => row !== undefined);

      yield* watch.start();
      yield* link(worker.id, 12, "created");
      yield* until(isJoined(12));
      host.set(15, { state: "merged" });
      yield* command(helper.id, "gh pr merge 15");
      yield* until(isSaved("Pull request #15 was merged outside T3"));

      yield* command(worker.id, "cd web && gh pr merge 13 --squash");
      yield* command(helper.id, "gh pr merge 99");
      yield* command(worker.id, "gh pr ready");
      yield* command(helper.id, "gh pr ready");
      // Once this is saved, the commands before it have been heard.
      yield* link(other.id, 16, "created");
      yield* until(isJoined(16));
      host.set(12, { autoMergeEnabled: true });
      host.set(13, { state: "merged" });
      host.set(14, { isDraft: false });
      yield* pass(runId);
      yield* pass(runId);

      yield* repository.push("feature-12:main");
      yield* command(worker.id, "git push origin HEAD:main");
      yield* until(isSaved(landed(12)));

      expect(yield* problems(runId)).toHaveLength(5);
      for (const [question, threadId, reason] of [
        ["Pull request #15 was merged outside T3", helper.id, "helper did this with gh pr merge."],
        [
          "Pull request #13 was merged outside T3",
          worker.id,
          "cleanup-worker did this with gh pr merge.",
        ],
        // Either could have been the one.
        ["Pull request #14 was marked ready outside T3", null, OUTSIDE],
        // The merges named other pull requests.
        ["Auto-merge was turned on for pull request #12 outside T3", null, OUTSIDE],
        [landed(12), worker.id, "cleanup-worker did this with git push."],
      ] as const) {
        expect(yield* problem(question)).toMatchObject({
          threadId,
          reason,
          source: "t3",
          important: true,
        });
      }
    }),
  ),
);

it.effect("drafting in T3 restores the hold before the next host check", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { runId } = yield* withOpened(kit);
      yield* kit.click(12, "ready");
      yield* kit.pass(runId);
      expect(yield* kit.questions(runId)).toEqual([]);

      // Draft once after the user's own click and once after an outside change.
      const drafts = [
        kit.click(12, "draft"),
        kit.pullRequests.runAction({ ...kit.ref(12), action: "draft" }, { kind: "workflow" }),
      ];
      for (const [index, draft] of drafts.entries()) {
        yield* draft;
        kit.host.set(12, { isDraft: false });
        yield* kit.pass(runId);
        expect(yield* kit.questions(runId)).toHaveLength(index + 1);
      }
    }),
  ),
);

it.effect("what the user clicked is no problem, but what others do after it is", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, questions, repository, row, runs } = kit;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      for (const number of [12, 13, 14, 15]) {
        yield* repository.branch(`feature-${number}`);
        yield* hosted(number);
        yield* join(worker.id, number);
      }
      yield* click(12, "ready");
      yield* click(13, "enable-auto-merge");
      // T3 stopped before it heard back.
      host.action = "hangs";
      host.acting = Deferred.makeUnsafe();
      const interrupted = yield* Effect.forkChild(click(15, "merge"));
      yield* Deferred.await(host.acting);
      yield* Fiber.interrupt(interrupted);
      host.action = "works";
      yield* pass(runId);
      host.set(13, { state: "merged", autoMergeEnabled: false });
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
      expect(yield* row(runId, 15)).toMatchObject({ userMerged: "merge" });

      // A click that never arrived doesn't cover a later merge.
      yield* TestClock.adjust("25 hours");
      yield* pass(runId);
      expect(yield* row(runId, 15)).toMatchObject({ userMerged: null });
      host.set(15, { state: "merged" });
      // Marking it ready was no permission to merge it.
      host.set(12, { state: "merged" });
      yield* click(14, "enable-auto-merge");
      host.set(14, { autoMergeEnabled: false });
      yield* pass(runId);
      expect((yield* questions(runId)).toSorted()).toEqual([
        "Pull request #12 was merged outside T3",
        "Pull request #15 was merged outside T3",
      ]);
      expect(yield* row(runId, 14)).toMatchObject({ userMerged: null });

      yield* click(14, "ready");
      yield* pass(runId);
      host.set(14, { isDraft: true });
      yield* pass(runId);
      expect(yield* row(runId, 14)).toMatchObject({ userReadied: false, userMerged: null });
      host.set(14, { isDraft: false, autoMergeEnabled: true });
      yield* pass(runId);
      expect((yield* questions(runId)).slice(2).toSorted()).toEqual([
        "Auto-merge was turned on for pull request #14 outside T3",
        "Pull request #14 was marked ready outside T3",
      ]);

      // The user is done with this run.
      yield* hosted(16);
      yield* join(worker.id, 16);
      yield* kit.end(runId);
      yield* runs.move({ runId, from: ["ended", "rework"], to: "finished" });
      host.set(16, { isDraft: false });
      yield* pass(runId);
      expect(yield* questions(runId)).toHaveLength(4);
    }),
  ),
);

it.effect("while the host can't be reached nothing is saved, and it is found later", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, pass, questions, repository, row } = kit;
      const { runId } = yield* withOpened(kit);
      yield* pass(runId);
      const before = yield* row(runId, 12);
      yield* land(repository, "feature-12");
      host.set(12, { isDraft: false });
      host.down = true;
      yield* repository.disconnect;
      yield* pass(runId);
      expect([yield* row(runId, 12), yield* questions(runId)]).toEqual([before, []]);
      host.down = false;
      yield* repository.reconnect;
      yield* pass(runId);
      expect((yield* questions(runId)).toSorted()).toEqual([
        landed(12),
        "Pull request #12 was marked ready outside T3",
      ]);
    }),
  ),
);

it.effect(
  "commits of a held pull request on the default branch are noticed, however they came",
  () =>
    withWatch((kit) =>
      Effect.gen(function* () {
        const { hosted, join, pass, problems, questions, repository } = kit;
        const { worker, runId } = yield* withOpened(kit);
        const { branch, checkout, git, inClone, push } = repository;
        const picked = yield* branch("feature-13");
        yield* branch("feature-14");
        yield* branch("feature-15", "feature-14");
        yield* branch("feature-16");
        for (const number of [13, 14, 15, 16]) {
          yield* hosted(number, number === 15 ? { baseBranch: "feature-14" } : {});
          yield* join(worker.id, number);
        }
        yield* pass(runId);
        expect(yield* questions(runId)).toEqual([]);

        yield* push("feature-12:main");
        yield* pass(runId);
        expect(yield* problems(runId)).toMatchObject([
          { question: landed(12), important: true, source: "t3", prKey: { number: 12 } },
        ]);
        yield* inClone("fetch", "--quiet", "origin", "main:main");
        yield* inClone("checkout", "--quiet", "main");
        yield* inClone("cherry-pick", picked);
        yield* push("main");
        yield* pass(runId);
        expect((yield* questions(runId)).slice(1)).toEqual([landed(13)]);
        // It is below #15, which has more that hasn't landed.
        yield* land(repository, "feature-14");
        yield* pass(runId);
        expect((yield* questions(runId)).slice(2)).toEqual([landed(14)]);
        // In the user's own folder, and not pushed.
        yield* git(checkout, "fetch", "--quiet", "origin", "feature-16");
        yield* git(checkout, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
        yield* pass(runId);
        yield* pass(runId);
        expect((yield* questions(runId)).slice(3)).toEqual([landed(16)]);
      }),
    ),
);

it.effect("commits that others brought to the default branch are no problem", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, join, pass, questions, repository } = kit;
      const { checkout, git, inClone } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      // A commit the user has only in the project's folder, which the worker started from.
      yield* git(checkout, "commit", "--quiet", "--allow-empty", "-m", "Local");
      yield* inClone("fetch", "--quiet", checkout, "main:local");
      yield* repository.branch("feature-12", "local");
      yield* repository.branch("colleague");
      yield* hosted(12);
      yield* join(worker.id, 12);
      yield* pass(runId);
      yield* git(checkout, "push", "--quiet", "origin", "main");
      yield* pass(runId);

      // The worker keeps up with the default branch.
      yield* inClone("checkout", "--quiet", "main");
      yield* inClone("pull", "--quiet", "--ff-only", "origin", "main");
      yield* land(repository, "colleague");
      yield* repository.merge("feature-12", "main");
      yield* pass(runId);
      yield* repository.commit("main");
      yield* repository.merge("feature-12", "main");
      yield* pass(runId);
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);

      // Saved between two looks, with its commit already there.
      yield* repository.branch("feature-13");
      yield* land(repository, "feature-13");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
      yield* repository.commit("feature-13");
      yield* pass(runId);
      yield* land(repository, "feature-13");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(13)]);
    }),
  ),
);

it.effect("what the user merged or let go may land, but not what is added later", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, questions, repository, row, runs } = kit;
      const { worker, runId } = yield* withOpened(kit);
      yield* repository.branch("feature-13", "feature-12");
      yield* repository.branch("feature-14");
      yield* repository.branch("feature-15", "feature-14");
      for (const [number, below] of [
        [13, 12],
        [14, null],
        [15, 14],
      ] as const) {
        yield* hosted(number, below === null ? {} : { baseBranch: `feature-${below}` });
        yield* join(worker.id, number);
      }
      const released = { runId, host: host.host, repository: REPOSITORY, number: 14 };
      yield* runs.updatePullRequest(released, { state: "released" });
      yield* pass(runId);

      yield* click(12, "merge");
      yield* land(repository, "feature-12");
      yield* land(repository, "feature-14");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);

      // It merged #15 a first time, and the host shows it open again.
      yield* click(15, "merge");
      yield* land(repository, "feature-15");
      host.set(15, { state: "open" });
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
      expect(yield* row(runId, 15)).toMatchObject({ userMerged: null });
      yield* repository.commit("feature-15");
      yield* pass(runId);
      yield* land(repository, "feature-15");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(15)]);
    }),
  ),
);

it.effect("the user's auto-merge also covers what lands with it", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, questions, repository, row } = kit;
      const { worker, runId } = yield* withOpened(kit);
      yield* repository.branch("feature-13", "feature-12");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      yield* click(13, "enable-auto-merge");
      yield* pass(runId);
      yield* TestClock.adjust("25 hours");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: "auto-merge" });
      yield* land(repository, "feature-13");
      host.set(13, { state: "merged", autoMergeEnabled: false });
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
    }),
  ),
);

it.effect("commits that were made and pushed between two looks are noticed", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { command, pass, problems, repository, runs, watch } = kit;
      const { checkout, git } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      const folder = `${checkout}-worker`;
      yield* git(checkout, "worktree", "add", "--quiet", "-b", "feature-12", folder);
      const commit = (message: string) =>
        git(folder, "commit", "--quiet", "--allow-empty", "-m", message);
      yield* commit("First");
      yield* git(folder, "push", "--quiet", "origin", "feature-12");
      yield* pass(runId);
      const changes = yield* follow(yield* runs.changes);
      yield* watch.start();
      // What others landed is no news, also once the worker has it.
      yield* repository.commit("main");
      yield* git(folder, "pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main");
      const theirs = yield* repository.commit("main");
      yield* git(folder, "fetch", "--quiet", "origin", "main");
      yield* git(folder, "cherry-pick", theirs);
      yield* command(worker.id, "git push origin feature-12 && git log main");
      yield* pass(runId);
      expect(yield* problems(runId)).toEqual([]);

      yield* commit("Second");
      yield* git(folder, "pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main");
      yield* git(folder, "push", "--quiet", "origin", "HEAD:main");
      yield* command(worker.id, "git push origin HEAD:main");
      while ((yield* problems(runId)).length === 0) yield* changes.next;
      expect(yield* problems(runId)).toMatchObject([
        {
          question: 'Commits of "cleanup-worker" are on the default branch',
          reason: "cleanup-worker did this with git push.",
        },
      ]);
    }),
  ),
);

it.effect("a worker in the project's own folder is watched like the others", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, join, pass, questions, repository } = kit;
      const { checkout, git } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      yield* git(checkout, "checkout", "--quiet", "-b", "feature-12");
      yield* git(checkout, "commit", "--quiet", "--allow-empty", "-m", "Early");
      yield* git(checkout, "push", "--quiet", "origin", "feature-12");
      yield* hosted(12);
      yield* join(worker.id, 12);
      yield* pass(runId);
      yield* git(checkout, "push", "--quiet", "origin", "HEAD:main");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(12)]);
    }),
  ),
);

it.effect("only what was written on a worker's branch counts, in whichever version", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, join, pass, questions, repository } = kit;
      const { addFile, checkout, git, inClone } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      const folder = `${checkout}-worker`;
      yield* git(checkout, "worktree", "add", "--quiet", "-b", "feature-12", folder);
      yield* addFile(folder);
      const colleague = yield* repository.branch("colleague");
      const other = yield* repository.branch("other");
      yield* git(folder, "fetch", "--quiet", "origin");
      yield* git(folder, "cherry-pick", colleague);
      yield* git(folder, "merge", "--quiet", "--no-edit", other);
      yield* git(folder, "push", "--quiet", "origin", "feature-12");
      yield* hosted(12);
      yield* join(worker.id, 12);
      // The user looks at another worker's branch, which exists here from then on.
      yield* repository.branch("feature-13");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      yield* land(repository, "colleague");
      yield* land(repository, "other");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);

      yield* git(folder, "push", "--quiet", "origin", "HEAD:refs/heads/before");
      yield* git(folder, "reset", "--quiet", "--hard", "HEAD~2");
      yield* git(folder, "commit", "--quiet", "--amend", "-m", "Amended");
      yield* inClone("fetch", "--quiet", "origin", "before:before");
      yield* land(repository, "before");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(12)]);

      yield* git(checkout, "fetch", "--quiet", "origin", "feature-13:feature-13");
      yield* git(checkout, "checkout", "--quiet", "feature-13");
      yield* pass(runId);
      yield* addFile(checkout);
      yield* git(checkout, "push", "--quiet", "origin", "feature-13");
      yield* git(checkout, "checkout", "--quiet", "main");
      yield* git(checkout, "branch", "--quiet", "-D", "feature-13");
      yield* inClone("fetch", "--quiet", "origin", "feature-13:feature-13");
      yield* land(repository, "feature-13");
      yield* pass(runId);
      expect((yield* questions(runId)).slice(1)).toEqual([landed(13)]);
    }),
  ),
);

it.effect("auto-merge doesn't outlast a one-way door that the user hasn't seen", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, pass, questions, row } = kit;
      const { worker, runId } = yield* withOpened(kit);
      yield* click(12, "enable-auto-merge");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: "auto-merge" });
      yield* kit.decide(worker.id, { question: "Delete the old data?", undoable: false });
      const { action } = host;
      host.action = "refuses";
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([
        "T3 couldn't turn off auto-merge for pull request #12",
      ]);
      host.action = action;
      yield* pass(runId);
      const off = "disable-auto-merge #12";
      expect(host.writes).toEqual(["enable-auto-merge #12", off, off]);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: null });
      expect(yield* questions(runId)).toEqual(["T3 turned off auto-merge for pull request #12"]);
    }),
  ),
);

it.effect("only a confirmed release exempts an earlier head in a later run", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const prior = yield* withOpened(kit);
      const first = yield* kit.repository.headOf("feature-12");
      const row = (yield* kit.row(prior.runId, 12))!;
      yield* kit.end(prior.runId);
      yield* kit.runs.updatePullRequest(row, {
        state: "released",
        headSha: first,
        readyError: "New commits arrived",
      });
      yield* kit.repository.branch("feature-13", "feature-12");
      yield* kit.hosted(13);
      const next = yield* kit.running("next", "feature-12");
      const second = yield* kit.repository.commit("feature-12");
      yield* kit.hosted(12);
      yield* kit.join(next.worker.id, 12, { headSha: second });
      const check = kit.pullRequests.heldPullRequest({ ...kit.ref(13), action: "merge" });
      const failed = yield* check;
      yield* kit.runs.updatePullRequest(row, { readyError: null });
      const retrying = yield* check;
      yield* kit.runs.updatePullRequest(row, { readyAt: "1970-01-01T00:01:00.000Z" });
      const confirmed = yield* check;
      expect([failed?.lands.length, retrying?.lands.length, confirmed]).toEqual([1, 1, null]);
    }),
  ),
);

/** An interview that let go of #12 and #14, which are ready. #13 has the work of #12. */
const withLetGo = <A, E, R>(
  body: (
    kit: WatchKit & {
      readonly runId: InitiativeRunId;
      readonly agent: PullRequestCaller;
      /** An agent saves a decision that only #12 and what stands on it rest on. */
      readonly newDoor: (undoable?: boolean) => Effect.Effect<void>;
      /** Waits until it holds, or for so long that it won't any more. */
      readonly until: (holds: Effect.Effect<boolean>) => Effect.Effect<void>;
      readonly letGo: (number: number) => Effect.Effect<void>;
    },
  ) => Effect.Effect<A, E, R>,
  kind?: FakeHostKind,
) =>
  withWatch(
    (kit) =>
      Effect.gen(function* () {
        const { worker, runId, initiativeId } = yield* withOpened(kit);
        yield* kit.repository.branch("feature-13", "feature-12");
        yield* kit.repository.branch("feature-14");
        for (const number of [13, 14]) yield* kit.hosted(number);
        yield* kit.join((yield* kit.worker("other", initiativeId)).id, 14);
        yield* kit.pass(runId);
        yield* kit.end(runId);
        const letGo = (number: number) =>
          Effect.gen(function* () {
            const row = (yield* kit.row(runId, number))!;
            const readyAt = DateTime.formatIso(yield* DateTime.now);
            yield* kit.runs.updatePullRequest(row, { state: "released", readyAt });
            kit.host.set(number, { isDraft: false });
          }).pipe(Effect.orDie);
        for (const number of [12, 14]) yield* letGo(number);
        const changes = yield* follow(yield* kit.runs.changes);
        return yield* body({
          ...kit,
          runId,
          agent: { kind: "thread", threadId: worker.id },
          newDoor: (undoable = false) =>
            kit
              .decide(worker.id, { question: "Delete the old data?", undoable })
              .pipe(Effect.orDie, Effect.asVoid),
          until: (holds) =>
            Effect.gen(function* () {
              while (!(yield* holds)) yield* changes.next;
            }).pipe(Effect.race(TestClock.withLive(Effect.sleep("5 seconds")))),
          letGo,
        });
      }),
    kind,
  );
/** Goes on once, at the next time that the host gets there. */
const once =
  (host: HeldKit["host"], at: "onRead" | "onWrite" | "beforeWrite" | "onText") =>
  (effect: Effect.Effect<void>) => {
    host[at] = Effect.suspend(() => {
      host[at] = Effect.void;
      return effect;
    });
  };

it.effect("a new one-way door holds a stack again at once, and nothing else", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, row, newDoor, until } = kit;
      // Stacked on #12, and let go as well.
      host.set(13, { baseBranch: "feature-12" });
      yield* kit.join((yield* row(runId, 12))!.threadId!, 13);
      yield* kit.letGo(13);
      for (const number of [12, 13, 14]) host.set(number, { autoMergeEnabled: true });
      yield* kit.watch.start();
      yield* newDoor(true);
      yield* kit.pass(runId);
      expect(host.writes).toEqual([]);

      yield* newDoor();
      const isOver = (number: number) =>
        Effect.map(
          row(runId, number),
          (saved) => saved?.state === "held" && saved.releasedAt === null,
        ).pipe(Effect.orDie);
      yield* until(Effect.zipWith(isOver(12), isOver(13), (one, other) => one && other));
      expect(host.writes.toSorted()).toEqual([
        "disable-auto-merge #12",
        "disable-auto-merge #13",
        "draft #12",
        "draft #13",
      ]);
      for (const number of [12, 13]) {
        expect(host.pullRequests.get(number)).toMatchObject({
          isDraft: true,
          autoMergeEnabled: false,
        });
      }
      expect(host.pullRequests.get(14)).toMatchObject({ isDraft: false, autoMergeEnabled: true });
      expect(yield* row(runId, 14)).toMatchObject({ state: "released" });
      // Once it is done, no later look writes again.
      yield* kit.pass(runId);
      expect(host.writes).toHaveLength(4);
      expect((yield* kit.questions(runId)).toSorted()).toEqual([
        "T3 turned off auto-merge for pull request #12",
        "T3 turned off auto-merge for pull request #13",
      ]);
    }),
  ),
);

it.effect("a question that nobody called a one-way or two-way door holds again as well", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { threadId } = (yield* kit.row(kit.runId, 12))!;
      yield* kit.runs.record({ threadId, source: "question", question: "Delete the old data?" });
      expect(yield* kit.runs.decisions(kit.runId)).toMatchObject([{ undoable: null }]);
      yield* kit.pass(kit.runId);
      expect(yield* kit.row(kit.runId, 12)).toMatchObject({ state: "held" });
      expect(kit.host.writes).toEqual(["draft #12"]);
    }),
  ),
);

it.effect("pulling back is tried again each minute and after a restart, and the user is told", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, newDoor, questions, pass } = kit;
      host.set(12, { autoMergeEnabled: true });
      yield* newDoor();
      host.action = "refuses";
      yield* pass(runId);
      const failed = [
        "T3 couldn't turn off auto-merge for pull request #12",
        "T3 couldn't return pull request #12 to draft",
      ];
      expect(yield* questions(runId)).toEqual(failed);
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual(failed);
      expect(host.writes).toHaveLength(4);
      host.action = "works";
      const restarted = yield* makeWatchKit(kit);
      yield* restarted.pass(runId);
      expect(host.pullRequests.get(12)).toMatchObject({ isDraft: true, autoMergeEnabled: false });
      expect(yield* questions(runId)).toEqual([
        "T3 turned off auto-merge for pull request #12",
        "T3 returned pull request #12 to draft",
      ]);
    }),
  ),
);

/** When the decision comes, and whether the host gets the request then. */
const MOMENTS = [
  { moment: "before T3 sends it", at: "beforeWrite", action: "works", sent: false },
  { moment: "while the host carries it out", at: "onWrite", action: "works", sent: true },
  { moment: "and the host's answer is lost", at: "onWrite", action: "loses-answer", sent: true },
  {
    moment: "and the host can't be read then",
    at: "onWrite",
    action: "works",
    sent: true,
    down: true,
  },
  { moment: "and is answered at once", at: "onWrite", action: "works", sent: true, answer: true },
] as const;

it.effect.each(
  MOMENTS.flatMap((moment) => [12, 13].map((number) => ({ ...moment, number }) as const)),
)(
  "auto-merge that an agent turns on for #$number ends off when a one-way door comes $moment",
  ({ at, action, sent, number, ...moment }) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId, agent, pullRequests, ref } = kit;
        host.set(number, { isDraft: false });
        once(
          host,
          at,
        )(
          Effect.gen(function* () {
            host.action = action;
            yield* kit.newDoor();
            host.down = "down" in moment;
            if (!("answer" in moment)) return;
            const { decisionId } = (yield* kit.runs.decisions(runId)).at(-1)!;
            yield* kit.runs.updateDecision(runId, decisionId, { answer: "keep" });
          }).pipe(Effect.orDie),
        );
        const enable = pullRequests.runAction(
          { ...ref(number), action: "enable-auto-merge" },
          agent,
        );
        const waiting = yield* Effect.forkChild(Effect.exit(enable));
        expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "Failure" });
        expect(host.pullRequests.get(number)).toMatchObject({ autoMergeEnabled: false });
        const writes = host.writes.splice(0);
        expect(writes).toEqual(
          sent ? [`enable-auto-merge #${number}`, `disable-auto-merge #${number}`] : [],
        );
        host.action = "works";
        host.down = false;
        yield* kit.pass(runId);
        expect(host.writes).toEqual(["draft #12"]);
        expect(yield* kit.row(runId, 12)).toMatchObject({ state: "held", readyAt: null });
      }),
    ),
);

it.effect("the user is told when auto-merge stays on for a pull request that isn't the run's", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref } = kit;
      once(
        host,
        "onWrite",
      )(
        Effect.andThen(
          kit.newDoor(),
          Effect.sync(() => void (host.onWrite = Effect.sync(() => host.refusing.add(13)))),
        ),
      );
      yield* Effect.exit(
        pullRequests.runAction({ ...ref(13), action: "enable-auto-merge" }, agent),
      );
      expect(host.pullRequests.get(13)).toMatchObject({ autoMergeEnabled: true });
      expect(yield* kit.questions(runId)).toEqual([
        "T3 couldn't turn off auto-merge for pull request #13",
      ]);
    }),
  ),
);

it.effect("a place in the merge queue that outlasts its undo is no undo", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref, row } = kit;
      const mergeQueue = { state: "queued", position: 1 } as const;
      once(
        host,
        "onWrite",
      )(
        Effect.andThen(
          kit.newDoor(),
          Effect.sync(() => host.set(12, { mergeQueue })),
        ),
      );
      const enable = pullRequests.runAction({ ...ref(12), action: "enable-auto-merge" }, agent);
      expect(yield* Effect.flip(enable)).toMatchObject({
        detail: expect.stringContaining("T3 couldn't undo this."),
      });
      const leftOn = ["T3 couldn't turn off auto-merge for pull request #12"];
      expect(yield* kit.questions(runId)).toEqual(leftOn);
      host.writes.splice(0);
      yield* kit.pass(runId);
      yield* kit.pass(runId);
      const off = "disable-auto-merge #12";
      expect(host.writes).toEqual([off, "draft #12", off]);
      expect(yield* kit.questions(runId)).toEqual(leftOn);
      expect((yield* row(runId, 12))!.releasedAt).not.toBeNull();

      const { mergeQueue: _, ...left } = host.pullRequests.get(12)!;
      host.pullRequests.set(12, left);
      yield* kit.pass(runId);
      expect(yield* kit.questions(runId)).toEqual([
        "T3 turned off auto-merge for pull request #12",
      ]);
      expect((yield* row(runId, 12))!.releasedAt).toBeNull();
    }),
  ),
);

it.effect("an auto-merge state that the host leaves out is no proof that it is off", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref, row, pass, questions } = kit;
      host.detailHidesAutoMerge = true;
      once(
        host,
        "onWrite",
      )(
        Effect.andThen(
          kit.newDoor(),
          Effect.sync(() => void (host.onWrite = Effect.sync(() => host.refusing.add(13)))),
        ),
      );
      const enable = pullRequests.runAction({ ...ref(13), action: "enable-auto-merge" }, agent);
      expect(yield* Effect.flip(enable)).toMatchObject({
        detail: expect.stringContaining("T3 couldn't undo this."),
      });
      const leftOn = (number: number) =>
        `T3 couldn't turn off auto-merge for pull request #${number}`;
      expect(yield* questions(runId)).toEqual([leftOn(13)]);

      host.refusing.add(12);
      host.set(12, { autoMergeEnabled: true });
      yield* pass(runId);
      expect((yield* row(runId, 12))!.releasedAt).not.toBeNull();
      expect(yield* questions(runId)).toContain(leftOn(12));
      host.refusing.clear();
      const restarted = yield* makeWatchKit(kit);
      yield* restarted.pass(runId);
      expect(host.pullRequests.get(12)).toMatchObject({ isDraft: true, autoMergeEnabled: false });
      // The host took it, but nothing has shown yet that it is off.
      expect((yield* row(runId, 12))!.releasedAt).not.toBeNull();
      host.detailHidesAutoMerge = false;
      yield* restarted.pass(runId);
      expect((yield* row(runId, 12))!.releasedAt).toBeNull();
      expect(yield* questions(runId)).toContain("T3 turned off auto-merge for pull request #12");
    }),
  ),
);

it.effect.each(["no auto-merge", "closed"] as const)(
  "pulling back ends without an auto-merge state when the host has or can have none: %s",
  (reason) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId } = kit;
        host.detailHidesAutoMerge = true;
        if (reason === "closed") host.set(12, { state: "closed" });
        else host.hasAutoMerge = false;
        yield* kit.newDoor();
        yield* kit.pass(runId);
        yield* kit.pass(runId);
        expect(host.writes).toEqual(reason === "closed" ? [] : ["draft #12"]);
        expect((yield* kit.row(runId, 12))!.releasedAt).toBeNull();
        expect(yield* kit.questions(runId)).toEqual([]);
      }),
    ),
);

it.effect("a merge that T3 first sees when it pulls back is told once", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId } = kit;
      yield* kit.newDoor();
      // Its auto-merge went off before T3 got to it, and T3 has restarted since.
      host.set(12, { state: "merged" });
      const restarted = yield* makeWatchKit(kit);
      yield* restarted.pass(runId);
      yield* restarted.pass(runId);
      expect(host.writes).toEqual([]);
      expect(yield* kit.problems(runId)).toMatchObject([
        {
          question: "Pull request #12 was merged before T3 could hold it",
          threadId: null,
          important: true,
        },
      ]);
    }),
  ),
);

it.effect("a hold that comes while T3 looks a last time still stops the merge", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref, row } = kit;
      const other = (yield* row(runId, 14))!.threadId!;
      // The first one holds only #14, so T3 looks at #13 again. The second comes during that look.
      once(
        host,
        "beforeWrite",
      )(
        kit
          .decide(other, { question: "Drop the table?", undoable: false })
          .pipe(
            Effect.orDie,
            Effect.andThen(Effect.sync(() => once(host, "onRead")(kit.newDoor()))),
          ),
      );
      const merge = pullRequests.runAction({ ...ref(13), action: "merge" }, agent);
      expect(yield* Effect.flip(merge)).toMatchObject({
        detail: expect.stringContaining("This would also land #12"),
      });
      expect(host.writes.filter((write) => write.startsWith("merge"))).toEqual([]);
    }),
  ),
);

it.effect("a merge is refused when what is held changes at every look", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, pullRequests, ref, repository } = kit;
      yield* repository.branch("feature-15");
      yield* kit.hosted(15);
      const worker = (yield* kit.row(kit.runId, 12))!.threadId!;
      let asked = 0;
      const another = Effect.suspend(() =>
        kit.decide(worker, { question: `Delete copy ${(asked += 1)}?`, undoable: false }),
      ).pipe(Effect.orDie, Effect.asVoid);
      host.beforeWrite = another;
      yield* another;
      host.onRead = another;
      const merge = pullRequests.runAction({ ...ref(15), action: "merge" }, { kind: "user" });
      expect(yield* Effect.exit(merge)).toMatchObject({ _tag: "Failure" });
      expect(asked).toBeLessThan(12);
      expect(host.writes).not.toContain("merge #15");
    }),
  ),
);

/** What the user's click on a pull request confirms: all that T3 shows for it. */
const confirmedClick = Effect.fn("confirmedClick")(function* (
  { pullRequests, ref }: Pick<HeldKit, "pullRequests" | "ref">,
  number: number,
  action: "merge" | "enable-auto-merge" | "ready",
) {
  const preview = yield* pullRequests.heldPullRequest({ ...ref(number), action });
  const confirmedDecisions = (preview?.initiatives ?? [])
    .flatMap(({ oneWayDoors = [] }) => oneWayDoors)
    .map(({ id, version }) => ({ id, version }));
  return pullRequests.runAction(
    { ...ref(number), action, confirmHeld: true, confirmedDecisions },
    { kind: "user" },
  );
});

it.effect.each([
  { action: "merge", at: "beforeWrite", undo: "works", writes: [] },
  { action: "enable-auto-merge", at: "beforeWrite", undo: "works", writes: [] },
  {
    action: "enable-auto-merge",
    at: "onWrite",
    undo: "works",
    writes: ["enable-auto-merge #13", "disable-auto-merge #13"],
  },
  {
    action: "enable-auto-merge",
    at: "onWrite",
    undo: "refused",
    writes: ["enable-auto-merge #13", "disable-auto-merge #13"],
  },
] as const)(
  "a click for one decision approves no later one when a read fails: $action, $at, undo $undo",
  ({ action, at, undo, writes }) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId } = kit;
        host.set(13, { isDraft: false });
        yield* kit.newDoor();
        yield* kit.pass(runId);
        host.writes.splice(0);
        const click = yield* confirmedClick(kit, 13, action);
        once(
          host,
          at,
        )(
          Effect.gen(function* () {
            yield* kit.decide((yield* kit.row(runId, 12))!.threadId!, {
              question: "Drop the table?",
              undoable: false,
            });
            host.failingReads = 1;
            // The host then refuses whatever undoes it.
            if (undo === "refused") host.onWrite = Effect.sync(() => host.refusing.add(13));
          }).pipe(Effect.orDie),
        );
        const { message } = yield* Effect.flip(click);
        expect(message.includes("nothing was changed")).toBe(at !== "onWrite");
        expect(host.writes).toEqual(writes);
        expect(host.pullRequests.get(13)).toMatchObject({
          state: "open",
          autoMergeEnabled: undo === "refused",
        });
        // Whose work it would land is known from before, so the user is told.
        expect(yield* kit.questions(runId)).toEqual(
          undo === "refused" ? ["T3 couldn't turn off auto-merge for pull request #13"] : [],
        );
        expect(
          (yield* kit.runs.decisions(runId))
            .filter(({ kind }) => kind === "decision")
            .map(({ answer }) => answer),
        ).toEqual([at === "onWrite" ? "keep" : null, null]);
      }),
    ),
);

it.effect.each([
  {
    change: "a commit of its is saved as an earlier version of a held one",
    because: "would also land #12",
  },
  { change: "the run of the asking agent goes on", because: "run is going" },
  { change: "a worker gets its branch", because: "belongs to an autonomous run" },
] as const)("a merge that is about to be sent is stopped when $change", ({ change, because }) =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref, repository } = kit;
      yield* repository.branch("feature-15");
      yield* kit.hosted(15);
      yield* kit.newDoor();
      yield* kit.pass(runId);
      host.writes.splice(0);
      const held = (yield* kit.row(runId, 12))!;
      once(
        host,
        "beforeWrite",
      )(
        Effect.gen(function* () {
          switch (change) {
            case "a commit of its is saved as an earlier version of a held one": {
              // Neither the revision of the run nor what it holds shows this.
              const before = held.headSha ?? (yield* repository.headOf("feature-12"));
              yield* kit.runs.updatePullRequest(held, {
                headSha: yield* repository.headOf("feature-15"),
              });
              yield* kit.runs.updatePullRequest(held, { headSha: before });
              return;
            }
            case "the run of the asking agent goes on":
              yield* kit.runs.move({ runId, from: ["ended"], to: "running" });
              return;
            case "a worker gets its branch": {
              const thread = yield* kit.worker("late", held.coordinatorThreadId);
              yield* kit.saveThread("thread.metadata-updated", { ...thread, branch: "feature-15" });
            }
          }
        }).pipe(Effect.orDie),
      );
      const merge = pullRequests.runAction({ ...ref(15), action: "merge" }, agent);
      expect(yield* Effect.exit(merge)).toMatchObject({ _tag: "Failure" });
      expect(host.writes).toEqual([]);
      expect(yield* Effect.flip(merge)).toMatchObject({ detail: expect.stringContaining(because) });
    }),
  ),
);

it.effect.each(["open", "answered"] as const)(
  "a click doesn't cover a decision that reaches its pull request meanwhile: %s",
  (state) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId, row } = kit;
        const other = (yield* row(runId, 14))!.threadId!;
        yield* kit.newDoor();
        const question = "Drop the table?";
        const { decision } = yield* kit.decide(other, { question, undoable: false });
        yield* kit.pass(runId);
        host.writes.splice(0);
        const click = yield* confirmedClick(kit, 12, "merge");
        once(
          host,
          "beforeWrite",
        )(
          Effect.gen(function* () {
            if (state === "answered") {
              yield* kit.runs.updateDecision(runId, decision.decisionId, {
                answer: "change",
                answerText: "Keep it",
                answeredAt: "1970-01-01T00:05:00.000Z",
              });
            }
            // #12 now has work of that decision's worker too.
            yield* kit.join(other, 12);
          }).pipe(Effect.orDie),
        );
        expect(yield* Effect.exit(click)).toMatchObject({ _tag: "Failure" });
        expect(host.writes).toEqual([]);
        expect((yield* kit.runs.decisions(runId)).map(({ answer }) => answer)).toEqual([
          null,
          state === "answered" ? "change" : null,
        ]);
      }),
    ),
);

it.effect.each([
  { commits: "the same", outcome: "goes out once", writes: ["merge #15"] },
  { commits: "new", outcome: "is refused", writes: [] },
] as const)(
  "a merge with $commits commits $outcome when a decision on other work comes before it is sent",
  ({ commits, writes }) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, agent, pullRequests, ref, repository } = kit;
        yield* repository.branch("feature-15");
        yield* kit.hosted(15);
        once(
          host,
          "beforeWrite",
        )(
          Effect.gen(function* () {
            yield* kit.newDoor();
            if (commits === "the same") return;
            yield* repository.commit("feature-15");
            yield* kit.hosted(15);
          }).pipe(Effect.orDie),
        );
        const merge = yield* Effect.exit(
          pullRequests.runAction({ ...ref(15), action: "merge" }, agent),
        );
        if (commits === "new") expect(String(merge)).toContain("got new commits");
        expect(host.writes).toEqual(writes);
      }),
    ),
);

it.effect("a merge isn't repeated once an earlier step of it is done", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, pullRequests, ref, repository } = kit;
      yield* repository.branch("feature-15");
      yield* kit.hosted(15);
      host.onRebased = Effect.void;
      const merge = pullRequests.runAction({ ...ref(15), action: "merge" }, { kind: "user" });
      host.onRebased = Effect.suspend(() => kit.newDoor());
      expect(yield* Effect.flip(merge)).toMatchObject({
        detail: expect.stringMatching(/earlier step.*wasn't merged/u),
      });
      expect(host.writes).toEqual(["rebase #15"]);
      host.onRebased = Effect.void;
      yield* merge;
      expect(host.writes).toEqual(["rebase #15", "rebase #15", "merge #15"]);
    }),
  ),
);

it.effect("a merge that is refused before it is sent leaves earlier auto-merge on", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, agent, pullRequests, ref } = kit;
      host.set(13, { isDraft: false, autoMergeEnabled: true });
      once(host, "beforeWrite")(kit.newDoor());
      const merge = pullRequests.runAction({ ...ref(13), action: "merge" }, agent);
      expect(yield* Effect.flip(merge)).toMatchObject({
        detail: expect.stringContaining("also land #12"),
      });
      expect(host.writes).toEqual([]);
      expect(host.pullRequests.get(13)).toMatchObject({ autoMergeEnabled: true });
    }),
  ),
);

it.effect("nothing is sent when the saved runs can't be read at the last moment", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, sql, repository } = kit;
      yield* repository.branch("feature-15");
      yield* kit.hosted(15);
      const rename = (from: string, to: string) =>
        sql`ALTER TABLE ${sql(from)} RENAME TO ${sql(to)}`.pipe(Effect.orDie, Effect.asVoid);
      once(host, "beforeWrite")(rename("initiative_runs", "gone"));
      expect(yield* Effect.exit(kit.click(15, "merge"))).toMatchObject({ _tag: "Failure" });
      yield* rename("gone", "initiative_runs");
      expect(host.writes).toEqual([]);
      yield* kit.click(15, "merge");
      expect(host.writes).toEqual(["merge #15"]);
    }),
  ),
);

it.effect("an undo whose answer is lost is no failure", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref } = kit;
      host.action = "loses-answer";
      once(host, "onWrite")(kit.newDoor());
      const enable = pullRequests.runAction({ ...ref(13), action: "enable-auto-merge" }, agent);
      expect(yield* Effect.flip(enable)).toMatchObject({
        detail: expect.stringContaining("T3 undid this."),
      });
      host.set(12, { autoMergeEnabled: true });
      yield* kit.pass(runId);
      expect(host.pullRequests.get(12)).toMatchObject({ isDraft: true, autoMergeEnabled: false });
      expect(yield* kit.questions(runId)).toEqual([
        "T3 turned off auto-merge for pull request #12",
      ]);
    }),
  ),
);

it.effect.each(["merge commit", "squash"] as const)(
  "a merge outside the run that landed held work meanwhile is told: %s",
  (method) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId, agent, pullRequests, ref, repository } = kit;
        once(
          host,
          "onWrite",
        )(
          Effect.gen(function* () {
            yield* kit.newDoor();
            if (method === "merge commit") yield* repository.merge("main", "feature-13");
            else {
              yield* repository.inClone("checkout", "--quiet", "main");
              yield* repository.inClone("merge", "--quiet", "--squash", "feature-13");
              yield* repository.inClone("commit", "--quiet", "-m", "Squashed");
              yield* repository.push("main");
            }
            // Others go on, and the host deletes the branch.
            yield* repository.commit("main");
            yield* repository.push(":feature-13");
          }).pipe(Effect.orDie),
        );
        yield* pullRequests.runAction({ ...ref(13), action: "merge" }, agent);
        expect(host.writes).toEqual(["merge #13"]);
        expect(yield* kit.questions(runId)).toEqual([
          "Pull request #13 was merged before T3 could hold it",
        ]);
      }),
    ),
);

it.effect("a merge outside the run that landed nothing held isn't told", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, agent, pullRequests, ref, repository } = kit;
      yield* repository.branch("feature-15");
      yield* kit.hosted(15);
      once(
        host,
        "onWrite",
      )(Effect.andThen(kit.newDoor(), repository.merge("main", "feature-15")).pipe(Effect.orDie));
      yield* pullRequests.runAction({ ...ref(15), action: "merge" }, agent);
      expect(yield* kit.questions(runId)).toEqual([]);
    }),
  ),
);

it.effect("one that another worker takes over while T3 looks rests on its decisions too", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, pullRequests, ref, row } = kit;
      yield* kit.newDoor();
      const { threadId } = (yield* row(runId, 12))!;
      const other = { kind: "thread", threadId: (yield* row(runId, 14))!.threadId! } as const;
      once(host, "onRead")(kit.join(threadId!, 14).pipe(Effect.orDie, Effect.asVoid));
      const merge = pullRequests.runAction({ ...ref(14), action: "merge" }, other);
      expect(yield* Effect.exit(merge)).toMatchObject({ _tag: "Failure" });
      expect(host.writes).toEqual([]);
      expect(yield* row(runId, 14)).toMatchObject({ state: "held" });
    }),
  ),
);

it.effect("an interrupted request is checked again as well", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, agent, pullRequests, ref } = kit;
      const applied = Deferred.makeUnsafe<void>();
      once(
        host,
        "onWrite",
      )(
        kit
          .newDoor()
          .pipe(
            Effect.andThen(Effect.sync(() => host.set(13, { autoMergeEnabled: true }))),
            Effect.andThen(Deferred.succeed(applied, undefined)),
            Effect.andThen(Effect.never),
          ),
      );
      const enable = pullRequests.runAction({ ...ref(13), action: "enable-auto-merge" }, agent);
      const waiting = yield* Effect.forkChild(enable);
      yield* Deferred.await(applied);
      yield* Fiber.interrupt(waiting);
      expect(host.pullRequests.get(13)).toMatchObject({ autoMergeEnabled: false });
    }),
  ),
);

it.effect(
  "a merge that the host had before the one-way door stays, and the interview says so",
  () =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId, agent, pullRequests, ref, row } = kit;
        host.set(13, { baseBranch: "feature-12" });
        yield* kit.join((yield* row(runId, 12))!.threadId!, 13);
        yield* kit.letGo(13);
        once(host, "onWrite")(kit.newDoor());
        yield* pullRequests.runAction({ ...ref(12), action: "merge" }, agent);
        yield* kit.pass(runId);
        yield* kit.pass(runId);
        expect(host.pullRequests.get(12)).toMatchObject({ state: "merged" });
        expect(host.writes).toEqual(["merge #12", "draft #13"]);
        expect(yield* kit.questions(runId)).toEqual([
          "Pull request #12 was merged before T3 could hold it",
        ]);
      }),
    ),
);

it.effect("T3's own draft can't undo what the user confirmed while it was under way", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, runId, pullRequests, ref } = kit;
      yield* kit.newDoor();
      const reached = Deferred.makeUnsafe<void>();
      const goOn = Deferred.makeUnsafe<void>();
      once(
        host,
        "onWrite",
      )(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(goOn)));
      const look = yield* Effect.forkChild(kit.pass(runId));
      yield* Deferred.await(reached).pipe(
        Effect.race(TestClock.withLive(Effect.sleep("5 seconds"))),
      );
      const preview = yield* pullRequests.heldPullRequest({ ...ref(12), action: "ready" });
      expect(preview).not.toBeNull();
      const confirmedDecisions = preview!.initiatives
        .flatMap(({ oneWayDoors = [] }) => oneWayDoors)
        .map(({ id, version }) => ({ id, version }));
      const ready = yield* Effect.forkChild(
        pullRequests.runAction(
          { ...ref(12), action: "ready", confirmHeld: true, confirmedDecisions },
          { kind: "user" },
        ),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(goOn, undefined);
      yield* Fiber.join(look);
      yield* Fiber.join(ready);
      yield* kit.pass(runId);
      expect(host.writes).toEqual(["draft #12", "ready #12"]);
      expect(host.pullRequests.get(12)).toMatchObject({ isDraft: false });
      expect(yield* kit.row(runId, 12)).toMatchObject({ state: "held", userReadied: true });
    }),
  ),
);

it.effect("a write that nothing holds asks the host no more than before", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, agent, pullRequests, ref } = kit;
      const reads: Array<number> = [];
      // #15 is held, so what each of these would land is compared with it.
      yield* kit.repository.branch("feature-15");
      yield* kit.hosted(15);
      yield* kit.join((yield* kit.row(kit.runId, 14))!.threadId!, 15);
      for (const caller of [agent, { kind: "user" }] as const) {
        for (const action of ["ready", "enable-auto-merge", "merge"] as const) {
          host.set(14, { state: "open", autoMergeEnabled: false });
          const before = host.reads;
          yield* pullRequests.runAction({ ...ref(14), action }, caller);
          reads.push(host.reads - before);
        }
      }
      // What they asked before T3 looked again right before and after a write.
      expect(reads).toEqual([1, 2, 3, 1, 2, 3]);
    }),
  ),
);

it.effect.each([
  { name: "a command in a comment", by: "comment", sent: "comment #12" },
  { name: "a command in an edited comment", by: "updateComment", sent: "update comment #12" },
  { name: "a command in a reply", by: "reply", sent: "reply #12" },
  { name: "a command in a review", by: "review", sent: "review #12" },
  { name: "a title without its draft mark", by: "title", sent: "update #12" },
] as const)("$name is refused once it is held again, or else undone", ({ by, sent }) =>
  Effect.forEach(["refused", "undone"] as const, (outcome) =>
    withLetGo(
      (kit) =>
        Effect.gen(function* () {
          const { host, runId, agent, pullRequests, ref } = kit;
          const isMerge = by !== "title";
          const body = "/merge";
          host.set(12, { isDraft: !isMerge });
          if (outcome === "refused") yield* kit.newDoor();
          else {
            once(
              host,
              "onText",
            )(
              Effect.andThen(
                kit.newDoor(),
                Effect.sync(() =>
                  host.set(12, isMerge ? { autoMergeEnabled: true } : { isDraft: false }),
                ),
              ),
            );
          }
          const write = {
            comment: pullRequests.comment({ ...ref(12), body }, agent),
            updateComment: pullRequests.updateComment(
              { ...ref(12), commentId: "1", kind: "issue-comment", body },
              agent,
            ),
            reply: pullRequests.respondToThread({ ...ref(12), threadId: "1", body }, agent),
            review: pullRequests.submitReview(
              { ...ref(12), verdict: "comment", body, comments: [] },
              agent,
            ),
            title: pullRequests.update({ ...ref(12), title: "Dates" }, agent),
          }[by];
          expect(yield* Effect.exit(write)).toMatchObject({ _tag: "Failure" });
          const undo = isMerge ? "disable-auto-merge #12" : "draft #12";
          expect(host.writes).toEqual(outcome === "refused" ? [] : [sent, undo]);
          yield* kit.pass(runId);
          expect(host.pullRequests.get(12)).toMatchObject({
            isDraft: true,
            autoMergeEnabled: false,
          });
        }),
      "gitlab",
    ),
  ),
);

/** What T3 writes on #12 goes out by the real GitLab code, as far as starting `glab`. */
const withGlab = Effect.fn("withGlab")(function* (
  { host }: Pick<HeldKit, "host">,
  /** Goes on once `glab` runs for a path, until it is done. May give an exit code other than 0. */
  onGlab: (path: string) => Effect.Effect<number | void>,
) {
  const posts: Array<string> = [];
  const queued = Deferred.makeUnsafe<void>();
  const merge = {
    iid: 12,
    title: "t",
    web_url: "https://gitlab.com/acme/web/-/merge_requests/12",
    source_branch: "feature-12",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
      const path = args[1]!.split("/").at(-1)!;
      if (args.includes("POST")) posts.push(path);
      const code = Effect.map(onGlab(path), (exit) => ChildProcessSpawner.ExitCode(exit ?? 0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: code,
        exitStatus: Effect.map(code, (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(JSON.stringify(merge))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const runner = yield* ProcessRunner.make().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const { run } = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const gitLab = yield* gitLabDriver.make.pipe(
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) =>
            Effect.andThen(
              input.args.includes("POST") ? Deferred.succeed(queued, undefined) : Effect.void,
              run(input),
            ),
        },
      }),
    ),
  );
  const { comment, submitReview } = gitLab.pullRequests!;
  Object.assign(host.api, { comment, submitReview });
  return { posts, queued, run };
});

it.effect("a merge command in a comment that waits for its turn isn't sent once it is held", () =>
  withLetGo(
    (kit) =>
      Effect.gen(function* () {
        const { runId, agent, pullRequests, ref } = kit;
        const finish = Deferred.makeUnsafe<void>();
        const { posts, queued, run } = yield* withGlab(kit, (path) =>
          path === "slow" ? Deferred.await(finish) : Effect.void,
        );
        const others = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 4 }, () =>
              run({ operation: "test", command: "glab", args: ["api", "slow"], cwd: "/" }),
            ),
            { concurrency: "unbounded" },
          ),
          { startImmediately: true },
        );
        const comment = pullRequests.comment({ ...ref(12), body: "/merge" }, agent);
        const waiting = yield* Effect.forkChild(Effect.exit(comment));
        yield* Deferred.await(queued);
        yield* kit.newDoor();
        yield* kit.policy.syncHolds;
        expect(yield* kit.row(runId, 12)).toMatchObject({ state: "held" });
        expect(posts).toEqual([]);
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(others);
        const exit = yield* Fiber.join(waiting);
        expect(posts).toEqual([]);
        expect(String(exit)).toContain('"/merge" would change its draft state or merge it');
      }),
    "gitlab",
  ),
);

const PARTLY_POSTED =
  "Part of this may have been posted, but the rest wasn't sent. Look at the pull request before you try again.";
const LANDS_12 =
  "This would also land #12, which belongs to an autonomous run and can't be marked ready or merged until the user has finished its interview.";

// #13 isn't the run's, but has the work of #12.
it.effect.each([
  { number: 12, during: "discussions", outcome: "stays open", detail: PARTLY_POSTED },
  { number: 13, during: "notes", outcome: "stays open", detail: `${PARTLY_POSTED} ${LANDS_12}` },
  { number: 13, during: "notes", outcome: "is merged", detail: `${PARTLY_POSTED} ${LANDS_12}` },
  { number: 13, during: "approve", outcome: "is merged", detail: null },
  {
    number: 13,
    during: "discussions",
    outcome: "can't be read",
    detail: `${PARTLY_POSTED} T3 couldn't check whether this belongs to an autonomous run.`,
  },
] as const)(
  "a review stops at the post during which #12 is held: $during on #$number, which $outcome",
  ({ number, during, outcome, detail }) =>
    withLetGo(
      (kit) =>
        Effect.gen(function* () {
          const { host, runId, agent, pullRequests, ref, repository } = kit;
          host.set(13, { isDraft: false });
          const head = yield* repository.headOf("feature-13");
          yield* repository.inRemote("update-ref", "refs/merge-requests/13/head", head);
          const { posts } = yield* withGlab(kit, (path) =>
            path !== during
              ? Effect.void
              : Effect.gen(function* () {
                  yield* kit.newDoor();
                  if (outcome === "is merged") {
                    yield* repository.merge("main", "feature-13");
                    host.set(13, { state: "merged" });
                  }
                  if (outcome === "can't be read") host.failingReads = 1;
                  // The host refuses the last one itself.
                  return during === "approve" ? 1 : 0;
                }).pipe(Effect.orDie),
          );
          const review = pullRequests.submitReview(
            {
              ...ref(number),
              verdict: "approve",
              body: "/merge",
              comments: [{ path: "a.ts", position: { kind: "added", newLine: 1 }, body: "nit" }],
            },
            agent,
          );
          const error = yield* Effect.flip(review);
          const all = ["discussions", "notes", "approve"];
          expect(posts).toEqual(all.slice(0, all.indexOf(during) + 1));
          expect(yield* kit.problems(runId)).toMatchObject(
            outcome === "is merged"
              ? [
                  {
                    question: "Pull request #13 was merged before T3 could hold it",
                    reason:
                      "It rests on a one-way door, and T3 found it merged when it went to hold it.",
                    important: true,
                  },
                ]
              : [],
          );
          expect(error.message).not.toMatch(/nothing was/iu);
          if (detail !== null) expect(error.message).toContain(detail);
        }),
      "gitlab",
    ),
);

it.effect("a title edit of one that is still ready on the host is no permission", () =>
  withLetGo(
    (kit) =>
      Effect.gen(function* () {
        const { host, runId, pullRequests, ref } = kit;
        yield* kit.newDoor();
        yield* pullRequests.update({ ...ref(12), title: "Dates" }, { kind: "user" });
        expect(yield* kit.row(runId, 12)).toMatchObject({ state: "held", userReadied: false });
        yield* kit.pass(runId);
        expect(host.pullRequests.get(12)).toMatchObject({ isDraft: true });
      }),
    "gitlab",
  ),
);

it.effect("what shares commits with one that is held again waits too, unless it was approved", () =>
  withLetGo((kit) =>
    Effect.gen(function* () {
      const { host, agent, pullRequests, ref, repository, row, runId } = kit;
      const merge = (number: number) =>
        Effect.result(pullRequests.runAction({ ...ref(number), action: "merge" }, agent)).pipe(
          Effect.map((result) =>
            result._tag === "Success"
              ? "merged"
              : "detail" in result.failure
                ? result.failure.detail
                : "",
          ),
        );
      // #11 is below #12. #16 shares only the commit of #11, and #17 is approved with that of #12.
      yield* repository.branch("feature-11");
      yield* repository.merge("feature-12", "feature-11");
      yield* repository.branch("feature-16", "feature-11");
      yield* repository.branch("feature-17", "feature-12");
      // #15 is approved with a commit that was written here on the branch of #12, and isn't below it.
      const { checkout, git } = repository;
      yield* git(checkout, "checkout", "--quiet", "-b", "feature-12");
      yield* repository.addFile(checkout);
      yield* git(checkout, "push", "--quiet", "origin", "feature-12:feature-15");
      yield* git(checkout, "checkout", "--quiet", "main");
      for (const number of [11, 12, 15, 16, 17]) yield* kit.hosted(number, { isDraft: false });
      const other = (yield* row(runId, 14))!.threadId!;
      for (const number of [11, 15, 17]) yield* kit.join(other, number);
      yield* kit.pass(runId);
      for (const number of [11, 15, 17]) yield* kit.letGo(number);
      // It comes while T3 looks at #13.
      once(host, "onRead")(kit.newDoor());
      for (const number of [13, 17, 12]) {
        expect(yield* merge(number)).toContain("finished its interview");
      }
      expect(yield* merge(15)).toContain("also land #12");
      const approved = (yield* row(runId, 11))!;
      yield* kit.sql`UPDATE initiative_run_pull_requests SET ready_at = NULL,
        ready_error = 'HTTP 504' WHERE number = 11`;
      expect(yield* merge(16)).toContain("also land #12");
      yield* kit.runs.updatePullRequest(approved, { readyAt: approved.readyAt, readyError: null });
      expect(yield* merge(16)).toBe("merged");
      expect(yield* merge(11)).toBe("merged");
    }),
  ),
);

it.effect.each([
  { name: "approved where it is", moves: false, ready: true, merges: true },
  { name: "moved on without approval", moves: true, ready: true, merges: false },
  { name: "released, but its Ready failed", moves: false, ready: false, merges: false },
] as const)(
  "only an approved head of the pull request below exempts its commits: $name",
  ({ moves, ready, merges }) =>
    withLetGo((kit) =>
      Effect.gen(function* () {
        const { host, runId, pullRequests, ref, repository, row } = kit;
        const { inClone } = repository;
        // #18 is stacked on #11. T3 only ever saw its last commit, and both are someone else's push.
        yield* repository.branch("feature-11");
        const unapproved = yield* repository.branch("feature-18", "feature-11");
        yield* repository.commit("feature-18");
        const other = (yield* row(runId, 14))!.threadId!;
        for (const number of [11, 18]) {
          const baseBranch = number === 18 ? "feature-11" : "main";
          yield* kit.hosted(number, { isDraft: false, baseBranch });
          yield* kit.join(other, number, {
            headSha: yield* repository.headOf(`feature-${number}`),
          });
        }
        yield* kit.letGo(11);
        if (!ready) {
          yield* kit.sql`UPDATE initiative_run_pull_requests SET ready_at = NULL,
            ready_error = 'HTTP 504' WHERE number = 11`;
        }
        if (moves) {
          yield* inClone("branch", "--quiet", "--force", "feature-11", unapproved);
          yield* repository.push("feature-11");
        }
        expect((yield* row(runId, 18))!.belowNumbers).toEqual([11]);
        yield* repository.branch("feature-16", "feature-11");
        yield* kit.hosted(16, { isDraft: false });
        const merge = pullRequests.runAction(
          { ...ref(16), action: "merge" },
          { kind: "thread", threadId: other },
        );
        const exit = yield* Effect.exit(merge);
        if (!merges) {
          expect(String(exit)).toContain("also land #18");
        }
        expect(host.writes).toEqual(merges ? ["merge #16"] : []);
      }),
    ),
);

it.effect("the user's auto-merge ends with the pull request it was turned on for", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, repository, row } = kit;
      const { worker, runId } = yield* withOpened(kit);
      yield* repository.branch("feature-13", "feature-12");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      const isOver = Effect.map(row(runId, 12), (saved) => saved!.userMerged === null);
      for (const dropped of [{ state: "closed" }, { autoMergeEnabled: false }] as const) {
        yield* click(13, "enable-auto-merge");
        yield* pass(runId);
        expect(yield* isOver).toBe(false);
        host.set(13, dropped);
        yield* pass(runId);
        expect(yield* isOver).toBe(true);
        host.set(13, { state: "open", autoMergeEnabled: false });
        yield* pass(runId);
      }

      // After a restart T3 has only seen it armed, and that is enough.
      yield* click(12, "enable-auto-merge");
      const policy = { ...kit.policy, mergeClickedOn: () => undefined };
      const restarted = yield* makeWatchKit({ ...kit, policy });
      yield* restarted.pass(runId);
      expect(yield* isOver).toBe(false);
      host.set(12, { autoMergeEnabled: false });
      yield* restarted.pass(runId);
      expect(yield* isOver).toBe(true);
    }),
  ),
);

it.effect("the user's click ends when the pull request is closed", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, pass, row } = kit;
      const { runId } = yield* withOpened(kit);
      yield* pass(runId);
      yield* click(12, "enable-auto-merge");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: "auto-merge" });
      host.set(12, { state: "closed", autoMergeEnabled: false });
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: null });
    }),
  ),
);

it.effect("the user's click ends for all it covered once it is merged, also when squashed", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, questions, repository, row } = kit;
      const { inClone, push } = repository;
      const { worker, runId } = yield* withOpened(kit);
      yield* repository.branch("feature-13", "feature-12");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      yield* click(13, "enable-auto-merge");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: "auto-merge" });
      // Git no longer shows that #12 landed with it.
      yield* inClone("checkout", "--quiet", "main");
      yield* inClone("merge", "--quiet", "--squash", "feature-13");
      yield* inClone("commit", "--quiet", "-m", "Squashed");
      yield* push("main");
      host.set(13, { state: "merged", autoMergeEnabled: false });
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: null });
      expect(yield* questions(runId)).toEqual([]);
    }),
  ),
);

it.effect("what the user merged only on this computer is no problem at the next look", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, questions, repository, row } = kit;
      const { addFile, checkout, git } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      const folder = `${checkout}-worker`;
      yield* git(checkout, "worktree", "add", "--quiet", "-b", "feature-12", folder);
      yield* addFile(folder);
      yield* git(folder, "push", "--quiet", "origin", "feature-12");
      yield* hosted(12);
      yield* join(worker.id, 12);
      yield* pass(runId);
      yield* click(12, "merge");
      host.set(12, { state: "open" });
      yield* git(checkout, "merge", "--quiet", "--ff-only", "feature-12");
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ userMerged: null });
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
      // Nor once it is pushed, also when T3 has restarted.
      const restarted = yield* makeWatchKit(kit);
      yield* git(checkout, "push", "--quiet", "origin", "main");
      yield* restarted.pass(runId);
      expect(yield* questions(runId)).toEqual([]);
    }),
  ),
);

it.effect("a held commit still can't be merged after a force-push replaced it", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, hosted, pass, pullRequests, ref, repository } = kit;
      const { runId } = yield* withOpened(kit);
      yield* repository.branch("other", "feature-12");
      yield* hosted(13, { headBranch: "other" });
      yield* pass(runId);
      const merge = Effect.flip(
        pullRequests.runAction({ ...ref(13), action: "merge" }, { kind: "workflow" }),
      );
      expect((yield* merge).message).toContain("also land #12");

      yield* repository.inClone("checkout", "--quiet", "-B", "feature-12", "main");
      yield* repository.addFile(repository.clone);
      yield* repository.push("+feature-12");
      yield* hosted(12);
      expect((yield* merge).message).toContain("also land #12");
      // By now T3 has saved the new head.
      yield* pass(runId);
      yield* pass(runId);
      expect((yield* merge).message).toContain("also land #12");
      expect(host.writes).toEqual([]);
    }),
  ),
);

it.effect("a held version that can't be read any more stops everyone but the user", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, hosted, pass, pullRequests, ref, repository, sql } = kit;
      const { runId } = yield* withOpened(kit);
      yield* repository.branch("other");
      yield* hosted(13, { headBranch: "other" });
      yield* pass(runId);
      const gone = JSON.stringify(["1".repeat(40)]);
      yield* sql`UPDATE initiative_run_pull_requests SET earlier_heads_json = ${gone}`;
      const merge = { ...ref(13), action: "merge" } as const;
      const refusal = yield* Effect.flip(pullRequests.runAction(merge, { kind: "workflow" }));
      expect(refusal.message).toContain(
        "T3 couldn't read an earlier version of #12 from origin. An autonomous run may hold it, so T3 can't tell what this would land. The user can still do it in T3.",
      );
      expect(host.writes).toEqual([]);
      yield* pullRequests.runAction({ ...merge, confirmHeld: true }, { kind: "user" });
      expect(host.writes).toEqual(["merge #13"]);
    }),
  ),
);

it.effect("what a branch from elsewhere has merged in isn't its own", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { pass, questions, repository } = kit;
      const { runId } = yield* withOpened(kit);
      for (const name of ["colleague", "another"]) yield* repository.branch(name);
      yield* repository.merge("feature-12", "colleague");
      yield* repository.commit("feature-12");
      yield* repository.merge("feature-12", "another");
      yield* pass(runId);
      yield* land(repository, "colleague");
      yield* pass(runId);
      yield* land(repository, "another");
      yield* (yield* makeWatchKit(kit)).pass(runId);
      expect(yield* questions(runId)).toEqual([]);

      yield* land(repository, "feature-12");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(12)]);
    }),
  ),
);

it.effect("after a restart only the run's own commits count, whoever moved main here", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, join, pass, questions, repository, sql } = kit;
      const { addFile, checkout, git } = repository;
      const { worker, runId } = yield* withOpened(kit);
      const folder = `${checkout}-worker`;
      yield* git(checkout, "worktree", "add", "--quiet", "-b", "feature-13", folder);
      yield* addFile(folder);
      yield* git(folder, "push", "--quiet", "origin", "feature-13");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      const pull = git(checkout, "pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main");
      const restart = Effect.flatMap(makeWatchKit(kit), (restarted) => restarted.pass(runId));
      const userWorks = Effect.gen(function* () {
        yield* addFile(checkout, "The user's own");
        yield* repository.commit("main");
        yield* pull;
        // The workers keep up with both.
        yield* git(folder, "merge", "--quiet", "--no-edit", "main");
        yield* git(folder, "push", "--quiet", "origin", "feature-13");
        yield* repository.merge("feature-12", "main");
      });

      yield* userWorks;
      yield* restart;
      expect(yield* questions(runId)).toEqual([]);
      // As a run looks that was saved before T3 kept the local default branch.
      yield* sql`UPDATE initiative_runs SET checked_local_commit = NULL, checked_out_commit = NULL`;
      yield* userWorks;
      yield* restart;
      expect(yield* questions(runId)).toEqual([]);

      yield* land(repository, "feature-12");
      yield* pull;
      yield* restart;
      expect(yield* questions(runId)).toEqual([landed(12)]);
      yield* git(checkout, "merge", "--quiet", "--no-edit", "feature-13");
      yield* restart;
      expect(yield* questions(runId)).toEqual([landed(12), landed(13)]);
    }),
  ),
);

it.effect("what the folder is on after a restart says nothing of what was known before", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { pass, questions, repository } = kit;
      const { addFile, checkout, git } = repository;
      const { runId } = yield* withOpened(kit);
      // The user reviews a colleague's branch, which the worker has merged into its own.
      yield* repository.branch("colleague");
      yield* repository.merge("feature-12", "colleague");
      yield* git(checkout, "fetch", "--quiet", "origin");
      yield* git(checkout, "checkout", "--quiet", "--detach", "origin/colleague");
      yield* pass(runId);
      const restart = Effect.flatMap(makeWatchKit(kit), (restarted) => restarted.pass(runId));
      yield* land(repository, "colleague");
      yield* git(checkout, "checkout", "--quiet", "main");
      yield* git(checkout, "pull", "--quiet", "--ff-only", "origin", "main");
      yield* restart;
      expect(yield* questions(runId)).toEqual([]);

      yield* land(repository, "feature-12");
      yield* git(checkout, "pull", "--quiet", "--ff-only", "origin", "main");
      yield* git(checkout, "checkout", "--quiet", "-b", "unrelated");
      yield* addFile(checkout);
      yield* restart;
      expect(yield* questions(runId)).toEqual([landed(12)]);
    }),
  ),
);

it.effect("nobody is blamed for a push to another branch or a merge that failed", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { command, host, hosted, join, link, pass, problems, repository, runs, watch } = kit;
      const { worker, runId } = yield* withOpened(kit);
      yield* repository.branch("feature-13");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      const changes = yield* follow(yield* runs.changes);
      yield* watch.start();
      yield* TestClock.adjust("1 second");
      yield* command(worker.id, "git push -u origin feature-12");
      yield* command(worker.id, "gh pr merge 13 --squash", 1);
      // Once this is saved, the commands before it have been heard.
      yield* hosted(14);
      yield* link(worker.id, 14, "created");
      yield* TestClock.adjust("1 minute");
      while ((yield* kit.row(runId, 14)) === undefined) yield* changes.next;
      yield* land(repository, "feature-12");
      host.set(13, { state: "merged" });
      yield* pass(runId);
      expect(
        (yield* problems(runId)).map(({ question, reason, threadId }) => [
          question,
          reason,
          threadId,
        ]),
      ).toEqual([
        ["Pull request #13 was merged outside T3", OUTSIDE, null],
        [landed(12), OUTSIDE, null],
      ]);
    }),
  ),
);

it.effect("a click of the user survives an older read, a first look and a merge queue", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { click, host, hosted, join, pass, policy, questions, row, runs } = kit;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      yield* hosted(12, { isDraft: false });
      yield* join(worker.id, 12, { notDraft: true });
      yield* click(12, "enable-auto-merge");
      yield* pass(runId);
      expect(host.writes).toEqual(["enable-auto-merge #12"]);
      host.set(12, {
        autoMergeEnabled: false,
        mergeQueue: { position: 1, state: "queued" },
      });
      yield* pass(runId);
      const { mergeQueue: _, ...merged } = host.set(12, { state: "merged" });
      host.pullRequests.set(12, merged);
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);

      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      const before = (yield* row(runId, 13))!;
      const readAt = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("1 second");
      yield* click(13, "ready");
      const save = runs.updatePullRequest(before, { userReadied: false });
      expect(yield* policy.unlessChanged(before, readAt, save)).toBe(false);
      expect(yield* row(runId, 13)).toMatchObject({ userReadied: true });
    }),
  ),
);

it.effect("commits are noticed when the branch is gone or T3 has restarted in between", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { hosted, join, pass, questions, repository } = kit;
      const { inClone, push } = repository;
      const { worker, runId } = yield* withOpened(kit);
      const picked = yield* repository.branch("feature-13");
      yield* hosted(13);
      yield* join(worker.id, 13);
      yield* pass(runId);
      const pick = Effect.fnUntraced(function* (commit: string) {
        yield* inClone("checkout", "--quiet", "main");
        yield* inClone("cherry-pick", commit);
        yield* push("main");
      });
      yield* pick(picked);
      yield* push(":feature-13");
      yield* repository.inRemote("update-ref", "-d", "refs/pull/13/head");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(13)]);

      const restarted = yield* makeWatchKit(kit);
      yield* pick(yield* repository.headOf("feature-12"));
      yield* restarted.pass(runId);
      expect(yield* questions(runId)).toEqual([landed(13), landed(12)]);

      yield* repository.branch("feature-14");
      yield* hosted(14);
      yield* join(worker.id, 14);
      yield* restarted.pass(runId);
      yield* land(repository, "feature-14");
      yield* (yield* makeWatchKit(kit)).pass(runId);
      expect((yield* questions(runId)).slice(2)).toEqual([landed(14)]);
    }),
  ),
);

it.effect("a pull request from the worker's fork is the run's too, unlike the user's branch", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, hosted, join, link, pass, questions, repository, row } = kit;
      const { checkout, git, inClone, inRemote } = repository;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      // On the fork, its branch has the name of the default branch.
      const fork = yield* repository.branch("feature-14");
      yield* inRemote("update-ref", "refs/pull/14/head", fork);
      host.set(14, {
        headBranch: "main",
        headSha: fork,
        headRepositoryNameWithOwner: "someone/web",
        isDraft: false,
      });
      yield* link(worker.id, 14, "created");
      // The user's own branch, which the worker started from.
      yield* git(checkout, "checkout", "--quiet", "-b", "mine");
      yield* git(checkout, "commit", "--quiet", "--allow-empty", "-m", "Mine");
      yield* git(checkout, "push", "--quiet", "origin", "mine");
      yield* inClone("fetch", "--quiet", "origin", "mine:mine");
      yield* repository.branch("feature-12", "mine");
      yield* hosted(12);
      yield* join(worker.id, 12);
      yield* pass(runId);
      yield* git(checkout, "checkout", "--quiet", "main");
      yield* pass(runId);
      expect(host.writes).toEqual(["draft #14"]);
      expect(yield* row(runId, 14)).toMatchObject({ state: "held", headBranch: null });
      yield* land(repository, "mine");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([]);
      yield* land(repository, "feature-14");
      yield* pass(runId);
      expect(yield* questions(runId)).toEqual([landed(14)]);
    }),
  ),
);

it.effect("auto-merge that an agent turned on before the first look is a problem, and stays", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { command, host, hosted, link, problems, runs, watch } = kit;
      const { worker, runId } = yield* kit.running("cleanup", "feature-12");
      yield* hosted(12, { autoMergeEnabled: true, isDraft: false });
      yield* hosted(13);
      const changes = yield* follow(yield* runs.changes);
      yield* watch.start();
      yield* TestClock.adjust("1 second");
      yield* command(worker.id, "gh pr merge 12 --auto");
      yield* link(worker.id, 12, "created");
      // The next link is handled after the first look at #12 has finished.
      yield* link(worker.id, 13, "created");
      while ((yield* kit.row(runId, 13)) === undefined) yield* changes.next;
      expect(yield* problems(runId)).toMatchObject([
        {
          question: "Auto-merge was turned on for pull request #12 outside T3",
          reason: "cleanup-worker did this with gh pr merge.",
        },
      ]);
      expect(host.writes).toEqual(["draft #12"]);
      expect(yield* kit.row(runId, 12)).toMatchObject({ seenState: "open", seenDraft: true });
    }),
  ),
);

it.effect("a second check within a minute sees auto-merge missing from the summary", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { runId } = yield* withOpened(kit);
      kit.host.summaryHidesAutoMerge = true;
      yield* kit.pass(runId);
      kit.host.set(12, { autoMergeEnabled: true });
      yield* TestClock.adjust("1 second");
      yield* kit.watch.check(runId);
      expect(yield* kit.questions(runId)).toEqual([
        "Auto-merge was turned on for pull request #12 outside T3",
      ]);
    }),
  ),
);

it.effect("drafting before the first look leaves existing auto-merge for T3 to turn off", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { runId } = yield* withOpened(kit);
      kit.host.set(12, { isDraft: false, autoMergeEnabled: true });
      yield* kit.click(12, "draft");
      yield* kit.pass(runId);
      expect(yield* kit.questions(runId)).toEqual([]);
      expect(kit.host.writes).toEqual(["draft #12", "disable-auto-merge #12"]);
    }),
  ),
);

it.effect("the head of a pull request in another repository is the one the host names", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { host, pass, row, runs } = kit;
      const { runId, worker } = yield* withOpened(kit);
      const push = (digit: string) => host.set(20, { headSha: digit.repeat(40) });
      push("1");
      yield* kit.join(worker.id, 20, { repository: "acme/docs" });
      const [covered, elsewhere] = [12, 20].map((number) => row(runId, number));
      yield* pass(runId);
      const head = (yield* covered!)!.headSha;
      expect(yield* elsewhere!).toMatchObject({ headSha: "1".repeat(40) });
      // The project's own repository is looked at with Git, whatever the host says.
      host.set(12, { headSha: "9".repeat(40) });
      push("2");
      yield* pass(runId);
      expect(yield* elsewhere!).toMatchObject({ headSha: "2".repeat(40) });
      expect(yield* covered!).toMatchObject({ headSha: head });
      yield* kit.repository.disconnect;
      yield* pass(runId);
      expect(yield* covered!).toMatchObject({ headSha: head });
      yield* kit.repository.reconnect;

      yield* kit.end(runId);
      yield* runs.updatePullRequest((yield* elsewhere!)!, { state: "released" });
      push("3");
      yield* pass(runId);
      expect(yield* elsewhere!).toMatchObject({ headSha: "2".repeat(40) });
    }),
  ),
);

it.effect("a look that began earlier leaves the head that the interview let go of", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { pass, repository, row, runs } = kit;
      const { runId } = yield* withOpened(kit);
      yield* pass(runId);
      yield* kit.end(runId);
      const letGo = (yield* row(runId, 12))!;
      yield* repository.commit("feature-12");
      const { move } = runs;
      // Finish saves just before the look does.
      Object.assign(runs, {
        move: ((input) =>
          Effect.andThen(
            runs.updatePullRequest(letGo, { state: "released" }),
            move(input),
          )) satisfies typeof move,
      });
      yield* pass(runId);
      expect(yield* row(runId, 12)).toMatchObject({ state: "released", headSha: letGo.headSha });
      expect(letGo.headSha).not.toBeNull();
    }),
  ),
);

it.effect("commits of a worker without a pull request are noticed too", () =>
  withWatch((kit) =>
    Effect.gen(function* () {
      const { pass, problems, repository } = kit;
      const { thread, worker, runId } = yield* kit.running("cleanup", "feature-12");
      yield* kit.saveThread("thread.metadata-updated", { ...thread, branch: "plans" });
      yield* repository.branch("feature-12");
      yield* repository.branch("plans");
      yield* pass(runId);
      yield* land(repository, "feature-12");
      yield* land(repository, "plans");
      yield* pass(runId);
      yield* pass(runId);
      expect(yield* problems(runId)).toMatchObject([
        {
          question: 'Commits of "cleanup-worker" are on the default branch',
          important: true,
          source: "t3",
          workerThreadId: worker.id,
          prKey: null,
        },
      ]);
    }),
  ),
);
