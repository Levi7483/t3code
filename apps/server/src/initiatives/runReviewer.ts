import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isAnswerable,
  isPermission,
  optionName,
  recommendedOptions,
} from "@t3tools/contracts/initiativeRun";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { initiativeWorkerThreadId } from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeWorkerStart from "./InitiativeWorkerStart.ts";
import { readInterviewFacts } from "./interviewFacts.ts";
import {
  hasCorrectableAnswer,
  hasNewPermission,
  isReviewed,
  isReviewNeeded,
  reviewCovers,
} from "./runInterview.ts";

type StoredRun = InitiativeRunStore.StoredRun;
type Facts = Effect.Success<ReturnType<typeof readInterviewFacts>>;

const MAX_TRIES = 3;
/** The one more try that the coordinator can ask for once T3 has given up. */
export const ASKED_TRY = MAX_TRIES + 1;
const RETRY_MS = 60_000;

export const isOpen = ({ state, seenState }: InitiativeRunStore.StoredRunPullRequest) =>
  state === "held" && seenState !== "merged" && seenState !== "closed";

type Shown = Pick<
  Facts["decisions"][number],
  | "decisionId"
  | "kind"
  | "header"
  | "question"
  | "options"
  | "choice"
  | "reason"
  | "evidence"
  | "confidence"
  | "undoable"
>;

const optionLines = (options: Shown["options"]) => {
  const recommended = recommendedOptions(options);
  return options.map((option) => {
    const { label, change, verdict, rationale, risks } = option;
    const facts = [
      ...(recommended.includes(option) ? ["recommended"] : []),
      ...(change == null ? [] : [`change: ${change}`]),
      ...(verdict == null ? [] : [`verdict: ${verdict}`]),
      ...(rationale === undefined ? [] : [`why: ${rationale}`]),
      ...(risks === undefined ? [] : [`risks: ${risks}`]),
    ].join("; ");
    return `  Option "${optionName(label)}"${facts === "" ? "" : `: ${facts.replace(/\s+/g, " ")}`}`;
  });
};

const listOf = (items: ReadonlyArray<Shown>) =>
  items
    .map((item) =>
      [
        `- ${item.decisionId}: ${item.question}`,
        ...(isPermission(item)
          ? [
              `  Prepared: ${item.choice}`,
              ...(item.header.trim() === "" ? [] : [`  Group: "${item.header}"`]),
            ]
          : [
              `  Choice: ${item.choice ?? "not recorded"}`,
              `  Saved as: ${
                item.undoable === null
                  ? "not said whether it can be undone"
                  : item.undoable
                    ? "can be undone"
                    : "can't be undone"
              }`,
            ]),
        ...optionLines(item.options),
        ...(item.reason === null ? [] : [`  Reason: ${item.reason}`]),
        ...(item.evidence === null ? [] : [`  Evidence: ${item.evidence}`]),
        ...(item.confidence === null ? [] : [`  Confidence: ${item.confidence}`]),
      ].join("\n"),
    )
    .join("\n") || "None.";

export const reviewBrief = (
  run: Pick<StoredRun, "goal" | "supervised">,
  {
    decisions,
    pullRequests,
  }: {
    readonly decisions: ReadonlyArray<Shown>;
    readonly pullRequests: Facts["pullRequests"];
  },
) =>
  [
    `An autonomous run of this initiative has ended. ${
      run.supervised
        ? "The user answered the questions that agents asked, and agents decided the rest alone."
        : "While the user was away, agents decided things for them."
    } The user now goes through the saved decisions and trusts that list, so check that it is complete and right. You are independent: don't take the word of the coordinator or of the workers.`,
    `The goal of the run:\n${run.goal}`,
    `The pull requests to check, all drafts:\n${
      pullRequests
        .filter(isOpen)
        .map(({ url, headSha }) => `- ${url}${headSha === null ? "" : ` at ${headSha}`}`)
        .join("\n") || "None."
    }`,
    `The decisions that are saved:\n${listOf(decisions.filter(isAnswerable))}`,
    `The actions that agents prepared and that await the user's permission. All are saved as reversible, and nobody may have done one yet:\n${listOf(decisions.filter(isPermission))}`,
    "Read the diff of each pull request, and compare it with the goal and with the list. Look for important decisions that nobody saved, for choices that the code doesn't follow, and for reasons or evidence that don't hold. Important is what changes behavior, data, security, cost or a method, and every one-way door: what can't be reversed later, or only at high cost. Check too that the listed options are real alternatives and that their risks hold.",
    "The user may skip what is saved as reversible, and can allow several actions at once. So check that each of these can really be undone at little cost, and that each action is one single step. Save the wrong label of a decision as a finding of its own, a new item without that one's id: undoable false, and in consequence what can't be undone later. Correct an action itself, so that the user can't allow it along with others: pass its id with kind decision, undoable false, consequence and confidence. If you can't tell, it can't be undone.",
    "Save each finding with initiative_run_record: the decision as a question, its context, what was chosen, your reason, how sure you are and whether it can be undone, and in tasks the ids of the tasks it affects. Don't save again what the list already has right.",
    ...(run.supervised
      ? ["What the user decided themselves during the run isn't missing from the list."]
      : []),
    "Change nothing: no code, commits, comments or pull requests. Don't ask the user anything. End with one short paragraph on what you checked and what you couldn't.",
  ].join("\n\n");

