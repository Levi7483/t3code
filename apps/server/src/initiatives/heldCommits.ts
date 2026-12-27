// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only names a private ref, so callers need no Crypto service.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export class HeldCommitsError extends Schema.TaggedError<HeldCommitsError>()("HeldCommitsError", {
  message: Schema.String,
}) {}

const branchRef = (branch: string) => `refs/heads/${branch}`;
const lines = (text: string) => text.split("\n").filter((line) => line !== "");

/** Runs Git in one folder. A failure is the caller's, unless `allowed` says that it is an answer. */
export const gitIn = Effect.fnUntraced(function* (cwd: string) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const run = (args: ReadonlyArray<string>, stdin?: string) =>
    git
      .execute({
        operation: "heldCommits",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  const answers = (args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "heldCommits", cwd, args, allowNonZeroExit: true })
      .pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : null)));
  return {
    run,
    /** The commit's id, or null when this repository doesn't have it. */
    commit: (revision: string) =>
      answers(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]),
    /**
     * What each of these is on the remote now. One that is gone is left out; not being able to
     * tell fails. Neither the checkout, the user's refs nor FETCH_HEAD change.
     */
    fetch: Effect.fnUntraced(function* (remote: string, refs: ReadonlyArray<string>) {
      const wanted = [...new Set(refs)];
      const listed = yield* run(["ls-remote", "--", remote, ...wanted]);
      // `ls-remote` also answers with refs that only end in the wanted name.
      const existing = lines(listed)
        .map((line) => line.split("\t")[1]!)
        .filter((ref) => wanted.includes(ref));
      const commits = new Map<string, string>();
      if (existing.length === 0) return commits;
      const folder = `refs/t3/held/${NodeCrypto.randomUUID()}`;
      const privateRef = (index: number) => `${folder}/${index}`;
      const drop = run(
        ["update-ref", "--stdin"],
        existing.map((_, index) => `delete ${privateRef(index)}\n`).join(""),
      ).pipe(Effect.ignore({ log: true }));
      yield* run([
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        // Otherwise it would move the user's remote-tracking refs too.
        "--refmap=",
        "--",
        remote,
        ...existing.map((ref, index) => `+${ref}:${privateRef(index)}`),
      ]).pipe(
        Effect.andThen(
          Effect.forEach(existing, (ref, index) =>
            Effect.map(run(["rev-parse", "--verify", `${privateRef(index)}^{commit}`]), (sha) =>
              commits.set(ref, sha),
            ),
          ),
        ),
        Effect.ensuring(drop),
      );
      return commits;
    }),
    fetchCommit: (remote: string, sha: string) =>
      run([
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--refmap=",
        "--",
        remote,
        sha,
      ]),
    isAncestor: (ancestor: string, commit: string) =>
      git
        .execute({
          operation: "heldCommits",
          cwd,
          args: ["merge-base", "--is-ancestor", ancestor, commit],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.flatMap(({ exitCode }) =>
            exitCode === 0 || exitCode === 1
              ? Effect.succeed(exitCode === 0)
              : Effect.fail(new HeldCommitsError({ message: "Git couldn't compare two commits." })),
          ),
        ),
  };
});

interface HeldBranch {
  readonly number: number;
  readonly headBranch: string | null;
  readonly baseBranch: string | null;
  readonly headSha: string | null;
  readonly seenState?: string | null;
}

/**
 * The elements of `held` that `head` has commits of, not counting those on the default branch, in
 * the branch below them, or in `accepted`. It fails when anything can't be read.
 */
export const containsHeld = Effect.fn("containsHeld")(function* <Held extends HeldBranch>(input: {
  readonly cwd: string;
  readonly remote: string;
  /** `sha`, when given, is the commit that is checked instead of what `ref` is by now. */
  readonly head: { readonly ref: string; readonly sha?: string | undefined };
  readonly defaultBranch: string;
  readonly held: ReadonlyArray<Held>;
  /** Commits that the user let go. */
  readonly accepted: ReadonlyArray<string>;
  /** The branch `head` is merged into, when that isn't the default branch. */
  readonly base?: string | undefined;
}) {
  const { remote, defaultBranch } = input;
  const held = input.held.filter(
    ({ seenState, baseBranch }) => !(seenState === "merged" && baseBranch === defaultBranch),
  );
  if (held.length === 0) return [];
  const git = yield* gitIn(input.cwd);
  const branches = [
    defaultBranch,
    ...held.flatMap(({ headBranch, baseBranch }) => [headBranch, baseBranch]),
    input.base,
  ].flatMap((branch) => (branch == null ? [] : branchRef(branch)));
  const fetched = yield* git.fetch(remote, [input.head.ref, ...branches]);
  const unreadable = (what: string) =>
    new HeldCommitsError({ message: `T3 couldn't read ${what} from ${remote}.` });

  const tip = fetched.get(input.head.ref);
  if (tip === undefined) return yield* unreadable(input.head.ref);
  const head = input.head.sha === undefined ? tip : yield* git.commit(input.head.sha);
  if (head === null) return yield* unreadable(input.head.ref);
  const mainline = fetched.get(branchRef(defaultBranch));
  if (mainline === undefined) return yield* unreadable(branchRef(defaultBranch));

  const known = yield* Effect.forEach([branchRef(defaultBranch), ...input.accepted], git.commit);
  const base = input.base === undefined ? undefined : fetched.get(branchRef(input.base));
  const elsewhere = [mainline, base, ...known].flatMap((sha) => sha ?? []);

  const readHead = Effect.fnUntraced(function* ({ number, headBranch, headSha }: Held) {
    const current = headBranch === null ? undefined : fetched.get(branchRef(headBranch));
    if (current !== undefined) return current;
    if (headSha === null) return yield* unreadable(`the head of #${number}`);
    const local = yield* git.commit(headSha);
    if (local !== null) return local;
    yield* git.fetchCommit(remote, headSha);
    return (yield* git.commit(headSha)) ?? (yield* unreadable(`the head of #${number}`));
  });

  return yield* Effect.filter(
    held,
    Effect.fnUntraced(function* (row) {
      const own = yield* readHead(row);
      const below = row.baseBranch === null ? undefined : fetched.get(branchRef(row.baseBranch));
      const excluded =
        below === undefined || (yield* git.isAncestor(own, below))
          ? elsewhere
          : [...elsewhere, below];
      const count = (more: ReadonlyArray<string>) =>
        git.run([
          "rev-list",
          "--count",
          own,
          ...[...excluded, ...more].map((commit) => `^${commit}`),
        ]);
      return (yield* count([])) !== (yield* count([head]));
    }),
  );
});
