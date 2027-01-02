import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeRepository, type TestRepository } from "../../testkit/HeldPullRequestHarness.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { containsHeld } from "./heldCommits.ts";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "held-commits-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(NodeCrypto.layer),
);
const withRepository = <A, E, R>(body: (repository: TestRepository) => Effect.Effect<A, E, R>) =>
  makeRepository().pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(layerGit));

const held = (number: number, headBranch: string, rest: Record<string, string | null> = {}) => ({
  number,
  headBranch,
  baseBranch: "main" as string | null,
  headSha: null as string | null,
  earlierHeads: [] as ReadonlyArray<string>,
  ...rest,
});
type Held = ReturnType<typeof held>;

const landing = (
  { checkout }: TestRepository,
  branch: string,
  rows: ReadonlyArray<Held>,
  accepted: ReadonlyArray<string> = [],
  headRefOf?: (number: number) => string,
  approvedBelow?: ReadonlyArray<string>,
) =>
  containsHeld({
    cwd: checkout,
    remote: "origin",
    head: { ref: `refs/heads/${branch}` },
    defaultBranch: "main",
    held: rows,
    accepted,
    approvedBelow: () => approvedBelow ?? [],
    headRefOf,
  });
const numbers = (rows: ReadonlyArray<{ readonly number: number }>) =>
  rows.map(({ number }) => number);

it.effect("finds the held pull requests whose own commits a branch would land", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, commit, merge, git, checkout } = repository;
      yield* branch("lower");
      // Two commits, so that a branch can have the first without the head.
      const first = yield* branch("held", "lower");
      yield* commit("held");
      yield* branch("whole", "held");
      yield* branch("part", first);
      yield* branch("beside", "lower");
      yield* branch("apart");
      // Both have this, and neither brought it. T3's own checkout has never seen it.
      yield* commit("main");
      yield* merge("held", "main");
      yield* merge("apart", "main");
      yield* branch("other");

      const everything = git(checkout, "for-each-ref");
      const before = [yield* everything, yield* git(checkout, "status", "--branch", "--porcelain")];
      const rows = [held(12, "held", { baseBranch: "lower" }), held(14, "other")];
      for (const [name, expected] of [
        ["whole", [12]],
        ["part", [12]],
        // The commits of a pull request below it, which nothing holds, are not its own.
        ["beside", []],
        ["lower", []],
        ["apart", []],
        ["other", [14]],
      ] as const) {
        expect([name, numbers(yield* landing(repository, name, rows))]).toEqual([name, expected]);
      }
      // The user's branches, remote-tracking refs and checkout stay as they were.
      expect([
        yield* everything,
        yield* git(checkout, "status", "--branch", "--porcelain"),
      ]).toEqual(before);
    }),
  ),
);

