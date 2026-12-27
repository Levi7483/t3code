/** Rows of the run tables with only what must be given, for tests that write SQL themselves. */
interface RowOwner {
  readonly runId: string;
  readonly initiativeId: string;
  readonly at: string;
}

const owned = ({ runId, initiativeId, at }: RowOwner) => ({
  run_id: runId,
  coordinator_thread_id: initiativeId,
  created_at: at,
  updated_at: at,
});

export const runRow = (owner: RowOwner, state: string) => ({
  ...owned(owner),
  goal: "Ship it",
  state,
  started_at: owner.at,
  active_since: owner.at,
});

export const decisionRow = (owner: RowOwner, id: string) => ({
  ...owned(owner),
  decision_id: id,
  round: 1,
  kind: "decision",
  source: "agent",
  header: "",
  question: id,
});

export const pullRequestRow = (owner: RowOwner, number: number) => ({
  ...owned(owner),
  host: "github.com",
  repository: "acme/web",
  number,
  project_id: "web",
  url: `https://github.com/acme/web/pull/${number}`,
  state: "held",
});

export const taskPlanRow = (
  { initiativeId, at }: Omit<RowOwner, "runId">,
  taskId: string,
  values: Readonly<Record<string, string | number | null>>,
) => ({
  coordinator_thread_id: initiativeId,
  task_id: taskId,
  created_at: at,
  updated_at: at,
  ...values,
});
