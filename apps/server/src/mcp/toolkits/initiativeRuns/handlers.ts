import { type InitiativeRunError, isPermission } from "@t3tools/contracts/initiativeRun";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as InitiativeRunService from "../../../initiatives/InitiativeRunService.ts";
import * as InitiativeRunStore from "../../../initiatives/InitiativeRunStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { toFailure } from "../initiative/handlers.ts";
import { optionProblems } from "../../../initiatives/runInterview.ts";
import { InitiativeRunReportToolkit, InitiativeRunToolkit } from "./tools.ts";

const linkedCallers = { refused: "change this environment's initiatives" } as const;

/** The agent gets only the message, so the cause of a failure is logged here. */
const orFailure = <A, R>(
  effect: Effect.Effect<A, InitiativeRunError, R>,
  failed = "Not saved. Try again.",
) =>
  effect.pipe(
    Effect.tapError(({ reason, message, cause }) =>
      reason === "failed" ? Effect.logWarning(message, { cause }) : Effect.void,
    ),
    Effect.mapError(({ reason, message }) =>
      toFailure({ reason, message: reason === "failed" ? failed : message }),
    ),
  );

export const layer = McpToolAccess.toLayer(InitiativeRunToolkit, {
  initiative_run_record: McpToolAccess.writes(
    ({ none, tasks, ...decision }) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const runs = yield* InitiativeRunStore.InitiativeRunStore;
        if (thread === undefined) return yield* toFailure(InitiativeRunStore.noOpenRun());
        const { threadId } = thread;
        if (none === true) {
          if (decision.question !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass either a question or none, not both. Nothing was saved.",
            });
          }
          const current = yield* orFailure(runs.forThread(threadId));
          if (current === null || current.run.state === "finished") {
            return yield* toFailure(InitiativeRunStore.noOpenRun());
          }
          return { id: null, note: "Nothing was saved." };
        }
        const {
          outcome,
          decision: saved,
          replaced,
        } = yield* orFailure(
          runs.record({ threadId, source: "agent", ...decision, taskIds: tasks }),
        );
        if (outcome !== "answered") {
          return {
            id: saved.decisionId,
            note:
              replaced === null
                ? "Saved."
                : `Saved. This replaced your earlier choice "${replaced}". If they are two decisions, save the earlier one again with a more specific question.`,
          };
        }
        if (isPermission(saved)) {
          return {
            id: saved.decisionId,
            note: "The user has allowed this as it is saved, so it can't change any more. Don't do it until T3 Code tells the coordinator to.",
          };
        }
        const answer =
          saved.answer === "keep" ? "keep your choice." : (saved.answerText ?? "change it.");
        return { id: saved.decisionId, note: `The user has already answered this: ${answer}` };
      }),
    { linkedCallers },
  ),
});

const incomplete = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layerReport = McpToolAccess.toLayer(InitiativeRunReportToolkit, {
  initiative_run_report: McpToolAccess.writes(
    ({ report, decision, question, context, options = [], reason, tasks }) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* InitiativeRunService.InitiativeRunService;
        if (thread === undefined) return yield* toFailure(InitiativeRunStore.noOpenRun());
        const send = (input: InitiativeRunService.InitiativeRunReport) =>
          orFailure(
            service.report(thread.threadId, input),
            "T3 Code couldn't save this. Nothing changed. Try again.",
          ).pipe(Effect.map((note) => ({ note })));
        if (report === "rework-reviewed") {
          return decision === undefined
            ? yield* incomplete("Pass decision: the id of the decision whose rework is reviewed.")
            : yield* send({ report, decision });
        }
        if (report !== "fundamental-problem") return yield* send({ report });
        const problems = options.length === 0 ? [] : optionProblems(options);
        if (!question?.trim() || !context?.trim() || !reason?.trim() || tasks === undefined) {
          problems.unshift(
            "A fundamental problem needs question, context, reason and tasks. Pass tasks as [] when no task depends on it.",
          );
          return yield* incomplete(problems.join(" "));
        }
        if (problems.length > 0) return yield* incomplete(problems.join(" "));
        return yield* send({ report, question, context, options, reason, tasks });
      }),
    { linkedCallers },
  ),
});