it.effect(
  "commits the user has accepted land nothing, and a merge into the branch below does",
  () =>
    withRepository((repository) =>
      Effect.gen(function* () {
        const { branch, inClone, merge } = repository;
        const released = yield* branch("released");
        const original = yield* branch("held", "released");
        yield* branch("beside", "released");
        yield* branch("above", "held");
        // The host moved it to the default branch once the one below was squashed into that.
        const rows = [held(12, "held")];
        expect(numbers(yield* landing(repository, "beside", rows))).toEqual([12]);
        expect(numbers(yield* landing(repository, "beside", rows, [released]))).toEqual([]);
        expect(numbers(yield* landing(repository, "above", rows, [released]))).toEqual([12]);

        // Another release already contained a copy before the original was held again.
        yield* inClone("checkout", "-b", "copy", "beside");
        yield* inClone("cherry-pick", original);
        const copiedRelease = yield* repository.commit("copy");
        yield* branch("child", "copy");
        yield* repository.git(repository.checkout, "fetch", "--quiet", "origin");
        const accepted = [released, copiedRelease];
        expect(numbers(yield* landing(repository, "copy", rows, accepted))).toEqual([12]);
        expect(numbers(yield* landing(repository, "child", rows, accepted))).toEqual([12]);
        expect(numbers(yield* landing(repository, "beside", rows, accepted))).toEqual([]);

        const advanced = yield* repository.commit("released");
        yield* branch("descendant", "released");
        yield* repository.git(repository.checkout, "fetch", "--quiet", "origin");
        // With only the tip saved, the fork could be the held branch's first commit.
        const tipOnly = [held(12, "held", { headSha: original })];
        const ambiguous = [
          numbers(yield* landing(repository, "released", tipOnly, [advanced])),
          numbers(yield* landing(repository, "descendant", tipOnly, [advanced])),
        ];
        const confirmed = [released, advanced];
        const afterAdvance = [
          numbers(yield* landing(repository, "released", tipOnly, confirmed)),
          numbers(yield* landing(repository, "beside", tipOnly, confirmed)),
          numbers(yield* landing(repository, "above", tipOnly, confirmed)),
        ];

        const protectedBase = [{ ...held(12, "held"), earlierHeads: [released] }];
        expect(numbers(yield* landing(repository, "beside", protectedBase, confirmed))).toEqual([
          12,
        ]);

        yield* merge("held", "copy");
        const integrated = [{ ...held(12, "held"), earlierHeads: [original] }];
        const afterMerge = [
          numbers(yield* landing(repository, "copy", integrated, accepted)),
          numbers(yield* landing(repository, "child", integrated, accepted)),
          numbers(yield* landing(repository, "beside", integrated, accepted)),
        ];
        expect({ ambiguous, afterAdvance, afterMerge }).toEqual({
          ambiguous: [[12], [12]],
          afterAdvance: [[], [], [12]],
          afterMerge: [[12], [12], []],
        });

        // Its base now has all of it, so that no longer says whose the commits are.
        yield* branch("lower");
        const child = yield* branch("merged", "lower");
        yield* merge("lower", "merged");
        yield* inClone("branch", "upper", "lower");
        yield* repository.push("upper");
        const merged = [held(14, "merged", { baseBranch: "lower" })];
        expect(numbers(yield* landing(repository, "upper", merged))).toEqual([14]);
        // A child released and merged into a feature branch has not landed on main.
        expect(numbers(yield* landing(repository, "upper", merged, [child]))).toEqual([14]);
        yield* merge("main", "lower");
        expect(numbers(yield* landing(repository, "upper", merged, [child]))).toEqual([]);
      }),
    ),
);

it.effect("a branch that is gone counts with its last head, and anything unreadable fails", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, commit, push } = repository;
      yield* branch("lower");
      yield* branch("held", "lower");
      const headSha = yield* commit("held");
      yield* branch("upper", "held");
      yield* branch("apart");
      yield* push(":held");
      const gone = held(12, "held", { baseBranch: "lower", headSha });
      expect(numbers(yield* landing(repository, "upper", [gone]))).toEqual([12]);
      expect(numbers(yield* landing(repository, "apart", [gone]))).toEqual([]);
      // Its base was merged and deleted.
      yield* push(":lower");
      expect(numbers(yield* landing(repository, "upper", [gone]))).toEqual([12]);

      const unknown = [
        landing(repository, "apart", [{ ...gone, headSha: null }]),
        landing(repository, "apart", [{ ...gone, headSha: "1".repeat(40) }]),
        landing(repository, "missing", [gone]),
      ];
      for (const read of unknown) yield* Effect.flip(read);
      // Not reached is not the same as gone.
      yield* repository.disconnect;
      yield* Effect.flip(landing(repository, "apart", [gone]));
    }),
  ),
);

