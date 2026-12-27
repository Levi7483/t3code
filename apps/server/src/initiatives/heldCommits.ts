// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only names a private ref, so callers need no Crypto service.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export class HeldCommitsError extends Schema.TaggedError<HeldCommitsError>()("HeldCommitsError", {
  message: Schema.String,
}) {}

/** The head of a pull request itself, for one from a fork or whose branch is gone. */
type HeadRefOf = ((number: number) => string) | undefined;

const branchRef = (branch: string) => `refs/heads/${branch}`;
const lines = (text: string) => text.split("\n").filter((line) => line !== "");

const OWN_WORK = /^\w+ (?:commit|revert|am)\b/u;
const ANY_WORK = /^\w+ (?:commit|revert|am|cherry-pick)\b/u;
const madeBy = (work: RegExp) => (line: string) => (work.test(line) ? line.split(" ")[0]! : []);

/** Runs Git in one folder. A failure is the caller's, unless `allowed` says that it is an answer. */
const gitIn = Effect.fnUntraced(function* (cwd: string) {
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
  const readLog = (ref: string) =>
    Effect.map(answers(["reflog", "show", "--format=%H %gs", ref, "--"]), (log) =>
      log === null ? null : lines(log),
    );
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
        "--no-recurse-submodules",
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
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--refmap=",
        "--",
        remote,
        sha,
      ]),
    commitsOf: (...revisions: ReadonlyArray<string>) =>
      Effect.map(run(["rev-list", ...revisions]), lines),
    /**
     * The commits written on a branch of this computer, newest first. That leaves out what was
     * pulled, merged or picked from elsewhere. Null when Git has no such record.
     */
    madeOn: (branch: string) =>
      Effect.map(readLog(branchRef(branch)), (log) => log?.flatMap(madeBy(OWN_WORK)) ?? null),
    /** The commits made in this folder, on whichever branch, and the branches it has been on. */
    folder: Effect.map(readLog("HEAD"), (log) => ({
      made: log?.flatMap(madeBy(ANY_WORK)) ?? [],
      branches: new Set(
        log?.flatMap((line) => / checkout: moving from \S+ to (\S+)$/u.exec(line)?.[1] ?? []),
      ),
    })),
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
  readonly headRefOf?: HeadRefOf;
}) {
  const { remote, defaultBranch, headRefOf } = input;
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
  const headRefs = headRefOf === undefined ? [] : held.map(({ number }) => headRefOf(number));
  const fetched = yield* git.fetch(remote, [input.head.ref, ...branches, ...headRefs]);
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
    const current =
      (headBranch === null ? undefined : fetched.get(branchRef(headBranch))) ??
      (headRefOf === undefined ? undefined : fetched.get(headRefOf(number)));
    if (current !== undefined) return current;
    if (headSha === null) return yield* unreadable(`the head of #${number}`);
    const local = yield* git.commit(headSha);
    if (local !== null) return local;
    yield* git
      .fetchCommit(remote, headSha)
      .pipe(Effect.mapError(() => unreadable(`the head of #${number}`)));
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
      // Also what it had before it was amended or rebased.
      const made = row.headBranch === null ? null : yield* git.madeOn(row.headBranch);
      const revisions = [own, ...(made ?? []), ...excluded.map((commit) => `^${commit}`)];
      const missing = new Set(yield* git.commitsOf(...revisions, `^${head}`));
      return (yield* git.commitsOf(...revisions)).some((commit) => !missing.has(commit));
    }),
  );
});

interface WatchedBranch {
  readonly key: string;
  readonly branch: string | null;
  readonly base: string | null;
  readonly headRef: string | null;
  /** Null for one that wasn't there at the last look. */
  readonly lastHead: string | null;
  /** A worker may not have pushed its branch, so its own checkout is asked first. */
  readonly inCheckout: boolean;
  /** Whether anyone should be told when its commits land. */
  readonly watched: boolean;
}

/** What one look at the default branch saw, by the keys of the branches. */
export interface DefaultBranchLook {
  /** On the remote, or in the folder when there is none. */
  readonly mainline: string;
  readonly localMainline: string | null;
  /** The commit that the project's folder is on. */
  readonly checkedOut: string | null;
  readonly heads: ReadonlyMap<string, string>;
  readonly bases: ReadonlyMap<string, string>;
}

/**
 * Looks at the default branch, and finds the commits of watched branches that came to it since the
 * last look, whether merged, pushed or cherry-picked. In doubt, a commit is left out: one that was
 * on the default branch, the branch below or the project's folder before, or is older than the run.
 */
