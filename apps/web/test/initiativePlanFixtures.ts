// An initiative whose tasks wait for approval, for tests that open the app on it. Importing the fake
// environment here does not mock the connection driver: each test file does that itself.
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeLastSeen } from "@t3tools/contracts/initiativeLastSeen";
import type {
  InitiativeLinearSuggestion,
  InitiativeLinearSuggestionList,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import type {
  InitiativePlanApproveInput,
  InitiativePlanContinueInput,
  InitiativePlanSendBackInput,
  InitiativePlanSetWorkerLimitInput,
  InitiativePlanTakeOffHoldInput,
  InitiativePlanWithdrawInput,
} from "@t3tools/contracts/initiativePlan";
import {
  type InitiativeQueue,
  type InitiativeTask,
  InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskPlan,
  type InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  answerRpc,
  type FakeThread,
  installFakeEnvironment,
  liveValue,
  PROJECT_ID,
  threadWithHistory,
} from "./fakeEnvironment";

const AT = "2026-03-17T19:12:28.000Z";

export const taskId = InitiativeTaskId.make;

/** A task as a server with plan approval sends it. Its fingerprint is `<id>-1`. */
export const plannedTask = (
  id: string,
  title: string,
  plan: Partial<InitiativeTaskPlan> = {},
  fields: Partial<InitiativeTask> = {},
): InitiativeTask => ({
  id: taskId(id),
  title,
  worker: null,
  issue: null,
  resolution: null,
  createdAt: AT,
  updatedAt: AT,
  ...fields,
  plan: {
    approval: "none",
    fingerprint: `${id}-1`,
    waitsFor: [],
    expectedFiles: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    queued: false,
    starting: false,
    ...plan,
  },
});
export const proposed = { approval: "proposed" } as const;
export const onHold = (note: string) => ({ onHold: { at: AT, note } });
export const queued = { approval: "approved", queued: true } as const;
/** Approved, and the server says that these tasks aren't done. */
export const queuedAfter = (...ids: ReadonlyArray<string>) => {
  const taskIds = ids.map((id) => taskId(id));
  return {
    ...queued,
    waitsFor: taskIds,
    openWaits: taskIds,
    waiting: { kind: "tasks", taskIds },
  } as const;
};

export const refusedChange = (message: string) =>
  Effect.fail(new InitiativeTaskError({ reason: "failed", message }));

export const CHANGED_MESSAGE =
  "This task changed since you last saw it. Check it and approve it again.";

export const HAS_WORKER_MESSAGE = "This task already has a worker.";
export const STARTING_MESSAGE = "A worker is already being started for this task.";

const REPOSITORY = {
  canonicalKey: "github.com/acme/website",
  provider: SourceControlProviderKind.make("github"),
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/website.git",
  },
} as const;

/** Lets a test keep changed lists from the app, while replies still arrive. */
export function holdLists() {
  const count = { read: 0, open: 0 };
  const gate: { closed?: Deferred.Deferred<void> } = {};
  return {
    /** How often the app asked for the list, and how many of those it still listens to. */
    count,
    readTasks: (live: Stream.Stream<unknown>) =>
      Stream.suspend(() => {
        count.read += 1;
        count.open += 1;
        return live;
      }).pipe(
        Stream.ensuring(Effect.sync(() => void (count.open -= 1))),
        Stream.mapEffect((value) =>
          Effect.suspend(() =>
            gate.closed === undefined ? Effect.void : Deferred.await(gate.closed),
          ).pipe(Effect.as(value)),
        ),
      ),
    hold: () => void (gate.closed = Deferred.makeUnsafe<void>()),
    release: () => {
      if (gate.closed !== undefined) Deferred.doneUnsafe(gate.closed, Effect.void);
      delete gate.closed;
    },
  };
}

/** Why the server would not approve the task, null when it would. */
function refusalOf(
  tasks: ReadonlyArray<InitiativeTask>,
  { id, fingerprint, after }: InitiativePlanApproveInput["tasks"][number],
) {
  const has = (other: string) => tasks.some((entry) => entry.id === other);
  const saved = tasks.find((entry) => entry.id === id);
  if (saved === undefined) return { reason: "not-found", message: "This task no longer exists." };
  if (saved.worker !== null && saved.worker.gone !== "deleted") {
    return { reason: "has-worker", message: HAS_WORKER_MESSAGE };
  }
  if (saved.plan?.starting) return { reason: "has-worker", message: STARTING_MESSAGE };
  if (saved.plan?.fingerprint === null) {
    return { reason: "finished", message: "This task is already finished." };
  }
  if (saved.plan?.fingerprint !== fingerprint) {
    return { reason: "changed", message: CHANGED_MESSAGE };
  }
  return after == null || has(after)
    ? null
    : { reason: "not-found", message: "The task to place this one after no longer exists." };
}