it.effect("finds what a held branch had before it was amended, or without its branch", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, checkout, git, inRemote, push } = repository;
      const commit = (...args: ReadonlyArray<string>) =>
        git(checkout, "commit", "--quiet", "--allow-empty", ...args);
      const publish = (...names: ReadonlyArray<string>) =>
        git(checkout, "push", "--quiet", "--force", "origin", ...names);
      // Made before its branch was, so Git's record of the branch doesn't have it.
      yield* git(checkout, "checkout", "--quiet", "-b", "scratch");
      yield* commit("-m", "Early");
      yield* git(checkout, "branch", "early");
      yield* git(checkout, "checkout", "--quiet", "-b", "held");
      yield* commit("-m", "Held");
      yield* git(checkout, "branch", "above");
      yield* commit("--amend", "-m", "Held, amended");
      yield* publish("early", "held", "above");
      const rows = [held(12, "held")];
      expect(numbers(yield* landing(repository, "above", rows))).toEqual([12]);
      expect(numbers(yield* landing(repository, "early", rows))).toEqual([12]);

      // From a fork, or closed with its branch deleted: only the pull request itself is left.
      const head = yield* branch("gone");
      yield* branch("upper", "gone");
      yield* branch("apart");
      yield* inRemote("update-ref", "refs/pull/14/head", head);
      yield* push(":gone");
      for (const headBranch of ["gone", null]) {
        const row = { ...held(14, "gone"), headBranch } as Held;
        const read = (name: string) =>
          landing(repository, name, [row], [], (number) => `refs/pull/${number}/head`);
        expect(numbers(yield* read("upper"))).toEqual([14]);
        expect(numbers(yield* read("apart"))).toEqual([]);
      }
    }),
  ),
);

it.effect("finds held commits in every version of a branch, and as copies", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { checkout, git } = repository;
      const inFolder = (...args: ReadonlyArray<string>) => git(checkout, ...args);
      const commit = (...args: ReadonlyArray<string>) =>
        inFolder("commit", "--quiet", "--allow-empty", ...args);
      const lands = (name: string, rows: ReadonlyArray<Held>) =>
        Effect.gen(function* () {
          yield* inFolder("push", "--quiet", "--force", "origin", "--all");
          return numbers(yield* landing(repository, name, rows));
        });
      yield* inFolder("checkout", "--quiet", "-b", "held");
      yield* repository.addFile(checkout, "First");
      const first = yield* inFolder("rev-parse", "HEAD");
      yield* inFolder("branch", "above");
      // Every commit gets a new name, and the one that `above` has gets other contents too.
      yield* inFolder("checkout", "--quiet", "main");
      yield* commit("-m", "Main");
      yield* inFolder("checkout", "--quiet", "held");
      yield* inFolder("rebase", "--quiet", "main");
      yield* commit("--amend", "-m", "First, amended");
      yield* inFolder("checkout", "--quiet", "-b", "apart", "main");
      yield* commit("-m", "Apart");
      yield* inFolder("checkout", "--quiet", "-b", "copy", "main");
      yield* inFolder("cherry-pick", first);
      const rows = [held(12, "held")];
      expect(yield* lands("above", rows)).toEqual([12]);
      expect(yield* lands("copy", rows)).toEqual([12]);
      expect(yield* lands("apart", rows)).toEqual([]);

      // The branch below got a part of it, and isn't held itself.
      yield* inFolder("checkout", "--quiet", "-b", "lower", "main");
      yield* commit("-m", "Lower");
      yield* inFolder("checkout", "--quiet", "-b", "upper");
      yield* commit("-m", "Upper, first");
      yield* inFolder("branch", "--force", "lower", "upper");
      yield* commit("-m", "Upper, second");
      expect(yield* lands("lower", [held(14, "upper", { baseBranch: "lower" })])).toEqual([14]);
    }),
  ),
);

it.effect("held commits that only this computer's default branch has are still held", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { checkout, git } = repository;
      yield* repository.branch("held");
      yield* repository.branch("upper", "held");
      yield* git(checkout, "fetch", "--quiet", "origin", "held");
      yield* git(checkout, "merge", "--quiet", "--ff-only", "FETCH_HEAD");
      expect(numbers(yield* landing(repository, "upper", [held(12, "held")]))).toEqual([12]);
    }),
  ),
);

it.effect("finds a version that this computer only fetched", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, checkout, git, inClone, push } = repository;
      yield* branch("held");
      yield* branch("other", "held");
      yield* git(checkout, "fetch", "--quiet", "origin");
      yield* inClone("checkout", "--quiet", "-B", "held", "main");
      yield* repository.addFile(repository.clone);
      yield* push("+held");
      yield* git(checkout, "fetch", "--quiet", "origin");
      expect(numbers(yield* landing(repository, "other", [held(12, "held")]))).toEqual([12]);
    }),
  ),
);

