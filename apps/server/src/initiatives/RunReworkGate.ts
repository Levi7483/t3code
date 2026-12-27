import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import { readInterviewFacts } from "./interviewFacts.ts";
import { mayReworkPullRequest } from "./runApproval.ts";

export const REWORK_NEEDS_APPROVAL_MESSAGE =
  "Nothing was sent. The user changed a decision behind this worker's pull request, and hasn't approved this rework. Propose it with initiative_task_propose and `reworks`.";

/** Keeps agents from starting rework that the user hasn't approved by writing to its worker. */
export class RunReworkGate extends Context.Service<
  RunReworkGate,
  {
    /** Whether an agent may write to this thread below a coordinator. */
    readonly mayMessage: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, InitiativeRunError | InitiativeTaskError | SqlError.SqlError>;
  }
>()("t3/initiatives/RunReworkGate") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;

  const mayMessage: RunReworkGate["Service"]["mayMessage"] = Effect.fn("RunReworkGate.mayMessage")(
    function* (threadId) {
      const member = yield* runs.forThread(threadId);
      if (member === null || member.role === "coordinator" || member.run.state === "finished") {
        return true;
      }
      const { run, initiativeId } = member;
      const { decisions, pullRequests } = yield* readInterviewFacts(sql, runs, run);
      if (!decisions.some(({ reworkState }) => reworkState === "waiting")) return true;
      const above = yield* sql<{ readonly threadId: ThreadId }>`
        WITH RECURSIVE above(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT json_extract(t.payload_json, '$.lineage.parentThreadId') FROM above
          JOIN orchestration_v2_projection_threads t ON t.thread_id = above.thread_id
          WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        )
        SELECT thread_id AS "threadId" FROM above
      `;
      const chain = new Set(above.map((row) => row.threadId));
      const facts = yield* tasks.facts(initiativeId);
      const held = new Set(
        facts.flatMap(({ task: { id, worker } }) =>
          worker !== null && chain.has(worker.threadId) ? [id] : [],
        ),
      );
      return pullRequests
        .filter(
          (pr) => pr.workerIds.some((id) => chain.has(id)) || pr.taskIds.some((id) => held.has(id)),
        )
        .every((pr) =>
          // The same objects as in `decisions`, by which it finds what touches this one.
          mayReworkPullRequest(pr, decisions, facts, run.round),
        );
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
  );
  return RunReworkGate.of({ mayMessage });
});

export const layer = Layer.effect(RunReworkGate, make);
