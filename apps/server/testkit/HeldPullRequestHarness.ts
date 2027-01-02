import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  type InstructedMergeRead,
  type ProviderChangeRequestDetail,
  PullRequestProviderError,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as WriteGate from "@t3tools/source-control-core/server/WriteGate";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as InitiativeRunStore from "../src/initiatives/InitiativeRunStore.ts";
import * as InitiativeStore from "../src/initiatives/InitiativeStore.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import { type InitiativeRunKit, runId, withRuns } from "./InitiativeRunHarness.ts";
import { makePullRequestServiceHarness } from "./PullRequestServiceHarness.ts";

export const REPOSITORY = "acme/web";

/**
 * Real Git: `remote` is the host's repository, `checkout` the project's folder, and `clone` where
 * everyone else works, so `checkout` knows only what T3 fetches itself.
 */
export const makeRepository = Effect.fn("makeRepository")(function* (
  remoteUrl = `https://github.com/${REPOSITORY}.git`,
) {
  const fs = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-held-prs-" }));
  const remote = `${root}/remote.git`;
  const checkout = `${root}/checkout`;
  const clone = `${root}/clone`;
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "HeldPullRequestHarness.git", cwd, args })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  const inClone = (...args: ReadonlyArray<string>) => git(clone, ...args);
  /** T3's Git settings refuse to find a bare repository by its folder. */
  const inRemote = (...args: ReadonlyArray<string>) => git(root, "--git-dir", remote, ...args);

  yield* git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  yield* inRemote("config", "uploadpack.allowAnySHA1InWant", "true");
  for (const folder of [clone, checkout]) {
    yield* git(root, "init", "--quiet", "--initial-branch=main", folder);
    yield* git(folder, "config", "user.name", "Test");
    yield* git(folder, "config", "user.email", "test@example.com");
    yield* git(folder, "config", `url.${remote}.insteadOf`, remoteUrl);
    yield* git(folder, "remote", "add", "origin", remoteUrl);
  }

  let files = 0;
  /** Commits a new file in one of the folders. */
  const addFile = Effect.fn("addFile")(function* (folder: string, message?: string) {
    const name = `file-${(files += 1)}.txt`;
    yield* fs.writeFileString(`${folder}/${name}`, `${name}\n`);
    yield* git(folder, "add", name);
    yield* git(folder, "commit", "--quiet", "-m", message ?? `Add ${name}`);
  });
  /** Commits a new file to the branch and pushes it. */
  const commit = Effect.fn("commit")(function* (branch: string) {
    yield* inClone("checkout", "--quiet", branch);
    yield* addFile(clone);
    yield* inClone("push", "--quiet", "origin", branch);
    return yield* inClone("rev-parse", "HEAD");
  });
  yield* inClone("commit", "--quiet", "--allow-empty", "-m", "Start");
  const start = yield* commit("main");
  yield* git(checkout, "fetch", "--quiet", "origin");
  yield* git(checkout, "checkout", "--quiet", "main");

  return {
    remote,
    checkout,
    clone,
    start,
    git,
    inClone,
    inRemote,
    addFile,
    commit,
    /** A new branch from `from`, with a commit of its own. */
    branch: (name: string, from = "main") =>
      Effect.andThen(inClone("checkout", "--quiet", "--no-track", "-b", name, from), commit(name)),
    /** Merges `other` into the branch and pushes it. */
    merge: Effect.fn("merge")(function* (branch: string, other: string) {
      yield* inClone("checkout", "--quiet", branch);
      yield* inClone("merge", "--quiet", "--no-ff", "--no-edit", other);
      yield* inClone("push", "--quiet", "origin", branch);
    }),
    push: (refspec: string) => inClone("push", "--quiet", "origin", refspec),
    headOf: (branch: string) => inRemote("rev-parse", `refs/heads/${branch}`),
    /** The host can't be reached until this is undone. */
    disconnect: fs.rename(remote, `${remote}.away`),
    reconnect: fs.rename(`${remote}.away`, remote),
  };
});
export type TestRepository = Effect.Success<ReturnType<typeof makeRepository>>;

const HOSTS = {
  github: { host: "github.com", path: "pull" },
  gitlab: { host: "gitlab.com", path: "-/merge_requests" },
  forgejo: { host: "codeberg.org", path: "pulls" },
} as const;
export type FakeHostKind = keyof typeof HOSTS;

const at = "2026-01-01T00:00:00.000Z";
const ACTIONS = [
  "merge",
  "ready",
  "draft",
  "close",
  "reopen",
  "enable-auto-merge",
  "disable-auto-merge",
] as const;