it.effect("fails on a branch with more versions than it compares", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, checkout, git } = repository;
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const start = yield* git(checkout, "rev-parse", "main");
      yield* git(checkout, "branch", "held");
      yield* git(checkout, "push", "--quiet", "origin", "held");
      yield* branch("apart");
      const rows = [held(12, "held")];
      expect(yield* landing(repository, "apart", rows)).toEqual([]);

      const who = "Test <test@example.com> 1700000000 +0000";
      const versions = Array.from(
        { length: 301 },
        (_, index) =>
          `commit refs/heads/versions\ncommitter ${who}\ndata <<END\n${index}\nEND\n${index === 0 ? `from ${start}\n` : ""}\n`,
      );
      yield* driver.execute({
        operation: "test",
        cwd: checkout,
        args: ["fast-import", "--quiet"],
        stdin: versions.join(""),
      });
      const commits = (yield* git(checkout, "rev-list", "main..versions")).split("\n");
      yield* fs.writeFileString(
        `${checkout}/.git/logs/refs/heads/held`,
        commits.map((commit) => `${start} ${commit} ${who}\tcommit (amend): Held\n`).join(""),
      );
      const failure = yield* Effect.flip(landing(repository, "apart", rows));
      expect(failure.message).toBe("The branch of #12 has had too many versions to compare.");
    }),
  ),
);

it.effect("finds an earlier version that the branch below has too", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, inClone, push } = repository;
      const lower = yield* branch("lower");
      const first = yield* branch("held", "lower");
      yield* branch("other", "held");
      yield* inClone("branch", "--quiet", "--force", "lower", "held");
      yield* push("lower");
      yield* inClone("checkout", "--quiet", "-B", "held", lower);
      yield* repository.addFile(repository.clone);
      yield* push("+held");
      const row = { ...held(12, "held", { baseBranch: "lower" }), earlierHeads: [first] };
      expect(numbers(yield* landing(repository, "other", [row]))).toEqual([12]);
    }),
  ),
);

it.effect("an approved pull request below lands only what isn't the held one's", () =>
  withRepository((repository) =>
    Effect.gen(function* () {
      const { branch, checkout, git, inClone, merge } = repository;
      const check = (name: string, row: Held, approved: string) =>
        Effect.map(landing(repository, name, [row], [approved], undefined, [approved]), numbers);
      // Both commits were written on the upper branch here, and the lower one was cut from it later.
      yield* git(checkout, "checkout", "--quiet", "--no-track", "-b", "upper", "origin/main");
      yield* repository.addFile(checkout);
      const cut = yield* git(checkout, "rev-parse", "HEAD");
      yield* repository.addFile(checkout);
      yield* git(checkout, "branch", "lower", cut);
      yield* git(checkout, "push", "--quiet", "origin", "upper", "lower");
      const head = yield* git(checkout, "rev-parse", "HEAD");
      const split = held(12, "upper", { baseBranch: "lower", headSha: head });
      expect(yield* check("lower", split, cut)).toEqual([]);
      expect(yield* check("upper", split, cut)).toEqual([12]);

      // The branch below got the held one's first head, or a copy of it, before it was approved.
      yield* branch("below");
      const first = yield* branch("held", "below");
      yield* repository.commit("held");
      yield* inClone("branch", "copied", "below");
      yield* merge("below", first);
      const moved = yield* repository.commit("below");
      const row = {
        ...held(14, "held", { baseBranch: "below" }),
        earlierHeads: [first],
      };
      yield* branch("beside", "below");
      expect(yield* check("below", row, moved)).toEqual([14]);
      expect(yield* check("beside", row, moved)).toEqual([14]);
      yield* inClone("checkout", "--quiet", "copied");
      yield* inClone("cherry-pick", first);
      const copied = yield* repository.commit("copied");
      expect(yield* check("copied", row, copied)).toEqual([14]);
    }),
  ),
);
