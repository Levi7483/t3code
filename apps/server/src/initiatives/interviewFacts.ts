import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as InitiativeRunStore from "./InitiativeRunStore.ts";
import { pullRequestsTouched } from "./runInterview.ts";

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
    readonly canceled: number;
    readonly approvedByRun: string | null;
    readonly reason: string | null;
    readonly reworks: string | null;
    readonly reworkRound: number | null;
  }>`
    SELECT t.task_id AS "id", t.title, COALESCE(t.resolution, '') = 'canceled' AS "canceled",
      p.approved_by_run AS "approvedByRun", p.goal_reason AS "reason",
      p.rework_decision_id AS "reworks", p.rework_round AS "reworkRound"
    FROM initiative_tasks t
    JOIN initiative_task_plans p
      ON p.coordinator_thread_id = t.coordinator_thread_id AND p.task_id = t.task_id
    WHERE t.coordinator_thread_id = ${run.coordinatorThreadId}
    ORDER BY t.position, t.created_at, t.task_id
  `;
  const tasks = rows.map(({ id, canceled, ...row }) => ({
    ...row,
    id: InitiativeTaskId.make(id),
    canceled: canceled === 1,
  }));
  const decisions = (yield* runs.decisions(run.runId)).map((decision) => {
    const reworks = tasks.filter(({ reworks: id }) => id === decision.decisionId);
    const reworking = reworks.flatMap(({ id, canceled }) => (canceled ? [] : [id]));
    const touched = new Set([
      ...pullRequestsTouched(decision, pullRequests),
      // A pull request that only its rework changes has to wait for the answer as well.
      ...(reworking.length === 0
        ? []
        : pullRequestsTouched({ workerThreadId: null, taskIds: reworking }, pullRequests)),
    ]);
    return {
      ...decision,
      /** An answer changed once more needs another rework, so the earlier one no longer counts. */
      reworkTaskIds: reworks.flatMap(({ id, reworkRound }) =>
        reworkRound === null || reworkRound === run.round ? [id] : [],
      ),
      pullRequests: pullRequests.filter((pr) => touched.has(pr)),
    };
  });
  return { decisions, pullRequests, tasks };
});
