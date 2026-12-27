import { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as InitiativeRunStore from "./InitiativeRunStore.ts";
import { pullRequestsOf } from "./runInterview.ts";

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
