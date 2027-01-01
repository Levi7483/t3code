import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeTask,
  type InitiativeTaskId,
  type InitiativeTaskListResult,
  InitiativeTaskError,
  type InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as InitiativeStackBase from "./InitiativeStackBase.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as RunMessages from "./runMessages.ts";
import type { StackHead } from "./stackBase.ts";
import { startBlocker, type TaskBase, type TaskBases, UNLIMITED_SPACE } from "./taskPlans.ts";

/** How long a missing base counts, and how long the coordinator isn't told of it. */
const LOOK_AGAIN_MS = 60_000;
/** How long one counts that was found. The start checks that its branch still has that commit. */
const FOUND_MS = 5 * 60_000;

interface Look extends Effect.Success<
  ReturnType<InitiativeStackBase.InitiativeStackBase["Service"]["resolve"]>
> {
  readonly at: number;
  /** Since when the task has waited for the same reason. */
  readonly since: number;
}

const Numbered = Schema.fromJsonString(Schema.Struct({ number: Schema.Int }));
const decodeNumbered = Schema.decodeUnknownEffect(Numbered);

const isSameHead = (left: StackHead | null, right: StackHead | null) =>
  left?.commit === right?.commit &&
  left?.branch === right?.branch &&
  left?.pullRequest.number === right?.pullRequest.number;

const reasonOf = ({ base, situation }: Look) =>
  base.kind === "wait" && base.wait.kind === "base"
    ? `${base.wait.reason}:${base.wait.taskIds.join()}:${situation}`
    : null;

const inWords = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** What the coordinator is told about a task that no branch has the work for. */
const messageOf = (
  { reason, taskIds }: Extract<InitiativeTaskWait, { readonly kind: "base" }>,
  task: Pick<InitiativeTask, "id" | "title">,
  /** The number of the pull request that the task itself updates. */
  updates: number | null,
  tasks: ReadonlyArray<InitiativeTask>,
) => {
  const quoted = (title: string) => `"${title.replace(/\s+/gu, " ").trim()}"`;
  const awaited = tasks.filter(({ id }) => taskIds.includes(id));
  const own = quoted(task.title);
  const names = inWords(
    taskIds.flatMap((id) => awaited.find((entry) => entry.id === id)?.title ?? []).map(quoted),
  );
  if (taskIds[0] === task.id) {
    if (reason === "unread") {
      return `${own} can't start yet: T3 can't read pull request #${updates}, which it is to update. T3 keeps trying. If the user has to sign in to the Git host or fix the project's origin remote, tell them.`;
    }
    return reason === "closed"
      ? `${own} can't start: pull request #${updates}, which it was to update, is no longer open. Propose the rework again.`
      : `${own} can't start yet: it was to update pull request #${updates}, whose branch isn't in this repository. Propose the rework again.`;
  }
  const needs = `${own} can't start yet: it needs ${names}`;
  switch (reason) {
    case "several": {
      const numbers = awaited.flatMap(({ worker }) =>
        (worker?.pullRequests ?? []).flatMap(({ number, state, stacked }) =>
          stacked === true || state === "closed" ? [] : [`#${number}`],
        ),
      );
      return `${needs}, whose pull requests (${numbers.join(", ")}) don't build on each other. Have its worker bring one branch into the other and push.`;
    }
    case "no-pull-request":
      return `${needs}, whose worker has finished without a pull request. Have it push its work and open one. If the task needs no pull request, set it to done with initiative_task_update.`;
    case "not-pushed":
      return `${needs}, whose worker has changes that aren't on its pull request's branch. Have it commit and push them.`;
    case "closed":
      return `${needs}, whose pull request was closed without merging. Have its worker open a new one, or propose ${own} again without waiting for ${names}.`;
    case "no-branch":
      return `${needs}, whose pull request's branch isn't in this repository. Have its worker push the branch to origin and open a pull request from there.`;
    case "unread":
      return `${needs}, but T3 can't read the pull requests, branches or worktrees of that work. T3 keeps trying. If the user has to sign in to the Git host or fix the project's origin remote, tell them.`;
    case "not-in-line":
      return `${needs}, and no branch contains all of their work. Put them in one line: have one worker bring the other's branch, or the default branch if that work is merged, into its own and push.`;
  }
};