/** What one task's description says, and which version of the task it belongs to. */
interface Details {
  readonly description: string;
  readonly fingerprint: string | null;
}

export interface ServePlanOptions {
  readonly tasks: ReadonlyArray<InitiativeTask>;
  /** Null for one that has not loaded. */
  readonly descriptions?: Readonly<Record<string, string | null>>;
  readonly queue?: Partial<InitiativeQueue>;
  /** Whether the server announces plan approval. It sends the plan and the queue either way. */
  readonly announced?: boolean;
  /** False for a server that can't take a dependency off a task. */
  readonly removesDependencies?: boolean;
  /** False for a server that would take a hold for a request for changes. */
  readonly holdsTasks?: boolean;
  /** Whether the server suggests Linear updates. None wait until `setWaitingSuggestions`. */
  readonly suggestions?: boolean;
  /** Whether initiatives can run on their own. */
  readonly runs?: boolean;
  /** False for a server that has runs, but would answer their questions. */
  readonly supervisedRuns?: boolean;
  /** What the user last saw. Left out, the server is too old to keep it. */
  readonly lastSeen?: InitiativeLastSeen;
  /** The project is a checkout of a known repository, so each worker can have its own. */
  readonly knowsRepository?: boolean;
  /** Threads beside the coordinator's own. */
  readonly threads?: (initiative: ThreadId) => ReadonlyArray<FakeThread>;
  /** Answers the nth change. `save` does what the server does with it. */
  readonly reply?: (
    save: Effect.Effect<unknown, InitiativeTaskError>,
    index: number,
  ) => Effect.Effect<unknown, InitiativeTaskError>;
  /** Answers a read of the task list, in place of `live`. */
  readonly readTasks?: (
    live: Stream.Stream<unknown>,
  ) => Stream.Stream<unknown, InitiativeTaskError>;
  /** Answers a read of the initiatives, in place of `live`. */
  readonly readInitiatives?: ServePlanOptions["readTasks"];
}

const waitingSuggestion = (index: number): InitiativeLinearSuggestion => ({
  id: `suggestion-${index}`,
  kind: "issue",
  key: `ENG-${index}`,
  title: "Fix sign-in",
  url: `https://linear.app/acme/issue/ENG-${index}`,
  stateName: "In Progress",
  health: null,
  preview: "Sign-in works again.",
  status: "open",
  mayBePosted: false,
  edited: false,
  revision: 1,
  projectName: "Website relaunch",
  linked: true,
  problem: null,
  retryAt: null,
  postUrl: null,
  suggestedAt: AT,
  closedAt: null,
});

