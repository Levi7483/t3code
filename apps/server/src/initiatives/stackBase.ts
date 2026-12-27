import type {
  InitiativeTaskId,
  InitiativeTaskOutcome,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";

export interface StackHead {
  readonly pullRequest: {
    readonly host: string;
    readonly repository: string;
    readonly number: number;
  };
  readonly branch: string;
  readonly commit: string;
}

export interface AwaitedPullRequest {
  /** Null when it couldn't be read. */
  readonly state: "open" | "merged" | "closed" | null;
  /** Null for one from a fork or another repository, or whose branch is gone. */
  readonly head: StackHead | null;
  /** The pull request whose branch it was merged into, so its work isn't on the default branch yet. */
  readonly into?: AwaitedPullRequest | undefined;
}

export interface AwaitedTask {
  readonly id: InitiativeTaskId;
  readonly outcome: InitiativeTaskOutcome | null;
  readonly isRework: boolean;
  /** `unread` when it couldn't be read. */
  readonly worker: "none" | "active" | "cut-short" | "stopped" | "unread";
  /** Its own ones only. For a rework that names one, only that. */
  readonly pullRequests: ReadonlyArray<AwaitedPullRequest>;
  /** What may be only on this computer. Null when it couldn't be read. */
  readonly local: { readonly commits: ReadonlyArray<string>; readonly isDirty: boolean } | null;
}

type BaseWait = Extract<InitiativeTaskWait, { readonly kind: "tasks" | "base" }>;
export type BaseReason = Extract<InitiativeTaskWait, { readonly kind: "base" }>["reason"];

/** Where a task's work starts, or why it can't yet. */
export type StackBase =
  | { readonly kind: "default" }
  | { readonly kind: "head"; readonly head: StackHead }
  | { readonly kind: "wait"; readonly wait: BaseWait };

/** Whether `head` has all of the work of `commit`. Null when it couldn't be read. */
export type Contains = (head: string, commit: string, isMerged: boolean) => boolean | null;

interface Part {
  readonly commit: string;
  readonly isMerged: boolean;
}

/** One awaited task: on the default branch, on a head that isn't there yet, or neither. */
type Standing =
  | { readonly kind: "merged"; readonly commits: ReadonlyArray<string> }
  | { readonly kind: "built"; readonly head: StackHead }
  | { readonly kind: "tasks" }
  | { readonly kind: "base"; readonly reason: BaseReason };

const containsAll = (
  contains: Contains,
  { commit: head }: StackHead,
  parts: ReadonlyArray<Part>,
): boolean | null => {
  const answers = parts.map(({ commit, isMerged }) =>
    commit === head ? true : contains(head, commit, isMerged),
  );
  if (answers.includes(false)) return false;
  return answers.includes(null) ? null : true;
};

/** The head that has all of these parts, null if there is none, or `unread`. */
const topOf = (
  contains: Contains,
  heads: ReadonlyArray<StackHead>,
  parts: ReadonlyArray<Part>,
): StackHead | "unread" | null => {
  const answers = heads.map((head) => ({ head, hasAll: containsAll(contains, head, parts) }));
  const top = answers.find(({ hasAll }) => hasAll === true);
  if (top !== undefined) return top.head;
  return answers.some(({ hasAll }) => hasAll === null) ? "unread" : null;
};

const partOf = (isMerged: boolean) => (commit: string) => ({ commit, isMerged });

/** The pull request that has the work now: itself, unless it was merged into the branch of another. */
const holderOf = (pullRequest: AwaitedPullRequest): AwaitedPullRequest =>
  pullRequest.state === "merged" && pullRequest.into !== undefined
    ? holderOf(pullRequest.into)
    : pullRequest;

const wentIntoClosed = (pullRequest: AwaitedPullRequest) =>
  pullRequest.state === "merged" && holderOf(pullRequest).state === "closed";

const standingOf = (task: AwaitedTask, contains: Contains): Standing => {
  const { outcome, worker, local } = task;
  const pullRequests = task.pullRequests.map(holderOf);
  const isDone = outcome === "done";
  const open = pullRequests.filter(({ state }) => state === "open");
  const merged = pullRequests.filter(({ state }) => state === "merged");
  const mergedCommits = merged.flatMap(({ head }) => head?.commit ?? []);
  const isUnread = pullRequests.some(({ state }) => state === null);
  const allMerged = pullRequests.length > 0 && merged.length === pullRequests.length;

  if (outcome === "canceled") return { kind: "tasks" };
  if (open.length === 0 && merged.length === 0 && task.pullRequests.some(wentIntoClosed)) {
    // It counts as done by a merge that brought its work nowhere.
    return worker === "active" ? { kind: "tasks" } : { kind: "base", reason: "closed" };
  }
  if (
    (isDone && open.length === 0 && !isUnread) ||
    (task.isRework && worker === "stopped" && allMerged)
  ) {
    return { kind: "merged", commits: mergedCommits };
  }
  if (worker === "active") return { kind: "tasks" };
  if (worker === "unread") return { kind: "base", reason: "unread" };
  if (!isDone && worker !== "stopped") return { kind: "tasks" };
  if (isUnread) return { kind: "base", reason: "unread" };
  if (!isDone && allMerged) return { kind: "tasks" };
  if (pullRequests.length === 0) return { kind: "base", reason: "no-pull-request" };
  if (open.length === 0) return { kind: "base", reason: "closed" };
  const heads = open.flatMap(({ head }) => head ?? []);
  if (heads.length < open.length) return { kind: "base", reason: "no-branch" };

  const top = topOf(contains, heads, [
    ...heads.map(({ commit }) => commit).map(partOf(false)),
    ...mergedCommits.map(partOf(true)),
  ]);
  if (top === "unread") return { kind: "base", reason: "unread" };
  if (top === null) return { kind: "base", reason: "several" };
  if (local === null) return { kind: "base", reason: "unread" };
  if (local.isDirty) return { kind: "base", reason: "not-pushed" };
  // A squash gave the commits of a merged one new names, so they are looked for in its own head too.
  const pushed = [
    top,
    ...task.pullRequests.flatMap(
      (own) => (own.into && !wentIntoClosed(own) ? own.head : null) ?? [],
    ),
  ];
  const answers = local.commits.map((commit) =>
    topOf(contains, pushed, [{ commit, isMerged: false }]),
  );
  if (answers.includes(null)) return { kind: "base", reason: "not-pushed" };
  if (answers.includes("unread")) return { kind: "base", reason: "unread" };
  return { kind: "built", head: top };
};

/** Where a task starts whose awaited tasks may have work that isn't merged yet. */
export const baseOf = ({
  taskId,
  awaited,
  named,
  contains,
}: {
  readonly taskId: InitiativeTaskId;
  readonly awaited: ReadonlyArray<AwaitedTask>;
  /** The pull request that a rework updates. Absent when it names none. */
  readonly named?: AwaitedPullRequest | undefined;
  readonly contains: Contains;
}): StackBase => {
  const waitForTasks = (taskIds: ReadonlyArray<InitiativeTaskId>): StackBase => ({
    kind: "wait",
    wait: { kind: "tasks", taskIds },
  });
  const waitForBase = (
    reason: BaseReason,
    taskIds: ReadonlyArray<InitiativeTaskId>,
  ): StackBase => ({ kind: "wait", wait: { kind: "base", reason, taskIds } });

  const standings = awaited.map((task) => ({ id: task.id, standing: standingOf(task, contains) }));
  const unfinished = standings.filter(({ standing }) => standing.kind === "tasks");
  if (unfinished.length > 0) return waitForTasks(unfinished.map(({ id }) => id));
  for (const { id, standing } of standings) {
    if (standing.kind === "base") return waitForBase(standing.reason, [id]);
  }

  if (named !== undefined) {
    if (named.state === null) return waitForBase("unread", [taskId]);
    if (named.state !== "open") return waitForBase("closed", [taskId]);
    return named.head === null
      ? waitForBase("no-branch", [taskId])
      : { kind: "head", head: named.head };
  }

  const built = standings.flatMap(({ id, standing }) =>
    standing.kind === "built" ? [{ id, head: standing.head }] : [],
  );
  if (built.length === 0) return { kind: "default" };
  const merged = standings.flatMap(({ id, standing }) =>
    standing.kind === "merged" ? [{ id, parts: standing.commits.map(partOf(true)) }] : [],
  );
  const heads = built.map(({ head }) => head);
  const top = topOf(contains, heads, [
    ...heads.map(({ commit }) => commit).map(partOf(false)),
    ...merged.flatMap(({ parts }) => parts),
  ]);
  if (top === "unread") {
    return waitForBase(
      "unread",
      built.map(({ id }) => id),
    );
  }
  if (top !== null) return { kind: "head", head: top };
  const missing = merged.filter(({ parts }) =>
    heads.every((head) => containsAll(contains, head, parts) === false),
  );
  return waitForBase(
    "not-in-line",
    [...built, ...missing].map(({ id }) => id),
  );
};
