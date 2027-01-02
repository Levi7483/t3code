import type {
  InitiativeTask,
  InitiativeTaskId,
  InitiativeTaskListResult,
  InitiativeTaskPlan,
} from "@t3tools/contracts/initiativeTask";

import type { StackTask } from "./InitiativeTaskService.ts";
import { hasLiveWorker } from "./taskPlans.ts";

type Listed = Pick<InitiativeTask, "id" | "title" | "worker" | "resolution" | "plan">;

const STOPPED = ["failed", "interrupted", "cancelled", "rolled_back"];
const PASSING_WAITS = ["slot", "finding-base", "shared-folder", "retry"];
/** Ends by itself. A hold without an end doesn't, and nobody may be there to end it. */
const isPassing = (wait: NonNullable<InitiativeTaskPlan["waiting"]>) =>
  PASSING_WAITS.includes(wait.kind) || (wait.kind === "held" && wait.until !== undefined);

/** Whether a task without a worker can go on once the user decides about it or fixes something. */
const awaitsUser = (plan: InitiativeTaskPlan) =>
  plan.queued
    ? plan.problem !== undefined || plan.waiting?.kind === "issue"
    : plan.approval === "proposed" || plan.approval === "changed";

const waitText = (plan: InitiativeTaskPlan, titleOf: (id: InitiativeTaskId) => string) => {
  if (plan.problem !== undefined) return plan.problem;
  const wait = plan.waiting;
  switch (wait?.kind) {
    case "tasks":
      return `it waits for ${wait.taskIds.map(titleOf).join(", ")}`;
    case "canceled-task":
      return `it waits for ${titleOf(wait.taskId)}, which was canceled`;
    case "base":
      return `T3 can't find one branch with the work of ${wait.taskIds.map(titleOf).join(", ")}`;
    case "issue":
      return "its Linear issue has to be checked by the user";
    case "held":
      return `the coordinator holds the queue${wait.until === undefined ? "" : ` until ${wait.until}`}`;
    default:
      return "it can't start";
  }
};

/** What still goes on by itself in the queue of an autonomous run, while no worker works. */
export const queueProgress = (
  {
    tasks,
    queue,
  }: { readonly tasks: ReadonlyArray<Listed> } & Pick<InitiativeTaskListResult, "queue">,
  facts: ReadonlyArray<Pick<StackTask, "task" | "outcome" | "lastTurn" | "userDecides">>,
) => {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const titleOf = (id: InitiativeTaskId) => `"${byId.get(id)?.title ?? "a removed task"}"`;
  const queued = tasks.filter(({ plan }) => plan?.queued === true && plan.problem === undefined);
  // T3 looks for what a task builds on only after a hold, so until its end these waits aren't final.
  const hasTimedHold = typeof queue?.coordinator?.hold?.until === "string";
  const goesOn = ({ waiting }: InitiativeTaskPlan) =>
    waiting === undefined ||
    isPassing(waiting) ||
    (hasTimedHold && (waiting.kind === "tasks" || waiting.kind === "base"));
  const going = new Set(
    tasks.flatMap(({ id, plan }) =>
      plan?.starting === true ||
      (plan?.queued === true && plan.problem === undefined && goesOn(plan))
        ? [id]
        : [],
    ),
  );
  // Repeats until nothing is added, because a task can wait for one that comes later in the list.
  for (let before = -1; before !== going.size;) {
    before = going.size;
    for (const { id, plan } of queued) {
      if (plan?.waiting?.kind !== "tasks") continue;
      if (plan.waiting.taskIds.every((other) => going.has(other))) going.add(id);
    }
  }
  const stuck = facts.flatMap(({ task: { id }, outcome, lastTurn }) => {
    const task = byId.get(id);
    if (task === undefined || outcome !== null || going.has(id)) return [];
    const say = (reason: string) => [`"${task.title}": ${reason}`];
    if (hasLiveWorker(task)) {
      if (lastTurn?.status === "completed") return [];
      return say(
        lastTurn !== null && !STOPPED.includes(lastTurn.status)
          ? "its worker waits for the user"
          : "its worker stopped before it was done",
      );
    }
    if (task.plan?.queued === true) return say(waitText(task.plan, titleOf));
    if (task.plan?.onHold !== undefined) {
      return say("the user put it on hold, so leave it alone until they bring it up");
    }
    return say(
      task.plan?.approval === "none"
        ? "it hasn't been proposed"
        : "it waits for the user's approval",
    );
  });
  return {
    /** Tasks that the user keeps from starting, with a Stop or a limit of none. */
    isHeld: queued.length > 0 && (queue?.stopped != null || queue?.limit === 0),
    isGoing: going.size > 0,
    /**
     * Something waits for the user, other than what they kept to themselves. Putting it on hold
     * doesn't end a supervised run, as the coordinator would be told of that.
     */
    keepsOpen: facts.some(({ task: { id }, outcome, userDecides }) => {
      const task = byId.get(id);
      return (
        outcome === null &&
        task?.plan !== undefined &&
        !task.plan.starting &&
        !hasLiveWorker(task) &&
        (task.plan.queued || !userDecides) &&
        (task.plan.onHold !== undefined || awaitsUser(task.plan))
      );
    }),
    stuck,
  };
};