const hostedPullRequest = (kind: FakeHostKind, number: number): ProviderChangeRequestDetail => ({
  number,
  title: `Pull request ${number}`,
  url: `https://${HOSTS[kind].host}/${REPOSITORY}/${HOSTS[kind].path}/${number}`,
  author: null,
  body: "",
  headBranch: `feature-${number}`,
  headRepositoryNameWithOwner: REPOSITORY,
  baseBranch: "main",
  headSha: "0".repeat(40),
  state: "open",
  isDraft: true,
  autoMergeEnabled: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  createdAt: at,
  updatedAt: at,
  mergedAt: null,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewerPermissions: {
    actions: ACTIONS,
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
  },
});

/** A host that remembers its pull requests and every write it received. */
export const makeFakeHost = (kind: FakeHostKind = "github") => {
  const provider = SourceControlProviderKind.make(kind);
  const failed = (operation: string) =>
    new PullRequestProviderError({ provider, operation, reason: "failed", detail: "HTTP 504" });
  const pullRequests = new Map<number, ProviderChangeRequestDetail>();
  const host = {
    kind,
    host: HOSTS[kind].host,
    pullRequests,
    /** Each write, such as `merge #12`. */
    writes: [] as Array<string>,
    /** Reads of a pull request or its stack, permissions aside. */
    reads: 0,
    /** What `reads` was at the last action. */
    readsBeforeWrite: 0,
    /** Lower to upper, as one native stack. */
    stack: [] as ReadonlyArray<number>,
    /** Whether a merge has to name the stack, instead of always landing what is below. */
    namesStack: true,
    down: false,
    /** How many of the next reads fail. */
    failingReads: 0,
    /** Goes on while the host is being read. */
    onRead: Effect.void as Effect.Effect<void>,
    /** Goes on while T3 asks what it may do, which is after its first look and before its last. */
    onPermissions: Effect.void as Effect.Effect<void>,
    /** Goes on once T3 has prepared an action, just before the host gets it. */
    beforeWrite: Effect.void as Effect.Effect<void>,
    /** Goes on once the host has rebased, where that takes a request of its own before the merge. */
    onRebased: null as Effect.Effect<void> | null,
    /** Goes on while the host carries out an action. */
    onWrite: Effect.void as Effect.Effect<void>,
    /** What the host does with a text or title it got. */
    onText: Effect.void as Effect.Effect<void>,
    /**
     * `refuses` changes nothing, and `ignores` neither but says that it did; `loses-answer` acts
     * and then fails; `hangs` never answers.
     */
    action: "works" as "works" | "refuses" | "ignores" | "loses-answer" | "hangs",
    /** The pull requests that it refuses to change, whatever `action` is. */
    refusing: new Set<number>(),
    acting: Deferred.makeUnsafe<void>(),
    /** The head each action was pinned to. */
    pinned: [] as Array<string | undefined>,
    /** Whether a short read leaves auto-merge out, as some hosts do. */
    summaryHidesAutoMerge: false,
    /** Whether a full read leaves it out too, as Forgejo's does when it can't read it. */
    detailHidesAutoMerge: false,
    /** Whether the host has auto-merge at all. */
    hasAutoMerge: true,
    set: (number: number, change: Partial<ProviderChangeRequestDetail>) => {
      const known = pullRequests.get(number) ?? hostedPullRequest(kind, number);
      pullRequests.set(number, { ...known, ...change });
      return pullRequests.get(number)!;
    },
  };
  const read = <A>(operation: string, answer: () => A) =>
    Effect.suspend(() => {
      host.reads += 1;
      const isFailing = host.failingReads > 0;
      if (isFailing) host.failingReads -= 1;
      return host.down || isFailing
        ? Effect.fail(failed(operation))
        : Effect.as(host.onRead, answer());
    });
  const readPullRequest = ({ number }: { readonly number: number }) =>
    read("getChangeRequest", () => pullRequests.get(number)!);
  const write = (name: string, { number }: { readonly number: number }) =>
    Effect.sync(() => void host.writes.push(`${name} #${number}`));
  const ask = WriteGate.askBefore("request").pipe(
    WriteGate.gated,
    Effect.mapError(() => failed("runAction")),
  );
  const writeText = (name: string, input: { readonly number: number }) =>
    ask.pipe(Effect.andThen(write(name, input)), Effect.andThen(Effect.suspend(() => host.onText)));
  const readInstructed = (number: number): InstructedMergeRead => {
    const { headSha, headBranch, baseBranch, createdAt, state } = pullRequests.get(number)!;
    return {
      number,
      repository: REPOSITORY,
      headSha: headSha!,
      headBranch,
      fromFork: false,
      baseBranch,
      defaultBranch: "main",
      createdAt,
      state,
      checks: "none",
      blocker: null,
      stack: null,
    };
  };
  const base = fakePullRequestProvider(kind);
  const api: PullRequestProviderApi = {
    ...base,
    readForInstructedMerge: ({ number }) =>
      read("readForInstructedMerge", () => readInstructed(number)),
    capabilities: {
      ...base.capabilities,
      get actions() {
        return ACTIONS.filter((action) => host.hasAutoMerge || !action.endsWith("auto-merge"));
      },
      mergeMethods: ["merge", "squash", "rebase"],
      stacks: true,
      get stackActions() {
        return host.namesStack;
      },
      stackAutoMerge: true,
      labels: true,
    },
    getViewerPermissions: () =>
      Effect.as(
        Effect.suspend(() => host.onPermissions),
        hostedPullRequest(kind, 1).viewerPermissions,
      ),
    listChangeRequests: () =>
      read("listChangeRequests", () => ({
        items: [...pullRequests.values()].filter(({ state }) => state === "open"),
        truncated: false,
        continues: false,
      })),
    getChangeRequest: (input) =>
      Effect.map(readPullRequest(input), ({ autoMergeEnabled, ...detail }) =>
        host.detailHidesAutoMerge || autoMergeEnabled === undefined
          ? detail
          : { ...detail, autoMergeEnabled },
      ),
    getChangeRequestSummary: (input) =>
      Effect.map(readPullRequest(input), ({ headSha, autoMergeEnabled, ...summary }) => ({
        ...summary,
        ...(host.summaryHidesAutoMerge ? {} : { autoMergeEnabled: autoMergeEnabled === true }),
        ...(headSha == null ? {} : { headSha }),
      })),
    getChangeRequestStack: ({ number }) =>
      read("getChangeRequestStack", () =>
        host.stack.includes(number)
          ? {
              id: "stack",
              number: 1,
              url: `https://${host.host}/${REPOSITORY}/stacks/1`,
              base: "main",
              layers: host.stack.map((layer) => {
                const { headBranch, headSha, state } = pullRequests.get(layer)!;
                return { number: layer, headBranch, state, ...(headSha ? { headSha } : {}) };
              }),
            }
          : null,
      ),
    linkChangeRequestStack: () => Effect.succeed(null),
    runAction: (input) =>
      Effect.gen(function* () {
        yield* host.beforeWrite;
        const { directOnly } = input;
        if (directOnly && !(yield* directOnly.beforeSend(readInstructed(input.number))))
          return yield* failed("runAction");
        yield* ask;
        if (host.onRebased !== null) {
          yield* write("rebase", input);
          yield* host.onRebased;
          yield* ask;
        }
        host.readsBeforeWrite = host.reads;
        host.pinned.push(input.expectedHeadSha);
        yield* write(input.action, input);
        yield* Deferred.succeed(host.acting, undefined);
        yield* host.onWrite;
        if (host.action === "hangs") return yield* Effect.never;
        if (host.action === "ignores") return;
        if (host.action === "refuses" || host.refusing.has(input.number))
          return yield* failed("runAction");
        const change = {
          merge: { state: "merged" as const, mergedAt: at },
          ready: { isDraft: false },
          draft: { isDraft: true },
          "enable-auto-merge": { autoMergeEnabled: true },
          "disable-auto-merge": { autoMergeEnabled: false },
        } as Partial<Record<string, Partial<ProviderChangeRequestDetail>>>;
        host.set(input.number, change[input.action] ?? {});
        if (host.action === "loses-answer") return yield* failed("runAction");
      }),
    updateChangeRequest: (input) => writeText("update", input),
    comment: (input) => writeText("comment", input),
    updateComment: (input) => writeText("update comment", input),
    submitReview: (input) => writeText("review", input),
    replyToThread: (input) => writeText("reply", input),
    setLabels: (input) => write("label", input),
  };
  return Object.assign(host, { api });
};
export type FakeHost = ReturnType<typeof makeFakeHost>;

