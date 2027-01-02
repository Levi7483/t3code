import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { InitiativeRunError, type InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestDetail, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { isPushCommand } from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  landingCommandIn,
  sourceControlDefinitions,
} from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { type DefaultBranchLook, landedCommits } from "./heldCommits.ts";
import { mergesItself, turnOffAutoMerge } from "./heldPullRequests.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import { decisionId } from "./runInterview.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";

type Row = InitiativeRunStore.StoredRunPullRequest;
type Seen = PullRequestSummary | PullRequestDetail;
type RunThread = RunPullRequestPolicy.RunThread;

const MINUTE = 60_000;
const COMMANDS_KEPT = 10 * MINUTE;
const FRESH_FOR = 5 * MINUTE;
const UNANSWERED_CLICK_KEPT = 24 * 60 * MINUTE;

/** Notices what happened outside T3 to the pull requests and commits of autonomous runs. */
export class InitiativeRunWatch extends Context.Service<
  InitiativeRunWatch,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Looks at everything of the run now, and returns once that is saved. */
    readonly check: (runId: InitiativeRunId) => Effect.Effect<void>;
    /**
     * Looks as `check` does, but changes nothing on a host or of another initiative. Answers whether
     * it saw everything. It stops at the first thing that it can't read or that a host has to be
     * told, and leaves that as it is for `check`.
     */
    readonly look: (runId: InitiativeRunId) => Effect.Effect<boolean>;
    /**
     * Reads from the host which pull requests a run's threads already have, before it is opened.
     * Fails when one can't be read, since the run would otherwise hold it later.
     */
    readonly readExisting: (
      run: OpeningRun,
    ) => Effect.Effect<ExistingPullRequests, InitiativeRunError | SqlError.SqlError>;
    /**
     * Saves those as from before the run, so that it holds none of them. Part of the transaction
     * that opens it, and refused when there are others by then.
     */
    readonly joinExisting: (
      run: OpeningRun,
      existing: ExistingPullRequests,
    ) => Effect.Effect<void, InitiativeRunError | SqlError.SqlError>;
    /** The head that the host names now, or null when that can't be read. */
    readonly readHead: (row: Row) => Effect.Effect<string | null>;
  }
>()("t3/initiatives/InitiativeRunWatch") {}

interface OpenedPullRequest {
  readonly thread: RunThread;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly created: boolean;
  /** Whether the user unlinked it, though the thread's branch still leads to it. */
  readonly isDismissed: boolean;
}

/** Ends a `look`. */
class LookStopped extends Schema.TaggedError<LookStopped>()("LookStopped", {
  message: Schema.String,
}) {}

/** What a `look` keeps to itself until it has seen everything. A `check` has none. */
interface LookOnly {
  readonly heads: Map<string, string>;
}

/** A `check` goes on after a failure, and a `look` ends. */
const goOn =
  (lookOnly: LookOnly | undefined) =>
  <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, E, R> =>
    lookOnly === undefined ? Effect.ignoreCause(effect, { log: true }) : effect;

type OpeningRun = NonNullable<Parameters<typeof RunPullRequestPolicy.readRunThreads>[1]>;

/** Those found, and which of them are open now. */
interface ExistingPullRequests {
  readonly found: ReadonlyArray<string>;
  readonly open: ReadonlyArray<
    OpenedPullRequest & {
      readonly headBranch: string | undefined;
      readonly baseBranch: string | undefined;
    }
  >;
}

interface HeardCommand {
  readonly itemId: TurnItemId;
  readonly at: number;
  readonly thread: RunThread;
  readonly merge: ReturnType<typeof landingCommandIn>;
  readonly ready: ReturnType<typeof landingCommandIn>;
  readonly pushes: boolean;
  readonly pushesToDefault: boolean;
}

const decodeLinks = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ThreadPullRequestLink)),
);
const decodeBranchPullRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThreadLinkedPullRequest),
);

