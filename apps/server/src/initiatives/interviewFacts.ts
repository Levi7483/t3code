import { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as InitiativeRunStore from "./InitiativeRunStore.ts";
import { decisionVersion, openDoorState, pullRequestsOf, touchedBy } from "./runInterview.ts";

const decodeWaitsFor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(InitiativeTaskId)),
);

/**
 * What a run's interview is about, the same for showing it and for finishing it. Read it in one
 * transaction.
 */
export const readInterviewFacts = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runs: InitiativeRunStore.InitiativeRunStore["Service"],
  run: InitiativeRunStore.StoredRun,
) {
  const pullRequests = yield* runs.pullRequests(run.runId);
  const rows = yield* sql<{
    readonly id: string;
    readonly title: string;
    readonly approvedByRun: string | null;
    readonly reason: string | null;
    readonly waitsFor: string;
    readonly reworks: string | null;
    readonly reworkRound: number | null;
  }>`
    SELECT t.task_id AS "id", t.title, p.approved_by_run AS "approvedByRun", p.goal_reason AS "reason",
      p.waits_for_json AS "waitsFor",
      p.rework_decision_id AS "reworks", p.rework_round AS "reworkRound"
    FROM initiative_tasks t
    JOIN initiative_task_plans p
      ON p.coordinator_thread_id = t.coordinator_thread_id AND p.task_id = t.task_id
    WHERE t.coordinator_thread_id = ${run.coordinatorThreadId}
    ORDER BY t.position, t.created_at, t.task_id
  `;
  const tasks = yield* Effect.forEach(rows, ({ id, ...row }) =>
    Effect.map(decodeWaitsFor(row.waitsFor), (waitsFor) => ({
      ...row,
      id: InitiativeTaskId.make(id),
      waitsFor,
    })),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new InitiativeRunError({
          reason: "failed",
          message: "Could not read the autonomous run.",
          cause,
        }),
    ),
  );
  const decisions = (yield* runs.decisions(run.runId)).map((decision) => {
    const reworks = tasks.filter(({ reworks: id }) => id === decision.decisionId);
    return {
      ...decision,
      /** An answer changed once more needs another rework, so the earlier one no longer counts. */
      reworkTaskIds: reworks.flatMap(({ id, reworkRound }) =>
        reworkRound === null || reworkRound === run.round ? [id] : [],
      ),
      ...pullRequestsOf(
        decision,
        // Also of a canceled one: what its worker has made is still there.
        reworks.map(({ id }) => id),
        tasks,
        pullRequests,
      ),
    };
  });
  return { decisions, pullRequests, tasks };
});

/** Later than the last answer, so that it tells an answer sent before from one after. */
export const answerTime = (last: string | null) =>
  Effect.map(DateTime.now, (now) =>
    DateTime.formatIso(
      last === null
        ? now
        : DateTime.max(now, DateTime.add(DateTime.makeUnsafe(last), { milliseconds: 1 })),
    ),
  );

/**
 * The one-way doors that these pull requests may not pass now. Every way to mark one ready or to
 * merge it asks this last, since agents add and change decisions at any time.
 */
export const readOpenDoors = Effect.fn("readOpenDoors")(
  function* (
    sql: SqlClient.SqlClient,
    runs: InitiativeRunStore.InitiativeRunStore["Service"],
    pullRequests: ReadonlyArray<InitiativeRunStore.StoredRunPullRequest>,
  ) {
    const doors = [];
    for (const initiativeId of new Set(pullRequests.map((pr) => pr.coordinatorThreadId))) {
      const run = yield* runs.current(initiativeId);
      if (run === null || run.state === "finished") continue;
      const ofRun = pullRequests.filter(({ runId }) => runId === run.runId);
      if (ofRun.length === 0) continue;
      for (const decision of (yield* readInterviewFacts(sql, runs, run)).decisions) {
        const state = openDoorState(decision, run.round);
        const touched = touchedBy(decision, ofRun).filter(
          // Rework of what is already out follows as a new change.
          ({ readyAt }) => state === "unanswered" || (state === "changed" && readyAt === null),
        );
        if (state === null || touched.length === 0) continue;
        doors.push({
          state,
          decision,
          version: decisionVersion(decision),
          pullRequests: touched,
        });
      }
    }
    return doors;
  },
  (effect, sql) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
);
type OpenDoor = Effect.Success<ReturnType<typeof readOpenDoors>>[number];

/** Saves that the user approves these as they saw them. One that changed since stays open. */
export const approveDoors = Effect.fn("approveDoors")(function* (
  sql: SqlClient.SqlClient,
  runs: InitiativeRunStore.InitiativeRunStore["Service"],
  doors: ReadonlyArray<OpenDoor>,
) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const { decision, version } of doors) {
        const now = (yield* runs.decisions(decision.runId)).find(
          ({ decisionId }) => decisionId === decision.decisionId,
        );
        if (now === undefined || now.answer !== null || decisionVersion(now) !== version) continue;
        yield* runs.updateDecision(now.runId, now.decisionId, {
          answer: "keep",
          answeredAt: yield* answerTime(now.answeredAt),
        });
      }
    }),
  );
});