export const landedCommits = Effect.fn("landedCommits")(function* (input: {
  readonly cwd: string;
  readonly remote: string | null;
  readonly defaultBranch: string;
  readonly startedAt: string;
  readonly branches: ReadonlyArray<WatchedBranch>;
  /** The default branch at the last look. */
  readonly lastMainline: string | null;
  /** The rest of that look, unless T3 has restarted since. */
  readonly last: DefaultBranchLook | undefined;
}) {
  const { remote, defaultBranch, branches, last } = input;
  const git = yield* gitIn(input.cwd);
  const fetched =
    remote === null
      ? new Map<string, string>()
      : yield* git.fetch(remote, [
          branchRef(defaultBranch),
          ...branches.flatMap(({ branch, base, headRef }) => [
            ...[branch, base].flatMap((name) => (name === null ? [] : branchRef(name))),
            ...(headRef === null ? [] : [headRef]),
          ]),
        ]);
  const localMainline = yield* git.commit(branchRef(defaultBranch));
  const mainline =
    remote === null ? localMainline : (fetched.get(branchRef(defaultBranch)) ?? null);
  if (mainline === null) {
    return yield* new HeldCommitsError({ message: `T3 couldn't read ${defaultBranch}.` });
  }
  const heads = new Map<string, string>();
  const bases = new Map<string, string>();
  /** What was made on each watched branch, for commits that landed before a look saw them. */
  const madeOn = new Map<string, ReadonlyArray<string>>();
  for (const { key, branch, base, headRef, lastHead, inCheckout, watched } of branches) {
    const published =
      (branch === null ? undefined : fetched.get(branchRef(branch))) ??
      (headRef === null ? undefined : fetched.get(headRef));
    const made = watched && branch !== null ? yield* git.madeOn(branch) : null;
    if (made !== null) madeOn.set(key, made);
    const local = inCheckout && branch !== null ? yield* git.commit(branchRef(branch)) : null;
    // A branch that is gone still has the commits it had.
    const saved = lastHead === null ? null : yield* git.commit(lastHead);
    const head = local ?? published ?? saved ?? made?.[0] ?? null;
    if (head !== null) heads.set(key, head);
    const below = base === null ? undefined : fetched.get(branchRef(base));
    if (below !== undefined) bases.set(key, below);
  }
  const look: DefaultBranchLook = {
    mainline,
    localMainline,
    checkedOut: yield* git.commit("HEAD"),
    heads,
    bases,
  };
  const lastMainline = input.lastMainline === null ? null : yield* git.commit(input.lastMainline);
  if (lastMainline === null) return { look, landed: [] };

  const before = last ?? look;
  const startedAt = Math.floor(Date.parse(input.startedAt) / 1_000);
  const mainlines = [mainline, ...(localMainline === null ? [] : [localMainline])];
  const without = (...commits: ReadonlyArray<string | null | undefined>) =>
    commits.flatMap((commit) => (commit == null ? [] : `^${commit}`));
  const { commitsOf } = git;
  /** The commits of `head` that `other` has a copy of, made since the last look. */
  const copiedTo = (other: string, head: string) =>
    Effect.map(
      commitsOf(
        "--no-merges",
        "--cherry-mark",
        "--right-only",
        `${other}...${head}`,
        ...without(lastMainline, before.localMainline),
      ),
      (marked) => marked.flatMap((line) => (line.startsWith("=") ? line.slice(1) : [])),
    );

  const landed: Array<{
    readonly head: string;
    readonly commits: ReadonlySet<string>;
    /** The branch they were made on, which may not have been pushed. */
    readonly madeOn: string | null;
  }> = [];
  const folder = yield* git.folder;
  const sources = yield* Effect.forEach(branches, ({ key, branch, lastHead, watched }) =>
    Effect.map(lastHead === null ? Effect.succeed(null) : git.commit(lastHead), (seen) => {
      const [newest] = madeOn.get(key) ?? [];
      return !watched
        ? []
        : [
            ...(seen === null ? [] : [{ key, branch, head: seen, isSeen: true }]),
            ...(newest === undefined ? [] : [{ key, branch, head: newest, isSeen: false }]),
          ];
    }),
  );
  for (const { key, branch, head, isSeen } of sources.flat()) {
    const made = new Set(madeOn.get(key));
    // It may have started from a branch on which the user goes on working. A worker that has
    // worked in the folder itself can have made these.
    const isFolders = branch !== null && folder.branches.has(branch);
    const others = new Set(isFolders ? [] : folder.made.filter((commit) => !made.has(commit)));
    const own = (yield* commitsOf(
      "--no-merges",
      "--timestamp",
      head,
      ...without(
        lastMainline,
        before.localMainline,
        isSeen && !isFolders ? before.checkedOut : null,
        before.bases.get(key),
      ),
    )).flatMap((line) => {
      const [time, commit] = line.split(" ");
      const isOwn = isSeen ? !others.has(commit!) : made.has(commit!);
      return isOwn && Number(time) >= startedAt ? commit! : [];
    });
    if (own.length === 0) continue;
    const missing = new Set(yield* commitsOf(head, ...without(...mainlines)));
    const copied = new Set((yield* Effect.forEach(mainlines, (to) => copiedTo(to, head))).flat());
    const commits = own.filter((commit) => !missing.has(commit) || copied.has(commit));
    if (commits.length > 0) {
      landed.push({ head, commits: new Set(commits), madeOn: isSeen ? null : key });
    }
  }
  if (landed.length === 0) return { look, landed: [] };

  const holders = new Map<string, Array<{ readonly key: string; readonly left: number }>>();
  for (const [key, head] of heads) {
    const left = (yield* commitsOf(head, ...without(...mainlines))).length;
    const contained = new Set(yield* commitsOf(head, ...without(lastMainline)));
    const held = new Set<string>();
    for (const source of landed) {
      const copied = new Set(yield* copiedTo(head, source.head));
      for (const commit of source.commits) {
        if (source.madeOn === key || contained.has(commit) || copied.has(commit)) held.add(commit);
      }
    }
    for (const commit of held) {
      holders.set(commit, [...(holders.get(commit) ?? []), { key, left }]);
    }
  }
  return { look, landed: [...holders.values()] };
});
