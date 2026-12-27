import type { InitiativeRun, InitiativeRunStatus } from "@t3tools/contracts/initiativeRun";
import type { InitiativeQueue, InitiativeTask } from "@t3tools/contracts/initiativeTask";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { awaitsApproval } from "./initiativePlan.ts";

/** Whether the initiative decides on its own now. */
export const isRunWorking = (run: InitiativeRun | null): boolean =>
  run?.state === "first-questions" || run?.state === "running";

/** The run that starting goes on with. A finished one is over, so the next start is a new run. */
export const runToContinue = ({ run }: Pick<InitiativeRunStatus, "run">): InitiativeRun | null =>
  run === null || run.state === "finished" ? null : run;

/** What would keep a run from getting far. None of it stops the user from starting one. */
export type InitiativeRunWarning =
  | "paused"
  | "queue-stopped"
  | "no-workers"
  | "asks-permission"
  | "no-auto-resume"
  | "rework";

export function initiativeRunWarnings(facts: {
  readonly initiative: Pick<Initiative, "status">;
  /** Null while unknown. */
  readonly queue: InitiativeQueue | null;
  /** The coordinator's. Null while unknown. */
  readonly runtimeMode: RuntimeMode | null;
  readonly autoResume: boolean;
  readonly awaitingRework: number;
}): ReadonlyArray<InitiativeRunWarning> {
  const { initiative, queue, runtimeMode, autoResume, awaitingRework } = facts;
  const checks: ReadonlyArray<readonly [InitiativeRunWarning, boolean]> = [
    ["paused", initiative.status === "paused"],
    ["queue-stopped", queue !== null && queue.stopped !== null],
    ["no-workers", queue?.limit === 0],
    ["asks-permission", runtimeMode !== null && runtimeMode !== "full-access"],
    ["no-auto-resume", !autoResume],
    ["rework", awaitingRework > 0],
  ];
  return checks.flatMap(([warning, applies]) => (applies ? [warning] : []));
}

/** The version of each task that the user ticked, by id. A changed task is no longer ticked. */
export type RunTicks = ReadonlyMap<string, string>;

export type RunTaskChoice = "ticked" | "unticked" | "changed";

/** The tasks that can be approved with the start, and what the user chose for each. */
export const runTaskChoices = (tasks: ReadonlyArray<InitiativeTask>, ticks: RunTicks) =>
  tasks.filter(awaitsApproval).map((task) => {
    const ticked = ticks.get(task.id);
    const choice: RunTaskChoice =
      ticked === undefined ? "unticked" : ticked === task.plan?.fingerprint ? "ticked" : "changed";
    return { task, choice };
  });

/** Everything that waits now, as the form ticks it when it opens. */
export const allRunTicks = (tasks: ReadonlyArray<InitiativeTask>): RunTicks =>
  new Map(
    tasks.flatMap((task) =>
      awaitsApproval(task) && task.plan?.fingerprint != null
        ? [[task.id, task.plan.fingerprint] as const]
        : [],
    ),
  );
