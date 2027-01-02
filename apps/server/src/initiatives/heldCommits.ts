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

/** Enough for a branch that is amended again and again, and few enough for one command. */
const VERSIONS_READ = 300;

const branchRef = (branch: string) => `refs/heads/${branch}`;
const lines = (text: string) => text.split("\n").filter((line) => line !== "");

// A commit that was picked from elsewhere is someone else's, also after a conflict.
const WRITTEN = /^\w+ (?:commit(?! \(cherry-pick\))|revert|am)\b/u;
const WRITTEN_IN_FOLDER = /^\w+ (?:commit|revert|am|cherry-pick|rebase)\b/u;
/** Whether a branch began here as the remote's branch of that name, so others wrote it too. */
const isCopyOf = (branch: string, first: string) =>
  /^\w+ fetch\b/u.test(first) || (first.includes(" Created from ") && first.endsWith(`/${branch}`));
const shaOf = (line: string) => line.split(" ")[0]!;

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
     * What Git recorded of a branch on this computer, newest first: every commit it was on, and
     * those written on it, which leaves out what was pulled, merged or picked from elsewhere.
     */
    branchLog: (branch: string) =>
      Effect.map(readLog(branchRef(branch)), (log) => {
        // Git answers with an empty record when it keeps none.
        if (log === null || log.length === 0) return null;
        return {
          versions: [...new Set(log.map(shaOf))],
          written: log.filter((line) => WRITTEN.test(line)).map(shaOf),
          isCopy: isCopyOf(branch, log.at(-1) ?? ""),
        };
      }),
    /** What this computer has fetched or pushed of the remote's branch, newest first. */
    fetchedVersions: (remote: string, branch: string) =>
      Effect.map(readLog(`refs/remotes/${remote}/${branch}`), (log) => (log ?? []).map(shaOf)),
    /** What was written in this folder, on whichever branch. */
    writtenInFolder: Effect.map(readLog("HEAD"), (log) =>
      (log ?? []).filter((line) => WRITTEN_IN_FOLDER.test(line)).map(shaOf),
    ),
    /** Those of the commits that no other of them contains. */
    tipsOf: (commits: ReadonlyArray<string>) =>
      commits.length < 2
        ? Effect.succeed(commits)
        : Effect.map(run(["merge-base", "--independent", ...commits]), lines),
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
  readonly earlierHeads: ReadonlyArray<string>;
  readonly seenState?: string | null;
}

/**
 * The rule: a held branch is in `head` if they share a commit, or an identical copy of one, with
 * any version of it that Git recorded here or T3 saved. What is on the remote's default branch, only
 * of the branch below (if a run let go of that, of its approved head), or was let go without any of
 * it doesn't count. If that can't be told, it fails.
 */