/** A server with one initiative of its own. `calls` gets every change it is asked for. */
export function servePlan(id: string, options: ServePlanOptions) {
  const initiative: Initiative = {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    name: `Initiative ${id}`,
    goal: "Make the CLI reliable enough to publish",
    status: "active",
    createdAt: AT,
    updatedAt: AT,
  };
  const stack = new DisposableStack();
  stack.use(
    installFakeEnvironment(
      [
        { ...threadWithHistory(id, 1), title: initiative.name },
        ...(options.threads?.(initiative.id) ?? []),
      ],
      {
        initiatives: true,
        initiativeTasks: true,
        initiativePlanApproval: options.announced ?? true,
        initiativeDependencyRemoval: options.removesDependencies ?? true,
        initiativeTaskHolds: options.holdsTasks ?? true,
        initiativeLinear: options.suggestions ?? false,
        initiativeLinearSuggestions: options.suggestions ?? false,
        initiativeRuns: options.runs ?? false,
        initiativeSupervisedRuns: options.supervisedRuns ?? options.runs ?? false,
        initiativeLastSeen: options.lastSeen !== undefined,
        acceptCommands: true,
        ...(options.knowsRepository
          ? {
              withoutProjects: true,
              // Its own title, so its own folder: the app remembers the repository of a folder.
              extraProjects: [{ id: PROJECT_ID, title: "website", repositoryIdentity: REPOSITORY }],
            }
          : {}),
      },
    ),
  );
  const initiatives = liveValue({ initiatives: [initiative] });
  const list = liveValue<{
    readonly tasks: ReadonlyArray<InitiativeTask>;
    readonly queue: InitiativeQueue;
  }>({ tasks: options.tasks, queue: { limit: 3, stopped: null, ...options.queue } });
  const details = liveValue<Readonly<Record<string, Details | undefined>>>(
    Object.fromEntries(
      options.tasks.map((task) => {
        const description = options.descriptions?.[task.id];
        return [
          task.id,
          description === null
            ? undefined
            : { description: description ?? "", fingerprint: task.plan?.fingerprint ?? null },
        ];
      }),
    ),
  );
  const setTasks = (change: (tasks: ReadonlyArray<InitiativeTask>) => typeof options.tasks) =>
    void list.update((current) => ({ ...current, tasks: change(current.tasks) }));
  const setDetails = (task: string, next: Details) =>
    void details.update((current) => ({ ...current, [task]: next }));
  /** Changes the task in the list only, where a new title or plan shows first. */
  const change = (
    task: string,
    plan: Partial<InitiativeTaskPlan>,
    fields: Partial<InitiativeTask> = {},
  ) =>
    setTasks((tasks) =>
      tasks.map((entry) =>
        entry.id === task ? { ...entry, ...fields, plan: { ...entry.plan!, ...plan } } : entry,
      ),
    );
  /** A decision uses up the fingerprint it was made with. */
  const decided = (task: string, plan: Partial<InitiativeTaskPlan>) => {
    const fingerprint = `${task}-after-${calls.length}`;
    change(task, { ...plan, fingerprint });
    const { description = "" } = details.update((same) => same)[task] ?? {};
    setDetails(task, { description, fingerprint });
  };

  const isStarting = (sent: object) =>
    "id" in sent &&
    list.update((same) => same).tasks.find(({ id: task }) => task === sent.id)?.plan?.starting ===
      true;
  /** The first of the tasks sent that doesn't wait for approval, which the server refuses. */
  const decidedAlready = (sent: object) => {
    const ids = "ids" in sent ? (sent.ids as ReadonlyArray<InitiativeTaskId>) : [];
    const { tasks } = list.update((same) => same);
    return ids
      .map((id) => tasks.find((task) => task.id === id)!)
      .find(({ plan }) => plan?.approval !== "proposed" && plan?.approval !== "changed");
  };

  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  const answer = <Input extends { readonly initiativeId: ThreadId }>(
    method: string,
    save: (input: Input) => unknown,
  ) =>
    stack.use(
      answerRpc(method, (input: Input) =>
        Effect.suspend(() => {
          const { initiativeId: _, ...sent } = input;
          const index = calls.push({ method, input: sent }) - 1;
          const saved = Effect.suspend(() => {
            if (method === WS_METHODS.initiativePlanWithdraw && isStarting(sent)) {
              return refusedChange(STARTING_MESSAGE);
            }
            const decided =
              method === WS_METHODS.initiativePlanSendBack ? decidedAlready(sent) : undefined;
            return decided === undefined
              ? Effect.sync(() => save(input))
              : Effect.fail(
                  new InitiativeTaskError({
                    reason: "wrong-status",
                    message: `"${decided.title}" isn't waiting for your approval.`,
                  }),
                );
          });
          return options.reply?.(saved, index) ?? saved;
        }),
      ),
    );
  const savedNow = () => new Date(Date.parse(AT) + calls.length * 1_000).toISOString();
  /** Puts the task behind another one, or on top. */
  const place = (task: string, after: string | null | undefined) => {
    const moved = {
      ...list.update((same) => same).tasks.find((entry) => entry.id === task)!,
      updatedAt: savedNow(),
    };
    setTasks((tasks) => {
      const others = tasks.filter((entry) => entry.id !== task);
      return others.toSpliced(others.findIndex((entry) => entry.id === after) + 1, 0, moved);
    });
    return moved;
  };
  answer(WS_METHODS.initiativePlanApprove, ({ tasks }: InitiativePlanApproveInput) => ({
    results: tasks.map((sent) => {
      const { id: task, after, withoutWaitingFor } = sent;
      const saved = list.update((same) => same).tasks;
      const refused = refusalOf(saved, sent);
      if (refused !== null) return { id: task, refused };
      setTasks((entries) =>
        entries.map((entry) => {
          if (entry.id !== task) return entry;
          const { problem: _, onHold: _hold, ...plan } = entry.plan!;
          if (withoutWaitingFor === undefined) return { ...entry, plan: { ...plan, ...queued } };
          const { waiting: _wait, openWaits = [], ...rest } = plan;
          const isKept = (other: InitiativeTaskId) => other !== withoutWaitingFor;
          const left = openWaits.filter(isKept);
          return {
            ...entry,
            plan: {
              ...rest,
              ...queued,
              fingerprint: `${task}-without-${withoutWaitingFor}`,
              waitsFor: plan.waitsFor.filter(isKept),
              openWaits: left,
              ...(left.length === 0 ? {} : { waiting: { kind: "tasks", taskIds: left } }),
            },
          };
        }),
      );
      if (after !== undefined) place(task, after);
      return { id: task, refused: null };
    }),
  }));
  answer(WS_METHODS.initiativePlanWithdraw, ({ id: task }: InitiativePlanWithdrawInput) => {
    decided(task, { approval: "none", queued: false });
    return {};
  });
  answer(WS_METHODS.initiativePlanSendBack, ({ ids, note, hold }: InitiativePlanSendBackInput) => {
    const given = { at: AT, note: note ?? "" };
    for (const task of ids) {
      decided(task, { approval: "none", ...(hold ? { onHold: given } : { sentBack: given }) });
    }
    return {};
  });
  answer(WS_METHODS.initiativePlanTakeOffHold, ({ id: task }: InitiativePlanTakeOffHoldInput) => {
    decided(task, proposed);
    setTasks((tasks) =>
      tasks.map((entry) => {
        const { onHold: _, ...plan } = entry.plan!;
        return entry.id === task ? { ...entry, plan } : entry;
      }),
    );
    return {};
  });
  answer(
    WS_METHODS.initiativePlanSetWorkerLimit,
    ({ limit }: InitiativePlanSetWorkerLimitInput) => {
      list.update((current) => ({ ...current, queue: { ...current.queue, limit } }));
      return {};
    },
  );
  answer(WS_METHODS.initiativePlanContinue, (_input: InitiativePlanContinueInput) => {
    list.update((current) => ({ ...current, queue: { ...current.queue, stopped: null } }));
    return {};
  });
  // Only the order and whether it is finished, as nothing else is changed in these tests.
  answer(
    WS_METHODS.initiativeTasksUpdate,
    ({ id: task, after, resolution: outcome }: InitiativeTaskUpdateInput) => {
      if (outcome === undefined) return place(task, after);
      decided(task, { approval: "none", queued: false });
      const resolution = outcome && { outcome, at: AT };
      change(task, outcome === null ? {} : { fingerprint: null }, {
        resolution,
        updatedAt: savedNow(),
      });
      return list.update((same) => same).tasks.find((entry) => entry.id === task);
    },
  );
  stack.use(
    answerRpc(
      "initiatives.subscribe",
      () => options.readInitiatives?.(initiatives.subscribe()) ?? initiatives.subscribe(),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.initiativeLastSeenSubscribe, () =>
      Stream.make({ lastSeen: options.lastSeen ?? null }),
    ),
  );
  stack.use(
    answerRpc(
      WS_METHODS.initiativeTasksSubscribe,
      () => options.readTasks?.(list.subscribe()) ?? list.subscribe(),
    ),
  );
  const suggestions = liveValue<InitiativeLinearSuggestionList>({ waiting: [], closed: [] });
  stack.use(
    answerRpc(WS_METHODS.initiativeLinearSuggestionsSubscribe, () => suggestions.subscribe()),
  );
  const openDetails: Array<string> = [];
  stack.use(
    answerRpc(WS_METHODS.initiativeTasksSubscribeDetails, (input: { readonly id: string }) =>
      Stream.suspend(() => {
        openDetails.push(input.id);
        return details.subscribe();
      }).pipe(
        Stream.ensuring(
          Effect.sync(() => void openDetails.splice(openDetails.indexOf(input.id), 1)),
        ),
        Stream.map((all) => all[input.id]),
        Stream.filter((entry) => entry !== undefined),
        Stream.map((entry) => ({ id: input.id, ...entry })),
      ),
    ),
  );
  return {
    initiative,
    calls,
    /** The tasks whose descriptions are being read now. */
    openDetails,
    change,
    setTasks,
    setDetails,
    setQueue: (queue: Partial<InitiativeQueue>) =>
      void list.update((current) => ({ ...current, queue: { ...current.queue, ...queue } })),
    setWaitingSuggestions: (count: number) =>
      void suggestions.update(() => ({
        waiting: Array.from({ length: count }, (_, index) => waitingSuggestion(index)),
        closed: [],
      })),
    setStatus: (status: Initiative["status"]) =>
      void initiatives.update(() => ({ initiatives: [{ ...initiative, status }] })),
    [Symbol.dispose]: () => stack.dispose(),
  };
}