/** Whether a `git push` in the command names the branch as where to push. */
const pushesTo = (input: string, branch: string) =>
  [...input.matchAll(/\bgit\b[^;&|\n]*?\spush\s([^;&|\n]*)/gu)].some(([, words = ""]) =>
    words.split(/\s+/u).some((word) => {
      const target = word.replace(/["'+]/gu, "").split(":").at(-1);
      return target === branch || target === `refs/heads/${branch}`;
    }),
  );

const coordinatorOf = (threads: ReadonlyArray<RunThread>) =>
  threads.find(({ threadId, initiativeId }) => threadId === initiativeId);

/** How many pull requests are below it. */
const depthOf = <Item>(item: Item, belowOf: (item: Item) => Item | undefined) => {
  const passed = new Set([item]);
  for (let below = belowOf(item); below !== undefined && !passed.has(below);) {
    passed.add(below);
    below = belowOf(below);
  }
  return passed.size - 1;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const policy = yield* RunPullRequestPolicy.RunPullRequestPolicy;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const git = yield* GitVcsDriver.GitVcsDriver;

  /** Held while a run is looked at. */
  const locks = yield* KeyedLock.make<InitiativeRunId>();
  const looks = new Map<
    InitiativeRunId,
    { readonly at: number; readonly look: DefaultBranchLook }
  >();
  /** Since when a user's merge has been waiting for the host. */
  const clickSeenAt = new Map<string, number>();
  /** The user's auto-merges that the host has shown on the pull request itself. */
  const clicksArmed = new Set<string>();
  /** The heads that the host has named and that aren't looked at yet. */
  const hostHeads = new Map<string, string>();
  let commands: ReadonlyArray<HeardCommand> = [];

  const refOf = ({ projectId, host, repository, number }: Row) => ({
    projectId,
    host,
    repository,
    number,
  });

  /** All of it as the host has it now. `detail` alone can answer from up to a minute ago. */
  const readFresh = (reference: ReturnType<typeof refOf>) =>
    Effect.andThen(
      pullRequests.invalidate({ reference }),
      pullRequests.detail({ ...reference, allowStale: false }),
    );

  /** What the host says now. The time is when it was asked, or earlier. */
  const readNow = Effect.fnUntraced(function* (row: Row) {
    const ref = refOf(row);
    const askedAt = yield* Clock.currentTimeMillis;
    let seen: Seen = yield* pullRequests.summary(ref, { bypassCache: true });
    // A summary can omit draft or auto-merge status and the source repository.
    if (
      seen.state === "open" &&
      (seen.autoMergeEnabled === undefined || seen.isDraft === undefined || row.seenAt === null)
    ) {
      seen = yield* readFresh(ref);
    }
    return { seen, observedAt: Math.min(askedAt, seen.observedAt ?? askedAt) };
  });

  const matching = (
    kind: "merge" | "ready" | "land",
    threads: ReadonlyArray<RunThread>,
    number: number | null,
  ) =>
    commands.flatMap(({ thread, merge, ready, pushesToDefault }) => {
      if (!threads.some(({ threadId }) => threadId === thread.threadId)) return [];
      const command = kind === "ready" ? ready : merge;
      if (
        command !== null &&
        (command.targets === "any" || (number !== null && command.targets.has(number)))
      ) {
        return { thread, name: command.name };
      }
      return kind === "land" && pushesToDefault ? { thread, name: "git push" } : [];
    });

  /** The thread whose command did it, when no other thread's could have. */
  const culpritOf = (...of: Parameters<typeof matching>) => {
    const matches = matching(...of);
    const last = matches.at(-1);
    return last !== undefined &&
      matches.every(({ thread }) => thread.threadId === last.thread.threadId)
      ? {
          threadId: last.thread.threadId,
          reason: `${last.thread.title} did this with ${last.name}.`,
        }
      : {
          threadId: null,
          reason: "It was done outside T3, by someone or something T3 can't identify.",
        };
  };

  /** Saves a problem once. What the user sees or answered already isn't written again. */
  const saveProblem = Effect.fnUntraced(function* (
    runId: InitiativeRunId,
    problem: {
      readonly key: string;
      readonly question: string;
      readonly threadId: ThreadId | null;
      readonly reason: string;
      readonly row?: Row;
    },
  ) {
    const { row, ...rest } = problem;
    const id = decisionId(runId, { key: problem.key });
    if ((yield* runs.decisions(runId)).some((saved) => saved.decisionId === id)) return;
    yield* runs.record({
      ...rest,
      runId,
      source: "t3",
      kind: "problem",
      important: true,
      ...(row === undefined
        ? {}
        : {
            pullRequestKey: {
              host: row.host,
              repository: row.repository,
              number: row.number,
              url: row.url,
            },
          }),
    });
  });

  const readClicked = (row: Row, clicked: number, lookOnly?: LookOnly) => {
    const ref = { ...refOf(row), number: clicked };
    return lookOnly === undefined
      ? pullRequests.detail({ ...ref, allowStale: false }).pipe(Effect.orElseSucceed(() => null))
      : readFresh(ref);
  };

  /**
   * The rule: a click covers one merge of the pull request that was clicked. It ends when that one
   * is closed or no longer set to merge, or, for all it covered, at the first look at the default
   * branch after it merged. If T3 no longer knows which one it was, it ends after a day.
   */
  const isClickOver = Effect.fnUntraced(function* (
    row: Row,
    seen: Seen,
    now: number,
    lookOnly?: LookOnly,
  ) {
    const clickName = `${row.runId} ${RunPullRequestPolicy.nameOf(row)}`;
    if (seen.state === "merged") return false;
    const clicked = policy.mergeClickedOn(row);
    const isAutoMerge = row.userMerged === "auto-merge";
    const isOld = now - (clickSeenAt.get(clickName) ?? now) > UNANSWERED_CLICK_KEPT;
    if (clicked === undefined) {
      if (seen.state === "open" && mergesItself(seen)) return false;
      return (isAutoMerge && clicksArmed.has(clickName)) || isOld;
    }
    const target = clicked === row.number ? seen : yield* readClicked(row, clicked, lookOnly);
    if (target === null || target.state === "merged") return false;
    return target.state === "closed" || (!mergesItself(target) && (isAutoMerge || isOld));
  });

  /** The Git look covers only the project's own repository. Elsewhere a head is what the host says. */
  const saveHostHeads = Effect.fnUntraced(
    function* (runId: InitiativeRunId, covered: string | undefined, lookOnly?: LookOnly) {
      for (const row of yield* runs.pullRequests(runId)) {
        const name = `${runId} ${RunPullRequestPolicy.nameOf(row)}`;
        const headSha = lookOnly?.heads.get(name) ?? hostHeads.get(name);
        hostHeads.delete(name);
        if (row.state !== "held" || row.repository.toLowerCase() === covered) continue;
        if (headSha !== undefined) yield* runs.updatePullRequest(row, { headSha });
      }
    },
    (effect) => sql.withTransaction(effect),
  );

  /** Returns one that is held again to draft and turns off auto-merge, except for what the user confirmed. */
  const pullBack = Effect.fn("InitiativeRunWatch.pullBack")(
    function* (held: Row) {
      const find = Effect.map(runs.pullRequests(held.runId), (rows) =>
        rows.find(
          (row) =>
            RunPullRequestPolicy.nameOf(row) === RunPullRequestPolicy.nameOf(held) &&
            RunPullRequestPolicy.isPullBackDue(row),
        ),
      );
      const row = yield* find;
      if (row === undefined) return;
      const undos = (["disable-auto-merge", "draft"] as const).filter((undo) =>
        undo === "draft" ? !row.userReadied : row.userMerged === null,
      );
      let seen = yield* readFresh(refOf(row));
      const hasAutoMerge = seen.capabilities.actions.includes("disable-auto-merge");
      const isLeft = (undo: RunPullRequestPolicy.Undo) =>
        RunPullRequestPolicy.isUndoLeft(undo, seen, hasAutoMerge);
      const due = undos.filter(isLeft);
      for (const undo of due) {
        yield* pullRequests
          .runAction({ ...refOf(row), action: undo }, { kind: "server" })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not pull back a held pull request", { undo, error }),
            ),
          );
      }
      // What counts is what the host shows now, as the answer of an undo may be lost.
      if (due.length > 0) {
        seen = yield* readFresh(refOf(row)).pipe(Effect.orElseSucceed(() => seen));
      }
      const saved = yield* runs.decisions(row.runId);
      for (const undo of undos) {
        const { key, failed } = RunPullRequestPolicy.undoProblem(undo, row);
        const id = decisionId(row.runId, { key });
        const toldFailed = saved.some((one) => one.decisionId === id && one.question === failed);
        if (isLeft(undo)) yield* policy.recordUndo(row, undo, false);
        // A draft is only worth telling when it didn't work at first.
        else if (
          seen.state === "open" &&
          (toldFailed || (undo === "disable-auto-merge" && due.includes(undo)))
        ) {
          yield* policy.recordUndo(row, undo, true);
        }
      }
      if (seen.state === "merged" && row.userMerged === null) {
        yield* saveProblem(row.runId, {
          ...RunPullRequestPolicy.mergedProblem(row),
          threadId: null,
          row,
        });
      }
      const isDone = !undos.some(isLeft);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* find;
          if (
            now?.releasedAt !== row.releasedAt ||
            now.userReadied !== row.userReadied ||
            now.userMerged !== row.userMerged
          ) {
            return;
          }
          yield* runs.updatePullRequest(now, {
            seenState: seen.state,
            seenDraft: seen.isDraft ?? now.seenDraft,
            seenAt: DateTime.formatIso(yield* DateTime.now),
            ...(isDone ? { releasedAt: null } : {}),
          });
        }),
      );
    },
    (effect, held) => policy.exclusively(held, effect).pipe(Effect.ignoreCause({ log: true })),
  );

  const outdated = ({ number }: Row) =>
    new LookStopped({ message: `#${number} was changed while it was read.` });

  /** Saves what the host says of a held pull request, and what nobody allowed. */
  const settle = Effect.fnUntraced(function* (
    threads: ReadonlyArray<RunThread>,
    before: Row,
    read: { readonly seen: Seen; readonly observedAt: number },
    lookOnly?: LookOnly,
  ) {
    const { runId } = before;
    const name = RunPullRequestPolicy.nameOf(before);
    const leftOn = RunPullRequestPolicy.undoProblem("disable-auto-merge", before);
    const leftOnId = decisionId(runId, leftOn);
    const isLeftOn = (yield* runs.decisions(runId)).some(
      ({ decisionId: id, question }) => id === leftOnId && question === leftOn.failed,
    );
    const isNew = before.seenAt === null;
    let { seen } = read;
    const saved = (yield* runs.pullRequests(runId)).find(
      (row) => RunPullRequestPolicy.nameOf(row) === name,
    );
    // What the user has just clicked stays, also when this read is older.
    const isUnmerged =
      saved?.userMerged === null &&
      (yield* policy.unlessChanged(before, read.observedAt, Effect.void));
    const isDraftDue =
      isNew &&
      isUnmerged &&
      !saved.userReadied &&
      before.notDraft &&
      seen.state === "open" &&
      seen.isDraft === false;
    // T3 undoes only what was set before the run had it, not what an agent did since.
    const isLeftFromBefore = () =>
      mergesItself(seen) &&
      isUnmerged &&
      (isLeftOn || (isNew && matching("merge", threads, before.number).length === 0));
    // Once it is saved as seen, nobody would do either.
    if (lookOnly !== undefined && (isDraftDue || isLeftFromBefore())) {
      return yield* new LookStopped({ message: `#${before.number} has to be changed first.` });
    }
    if (read.seen.headSha != null) {
      (lookOnly?.heads ?? hostHeads).set(`${runId} ${name}`, read.seen.headSha);
    }
    if (isDraftDue) {
      const isDraft = yield* pullRequests
        .runAction({ ...refOf(before), action: "draft" }, { kind: "server" })
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("could not make an autonomous run's pull request a draft", {
              error,
            }).pipe(Effect.as(false)),
          ),
        );
      seen = { ...seen, isDraft };
    }
    const wasLeftOn = lookOnly === undefined && isLeftFromBefore();
    if (wasLeftOn) {
      yield* turnOffAutoMerge(before, refOf(before)).pipe(
        Effect.provideService(PullRequestService.PullRequestService, pullRequests),
        Effect.provideService(RunPullRequestPolicy.RunPullRequestPolicy, policy),
      );
    }

    const save = Effect.gen(function* () {
      const row = (yield* runs.pullRequests(runId)).find(
        (saved) => RunPullRequestPolicy.nameOf(saved) === name,
      );
      if (row?.state !== "held" || RunPullRequestPolicy.isPullBackDue(row)) return;
      const now = yield* Clock.currentTimeMillis;
      const isOpen = seen.state === "open";
      const isArmed = mergesItself(seen);
      const clickName = `${runId} ${name}`;
      if (row.userMerged === null) {
        clickSeenAt.delete(clickName);
        clicksArmed.delete(clickName);
      } else if (!clickSeenAt.has(clickName)) clickSeenAt.set(clickName, now);
      if (isArmed && row.userMerged === "auto-merge") clicksArmed.add(clickName);
      const isOver = row.userMerged !== null && (yield* isClickOver(row, seen, now, lookOnly));

      const problem = (kind: string, question: string, by: "merge" | "ready") =>
        saveProblem(runId, {
          key: `${kind}:${name}`,
          question,
          ...culpritOf(by, threads, row.number),
          row,
        });
      if (
        isOpen &&
        seen.isDraft === false &&
        !row.userReadied &&
        !row.notDraft &&
        row.seenDraft !== false
      ) {
        // A restart between saving the problem and the new state must reuse the same key.
        const key = row.seenDraft === true ? `ready:${row.seenAt}` : "ready";
        yield* problem(key, `Pull request #${row.number} was marked ready outside T3`, "ready");
      }
      if (seen.state === "merged" && row.userMerged === null) {
        yield* problem("merged", `Pull request #${row.number} was merged outside T3`, "merge");
      }
      if (isArmed && !wasLeftOn && row.userMerged === null) {
        yield* problem(
          "auto-merge",
          `Auto-merge was turned on for pull request #${row.number} outside T3`,
          "merge",
        );
      }
      // A fork's branch isn't one of this repository, which may have another of that name. Only a
      // full read tells, so a short one leaves it out.
      const isFork =
        "headRepositoryNameWithOwner" in seen
          ? RunPullRequestPolicy.isFromFork(seen, row.repository)
          : row.headBranch === null;
      yield* runs.updatePullRequest(row, {
        headBranch: isFork ? null : seen.headBranch,
        baseBranch: seen.baseBranch,
        seenState: seen.state,
        seenDraft: seen.isDraft ?? row.seenDraft,
        seenAt: DateTime.formatIso(yield* DateTime.now),
        ...(isOpen && seen.isDraft === true ? { notDraft: false, userReadied: false } : {}),
        ...(isOver ? { userMerged: null } : {}),
      });
    });
    const isSaved = yield* policy.unlessChanged(before, read.observedAt, save);
    if (lookOnly !== undefined && !isSaved) return yield* outdated(before);
  });

  const readOpened = Effect.fnUntraced(function* (
    threads: ReadonlyArray<RunThread>,
    { cached }: { readonly cached: boolean } = { cached: true },
  ) {
    const rows = yield* sql<{
      readonly threadId: ThreadId;
      readonly links: string | null;
      readonly branchPullRequest: string | null;
    }>`
      SELECT thread_id AS "threadId", json_extract(payload_json, '$.pullRequests') AS "links",
        json_extract(payload_json, '$.branchPullRequest') AS "branchPullRequest"
      FROM orchestration_v2_projection_threads
      WHERE ${sql.in(
        "thread_id",
        threads.map(({ threadId }) => threadId),
      )}
    `.pipe(NodeSqliteClient.readOnly);
    return rows.flatMap((row): ReadonlyArray<OpenedPullRequest> => {
      const thread = threads.find(({ threadId }) => threadId === row.threadId)!;
      const allLinks = Option.getOrElse(decodeLinks(row.links), () => []);
      const links = visibleThreadPullRequests(allLinks);
      const ofBranch = Option.getOrNull(decodeBranchPullRequest(row.branchPullRequest));
      const branchKey = ofBranch === null ? null : legacyThreadPullRequestKey(ofBranch);
      return [
        ...links.flatMap(({ host, repository, number, url, source, snapshot }) => {
          const created = source === "created";
          const isOther =
            snapshot !== null &&
            // A merged one stays merged. The rest of what T3 last saw may be old.
            (cached
              ? snapshot.state !== "open" || (!created && snapshot.headBranch !== thread.branch)
              : snapshot.state === "merged");
          return isOther
            ? []
            : { thread, host, repository, number, url, created, isDismissed: false };
        }),
        ...(ofBranch === null || branchKey === null
          ? []
          : [
              {
                ...branchKey,
                thread,
                url: ofBranch.url,
                created: false,
                isDismissed: allLinks.some(
                  (link) =>
                    link.source === "stack-dismissed" &&
                    threadPullRequestKeysEqual(link, branchKey),
                ),
              },
            ]),
      ];
    });
  });

  /** Saves the pull requests of a run's agents that the run doesn't know, lowest of a stack first. */
  const joinOpened = Effect.fnUntraced(function* (
    threads: ReadonlyArray<RunThread>,
    opened: ReadonlyArray<OpenedPullRequest>,
    lookOnly?: LookOnly,
  ) {
    const [first] = threads;
    if (first === undefined || opened.length === 0) return;
    const known = yield* runs.pullRequests(first.runId);
    const unknown = opened.filter(
      (link) =>
        (link.created || link.thread.ownsBranch) &&
        !known.some((row) => RunPullRequestPolicy.isSamePullRequest(row, link)),
    );
    // Several threads can have one linked. Only the host's answer tells whose it is.
    const linksOf = (link: OpenedPullRequest) =>
      unknown.filter((other) => RunPullRequestPolicy.isSamePullRequest(other, link));
    const shared = [coordinatorOf(threads)?.branch, first.defaultBranch];
    const found = (yield* Effect.forEach(
      unknown.filter((link) => linksOf(link)[0] === link),
      Effect.fnUntraced(
        function* (anyLink) {
          const { thread, host, repository, number } = anyLink;
          const observedAt = yield* Clock.currentTimeMillis;
          const ref = { projectId: thread.projectId, host, repository, number };
          const seen = yield* lookOnly === undefined
            ? pullRequests.detail({ ...ref, allowStale: false })
            : readFresh(ref);
          const isFork = RunPullRequestPolicy.isFromFork(seen, repository);
          const link = linksOf(anyLink).find(({ thread, created }) =>
            isFork
              ? created
              : !shared.includes(seen.headBranch) && (created || seen.headBranch === thread.branch),
          );
          return seen.state === "open" && link !== undefined
            ? [{ link, seen, observedAt: Math.min(observedAt, seen.observedAt ?? observedAt) }]
            : [];
        },
        (effect, link) =>
          effect.pipe(
            Effect.catchIf(
              // No run can hold one of a repository that T3 doesn't have.
              (error) =>
                lookOnly === undefined ||
                (error._tag === "PullRequestUnavailableError" &&
                  error.reason === "repository-without-project"),
              (error) =>
                Effect.logWarning("could not read a pull request of an autonomous run", {
                  number: link.number,
                  error,
                }).pipe(Effect.as([])),
            ),
          ),
      ),
    )).flat();
    const depth = (pullRequest: (typeof found)[number]) =>
      depthOf(pullRequest, ({ link, seen }) =>
        found.find(
          (other) =>
            other.link.repository === link.repository && other.seen.headBranch === seen.baseBranch,
        ),
      );
    for (const { link, ...read } of found.toSorted((left, right) => depth(left) - depth(right))) {
      const { thread, created: _, ...key } = link;
      const { headBranch, baseBranch, isDraft } = read.seen;
      // Joining goes by the thread, which can have got another run while the host answered.
      if (lookOnly !== undefined) {
        const now = yield* runs.current(first.initiativeId);
        if (now?.runId !== first.runId) {
          return yield* new LookStopped({ message: "The run is no longer the current one." });
        }
      }
      const row = yield* policy.join({
        ...key,
        threadId: thread.threadId,
        projectId: thread.projectId,
        headBranch: RunPullRequestPolicy.isFromFork(read.seen, key.repository) ? null : headBranch,
        baseBranch,
        notDraft: isDraft === false,
      });
      if (row?.state === "held") yield* settle(threads, row, read, lookOnly);
    }
  });

  /** Whether the last read says enough, so that the host isn't asked each minute. */
  const isUnchanged = Effect.fnUntraced(function* (row: Row) {
    const now = yield* Clock.currentTimeMillis;
    if (row.seenAt === null || now - Date.parse(row.seenAt) >= FRESH_FOR) return false;
    if (row.userMerged !== null) return false;
    const held = yield* pullRequests.summary(refOf(row)).pipe(Effect.orElseSucceed(() => null));
    return (
      held !== null &&
      held.state === row.seenState &&
      (held.isDraft ?? null) === row.seenDraft &&
      !mergesItself(held)
    );
  });

  const checkHost = Effect.fnUntraced(function* (
    threads: ReadonlyArray<RunThread>,
    runId: InitiativeRunId,
    isDue: boolean,
    lookOnly?: LookOnly,
  ) {
    for (const row of yield* runs.pullRequests(runId)) {
      if (row.state !== "held" || row.seenState === "merged") continue;
      if (RunPullRequestPolicy.isPullBackDue(row)) continue;
      if (!isDue && (yield* isUnchanged(row))) continue;
      yield* readNow(row).pipe(
        Effect.flatMap((read) => settle(threads, row, read, lookOnly)),
        Effect.catchIf(
          () => lookOnly === undefined,
          (error) =>
            Effect.logWarning("could not check a pull request of an autonomous run", {
              number: row.number,
              error,
            }),
        ),
      );
    }
  });

  /** The user's merge brought its commits, so a later one needs another click. */
  const useUpClick = Effect.fnUntraced(function* (row: Row, lookOnly?: LookOnly) {
    if (row.state !== "held") return;
    const { seen, observedAt } = yield* readNow(row);
    if (seen.state === "merged") return;
    const isSaved = yield* policy.unlessChanged(
      row,
      observedAt,
      runs.updatePullRequest(row, { userMerged: null }),
    );
    if (lookOnly !== undefined && !isSaved) return yield* outdated(row);
  });

  const checkDefaultBranch = Effect.fnUntraced(function* (
    run: InitiativeRunStore.StoredRun,
    threads: ReadonlyArray<RunThread>,
    lookOnly?: LookOnly,
  ) {
    const { runId } = run;
    const projectId = coordinatorOf(threads)?.projectId;
    const project =
      projectId === undefined ? null : Option.getOrNull(yield* projects.getShell(projectId));
    if (project === null) {
      if (lookOnly === undefined) return;
      return yield* new LookStopped({ message: "The project of the run is missing." });
    }
    const cwd = project.workspaceRoot;
    const identity = project.repositoryIdentity ?? null;
    const remote = identity?.locator.remoteName ?? null;
    const defaultBranch =
      (remote === null ? null : yield* git.resolveDefaultBranchName(cwd, remote)) ??
      run.defaultBranch;
    if (defaultBranch === null) return yield* saveHostHeads(runId, undefined, lookOnly);

    const repository = sourceControlDefinitions.repositorySelector(identity)?.toLowerCase();
    yield* saveHostHeads(runId, repository, lookOnly);
    const headRefOf =
      identity?.provider == null
        ? undefined
        : sourceControlDefinitions.get(identity.provider).changeRequestHeadRef;
    const readRows = Effect.map(runs.pullRequests(runId), (rows) =>
      rows.filter((row) => row.repository.toLowerCase() === repository),
    );
    const before = yield* readRows;
    const alone = threads.filter(
      (thread) =>
        thread.ownsBranch &&
        thread.projectId === projectId &&
        !before.some(({ headBranch }) => headBranch === thread.branch),
    );
    const mergedClicks = yield* Effect.filter(before, (row) => {
      const clicked = row.userMerged === null ? undefined : policy.mergeClickedOn(row);
      if (row.state !== "held" || clicked === undefined || clicked === row.number) {
        return Effect.succeed(false);
      }
      return Effect.map(
        readClicked(row, clicked, lookOnly),
        (target) => target?.state === "merged",
      );
    });
    const last = looks.get(runId)?.look;
    const at = yield* Clock.currentTimeMillis;
    const { look, landed } = yield* landedCommits({
      cwd,
      remote,
      defaultBranch,
      startedAt: run.startedAt,
      lastMainline: run.checkedCommit ?? run.startCommit,
      lastLocalMainline: run.checkedLocalCommit,
      lastCheckedOut: run.checkedOutCommit,
      last,
      branches: [
        ...before.map((row) => ({
          key: RunPullRequestPolicy.nameOf(row),
          branch: row.headBranch,
          base: row.baseBranch,
          headRef: headRefOf?.(row.number) ?? null,
          lastHead: row.headSha,
          inCheckout: false,
          watched: row.state === "held" && row.seenState !== "merged",
        })),
        ...alone.map(({ threadId, branch }) => ({
          key: threadId,
          branch,
          base: null,
          headRef: null,
          lastHead: last?.heads.get(threadId) ?? null,
          inCheckout: true,
          watched: true,
        })),
      ],
    }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    // The user may have clicked in the meantime.
    const rows = yield* readRows;
    const rowOf = (key: string) => rows.find((row) => RunPullRequestPolicy.nameOf(row) === key);
    const depth = (row: Row) =>
      depthOf(row, ({ belowNumber }) => rows.find(({ number }) => number === belowNumber));
    const reported = new Map<string, Row>();
    const usedUp = new Map(mergedClicks.map((row) => [RunPullRequestPolicy.nameOf(row), row]));
    const reportedThreads = new Set<RunThread>();
    for (const holders of landed) {
      const held = holders
        .flatMap(({ key, left }) => {
          const row = rowOf(key);
          return row === undefined ? [] : { key, left, row };
        })
        .toSorted(
          (one, other) =>
            one.left - other.left ||
            depth(one.row) - depth(other.row) ||
            one.row.number - other.row.number,
        );
      const allowed = held.filter(({ row }) => row.state !== "held" || row.userMerged !== null);
      if (allowed.length > 0) {
        for (const { key, row } of allowed) if (row.userMerged !== null) usedUp.set(key, row);
        continue;
      }
      const [nearest] = held;
      if (nearest !== undefined) {
        if (nearest.row.seenState !== "merged") reported.set(nearest.key, nearest.row);
        continue;
      }
      for (const thread of alone) {
        if (holders.some(({ key }) => key === thread.threadId)) reportedThreads.add(thread);
      }
    }
    for (const [name, row] of reported) {
      yield* saveProblem(runId, {
        key: `landed:${name}`,
        question: `Commits of pull request #${row.number} are on the default branch`,
        ...culpritOf("land", threads, row.number),
        row,
      });
    }
    for (const { threadId, title } of reportedThreads) {
      yield* saveProblem(runId, {
        key: `landed:${threadId}`,
        question: `Commits of "${title}" are on the default branch`,
        reason: culpritOf("land", threads, null).reason,
        threadId,
      });
    }
    yield* Effect.forEach(usedUp.values(), (row) => useUpClick(row, lookOnly), { discard: true });

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* runs.current(run.coordinatorThreadId);
        if (current?.runId !== runId || current.state === "finished") return;
        yield* runs.move({
          runId,
          from: [current.state],
          to: current.state,
          values: {
            checkedCommit: look.mainline,
            checkedLocalCommit: look.localMainline,
            checkedOutCommit: look.checkedOut,
          },
        });
        // Read again: the head of one that the interview let go of in the meantime stays.
        for (const row of yield* readRows) {
          const headSha = look.heads.get(RunPullRequestPolicy.nameOf(row));
          if (row.state === "held" && headSha !== undefined) {
            yield* runs.updatePullRequest(row, { headSha });
          }
        }
      }),
    );
    looks.set(runId, { at, look });
  });

  const checkRun = Effect.fn("InitiativeRunWatch.checkRun")(
    function* (threads: ReadonlyArray<RunThread>, everything: boolean, lookOnly?: LookOnly) {
      const [first] = threads;
      if (first === undefined) return;
      const { runId } = first;
      const attempt = goOn(lookOnly);
      // What T3 last saw as closed can have been opened again.
      yield* readOpened(threads, { cached: lookOnly === undefined }).pipe(
        Effect.flatMap((opened) => joinOpened(threads, opened, lookOnly)),
        attempt,
      );
      yield* attempt(
        lookOnly === undefined ? policy.syncHolds : policy.syncHoldsOf(first.initiativeId),
      );
      const due = (yield* runs.pullRequests(runId)).filter(RunPullRequestPolicy.isPullBackDue);
      if (lookOnly !== undefined && due.length > 0) {
        return yield* new LookStopped({
          message: `#${due[0]!.number} has to be held again first.`,
        });
      }
      yield* Effect.forEach(due, pullBack, { discard: true });
      const checkedAt = looks.get(runId)?.at;
      const now = yield* Clock.currentTimeMillis;
      const isDue = everything || checkedAt === undefined || now - checkedAt >= FRESH_FOR;
      yield* attempt(checkHost(threads, runId, isDue, lookOnly));
      if (!isDue) return;
      const run = yield* runs.current(first.initiativeId);
      if (run?.runId === runId) yield* checkDefaultBranch(run, threads, lookOnly);
    },
    (effect, threads) =>
      threads[0] === undefined ? effect : locks.withLock(threads[0].runId, effect),
  );

  const readThreads = RunPullRequestPolicy.readRunThreads(sql);
  const threadsOf = (runId: InitiativeRunId) =>
    Effect.map(readThreads, (threads) => threads.filter((thread) => thread.runId === runId));

  const check: InitiativeRunWatch["Service"]["check"] = (runId) =>
    threadsOf(runId).pipe(
      Effect.flatMap((threads) => checkRun(threads, true)),
      Effect.ignoreCause({ log: true }),
    );
  const look: InitiativeRunWatch["Service"]["look"] = (runId) =>
    threadsOf(runId).pipe(
      Effect.tap((threads) => checkRun(threads, true, { heads: new Map() })),
      Effect.map((threads) => threads.length > 0),
      Effect.catchCause((cause) =>
        Effect.as(Effect.logInfo("did not see everything of an autonomous run", { cause }), false),
      ),
    );

  /** By their threads as they are saved, one for each pull request. */
  const listExisting = Effect.fnUntraced(function* (run: OpeningRun) {
    const opened = yield* readOpened(yield* RunPullRequestPolicy.readRunThreads(sql, run), {
      cached: false,
    });
    const own = opened
      .filter(({ created, thread }) => created || thread.ownsBranch)
      .toSorted((left, right) => Number(right.created) - Number(left.created));
    return own.filter(
      (link, index) =>
        own.findIndex((other) => RunPullRequestPolicy.isSamePullRequest(other, link)) === index,
    );
  });
  const namesOf = (links: ReadonlyArray<OpenedPullRequest>) =>
    links
      .map(
        ({ host, repository, number, thread }) =>
          `${thread.threadId} ${host}/${repository}#${number}`,
      )
      .toSorted();

  const readExisting: InitiativeRunWatch["Service"]["readExisting"] = Effect.fn(
    "InitiativeRunWatch.readExisting",
  )(function* (run) {
    const links = yield* listExisting(run);
    const open = yield* Effect.forEach(
      links,
      Effect.fnUntraced(function* (link) {
        const { thread, host, repository, number, created, isDismissed } = link;
        const seen = yield* readFresh({
          projectId: thread.projectId,
          host,
          repository,
          number,
        }).pipe(
          // T3 can't act on one of a repository it doesn't have, so no run can hold it either.
          Effect.catchTags({
            PullRequestUnavailableError: (error) =>
              error.reason === "repository-without-project"
                ? Effect.succeed(null)
                : Effect.fail(error),
          }),
          Effect.catch((cause) =>
            isDismissed
              ? Effect.succeed("unread" as const)
              : Effect.fail(
                  new InitiativeRunError({
                    reason: "failed",
                    message: `T3 Code couldn't read pull request #${number} of ${repository}, which "${thread.title}" already has, so nothing was started. Try again, or unlink it from that thread.`,
                    cause,
                  }),
                ),
          ),
        );
        if (seen === null) return [];
        // Saved all the same, or the run would hold it once it can be read.
        if (seen === "unread") return [{ ...link, headBranch: undefined, baseBranch: undefined }];
        const isFork = RunPullRequestPolicy.isFromFork(seen, repository);
        const isOwn = created || (!isFork && seen.headBranch === thread.branch);
        return seen.state === "open" && isOwn
          ? [
              {
                ...link,
                headBranch: isFork ? undefined : seen.headBranch,
                baseBranch: seen.baseBranch,
              },
            ]
          : [];
      }),
      { concurrency: 4 },
    );
    return { found: namesOf(links), open: open.flat() };
  });

  const joinExisting: InitiativeRunWatch["Service"]["joinExisting"] = Effect.fn(
    "InitiativeRunWatch.joinExisting",
  )(function* (run, { found, open }) {
    const now = namesOf(yield* listExisting(run));
    if (now.length !== found.length || now.some((name, index) => name !== found[index])) {
      return yield* new InitiativeRunError({
        reason: "changed",
        message:
          "The initiative's pull requests changed just now, so nothing was started. Try again.",
      });
    }
    for (const { thread, created: _created, isDismissed: _isDismissed, ...ref } of open) {
      yield* runs.joinPullRequest({
        ...ref,
        threadId: thread.threadId,
        projectId: thread.projectId,
        state: "before",
      });
    }
  });

  const readHead: InitiativeRunWatch["Service"]["readHead"] = (row) =>
    readFresh(refOf(row)).pipe(
      Effect.map(({ headSha }) => headSha ?? null),
      Effect.orElseSucceed(() => null),
    );

  const checkAll = Effect.gen(function* () {
    const byRun = Map.groupBy(yield* readThreads, ({ runId }) => runId);
    for (const runId of looks.keys()) if (!byRun.has(runId)) looks.delete(runId);
    for (const threads of byRun.values()) {
      yield* checkRun(threads, false).pipe(Effect.ignoreCause({ log: true }));
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  /** What a finished command of an agent may have done, or null when that is nothing of ours. */
  const hear = Effect.fnUntraced(function* (
    threadId: ThreadId,
    item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
  ) {
    if (isOrchestrationV2WorkActive(item.status)) return null;
    if (commands.some(({ itemId }) => itemId === item.id)) return null;
    if (item.status === "failed" || (item.exitCode ?? 0) !== 0) return null;
    const merge = landingCommandIn(item.input, "merge");
    const ready = landingCommandIn(item.input, "ready");
    const pushes = isPushCommand(item.input);
    if (merge === null && ready === null && !pushes) return null;
    const thread = (yield* readThreads).find((candidate) => candidate.threadId === threadId);
    if (thread === undefined) return null;
    const at = yield* Clock.currentTimeMillis;
    const { defaultBranch } = thread;
    const pushesToDefault = pushes && defaultBranch !== null && pushesTo(item.input, defaultBranch);
    const command: HeardCommand = {
      itemId: item.id,
      at,
      thread,
      merge,
      ready,
      pushes,
      pushesToDefault,
    };
    commands = [...commands.filter((earlier) => at - earlier.at < COMMANDS_KEPT), command];
    return command;
  });

  /** A push to a pull request makes it this worker's too. */
  const rejoin = Effect.fnUntraced(function* ({ runId, threadId, branch, ownsBranch }: RunThread) {
    if (!ownsBranch) return;
    for (const { headBranch, baseBranch, ...row } of yield* runs.pullRequests(runId)) {
      if (headBranch === null || headBranch !== branch || baseBranch === null) continue;
      const { host, repository, number, url, projectId } = row;
      yield* policy.join({
        threadId,
        projectId,
        host,
        repository,
        number,
        url,
        headBranch,
        baseBranch,
      });
    }
  });

  const start: InitiativeRunWatch["Service"]["start"] = Effect.fn("InitiativeRunWatch.start")(
    function* () {
      // In order for each run, and without keeping the stream from other runs.
      const reactions = yield* KeyedLock.makeRunner<InitiativeRunId>();
      const react = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
        const { threadId } = event;
        if (event.type === "thread.pull-request-link-updated") {
          const { source, host, repository, number, url } = event.payload;
          if (source !== "created") return;
          const all = yield* readThreads;
          const thread = all.find((candidate) => candidate.threadId === threadId);
          if (thread === undefined) return;
          const { runId } = thread;
          yield* reactions.run(
            runId,
            joinOpened(
              all.filter((other) => other.runId === runId),
              [{ thread, host, repository, number, url, created: true, isDismissed: false }],
            ).pipe((effect) => locks.withLock(runId, effect), Effect.ignoreCause({ log: true })),
          );
        }
        if (event.type === "turn-item.updated" && event.payload.type === "command_execution") {
          const command = yield* hear(threadId, event.payload);
          if (command === null) return;
          const { thread, pushes } = command;
          yield* reactions.run(
            thread.runId,
            (pushes ? rejoin(thread) : Effect.void).pipe(
              Effect.ignoreCause({ log: true }),
              Effect.andThen(check(thread.runId)),
            ),
          );
        }
      });
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          react(event).pipe(Effect.ignoreCause({ log: true })),
        ).pipe(Effect.ignoreCause({ log: true })),
      );
      const changes = yield* runs.changes;
      const pullBacks = yield* KeyedLock.makeRunner<string>();
      /** Each is tried once at once. The look each minute tries again. */
      let tried: ReadonlySet<string> = new Set();
      const pullBackNew = Effect.gen(function* () {
        yield* policy.syncHolds;
        const due = new Map(
          (yield* runs.held())
            .filter(RunPullRequestPolicy.isPullBackDue)
            .map((row) => [
              `${row.runId} ${RunPullRequestPolicy.nameOf(row)} ${row.releasedAt}`,
              row,
            ]),
        );
        const before = tried;
        tried = new Set(due.keys());
        for (const [name, row] of due) {
          if (!before.has(name)) yield* pullBacks.run(name, pullBack(row));
        }
      }).pipe(Effect.ignoreCause({ log: true }));
      yield* forkParked(Stream.runForEach(changes, () => pullBackNew));
      yield* forkParked(checkAll.pipe(Effect.andThen(Effect.sleep("1 minute")), Effect.forever));
    },
  );

  return InitiativeRunWatch.of({ start, check, look, readExisting, joinExisting, readHead });
});

export const layer = Layer.effect(InitiativeRunWatch, make);