/** Remembers for the queue where each task can start, and looks for it in the background. */
export const makeQueueBases = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const stackBase = yield* InitiativeStackBase.InitiativeStackBase;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const messages = yield* RunMessages.RunMessages;
  const looks = new Map<ThreadId, Map<InitiativeTaskId, Look>>();
  const looking = new Set<string>();
  /** The initiatives that their coordinator held at the last look. */
  const held = new Set<ThreadId>();

  const lookOf = (initiativeId: ThreadId, id: InitiativeTaskId) => looks.get(initiativeId)?.get(id);

  const basesOf = (
    initiativeId: ThreadId,
    decided: Effect.Success<ReturnType<typeof stackBase.bases>>,
  ): TaskBases =>
    new Map(
      [...decided].map(([id, { signature, waitsFor }]): [InitiativeTaskId, TaskBase] => {
        const look = lookOf(initiativeId, id);
        if (look?.signature !== signature) return [id, { kind: "looking", waitsFor }];
        return [id, look.base.kind === "wait" ? look.base.wait : "ready"];
      }),
    );

  /** The tasks with what is known of their bases now. It reads only the database and memory. */
  const list = (initiativeId: ThreadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const decided = yield* stackBase.bases(initiativeId);
          // Without a run, a base that was found for one doesn't count anymore.
          const known = looks.get(initiativeId);
          for (const id of known?.keys() ?? []) if (!decided.has(id)) known?.delete(id);
          const bases = basesOf(initiativeId, decided);
          return yield* tasks.list(initiativeId, { plans: true, bases });
        }),
      )
      .pipe(
        NodeSqliteClient.readOnly,
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(
              new InitiativeTaskError({
                reason: "failed",
                message: "Could not read what the tasks wait for.",
                cause,
              }),
            ),
        }),
      );

  const readUpdated = Effect.fnUntraced(function* (initiativeId: ThreadId, id: InitiativeTaskId) {
    const [row] = yield* sql<{ readonly saved: string | null }>`
      SELECT rework_pr_json AS "saved" FROM initiative_task_plans
      WHERE coordinator_thread_id = ${initiativeId} AND task_id = ${id}
    `;
    return row === undefined || row.saved === null
      ? null
      : (yield* decodeNumbered(row.saved)).number;
  });

  const tell = Effect.fnUntraced(function* (
    initiativeId: ThreadId,
    task: InitiativeTask,
    { base, runId, situation }: Look,
    { tasks: all }: InitiativeTaskListResult,
  ) {
    if (runId === null || base.kind !== "wait" || base.wait.kind !== "base") return;
    const { wait } = base;
    const text = messageOf(wait, task, yield* readUpdated(initiativeId, task.id), all);
    yield* messages.tell({
      runId,
      key: `base:${task.id}:${wait.reason}:${wait.taskIds.join()}:${situation}`,
      threadId: initiativeId,
      text,
      summary: `"${task.title.replace(/\s+/gu, " ").trim()}" can't start yet`,
    });
  });

  /**
   * Starts looking for the bases of the tasks that nothing else keeps from starting. Returns when
   * to look again, and the tasks as `list` does, without reading the bases twice.
   */
  const look = Effect.fn("queueBases.look")(function* (
    initiativeId: ThreadId,
    {
      nowMs,
      readPullRequest,
      scope,
      onFound,
    }: {
      /** When the caller began, as its own reads can take a while. */
      readonly nowMs: number;
      readonly readPullRequest: InitiativeStackBase.ReadPullRequest;
      readonly scope: Scope.Scope;
      readonly onFound: Effect.Effect<void>;
    },
  ) {
    const decided = yield* stackBase.bases(initiativeId);
    const known = looks.get(initiativeId) ?? new Map<InitiativeTaskId, Look>();
    looks.set(initiativeId, known);
    for (const id of known.keys()) if (!decided.has(id)) known.delete(id);
    if (decided.size === 0) {
      looks.delete(initiativeId);
      return { next: Infinity, list: yield* tasks.list(initiativeId, { plans: true }) };
    }
    const bases: TaskBases = new Map([...decided.keys()].map((id) => [id, "ready"]));
    const shown = yield* tasks.list(initiativeId, { plans: true, bases });
    const free = {
      hasRun: true,
      folderInUse: false,
      room: 1,
      limitOf: () => null,
      setupSpace: UNLIMITED_SPACE,
    };
    // What was found before or during a hold can be old at its end, and nothing may wait for that.
    const isHeld = shown.queue?.coordinator?.hold != null;
    const hasHoldEnded = !isHeld && held.delete(initiativeId);
    if (isHeld) held.add(initiativeId);
    let next = Infinity;
    for (const task of shown.tasks) {
      const { id, plan } = task;
      if (!decided.has(id) || startBlocker(plan!, free) !== null) continue;
      const last = known.get(id);
      const lookAt =
        last?.signature === decided.get(id)!.signature &&
        !(hasHoldEnded && last.base.kind === "wait")
          ? last.at + (last.base.kind === "wait" ? LOOK_AGAIN_MS : FOUND_MS)
          : 0;
      if (lookAt > nowMs) {
        next = Math.min(next, lookAt);
        continue;
      }
      const key = `${initiativeId}\n${id}`;
      if (looking.has(key)) continue;
      looking.add(key);
      const find = Effect.gen(function* () {
        const found = yield* stackBase.resolve({ initiativeId, taskId: id, readPullRequest });
        const at = yield* Clock.currentTimeMillis;
        const before = known.get(id);
        const fresh = { ...found, at, since: at };
        const isSame = before !== undefined && reasonOf(before) === reasonOf(fresh);
        const current: Look = isSame ? { ...fresh, since: before.since } : fresh;
        known.set(id, current);
        // A pull request that an agent opened itself is linked only some moments after its turn.
        if (at - current.since >= LOOK_AGAIN_MS) yield* tell(initiativeId, task, current, shown);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not look for what a task builds on", { initiativeId, cause }),
        ),
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => looking.delete(key)),
            onFound,
          ),
        ),
      );
      yield* Effect.forkIn(find, scope);
    }
    const list = yield* tasks.list(initiativeId, {
      plans: true,
      bases: basesOf(initiativeId, decided),
    });
    return { next, list };
  });

  /** The head that a task starts from, null for the default branch, and what that adds to its brief. */
  const startOf = Effect.fnUntraced(
    function* (initiativeId: ThreadId, id: InitiativeTaskId) {
      const found = lookOf(initiativeId, id);
      if (found?.base.kind !== "head") return { base: null, addition: null };
      const { head } = found.base;
      const updates = yield* readUpdated(initiativeId, id);
      if (updates === null) {
        return {
          base: head,
          addition: `Your branch starts from \`${head.branch}\`, the branch of pull request #${head.pullRequest.number}, which isn't merged yet. Open your own pull request against \`${head.branch}\`.`,
        };
      }
      const update = `Update pull request #${updates}. Commit here and push with \`git push origin HEAD:${head.branch}\`. Don't open another one and don't force-push.`;
      return {
        base: head,
        addition:
          found.below === null
            ? update
            : `${update} First bring the current head of #${found.below} into your branch.`,
      };
    },
    Effect.mapError(
      (cause) =>
        new InitiativeTaskError({
          reason: "failed",
          message: "Could not read what the task updates.",
          cause,
        }),
    ),
  );

  return {
    list,
    look,
    startOf,
    /** Whether the task still starts there. Ask it only when `list` says that the task may start. */
    startsAt: (initiativeId: ThreadId, id: InitiativeTaskId, base: StackHead | null) => {
      const found = lookOf(initiativeId, id);
      return isSameHead(found?.base.kind === "head" ? found.base.head : null, base);
    },
    /** Forgets a base that turned out to be another one by now. */
    drop: (initiativeId: ThreadId, id: InitiativeTaskId) => {
      looks.get(initiativeId)?.delete(id);
    },
  };
});