export const projectId = ProjectId.make("web");

const testProject = (
  { kind, host }: Pick<FakeHost, "kind" | "host">,
  workspaceRoot: string,
): OrchestrationProjectShell => ({
  id: projectId,
  title: "Web",
  workspaceRoot,
  repositoryIdentity: {
    canonicalKey: `${host}/${REPOSITORY}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${host}/${REPOSITORY}.git`,
    },
    provider: SourceControlProviderKind.make(kind),
    displayName: REPOSITORY,
    owner: "acme",
    name: "web",
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: at,
  updatedAt: at,
});

const makeHeldKit = Effect.fn("makeHeldKit")(function* (
  kit: InitiativeRunKit,
  kind: FakeHostKind,
  withGit: boolean,
) {
  const host = makeFakeHost(kind);
  // Without Git the folder doesn't exist, so asking Git anything fails.
  const repository = withGit
    ? yield* makeRepository(`https://${host.host}/${REPOSITORY}.git`)
    : null;
  const project = testProject(host, repository?.checkout ?? "/missing/web");
  const harness = yield* makePullRequestServiceHarness({
    projects: [project],
    providers: [host.api],
    origin: () => `${host.host}/${REPOSITORY}`,
    initiatives: Layer.mergeAll(
      Layer.succeed(SqlClient.SqlClient, kit.sql),
      Layer.succeed(InitiativeStore.InitiativeStore, kit.store),
      Layer.succeed(InitiativeRunStore.InitiativeRunStore, kit.runs),
    ),
  });
  const ref = (number: number) => ({
    projectId,
    host: host.host,
    repository: REPOSITORY,
    number,
  });
  /** Opens it on the host. Its head is what its branch is now, if the repository has that. */
  const hosted = Effect.fn("hosted")(function* (
    number: number,
    change: Partial<ProviderChangeRequestDetail> = {},
  ) {
    const headSha =
      repository === null
        ? undefined
        : yield* repository
            .headOf(change.headBranch ?? `feature-${number}`)
            .pipe(Effect.orElseSucceed(() => undefined));
    if (headSha !== undefined) {
      yield* repository!.inRemote("update-ref", `refs/pull/${number}/head`, headSha);
    }
    return host.set(number, { ...(headSha === undefined ? {} : { headSha }), ...change });
  });
  const join = Effect.fn("join")(function* (
    threadId: ThreadId,
    number: number,
    input: Parameters<InitiativeRunKit["join"]>[2] = {},
  ) {
    const { url, headBranch, baseBranch } = host.pullRequests.get(number)!;
    return yield* kit.join(threadId, number, {
      host: host.host,
      url,
      headBranch,
      baseBranch,
      ...input,
    });
  });
  return {
    ...kit,
    host,
    project,
    harness,
    pullRequests: harness.service,
    policy: harness.policy,
    /** Null in a test without Git. */
    repository,
    ref,
    hosted,
    join,
    /** An initiative whose run is going, and a worker of it on `branch`. */
    running: Effect.fn("running")(function* (name: string, branch: string) {
      const initiative = yield* kit.createInitiative(name);
      const id = runId(`${name}-run`);
      yield* kit.runs.open({
        runId: id,
        initiativeId: initiative.initiativeId,
        goal: "Ship it",
        ...(repository === null ? {} : { defaultBranch: "main", startCommit: repository.start }),
      });
      yield* kit.runs.move({ runId: id, from: ["first-questions"], to: "running" });
      const thread = { ...(yield* kit.worker(`${name}-worker`, initiative.initiativeId)), branch };
      yield* kit.saveThread("thread.metadata-updated", thread);
      return { ...initiative, runId: id, worker: thread };
    }),
    end: (id: InitiativeRunId) =>
      kit.runs.move({
        runId: id,
        from: ["running"],
        to: "ended",
        values: { ended: { reason: "user" } },
      }),
    row: (id: InitiativeRunId, number: number) =>
      Effect.map(kit.runs.pullRequests(id), (rows) => rows.find((row) => row.number === number)),
  };
});
export type HeldPullRequestKit = Effect.Success<ReturnType<typeof makeHeldKit>>;
type GitKit = HeldPullRequestKit & { readonly repository: TestRepository };

/** Runs `body` on a server with initiatives, real pull request code, real Git and a fake host. */
export const withHeldPullRequests = <A, E, R>(
  body: (kit: GitKit) => Effect.Effect<A, E, R>,
  kind: FakeHostKind = "github",
) =>
  withRuns((kit) => Effect.flatMap(makeHeldKit(kit, kind, true), (held) => body(held as GitKit)));

/** The same without a repository on disk, for what must not need Git. */
export const withoutGit = <A, E, R>(
  body: (kit: HeldPullRequestKit) => Effect.Effect<A, E, R>,
  kind: FakeHostKind = "github",
  options?: Parameters<typeof withRuns>[1],
) => withRuns((kit) => Effect.flatMap(makeHeldKit(kit, kind, false), body), options);