/** Names one start of the check. The same one always gives the same thread. */
export const reviewCommandId = (runId: StoredRun["runId"], covers: string, tries: number) =>
  CommandId.make(`initiative-run-review:${runId}:${covers.slice(0, 16)}:${tries}`);

/**
 * Drops the try that the coordinator asked for, if its agent was never started. It then counts as
 * failed, so that nobody waits for it and nothing starts it later. With `threadId` only that one:
 * a newer check is left alone.
 */
export const dropAskedTry = Effect.fn("dropAskedTry")(function* (
  sql: SqlClient.SqlClient,
  runs: InitiativeRunStore.InitiativeRunStore["Service"],
  { coordinatorThreadId, runId }: Pick<StoredRun, "coordinatorThreadId" | "runId">,
  threadId?: ThreadId,
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const run = yield* runs.current(coordinatorThreadId);
      if (
        run?.runId !== runId ||
        run.reviewState !== "running" ||
        run.reviewTries !== ASKED_TRY ||
        (threadId !== undefined && run.reviewThreadId !== threadId)
      ) {
        return false;
      }
      const started = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${run.reviewThreadId}
      `;
      if (started.length > 0) return false;
      return yield* runs.move({
        runId,
        from: [run.state],
        to: run.state,
        values: { reviewState: "failed" },
      });
    }),
  );
});

/** Has an agent that built nothing look at the work of a run that ended, before its interview. */
export const makeRunReviewer = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const workerStart = yield* InitiativeWorkerStart.InitiativeWorkerStart;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  /** The starts this process works on, and when those that failed may be followed by another. */
  const starts = new Map<CommandId, "going" | number>();

  /** Returns when to look again, if nothing will tell of it. */
  const review = Effect.fn("runReviewer.review")(function* (
    run: StoredRun,
    unfinished: ReadonlyArray<ThreadId>,
    refresh: Effect.Effect<void>,
    scope: Scope.Scope,
  ) {
    const { runId } = run;
    const { covers, facts } = yield* sql
      .withTransaction(
        Effect.map(readInterviewFacts(sql, runs, run), (read) => ({
          facts: read,
          covers: reviewCovers(read.pullRequests, read.decisions),
        })),
      )
      .pipe(NodeSqliteClient.readOnly);
    const save = (
      values: Partial<
        Pick<StoredRun, "reviewState" | "reviewThreadId" | "reviewTries" | "reviewCovers">
      >,
    ) => runs.move({ runId, from: [run.state], to: run.state, values });
    const commandOf = (hash: string, tries: number) => reviewCommandId(runId, hash, tries);
    /**
     * Whether a try that the coordinator asked for is still wanted when its thread is saved. Since
     * it was asked for, the user can have closed the interview, or allowed an action that the check
     * could correct and so ask about again.
     */
    const isAskedTryWanted = Effect.fnUntraced(function* (commandId: CommandId) {
      const now = yield* runs.current(run.coordinatorThreadId);
      if (
        now?.runId !== runId ||
        (now.state !== "ended" && now.state !== "rework") ||
        now.reviewState !== "running" ||
        now.reviewThreadId !== initiativeWorkerThreadId(commandId)
      ) {
        return false;
      }
      const { decisions, pullRequests } = yield* readInterviewFacts(sql, runs, now);
      return (
        now.reviewCovers === reviewCovers(pullRequests, decisions) &&
        !hasCorrectableAnswer(decisions, now.round)
      );
    });

    if (run.reviewState === "running" && run.reviewTries === ASKED_TRY) {
      const asked = commandOf(run.reviewCovers ?? covers, ASKED_TRY);
      const isWanted = yield* sql
        .withTransaction(isAskedTryWanted(asked))
        .pipe(NodeSqliteClient.readOnly);
      // Also while its start goes on, which is then refused when it comes to save the thread.
      if (!isWanted && (yield* dropAskedTry(sql, runs, run, initiativeWorkerThreadId(asked)))) {
        return 0;
      }
    }
    if (!isReviewNeeded(run, facts.decisions, facts.pullRequests)) return Infinity;
    if (isReviewed(run, covers)) return Infinity;
    if (unfinished.some((id) => id !== run.reviewThreadId)) return Infinity;

    const launch = Effect.fnUntraced(function* (commandId: CommandId) {
      // Another pass can see the saved review before the fork gets a turn.
      starts.set(commandId, "going");
      const fiber = yield* workerStart
        .start({
          coordinatorThreadId: run.coordinatorThreadId,
          commandId,
          title: "Check the run's decisions",
          brief: reviewBrief(run, facts),
          role: "review",
          ...(commandId === commandOf(covers, ASKED_TRY)
            ? { onSave: () => isAskedTryWanted(commandId) }
            : {}),
        })
        .pipe(
          Effect.catchIf(
            ({ reason }) => reason === "not-wanted",
            () => dropAskedTry(sql, runs, run, initiativeWorkerThreadId(commandId)),
          ),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            return Effect.logWarning("Could not start the check of an autonomous run", {
              runId,
              cause,
            }).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map((now) => void starts.set(commandId, now + RETRY_MS)),
            );
          }),
          Effect.forkIn(scope),
        );
      fiber.addObserver(() => {
        if (starts.get(commandId) === "going") starts.delete(commandId);
      });
    }, Effect.uninterruptible);

    const begin = Effect.fnUntraced(function* (tries: number) {
      if (!facts.pullRequests.some(isOpen) && !hasNewPermission(facts.decisions, run.round)) {
        yield* save({ reviewState: "skipped", reviewThreadId: null, reviewCovers: covers });
        return Infinity;
      }
      const commandId = commandOf(covers, tries);
      const isSaved = yield* save({
        reviewState: "running",
        reviewTries: tries,
        reviewCovers: covers,
        reviewThreadId: initiativeWorkerThreadId(commandId),
      });
      if (isSaved) yield* launch(commandId);
      return Infinity;
    });

    const { reviewThreadId, reviewTries } = run;
    if (run.reviewState !== "running" || reviewThreadId === null) {
      // What was pushed since the last look would need another check at once.
      yield* refresh;
      const now = yield* runs.pullRequests(runId);
      return reviewCovers(now, facts.decisions) === covers ? yield* begin(1) : 0;
    }
    if (unfinished.includes(reviewThreadId)) return Infinity;
    const failed = Effect.fnUntraced(function* () {
      if (run.reviewCovers !== covers) return yield* begin(1);
      if (reviewTries < MAX_TRIES) return yield* begin(reviewTries + 1);
      yield* save({ reviewState: "failed" });
      return Infinity;
    });

    const shell = yield* projections.getThreadShell(reviewThreadId);
    if (shell === null) {
      // Starting one again that was deleted would change nothing, and the interview would wait on.
      const [deleted] = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${reviewThreadId} AND deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      if (deleted !== undefined) return yield* failed();
      const commandId = commandOf(run.reviewCovers ?? covers, reviewTries);
      const start = starts.get(commandId);
      if (start === "going") return Infinity;
      if (start === undefined) {
        // T3 stopped before it was started.
        if (run.reviewCovers !== covers) return yield* begin(1);
        yield* launch(commandId);
        return Infinity;
      }
      if (start > (yield* Clock.currentTimeMillis)) return start;
      starts.delete(commandId);
      return yield* failed();
    }
    const { runs: turns } = yield* projections.getThreadRecords(reviewThreadId, ["runs"], {
      runStatuses: [],
      includeLatestExecutedRun: true,
    });
    if (latestExecutedRun(turns)?.status !== "completed") return yield* failed();
    yield* save({ reviewState: "done" });
    return Infinity;
  });

  return { review };
});
