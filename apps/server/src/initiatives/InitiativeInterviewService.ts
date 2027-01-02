import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIATIVE_RUN_TEXT_MAX_CHARS,
  type InitiativeInterview,
  type InitiativeRunAnswerInput,
  type InitiativeRunAnswerResult,
  type InitiativeRunCloseInput,
  InitiativeRunError,
  type InitiativeRunFinishInput,
  InitiativeRunId,
  type InitiativeRunPick,
  type InitiativeRunKeepAfterAllInput,
  type InitiativeRunRetryReadyInput,
  isAnswerable,
  isFinishing,
  isOneWayDoor,
  isPermission,
} from "@t3tools/contracts/initiativeRun";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { listUnfinishedWorkers } from "../orchestration-v2/DelegatedWork.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mergesItself } from "./heldPullRequests.ts";
import { REWORK_RULES } from "./initiativeRunRules.ts";
import * as InitiativeRunFeed from "./InitiativeRunFeed.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeRunWatch from "./InitiativeRunWatch.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import { answerTime, readInterviewFacts } from "./interviewFacts.ts";
import {
  decisionVersion,
  finishBlocker,
  interviewFingerprint,
  keepAllChoices,
  hasNewPermission,
  isBlocking,
  isReviewed,
  lowestFirst,
  releaseKept,
  releaseOf,
  reviewCovers,
  settleAnswer,
} from "./runInterview.ts";
import * as RunMessages from "./runMessages.ts";
import * as RunPullRequestPolicy from "./RunPullRequestPolicy.ts";
import { hasLiveWorker } from "./taskPlans.ts";

type StoredRun = InitiativeRunStore.StoredRun;
type Row = InitiativeRunStore.StoredRunPullRequest;

/** What the user decides once a run has ended, and what T3 then does with its pull requests. */
export class InitiativeInterviewService extends Context.Service<
  InitiativeInterviewService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Null without a run. Also has T3 look at the pull requests again. */
    readonly subscribe: (
      initiativeId: ThreadId,
    ) => Stream.Stream<InitiativeInterview | null, InitiativeRunError>;
    readonly answer: (
      input: InitiativeRunAnswerInput,
    ) => Effect.Effect<InitiativeRunAnswerResult, InitiativeRunError>;
    readonly keepAll: (input: InitiativeRunFinishInput) => Effect.Effect<void, InitiativeRunError>;
    /**
     * Saves that the user is done, or refuses. T3 then looks at the host, and settles every answer
     * and releases what none of them holds back. If something is new, the interview opens again.
     */
    readonly finish: (input: InitiativeRunFinishInput) => Effect.Effect<void, InitiativeRunError>;
    /** Gives up a changed answer whose rework hasn't started. */
    readonly keepAfterAll: (
      input: InitiativeRunKeepAfterAllInput,
    ) => Effect.Effect<void, InitiativeRunError>;
    readonly retryReady: (
      input: InitiativeRunRetryReadyInput,
    ) => Effect.Effect<void, InitiativeRunError>;
    readonly close: (input: InitiativeRunCloseInput) => Effect.Effect<void, InitiativeRunError>;
    readonly reopen: (input: InitiativeRunCloseInput) => Effect.Effect<void, InitiativeRunError>;
  }
>()("t3/initiatives/InitiativeInterviewService") {}

const isInitiativeRunError = Schema.is(InitiativeRunError);

const refuse = (reason: InitiativeRunError["reason"], message: string) =>
  new InitiativeRunError({ reason, message });

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeRunError(error)
    ? error
    : new InitiativeRunError({ reason: "failed", message, cause: error });
const saveFailed = failed("Could not save this. Try again.");
const checkFailed = failed("Couldn't check. Nothing was changed. Try again.");

const STILL_CHECKING = "You just finished this interview, and T3 is still checking it.";

const REWORK_STARTED =
  "The rework has already started. Wait for it, or stop its worker and cancel the task first.";

const NEW_COMMITS =
  "It got new commits after the interview, so it stays a draft. Look at them, then try again.";
const READY_WITH_NEW_COMMITS =
  "It is ready, but with new commits that the interview didn't cover. Look at them.";
const MERGED_WITH_NEW_COMMITS =
  "It was merged with new commits that the interview didn't cover. Look at them.";
const READY_UNCHECKED =
  "It was marked ready, but T3 couldn't check whether it got new commits. Look at it, then try again.";
const HEAD_UNKNOWN =
  "T3 couldn't check its latest commit, so it stays a draft. Look at it, then try again or mark it ready yourself.";
const AUTO_MERGE_ON =
  "Auto-merge is on, so marking this ready could merge it at once. Mark it ready yourself.";

type Head = string | null | undefined;
/** False as well when one of them isn't known. */
const isSameHead = (now: Head, letGo: Head) =>
  now != null && letGo != null && PullRequestService.isHeadSha(now, letGo);