export const containsHeld = Effect.fn("containsHeld")(function* <Held extends HeldBranch>(input: {
  readonly cwd: string;
  readonly remote: string;
  /** `sha`, when given, is the commit that is checked instead of what `ref` is by now. */
  readonly head: { readonly ref: string; readonly sha?: string | undefined };
  /** Whether `head` is merged already, so that the default branch may have all of it by now. */
  readonly isMerged?: boolean;
  readonly defaultBranch: string;
  readonly held: ReadonlyArray<Held>;
  /** Heads that the user let go. They limit what is held, never what lands. */
  readonly accepted: ReadonlyArray<string>;
  /** Those of them that are the heads of pull requests which this one is stacked on. */
  readonly approvedBelow?: (held: Held) => ReadonlyArray<string>;
  /** Branches that a run let go of. Only an approved head says which of their commits count. */
  readonly released?: ReadonlySet<string>;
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

  const base = input.base === undefined ? undefined : fetched.get(branchRef(input.base));
  /** The default branch before the merge, or as it is when that can't be told. */
  const beforeMerge = Effect.gen(function* () {
    const after = new Set(yield* git.commitsOf("--ancestry-path", mainline, `^${head}`));
    const line = yield* git.commitsOf("--first-parent", "--reverse", mainline, `^${head}`);
    const merge = line.find((commit) => after.has(commit));
    return (merge === undefined ? null : yield* git.commit(`${merge}^1`)) ?? mainline;
  });
  const main = input.isMerged === true ? yield* beforeMerge : mainline;
  const landed = [main, base].flatMap((sha) => (sha === undefined ? [] : `^${sha}`));
  const landing = new Set(yield* git.commitsOf(head, ...landed));
  const accepted = new Set(input.accepted);
  /** Each commit after its parents, with their ids. */
  const historyOf = (...revisions: ReadonlyArray<string>) =>
    Effect.map(git.commitsOf("--parents", "--topo-order", "--reverse", ...revisions), (history) =>
      history.map((line) => line.split(" ")),
    );
  /** Those of the heads that have none of the commits in their history. */
  const without = Effect.fnUntraced(function* (
    heads: ReadonlySet<string>,
    commits: ReadonlyArray<string>,
    versions: ReadonlyArray<string>,
  ) {
    if (heads.size === 0) return [];
    const carrying = new Set(commits);
    const found: Array<string> = [];
    for (const [commit = "", ...parents] of yield* historyOf(...versions, ...landed)) {
      if (parents.some((parent) => carrying.has(parent))) carrying.add(commit);
      if (heads.has(commit) && !carrying.has(commit)) found.push(commit);
    }
    return found;
  });

  const readSaved = Effect.fnUntraced(function* (sha: string, what: string) {
    const local = yield* git.commit(sha);
    if (local !== null) return local;
    yield* git.fetchCommit(remote, sha).pipe(Effect.mapError(() => unreadable(what)));
    return (yield* git.commit(sha)) ?? (yield* unreadable(what));
  });
  const readHead = Effect.fnUntraced(function* ({ number, headBranch, headSha }: Held) {
    const current =
      (headBranch === null ? undefined : fetched.get(branchRef(headBranch))) ??
      (headRefOf === undefined ? undefined : fetched.get(headRefOf(number)));
    if (current !== undefined) return current;
    if (headSha === null) return yield* unreadable(`the head of #${number}`);
    return yield* readSaved(headSha, `the head of #${number}`);
  });

  return yield* Effect.filter(
    held,
    Effect.fnUntraced(function* (row) {
      const own = yield* readHead(row);
      const below =
        row.baseBranch === null || input.released?.has(row.baseBranch)
          ? undefined
          : fetched.get(branchRef(row.baseBranch));
      const isInBelow = (version: string) =>
        below === undefined ? Effect.succeed(false) : git.isAncestor(version, below);
      const log = row.headBranch === null ? null : yield* git.branchLog(row.headBranch);
      const fetchedHere =
        row.headBranch === null ? [] : yield* git.fetchedVersions(remote, row.headBranch);
      const saved = yield* Effect.forEach(
        [...row.earlierHeads, ...(row.headSha === null ? [] : [row.headSha])],
        (sha) => readSaved(sha, `an earlier version of #${row.number}`),
      );
      const versions = [...new Set([own, ...saved, ...(log?.versions ?? []), ...fetchedHere])];
      if (versions.length > VERSIONS_READ) {
        return yield* new HeldCommitsError({
          message: `The branch of #${row.number} has had too many versions to compare.`,
        });
      }
      const written = log?.written ?? [];
      const approved = (yield* Effect.forEach(
        input.approvedBelow?.(row) ?? [],
        git.commit,
      )).flatMap((sha) => sha ?? []);
      // A stack that was split after it was written has the lower part's commits in this branch's
      // record too, so for that part only what was this pull request's head counts.
      const split = yield* without(new Set(approved), [own, ...saved], approved);
      const exempt = [
        ...split,
        ...(yield* without(accepted, [own, ...saved, ...written], versions)),
      ].map((sha) => `^${sha}`);
      const excluded = [...landed, ...exempt];
      const withBelow =
        below === undefined || (yield* isInBelow(own)) ? excluded : [...excluded, `^${below}`];
      const writtenHere = written.filter((commit) => landing.has(commit));
      if (writtenHere.length > 0) {
        const ofSplit = new Set(split.length === 0 ? [] : yield* git.commitsOf(...split));
        if (writtenHere.some((commit) => !ofSplit.has(commit))) return true;
      }
      const isShared = Effect.fnUntraced(function* (
        compared: ReadonlyArray<string>,
        exclude: ReadonlyArray<string>,
      ) {
        if (compared.length === 0) return false;
        const theirs = new Set<string>();
        const tips = new Set<string>();
        for (const [commit = "", ...parents] of yield* historyOf(...compared, ...exclude)) {
          if (landing.has(commit)) return true;
          theirs.add(commit);
          // Git finds no copy that a merge has on both of its sides, so each side is compared.
          if (parents.length > 1) continue;
          for (const parent of parents) tips.delete(parent);
          tips.add(commit);
        }
        if (tips.size > VERSIONS_READ) return yield* unreadable(`the patches of #${row.number}`);
        const copies = yield* Effect.forEach([...tips], (version) =>
          git.commitsOf(
            "--no-merges",
            "--cherry-mark",
            "--right-only",
            `${head}...${version}`,
            ...landed,
          ),
        );
        return copies.flat().some((line) => line.startsWith("=") && theirs.has(line.slice(1)));
      });
      // The branch below may have got one of these since, which makes it no less held.
      const heldBelow = yield* Effect.filter([...new Set(saved)], isInBelow);
      return (yield* isShared(versions, withBelow)) || (yield* isShared(heldBelow, excluded));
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

interface Written {
  readonly versions: ReadonlyArray<string>;
  readonly written: ReadonlyArray<string>;
  readonly isCopy: boolean;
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
  /** What was written on each branch of this computer, also once it is deleted. */
  readonly written: ReadonlyMap<string, Written>;
}

/**
 * The rule: a watched branch landed if a commit of its own, or an identical copy, is on the default
 * branch, here or on the remote, and was on neither at the last look. Its own are those Git recorded
 * as written on it; for one from elsewhere, also what it had then and hadn't merged in. In doubt it
 * says nothing.
 */
export const landedCommits = Effect.fn("landedCommits")(function* (input: {
  readonly cwd: string;
  readonly remote: string | null;
  readonly defaultBranch: string;
  readonly startedAt: string;
  readonly branches: ReadonlyArray<WatchedBranch>;
  /** The default branch at the last look. */
  readonly lastMainline: string | null;
  readonly lastLocalMainline: string | null;
  readonly lastCheckedOut: string | null;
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
  const written = new Map<string, Written>();
  for (const { key, branch, base, headRef, lastHead, inCheckout, watched } of branches) {
    const published =
      (branch === null ? undefined : fetched.get(branchRef(branch))) ??
      (headRef === null ? undefined : fetched.get(headRef));
    const log = watched && branch !== null ? yield* git.branchLog(branch) : null;
    const own = log ?? last?.written.get(key);
    if (own !== undefined) {
      written.set(key, { ...own, written: own.written.slice(0, VERSIONS_READ) });
    }
    const local = inCheckout && branch !== null ? yield* git.commit(branchRef(branch)) : null;
    // A branch that is gone still has the commits it had.
    const saved = lastHead === null ? null : yield* git.commit(lastHead);
    const head = local ?? published ?? saved ?? own?.written[0] ?? null;
    if (head !== null) heads.set(key, head);
    const isStacked = base !== null && base !== defaultBranch;
    const below = isStacked ? fetched.get(branchRef(base)) : undefined;
    if (below !== undefined) bases.set(key, below);
  }
  const look: DefaultBranchLook = {
    mainline,
    localMainline,
    checkedOut: yield* git.commit("HEAD"),
    heads,
    bases,
    written,
  };
  const lastMainline = input.lastMainline === null ? null : yield* git.commit(input.lastMainline);
  if (lastMainline === null) return { look, landed: [] };

  // Null in a run that was saved before T3 kept these.
  const savedOr = (sha: string | null, now: string | null) =>
    sha === null ? Effect.succeed(now) : Effect.map(git.commit(sha), (commit) => commit ?? now);
  const before = last ?? {
    ...look,
    localMainline: yield* savedOr(input.lastLocalMainline, localMainline),
    checkedOut: yield* savedOr(input.lastCheckedOut, look.checkedOut),
  };
  const startedAt = Math.floor(Date.parse(input.startedAt) / 1_000);
  const mainlines = [mainline, ...(localMainline === null ? [] : [localMainline])];
  const without = (...commits: ReadonlyArray<string | null | undefined>) =>
    commits.flatMap((commit) => (commit == null ? [] : `^${commit}`));
  const { commitsOf } = git;
  const known = without(lastMainline, before.localMainline);
  /** The commits of `head` that `other` has got a copy of since the last look. */
  const copiedTo = (other: string, head: string) =>
    Effect.map(
      commitsOf("--no-merges", "--cherry-mark", "--right-only", `${other}...${head}`, ...known),
      (marked) => marked.flatMap((line) => (line.startsWith("=") ? line.slice(1) : [])),
    );

  interface Source {
    readonly key: string;
    readonly head: string;
    readonly isOwn: (commit: string) => boolean;
    readonly walk: ReadonlyArray<string>;
    /** Excludes what was known before. */
    readonly before: ReadonlyArray<string>;
  }
  const others = new Set(yield* git.writtenInFolder);
  const sources = yield* Effect.forEach(
    branches.filter(({ watched }) => watched),
    Effect.fnUntraced(function* ({
      key,
      lastHead,
    }): Effect.fn.Return<ReadonlyArray<Source>, Effect.Error<ReturnType<typeof commitsOf>>> {
      const own = written.get(key);
      const isOwn = new Set(own?.written);
      const recorded = (yield* git.tipsOf([...isOwn])).map((head) => ({
        key,
        head,
        isOwn: (commit: string) => isOwn.has(commit),
        walk: [],
        before: known,
      }));
      if (own?.isCopy === false) return recorded;
      const head = lastHead === null ? null : yield* git.commit(lastHead);
      if (head === null) return recorded;
      return [
        ...recorded,
        {
          key,
          head,
          // It may have started from a branch on which the user goes on working.
          isOwn: (commit) => !others.has(commit),
          // What it merged in was written on another branch.
          walk: ["--first-parent"],
          before: [
            ...known,
            ...without(
              // On this very branch, that says nothing of whose the commits are.
              ...(own?.versions.includes(before.checkedOut ?? "") ? [] : [before.checkedOut]),
              before.bases.get(key),
            ),
          ],
        },
      ];
    }),
  );
  const landed: Array<Source & { readonly commits: ReadonlySet<string> }> = [];
  for (const source of sources.flat()) {
    const { head, isOwn } = source;
    const own = (yield* commitsOf(
      "--no-merges",
      "--timestamp",
      ...source.walk,
      head,
      ...source.before,
    )).flatMap((line) => {
      const [time, commit] = line.split(" ");
      return isOwn(commit!) && Number(time) >= startedAt ? commit! : [];
    });
    if (own.length === 0) continue;
    const missing = new Set(yield* commitsOf(head, ...without(...mainlines)));
    const copied = new Set((yield* Effect.forEach(mainlines, (to) => copiedTo(to, head))).flat());
    const commits = own.filter((commit) => !missing.has(commit) || copied.has(commit));
    if (commits.length > 0) landed.push({ ...source, commits: new Set(commits) });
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
        if (source.key === key || contained.has(commit) || copied.has(commit)) held.add(commit);
      }
    }
    for (const commit of held) {
      holders.set(commit, [...(holders.get(commit) ?? []), { key, left }]);
    }
  }
  return { look, landed: [...holders.values()] };
});
