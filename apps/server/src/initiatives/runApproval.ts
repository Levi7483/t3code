// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these rules pure.
import * as NodeCrypto from "node:crypto";
import type { InitiativeRunDecisionId } from "@t3tools/contracts/initiativeRun";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { GoalFitBoard } from "@t3tools/provider-core/server/textGeneration";

import type { StoredDecision, StoredRunPullRequest } from "./InitiativeRunStore.ts";
import { hasLiveWorker, type TaskFacts } from "./taskPlans.ts";

const hashOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Names the version of a task that was judged, and the goal it was judged by. */
export const goalFingerprint = (taskFingerprint: string, goal: string) =>
  hashOf([taskFingerprint, goal.trim()]);

/** Names what a second model was asked. Another value means that it has to be asked again. */
export const checkContext = (
  fingerprint: string,
  { instanceId, model, options = [] }: ModelSelection,
  board: GoalFitBoard | null,
) =>
  hashOf([
    fingerprint,
    instanceId,
    model,
    options.map(({ id, value }) => [id, value]),
    ...(board === null ? [] : [board]),
  ]);

interface ReworkFacts extends Pick<TaskFacts, "outcome"> {
  readonly task: Pick<InitiativeTask, "id" | "title" | "worker">;
  readonly isQueued: boolean;
  readonly waitsFor: ReadonlyArray<InitiativeTaskId>;
  readonly reworkDecisionId: string | null;
  readonly reworkPullRequest: string | null;
  readonly reworkRound: number | null;
}

type ReworkedDecision = Pick<StoredDecision, "decisionId" | "reworkState"> & {
  readonly pullRequests: ReadonlyArray<StoredRunPullRequest>;
};

/** The tasks that carry out a changed answer as the user last gave it. */
export const reworkTasks = <Task extends ReworkFacts>(
  decisionId: InitiativeRunDecisionId,
  tasks: ReadonlyArray<Task>,
  round: number,
) =>
  tasks.filter(
    (task) =>
      task.reworkDecisionId === decisionId &&
      task.reworkRound === round &&
      task.outcome !== "canceled",
  );

/** Whether the user approved it as it is, or its worker already has it. */
export const isReworkApproved = ({ task, isQueued, outcome }: ReworkFacts) =>
  isQueued || hasLiveWorker(task) || outcome === "done";

const isOpen = ({ state, seenState }: StoredRunPullRequest) =>
  state !== "before" && seenState !== "merged" && seenState !== "closed";

const isNamedBy =
  ({ host, repository, number }: StoredRunPullRequest) =>
  ({ reworkPullRequest }: Pick<ReworkFacts, "reworkPullRequest">) => {
    if (reworkPullRequest === null) return false;
    const named = JSON.parse(reworkPullRequest) as Partial<StoredRunPullRequest>;
    return named.host === host && named.repository === repository && named.number === number;
  };

/** Whether the task is to change it, or opened it itself. */
const isCoveredBy = (pr: StoredRunPullRequest) => (task: ReworkFacts) =>
  isNamedBy(pr)(task) || pr.taskId === task.task.id;

/** The held, open pull requests of a changed answer that no rework task of this round covers. */
export const reworkGaps = (
  decision: ReworkedDecision,
  tasks: ReadonlyArray<ReworkFacts>,
  round: number,
) => {
  const reworks = reworkTasks(decision.decisionId, tasks, round).filter(isReworkApproved);
  // One that is out already is followed by a new one, and can't be named by any task.
  return decision.pullRequests.filter(
    (pr) => pr.state === "held" && isOpen(pr) && !reworks.some(isCoveredBy(pr)),
  );
};

/** Whether an agent may tell the worker of this pull request to go on with it. */
export const mayReworkPullRequest = (
  pr: StoredRunPullRequest,
  decisions: ReadonlyArray<ReworkedDecision>,
  tasks: ReadonlyArray<ReworkFacts>,
  round: number,
) =>
  decisions.every(
    ({ decisionId, reworkState, pullRequests }) =>
      reworkState !== "waiting" ||
      !pullRequests.includes(pr) ||
      reworkTasks(decisionId, tasks, round)
        .filter(isReworkApproved)
        .some((task) => (isOpen(pr) ? isCoveredBy(pr)(task) : task.reworkPullRequest === null)),
  );

/** What a changed answer keeps T3 from approving by itself: everything, or the tasks named. */
export const heldByRework = (
  decisions: ReadonlyArray<ReworkedDecision>,
  tasks: ReadonlyArray<ReworkFacts>,
  round: number,
): "all" | ReadonlySet<InitiativeTaskId> => {
  const changed = decisions.filter(
    ({ reworkState }) => reworkState === "waiting" || reworkState === "ready",
  );
  const isUndecided = changed.some(({ decisionId, reworkState }) => {
    if (reworkState !== "waiting") return false;
    const reworks = reworkTasks(decisionId, tasks, round);
    return reworks.length === 0 || !reworks.every(isReworkApproved);
  });
  if (isUndecided) return "all";
  const held = new Set(
    changed.flatMap(({ pullRequests }) => pullRequests.flatMap(({ taskIds }) => taskIds)),
  );
  // A set also visits what is added while it is read, so this climbs through every wait.
  for (const id of held) {
    for (const { task, waitsFor } of tasks) if (waitsFor.includes(id)) held.add(task.id);
  }
  return held;
};