/** The head that is there now, when it is known to be another one than was let go. */
const otherHead = (now: Head, letGo: Head) =>
  now == null || letGo == null || isSameHead(now, letGo) ? null : now;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const isPending = (row: Row) =>
  row.state === "released" && row.readyAt === null && row.readyError === null;

/** Names the message that a changed answer was taken back, or null when it wasn't. */
const keptKey = ({
  decisionId,
  round,
  reworkState,
}: Pick<InitiativeRunStore.StoredDecision, "decisionId" | "round" | "reworkState">) =>
  reworkState === "kept" ? `kept:${round}:${decisionId}` : null;

/** What the coordinator is told about the answers that the user changed, and what they allowed. */
export const answersText = (
  changed: ReadonlyArray<
    Pick<
      InitiativeRunStore.StoredDecision,
      "decisionId" | "question" | "choice" | "changedTo" | "reworkState"
    > & {
      /** The open ones that rest on it, lowest first. */
      readonly pullRequests?: ReadonlyArray<Pick<Row, "number">>;
    }
  >,
  allowed: ReadonlyArray<
    Pick<InitiativeRunStore.StoredDecision, "decisionId" | "question" | "choice">
  >,
  isRunOn = false,
) =>
  [
    // The user can have turned it on again before this was sent.
    ...(isRunOn ? [] : ["The autonomous run has ended, so the usual rules apply again."]),
    ...(changed.length === 0
      ? []
      : [
          changed.length === 1
            ? "The user went through the decisions of your autonomous run and changed one:"
            : `The user went through the decisions of your autonomous run and changed ${changed.length}:`,
        ]),
    ...changed.map((decision) =>
      [
        `- Decision ${decision.decisionId}: ${decision.question}`,
        `  Was: ${decision.choice ?? "not recorded"}`,
        `  The user wants: ${decision.changedTo}`,
        ...(decision.reworkState === "done"
          ? ["  No open pull request rests on this. Go by it from now on."]
          : decision.pullRequests !== undefined && decision.pullRequests.length > 0
            ? [
                `  Pull requests that rest on it: ${decision.pullRequests.map(({ number }) => `#${number}`).join(", ")}`,
              ]
            : []),
      ].join("\n"),
    ),
    ...(changed.some(({ reworkState }) => reworkState === "waiting") ? [REWORK_RULES] : []),
    ...(allowed.length === 0
      ? []
      : [
          allowed.length === 1
            ? "In the interview the user allowed one action that was prepared:"
            : `In the interview the user allowed ${allowed.length} actions that were prepared:`,
          ...allowed.map(
            ({ decisionId, question, choice }) =>
              `- Action ${decisionId}: ${question}\n  Prepared: ${choice}`,
          ),
          `The user approved ${allowed.length === 1 ? "this" : "these"}, so have it done now. Do exactly ${allowed.length === 1 ? "this" : "these"}, and nothing more. A prepared action that no such message names is still not allowed.`,
        ]),
  ].join("\n");

const counted = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
/** The line that the user sees of it in the thread. */
const answersSummary = (changed: number, allowed: number) =>
  `You ${[
    ...(changed === 0 ? [] : [`changed ${counted(changed, "decision")}`]),
    ...(allowed === 0 ? [] : [`allowed ${counted(allowed, "action")}`]),
  ].join(" and ")} of the autonomous run`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const feed = yield* InitiativeRunFeed.InitiativeRunFeed;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const watch = yield* InitiativeRunWatch.InitiativeRunWatch;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const policy = yield* RunPullRequestPolicy.RunPullRequestPolicy;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const messages = yield* RunMessages.RunMessages;

  /** One release at a time for each run, after the save that led to it. */
  const releases = yield* KeyedLock.makeRunner<InitiativeRunId>();
  /** The answers the coordinator has, or can never get. */
  const told = new Set<string>();
  const unsent = yield* SubscriptionRef.make<ReadonlySet<InitiativeRunId>>(new Set());

  const readRun = Effect.fnUntraced(function* ({ initiativeId, runId }: InitiativeRunCloseInput) {
    const run = yield* runs.current(initiativeId);
    return run?.runId === runId
      ? run
      : yield* refuse("not-found", "This autonomous run is no longer the current one.");
  });

  /**
   * The only way to Ready. Without both the head that was let go of and the host's now, or when they
   * differ, the pull request stays a draft. Tries once and gives what to save of it, in one go: a
   * restart must not find half of it.
   */
  const markReady = Effect.fnUntraced(function* (row: Row) {
    const { projectId, host, repository, number } = row;
    const ref = { projectId, host, repository, number };
    const act = (action: "ready" | "draft" | "disable-auto-merge", expectedHeadSha?: string) =>
      pullRequests.runAction(
        { ...ref, action, ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }) },
        { kind: "server" },
      );
    // `detail` alone can answer from before a change that was made outside T3.
    const read = Effect.andThen(
      pullRequests.invalidate({ reference: ref }),
      pullRequests.detail({ ...ref, allowStale: false }),
    );
    let seen = yield* read;
    if (
      seen.state === "open" &&
      seen.isDraft === true &&
      isSameHead(seen.headSha, row.headSha) &&
      mergesItself(seen) &&
      row.userMerged !== "auto-merge"
    ) {
      yield* act("disable-auto-merge");
      seen = yield* read;
    }
    const newHead = otherHead(seen.headSha, row.headSha);
    if (seen.state === "open" && seen.isDraft === true) {
      if (newHead !== null) return { headSha: newHead, readyError: NEW_COMMITS };
      if (mergesItself(seen)) return { readyError: AUTO_MERGE_ON };
      const { headSha } = seen;
      if (headSha == null || !isSameHead(headSha, row.headSha)) {
        return { ...(headSha == null ? {} : { headSha }), readyError: HEAD_UNKNOWN };
      }
      const attempt = yield* Effect.exit(act("ready", headSha));
      // A host such as GitHub marks whatever is there by then, so look at what that was.
      const after = yield* Effect.option(read);
      if (Option.isNone(after)) {
        yield* attempt;
        return { readyError: READY_UNCHECKED };
      }
      seen = after.value;
      const pushed = otherHead(seen.headSha, headSha);
      if (seen.state === "open" && pushed !== null) {
        const isDraft =
          seen.isDraft === true ||
          (yield* act("draft").pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ));
        return { headSha: pushed, readyError: isDraft ? NEW_COMMITS : READY_WITH_NEW_COMMITS };
      }
      if (seen.state === "merged" && pushed !== null) {
        return { headSha: pushed, readyError: MERGED_WITH_NEW_COMMITS };
      }
      if (seen.state === "open" && (seen.isDraft === true || seen.headSha == null)) {
        yield* attempt;
        // The host may still answer from before, and then with the head from before as well.
        return { readyError: READY_UNCHECKED };
      }
    } else if (
      seen.state === "open" &&
      !row.userReadied &&
      !isSameHead(seen.headSha, row.headSha)
    ) {
      return {
        ...(seen.headSha == null ? {} : { headSha: seen.headSha }),
        readyError: newHead === null ? READY_UNCHECKED : READY_WITH_NEW_COMMITS,
      };
    }
    return {
      readyAt: yield* nowIso,
      seenState: seen.state,
      seenDraft: seen.state === "open" ? false : (seen.isDraft ?? null),
    };
  });

  /** Marks ready what was released and isn't yet. One that fails keeps none of the others back. */
  const readyReleased = Effect.fn("InitiativeInterviewService.readyReleased")(
    function* (runId: InitiativeRunId) {
      for (const row of lowestFirst(yield* runs.pullRequests(runId)).filter(isPending)) {
        const outcome = yield* markReady(row).pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not mark an autonomous run's pull request ready", {
              number: row.number,
              error,
            }).pipe(Effect.as({ readyError: "detail" in error ? error.detail : error.message })),
          ),
        );
        // A one-way door may have come up meanwhile. None of this is about a held one.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const now = (yield* runs.pullRequests(runId)).find(
              (saved) => RunPullRequestPolicy.nameOf(saved) === RunPullRequestPolicy.nameOf(row),
            );
            if (now?.state !== "released" || now.releasedAt !== row.releasedAt) return;
            yield* runs.updatePullRequest(row, outcome);
          }),
        );
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  /** Tells the coordinator once what each finished interview changed and allowed. */
  const tellAnswers = Effect.fn("InitiativeInterviewService.tellAnswers")(
    function* (runId: InitiativeRunId) {
      const [run] = yield* sql<{ readonly round: number }>`
        SELECT round FROM initiative_runs WHERE run_id = ${runId}
      `.pipe(NodeSqliteClient.readOnly);
      if (run === undefined) return;
      const isAllowed = (decision: InitiativeRunStore.StoredDecision) =>
        decision.answer === "keep" && isPermission(decision);
      const toTell = Map.groupBy(
        (yield* runs.decisions(runId)).filter(
          (decision) =>
            decision.round < run.round &&
            (isAllowed(decision) || (decision.answer === "change" && decision.changedTo !== null)),
        ),
        ({ round }) => round,
      );
      let waits = false;
      for (const [round, decisions] of toTell) {
        const key = `answers:${round}`;
        if (told.has(`${runId} ${key}`)) continue;
        const allowed = decisions.filter(isAllowed);
        const changed = decisions.filter((decision) => !isAllowed(decision));
        const threadId = decisions[0]!.coordinatorThreadId;
        const current = yield* runs.current(threadId);
        const facts =
          current?.runId === runId ? (yield* readInterviewFacts(sql, runs, current)).decisions : [];
        const outcome = yield* messages.tell({
          runId,
          key,
          threadId,
          text: answersText(
            changed.map((decision) => ({
              ...decision,
              pullRequests: lowestFirst(
                facts.find(({ decisionId }) => decisionId === decision.decisionId)?.pullRequests ??
                  [],
              ).filter(
                ({ state, seenState }) =>
                  state !== "before" && seenState !== "merged" && seenState !== "closed",
              ),
            })),
            allowed,
            current?.state === "first-questions" || current?.state === "running",
          ),
          summary: answersSummary(changed.length, allowed.length),
        });
        if (outcome === "later") waits = true;
        else told.add(`${runId} ${key}`);
      }
      for (const decision of yield* runs.decisions(runId)) {
        const key = keptKey(decision);
        if (key === null || told.has(`${runId} ${key}`)) continue;
        const outcome = yield* messages.tell({
          runId,
          key,
          threadId: decision.coordinatorThreadId,
          text: `The user took back a changed answer, so no rework is needed for it. Decision ${decision.decisionId}: ${decision.question}\nIt stays as it was: ${decision.choice ?? "not recorded"}`,
          summary: "You kept a decision of the autonomous run after all",
        });
        if (outcome === "later") waits = true;
        else told.add(`${runId} ${key}`);
      }
      yield* SubscriptionRef.update(unsent, (known) => {
        if (known.has(runId) === waits) return known;
        const next = new Set(known);
        if (waits) next.add(runId);
        else next.delete(runId);
        return next;
      });
    },
    Effect.ignoreCause({ log: true }),
  );

  /** The direct workers that aren't done, themselves or below, and tasks that are starting. */
  const readUnfinished = Effect.fnUntraced(function* (run: StoredRun) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const { tasks: list } = yield* tasks.list(run.coordinatorThreadId, { plans: true });
          const unfinished = yield* listUnfinishedWorkers(
            {
              projections,
              orchestrator,
              limitSettings: serverSettings.getSettings,
              // One of a provider that is off goes on by itself once it is on again.
              isProviderEnabled: () => Effect.succeed(true),
            },
            run.coordinatorThreadId,
          );
          // What it checks has its own condition, with its own message.
          const workerIds = unfinished.filter((id) => id !== run.reviewThreadId);
          const titles =
            workerIds.length === 0
              ? []
              : yield* sql<{ readonly title: string }>`
                  SELECT json_extract(payload_json, '$.title') AS "title"
                  FROM orchestration_v2_projection_threads WHERE ${sql.in("thread_id", workerIds)}
                  ORDER BY created_at, thread_id
                `;
          return {
            workerIds,
            titles: [
              ...titles.map(({ title }) => title),
              ...list.flatMap(({ title, plan }) => (plan?.starting === true ? [title] : [])),
            ],
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
  });

  /**
   * Looks at the host for pushes, and at the workers before and after: one that ends in between may
   * have pushed what was looked at too early.
   */
  const readWork = Effect.fnUntraced(function* (run: StoredRun) {
    const before = yield* readUnfinished(run);
    yield* watch.check(run.runId);
    const after = yield* readUnfinished(run);
    return {
      workerIds: [...new Set([...before.workerIds, ...after.workerIds])],
      titles: [...new Set([...before.titles, ...after.titles])],
    };
  }, Effect.mapError(checkFailed));

  /** Returns what the independent check covers from now on: what is left of what it looked at. */
  const release = Effect.fnUntraced(function* (
    run: StoredRun,
    facts: {
      readonly pullRequests: ReadonlyArray<Row>;
      readonly decisions: ReadonlyArray<InitiativeRunStore.StoredDecision>;
    },
    released: ReturnType<typeof releaseOf<Row>>,
  ) {
    const at = yield* nowIso;
    for (const { pullRequest, marksReady } of released) {
      yield* runs.updatePullRequest(pullRequest, {
        state: "released",
        // A click that the host may never have got says nothing of the head.
        ...(marksReady || (pullRequest.seenState === "open" && pullRequest.seenDraft !== false)
          ? {}
          : { readyAt: at }),
      });
    }
    return run.reviewCovers === reviewCovers(facts.pullRequests, facts.decisions)
      ? { reviewCovers: reviewCovers(yield* runs.pullRequests(run.runId), facts.decisions) }
      : {};
  });

  /** Whether nothing is left to decide, allow, tell or rework, nor held for any of it. */
  const isOver = Effect.fnUntraced(function* (run: StoredRun, round: number) {
    const facts = yield* readInterviewFacts(sql, runs, run);
    return (
      !facts.pullRequests.some(({ state }) => state === "held") &&
      !facts.decisions.some((decision) => isBlocking(decision, round)) &&
      !hasNewPermission(facts.decisions, round) &&
      // What it still finds needs an open interview.
      run.reviewState !== "running"
    );
  });

  const isWaiting = ({ state }: StoredRun) => state === "ended" || state === "rework";

  /** What the interview is about, or a refusal when the user can't finish it as they saw it. */
  const readSettleable = Effect.fnUntraced(function* (
    run: StoredRun,
    fingerprint: string,
    unfinishedWorkers: ReadonlyArray<string>,
  ) {
    const facts = yield* readInterviewFacts(sql, runs, run);
    const { decisions, pullRequests: rows } = facts;
    if (isWaiting(run) && interviewFingerprint(run.revision, decisions) !== fingerprint) {
      return yield* refuse("changed", "Something was added. Look at it, then finish.");
    }
    const blocker = finishBlocker({
      run,
      decisions,
      pullRequests: rows,
      covers: reviewCovers(rows, decisions),
      unfinishedWorkers,
    });
    if (blocker !== null) return yield* refuse("wrong-status", blocker);
    return facts;
  });

  /** Settles every answer and releases what none of them holds back, or refuses. */
  const settleAnswers = Effect.fnUntraced(function* (
    run: StoredRun,
    fingerprint: string,
    unfinishedWorkers: ReadonlyArray<string>,
  ) {
    const { runId } = run;
    const facts = yield* readSettleable(run, fingerprint, unfinishedWorkers);
    const { decisions, pullRequests: rows } = facts;
    const settled = yield* Effect.forEach(decisions, (decision) => {
      const settled = settleAnswer(decision, run.round, rows);
      const values =
        settled?.reworkState === "waiting" || decision.reworkState === "waiting"
          ? { ...settled, pick: decision.pickToSave }
          : settled;
      return values === null
        ? Effect.succeed(decision)
        : Effect.as(runs.updateDecision(runId, decision.decisionId, values), {
            ...decision,
            ...values,
            pick: decision.pick,
          });
    });
    const round = run.round + 1;
    // Of an answer that waits for longer, the proposed rework still counts.
    const waiting = decisions.flatMap(({ decisionId, reworkState }) =>
      reworkState === "waiting" ? [decisionId] : [],
    );
    if (waiting.length > 0) {
      yield* tasks.transact(sql`
        UPDATE initiative_task_plans SET rework_round = ${round}
        WHERE coordinator_thread_id = ${run.coordinatorThreadId}
          AND rework_round = ${run.round} AND ${sql.in("rework_decision_id", waiting)}
      `);
    }
    const covered = yield* release(run, facts, releaseOf(rows, settled, round));
    yield* runs.move({
      runId,
      from: [run.state],
      to: (yield* isOver(run, round)) ? "finished" : "rework",
      values: { round, ...covered, finish: null },
    });
  });

  /** Settles an accepted finish, unless a look at the host shows that something is new. */
  const settleFinish = Effect.fn("InitiativeInterviewService.settleFinish")(
    function* (runId: InitiativeRunId) {
      const [saved] = yield* sql<{ readonly initiativeId: ThreadId }>`
        SELECT coordinator_thread_id AS "initiativeId" FROM initiative_runs
        WHERE run_id = ${runId} AND json_extract(finish_json, '$.state') = 'checking'
      `.pipe(NodeSqliteClient.readOnly);
      if (saved === undefined) return;
      const ref = { initiativeId: saved.initiativeId, runId };
      const readFinishing = Effect.map(readRun(ref), (run) =>
        run.finish?.state === "checking" ? { run, fingerprint: run.finish.fingerprint } : null,
      );
      const before = yield* readFinishing;
      if (before === null) return;
      const settle = Effect.gen(function* () {
        const { titles } = yield* readWork(before.run);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* readFinishing;
            // One that was dropped and accepted anew needs a look of its own. This one then leaves
            // the revision alone, as a change of it would make the new finish outdated.
            if (now?.fingerprint !== before.fingerprint) return;
            yield* runs.transact(runId, settleAnswers(now.run, now.fingerprint, titles));
          }),
        );
      });
      const giveBack = ({ message: reason }: InitiativeRunError) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* readFinishing;
            if (now?.fingerprint !== before.fingerprint) return;
            const { state } = now.run;
            yield* runs.move({
              runId,
              from: [state],
              to: state,
              values: { finish: { state: "given-back", reason } },
            });
          }),
        );
      yield* settle.pipe(Effect.mapError(saveFailed), Effect.catch(giveBack));
    },
    // What is left stays saved, and is tried again within a minute.
    Effect.ignoreCause({ log: true }),
  );

  const carryOut = (runId: InitiativeRunId) =>
    releases.run(
      runId,
      settleFinish(runId).pipe(
        Effect.andThen(tellAnswers(runId)),
        Effect.andThen(readyReleased(runId)),
      ),
    );

  /** Allows a prepared action, or takes that back. The coordinator is told at Finish, and only then. */
  const answerPermission = Effect.fnUntraced(function* (
    run: StoredRun,
    permission: InitiativeRunStore.StoredDecision,
    input: InitiativeRunAnswerInput,
  ) {
    if (input.answer === "change") {
      return yield* refuse("invalid", "This action can only be allowed or not.");
    }
    if (permission.answer === "keep" && permission.round !== run.round) {
      return yield* refuse("wrong-status", "You allowed this in an interview that is finished.");
    }
    if (input.round !== permission.round) {
      return yield* refuse("changed", "You are asked about this again. Look at it first.");
    }
    if (input.answer === "keep") {
      if (input.version === undefined) {
        return yield* refuse(
          "invalid",
          "Only an up-to-date app can allow this. Update or reload the app.",
        );
      }
      if (input.choice !== permission.choice || input.version !== decisionVersion(permission)) {
        return yield* refuse("changed", "The agent changed this action. Look at it again.");
      }
    }
    if (input.answer === permission.answer) return { answeredAt: input.answeredAt };
    if (input.answeredAt !== permission.answeredAt) {
      return yield* refuse("changed", "You answered this somewhere else since. Look at it first.");
    }
    const answeredAt = yield* answerTime(permission.answeredAt);
    yield* runs.updateDecision(run.runId, permission.decisionId, {
      // One that an earlier interview left open is allowed in this one.
      round: run.round,
      answer: input.answer,
      answeredAt,
    });
    return { answeredAt };
  });

  const answer: InitiativeInterviewService["Service"]["answer"] = Effect.fn(
    "InitiativeInterviewService.answer",
  )(function* (input) {
    const text = input.answer === "change" ? (input.text ?? "").trim() : null;
    if (text === "") return yield* refuse("invalid", "Say what you want instead.");
    if (text !== null && text.length > INITIATIVE_RUN_TEXT_MAX_CHARS) {
      return yield* refuse("invalid", "Your answer can be at most 2,000 characters.");
    }
    if (input.pick !== undefined && text === null) {
      return yield* refuse("invalid", "Only a changed answer holds pull requests back.");
    }
    return yield* policy.answering(
      Effect.gen(function* () {
        const run = yield* readRun(input);
        if (run.state !== "ended" && run.state !== "rework") {
          return yield* refuse("wrong-status", "This run isn't waiting for an interview.");
        }
        if (isFinishing(run)) return yield* refuse("wrong-status", STILL_CHECKING);
        const decision = (yield* runs.decisions(run.runId)).find(
          ({ decisionId }) => decisionId === input.decisionId,
        );
        if (decision === undefined) {
          return yield* refuse("not-found", "This decision is no longer in the interview.");
        }
        if (isPermission(decision)) return yield* answerPermission(run, decision, input);
        if (!isAnswerable(decision)) {
          return yield* refuse("invalid", "This item doesn't need an answer.");
        }
        if (decision.round !== run.round || decision.reworkState === "waiting") {
          return yield* refuse("wrong-status", "You already finished the interview with this one.");
        }
        if (
          input.answer === "keep" &&
          decision.kind === "fundamental" &&
          decision.choice === null &&
          decision.reworkState !== "ready"
        ) {
          return yield* refuse("invalid", "Nothing was chosen here. Say what you want.");
        }
        if (input.round !== decision.round) {
          return yield* refuse("changed", "You are asked about this again. Look at it first.");
        }
        if (input.answer !== null && input.choice !== decision.choice) {
          return yield* refuse("changed", "The agent changed what it chose. Look at it again.");
        }
        if (input.answer !== null && input.version !== decisionVersion(decision)) {
          if (input.version !== undefined) {
            return yield* refuse("changed", "The agent changed this decision. Look at it again.");
          }
          if (isOneWayDoor(decision)) {
            return yield* refuse(
              "invalid",
              "This is a one-way door, so only an up-to-date app can answer it. Update or reload the app.",
            );
          }
        }
        const rows = input.pick === undefined ? [] : yield* runs.pullRequests(run.runId);
        const known = (keys: InitiativeRunPick["hold"]) =>
          rows.flatMap(({ host, repository, number }) =>
            keys.some(
              (key) => key.host === host && key.repository === repository && key.number === number,
            )
              ? [{ host, repository, number }]
              : [],
          );
        // Another answer can touch other work, so what the user let go has to be looked at again.
        const isNewChange = input.answer === "change" && decision.answer !== "change";
        const pick =
          input.pick !== undefined
            ? { hold: known(input.pick.hold), letGo: known(input.pick.letGo) }
            : isNewChange && decision.pick !== null
              ? { ...decision.pick, letGo: decision.pick.letGo && [] }
              : decision.pick;
        if (
          decision.answer === input.answer &&
          decision.answerText === text &&
          Equal.equals(pick, decision.pick)
        ) {
          // Not the saved version: the page may not have seen all that this one holds.
          return { answeredAt: input.answeredAt };
        }
        if (input.answeredAt !== decision.answeredAt) {
          return yield* refuse(
            "changed",
            "You answered this somewhere else since. Look at it first.",
          );
        }
        // Stays when it is cleared.
        const answeredAt = yield* answerTime(decision.answeredAt);
        yield* runs.updateDecision(run.runId, input.decisionId, {
          answer: input.answer,
          answerText: text,
          answeredAt,
          pick,
        });
        return { answeredAt };
      }),
    );
  }, Effect.mapError(saveFailed));

  const keepAll: InitiativeInterviewService["Service"]["keepAll"] = Effect.fn(
    "InitiativeInterviewService.keepAll",
  )(function* (input) {
    const { runId, fingerprint } = input;
    yield* runs.transact(
      runId,
      Effect.gen(function* () {
        const run = yield* readRun(input);
        if (isFinishing(run)) return yield* refuse("wrong-status", STILL_CHECKING);
        const { decisions } = yield* readInterviewFacts(sql, runs, run);
        if (interviewFingerprint(run.revision, decisions) !== fingerprint) {
          return yield* refuse("changed", "The interview changed. Review it before trying again.");
        }
        const choices = keepAllChoices(run, decisions);
        if (choices.length === 0) {
          return yield* refuse(
            "wrong-status",
            "There are no unanswered reversible choices to keep.",
          );
        }
        for (const { decisionId, answeredAt } of choices) {
          const saved = yield* runs.updateDecision(runId, decisionId, {
            answer: "keep",
            answerText: null,
            answeredAt: yield* answerTime(answeredAt),
          });
          if (saved === null) {
            return yield* refuse("not-found", "This decision is no longer in the interview.");
          }
        }
      }),
    );
  }, Effect.mapError(saveFailed));

  const finish: InitiativeInterviewService["Service"]["finish"] = Effect.fn(
    "InitiativeInterviewService.finish",
  )(function* ({ fingerprint, ...input }) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const run = yield* readRun(input);
          // By an earlier click of the same button.
          if (run.state === "finished" || isFinishing(run)) return;
          const { titles } = isWaiting(run) ? yield* readUnfinished(run) : { titles: [] };
          yield* readSettleable(run, fingerprint, [...new Set(titles)]);
          yield* runs.move({
            runId: run.runId,
            from: [run.state],
            to: run.state,
            values: { finish: { state: "checking", fingerprint } },
          });
        }),
      )
      .pipe(
        Effect.mapError(saveFailed),
        // The host can take long, so what it says is looked at after the user is told.
        Effect.andThen(carryOut(input.runId)),
        Effect.uninterruptible,
      );
  });

  const keepAfterAll: InitiativeInterviewService["Service"]["keepAfterAll"] = Effect.fn(
    "InitiativeInterviewService.keepAfterAll",
  )(function* ({ decisionId, round, ...input }) {
    const { runId } = input;
    const before = yield* Effect.mapError(readRun(input), checkFailed);
    // The look below waits for that of the finish, which would be settled by then.
    if (isFinishing(before)) return yield* refuse("wrong-status", STILL_CHECKING);
    const { workerIds, titles } = yield* readWork(before);
    const isKept = yield* runs
      .transact(
        runId,
        Effect.gen(function* () {
          const run = yield* readRun(input);
          if (isFinishing(run)) return yield* refuse("wrong-status", STILL_CHECKING);
          const facts = yield* readInterviewFacts(sql, runs, run);
          const decision = facts.decisions.find((saved) => saved.decisionId === decisionId);
          if (decision === undefined) {
            return yield* refuse("not-found", "This decision is no longer in the interview.");
          }
          if (decision.round !== round) {
            return yield* refuse(
              "changed",
              "You changed this answer again since. Look at it first.",
            );
          }
          if (decision.reworkState === "kept") return false;
          if (run.state === "finished" || run.state === "closed") {
            return yield* refuse("wrong-status", "This run isn't waiting for an interview.");
          }
          if (decision.reworkState !== "waiting") {
            return yield* refuse("wrong-status", "This answer no longer waits for its rework.");
          }
          const { tasks: now } = yield* tasks.list(run.coordinatorThreadId, { plans: true });
          for (const id of decision.reworkTaskIds) {
            const task = now.find((listed) => listed.id === id);
            if (task === undefined) continue;
            const isCanceled = task.resolution?.outcome === "canceled";
            const worker = task.worker;
            if (
              (!isCanceled && (hasLiveWorker(task) || task.plan?.starting === true)) ||
              (worker != null && workerIds.includes(worker.threadId))
            ) {
              return yield* refuse("wrong-status", REWORK_STARTED);
            }
            if (task.resolution === null) {
              yield* tasks.update(
                { initiativeId: run.coordinatorThreadId, id, resolution: "canceled" },
                "user",
              );
            }
          }
          yield* runs.updateDecision(runId, decisionId, { answer: "keep", reworkState: "kept" });
          if (run.state !== "ended" && run.state !== "rework") return true;
          // Stopped rework may have left something half done. Then the next interview releases it.
          const isSettled =
            titles.length === 0 &&
            isReviewed(run, reviewCovers(facts.pullRequests, facts.decisions));
          const covered = isSettled
            ? yield* release(
                run,
                facts,
                releaseKept(facts.pullRequests, facts.decisions, decision, run.round),
              )
            : {};
          yield* runs.move({
            runId,
            from: [run.state],
            // A finished run couldn't hold what a worker opens next.
            to: titles.length === 0 && (yield* isOver(run, run.round)) ? "finished" : run.state,
            values: covered,
          });
          return true;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "InitiativeTaskError" && error.reason === "wrong-status"
            ? refuse("wrong-status", error.message)
            : saveFailed(error),
        ),
      );
    if (isKept) yield* carryOut(runId);
  });

  const retryReady: InitiativeInterviewService["Service"]["retryReady"] = Effect.fn(
    "InitiativeInterviewService.retryReady",
  )(function* ({ host, repository, number, headSha, ...input }) {
    const { runId } = yield* readRun(input);
    yield* policy.syncHolds;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = (yield* runs.pullRequests(runId)).find(
          (saved) =>
            saved.host === host && saved.repository === repository && saved.number === number,
        );
        if (row === undefined) {
          return yield* refuse("not-found", "This pull request isn't one of the run's.");
        }
        if (row.state !== "released") {
          return yield* refuse(
            "wrong-status",
            "This pull request still waits for the interview or for rework.",
          );
        }
        if (row.headSha !== headSha) {
          return yield* refuse(
            "changed",
            "It got more commits since. Look at them, then try again.",
          );
        }
        if (row.readyError !== null) yield* runs.updatePullRequest(row, { readyError: null });
      }),
    );
    yield* carryOut(runId);
  }, Effect.mapError(saveFailed));

  const close: InitiativeInterviewService["Service"]["close"] = Effect.fn(
    "InitiativeInterviewService.close",
  )(function* (input) {
    const { runId, state } = yield* readRun(input);
    if (state === "closed") return;
    if (!(yield* runs.move({ runId, from: ["ended", "rework"], to: "closed" }))) {
      return yield* refuse("wrong-status", "This run isn't waiting for an interview.");
    }
  });

  const reopen: InitiativeInterviewService["Service"]["reopen"] = Effect.fn(
    "InitiativeInterviewService.reopen",
  )(function* (input) {
    const { runId, state } = yield* readRun(input);
    if (state === "ended" || state === "rework") return;
    if (!(yield* runs.move({ runId, from: ["closed"], to: "ended" }))) {
      return yield* refuse("wrong-status", "This interview isn't closed.");
    }
  });

  const subscribe: InitiativeInterviewService["Service"]["subscribe"] = (initiativeId) =>
    Stream.merge(
      Stream.zipLatestWith(
        feed.subscribeInterview(initiativeId, (run) =>
          readUnfinished(run).pipe(Effect.mapError(checkFailed)),
        ),
        SubscriptionRef.changes(unsent),
        (interview, waiting) =>
          interview !== null && waiting.has(interview.run.id)
            ? { ...interview, answersUnsent: true }
            : interview,
      ),
      runs.current(initiativeId).pipe(
        Effect.flatMap((run) =>
          run?.state === "ended" || run?.state === "rework" || run?.state === "closed"
            ? watch.check(run.runId)
            : Effect.void,
        ),
        Effect.ignoreCause({ log: true }),
        Stream.fromEffectDrain,
      ),
    );

  /** Carries on what a restart cut short, and tells a coordinator that can be told by now. */
  const resume = Effect.gen(function* () {
    const open = yield* sql<{ readonly id: string; readonly key: string | null }>`
      SELECT run_id AS "id", NULL AS "key" FROM initiative_runs
      WHERE json_extract(finish_json, '$.state') = 'checking'
      UNION
      SELECT run_id, NULL FROM initiative_run_pull_requests
      WHERE state = 'released' AND ready_at IS NULL AND ready_error IS NULL
      UNION
      SELECT d.run_id, 'answers:' || d.round
      FROM initiative_run_decisions d JOIN initiative_runs r ON r.run_id = d.run_id
      WHERE d.round < r.round AND ((d.answer = 'change' AND d.changed_to IS NOT NULL)
        OR (d.answer = 'keep' AND d.kind = 'left-for-you'))
      UNION
      SELECT run_id, 'kept:' || round || ':' || decision_id
      FROM initiative_run_decisions WHERE rework_state = 'kept'
    `.pipe(NodeSqliteClient.readOnly);
    const due = open.flatMap(({ id, key }) => (told.has(`${id} ${key}`) ? [] : [id]));
    if (due.length > 0) yield* policy.syncHolds;
    for (const id of new Set(due)) yield* carryOut(InitiativeRunId.make(id));
  }).pipe(Effect.ignoreCause({ log: true }));

  const start: InitiativeInterviewService["Service"]["start"] = Effect.fn(
    "InitiativeInterviewService.start",
  )(function* () {
    yield* forkParked(resume.pipe(Effect.andThen(Effect.sleep("1 minute")), Effect.forever));
  });

  return InitiativeInterviewService.of({
    start,
    subscribe,
    answer,
    keepAll,
    finish,
    keepAfterAll,
    retryReady,
    close,
    reopen,
  });
});

export const layer = Layer.effect(InitiativeInterviewService, make);
