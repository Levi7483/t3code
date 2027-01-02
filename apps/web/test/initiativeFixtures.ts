// An initiative with its tasks and workers, for tests that open the app on it. Importing the fake
// environment here does not mock the connection driver: each test file does that itself.
import {
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { Initiative, InitiativeListResult } from "@t3tools/contracts/initiative";
import type {
  InitiativeLastSeen,
  InitiativeLastSeenResult,
  InitiativeMarkSeenInput,
} from "@t3tools/contracts/initiativeLastSeen";
import {
  type InitiativeTask,
  type InitiativeTaskCreateInput,
  type InitiativeTaskDetailsInput,
  InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import type { InitiativeUsage } from "@t3tools/contracts/initiativeUsage";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { useRequestResponses } from "~/components/chat/requestResponses";
import {
  answerRpc,
  dispatchedCommands,
  type FakeThread,
  installFakeEnvironment,
  liveValue,
  PROJECT_ID,
  threadWithHistory,
} from "./fakeEnvironment";

const AT = "2026-03-17T19:12:28.000Z";

export const savedTask = (
  id: string,
  title: string,
  fields: Partial<InitiativeTask> = {},
): InitiativeTask => ({
  id: InitiativeTaskId.make(id),
  title,
  worker: null,
  issue: null,
  resolution: null,
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});
export const marked = (outcome: "done" | "canceled") => ({ resolution: { outcome, at: AT } });

/** What a task saves of its worker. */
export const workedBy = (
  threadId: ThreadId,
  fields: Partial<NonNullable<InitiativeTask["worker"]>> = {},
) => ({
  worker: {
    threadId,
    gone: null,
    resolved: false,
    unfinished: false,
    pullRequests: [],
    ...fields,
  },
});
export const pullRequest = (number: number, state: "open" | "merged") => ({
  projectId: PROJECT_ID,
  repository: "acme/website",
  number,
  url: `https://github.com/acme/website/pull/${number}`,
  state,
});

const WEBSITE_PROJECT = {
  id: PROJECT_ID,
  title: "render",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/website",
    provider: SourceControlProviderKind.make("github"),
    displayName: "acme/website",
    owner: "acme",
    name: "website",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/website.git",
    },
  },
} as const;

export const settled = {
  settledOverride: "settled",
  settledAt: DateTime.makeUnsafe(AT),
} as const;

/** The thread with a run under way, and nothing it waits on the user for. */
export const running = (thread: FakeThread): FakeThread => {
  const run = RunId.make(`${thread.id}-run`);
  return {
    ...thread,
    runtimeRequests: [],
    shell: {
      ...thread.shell,
      status: "running",
      latestRunId: run,
      activeRunId: run,
      pendingRuntimeRequest: null,
    },
  };
};

type Question = Extract<
  FakeThread["items"][number],
  { readonly type: "user_input_request" }
>["questions"][number];

/** The thread asking `question`, or for an approval of `npm publish` when there is none. */
export function asking(
  thread: FakeThread,
  question: string | ReadonlyArray<Question> | null,
  minute: number,
): FakeThread {
  const requestId = RuntimeRequestId.make(`request-${thread.id}`);
  const nodeId = NodeId.make(`node-${thread.id}`);
  const kind = question === null ? "command" : "user_input";
  const createdAt = DateTime.add(DateTime.makeUnsafe(AT), { minutes: minute });
  const item = {
    ...thread.items[0]!,
    id: TurnItemId.make(`ask-${thread.id}`),
    nodeId,
    providerThreadId: null,
    ordinal: 10,
    requestId,
  };
  return {
    ...thread,
    shell: {
      ...thread.shell,
      status: "waiting",
      pendingRuntimeRequest: { id: requestId, kind, createdAt },
    },
    items: [
      ...thread.items,
      question === null
        ? { ...item, type: "approval_request", requestKind: "command", prompt: "npm publish" }
        : {
            ...item,
            type: "user_input_request",
            questions:
              typeof question === "string"
                ? [{ id: "answer", header: "Question", question, options: [] }]
                : [...question],
          },
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make(`session-${thread.id}`),
        },
        createdAt,
        resolvedAt: null,
      },
    ],
  };
}

/** An initiative with its own ids, since the app keeps drafts and lists between tests. */
export function fakeInitiative(id: string) {
  const initiative: Initiative = {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    name: `Website ${id}`,
    goal: "Launch the new website",
    status: "active",
    createdAt: AT,
    updatedAt: AT,
  };
  return {
    initiative,
    coordinator: { ...threadWithHistory(id, 1), title: initiative.name } satisfies FakeThread,
    worker: (
      name: string,
      title: string,
      shell: Partial<OrchestrationV2ThreadShell> = {},
      options: Partial<FakeThread> = {},
    ): FakeThread => ({
      ...threadWithHistory(`${id}-${name}`, 1),
      title,
      workerOf: initiative.id,
      shell,
      ...options,
    }),
  };
}

export const refusedTask = (message: string) =>
  Effect.fail(new InitiativeTaskError({ reason: "failed", message }));

/** A server with this initiative. `calls` gets every change to a task, `reads` counts its lists. */
export function serveInitiative(
  initiative: Initiative,
  threads: ReadonlyArray<FakeThread>,
  options: {
    readonly tasks?: ReadonlyArray<InitiativeTask>;
    readonly supportsTasks?: boolean;
    /** Holds the list of initiatives back until it is done. */
    readonly listed?: Effect.Effect<void>;
    /** Holds back the read of the workers' threads, which has those the thread list leaves out. */
    readonly familyRead?: Effect.Effect<void>;
    /** Answers the nth change to a task. `save` does what the server does with it. */
    readonly replyToTask?: (
      save: Effect.Effect<InitiativeTask>,
      index: number,
    ) => Effect.Effect<InitiativeTask, Error>;
    /** Answers a read of the tasks, in place of `live`. */
    readonly readTasks?: (live: Stream.Stream<unknown>) => Stream.Stream<unknown, Error>;
    /** Answers a read of the initiatives, in place of `live`. */
    readonly readInitiatives?: (live: Stream.Stream<unknown>) => Stream.Stream<unknown, Error>;
    /** What the user last saw, null for never. Left out, the server is too old to keep it. */
    readonly lastSeen?: InitiativeLastSeen | null;
    /** Answers a read of what the user last saw, in place of `live`. */
    readonly readLastSeen?: (live: Stream.Stream<unknown>) => Stream.Stream<unknown, Error>;
    /** Answers the nth mark as seen. `save` does what the server does with it. */
    readonly replyToMark?: (
      save: Effect.Effect<InitiativeLastSeen>,
      index: number,
    ) => Effect.Effect<InitiativeLastSeen, Error>;
    /** What its workers' runs report. Left out, the server is too old to say. */
    readonly stages?: () => Stream.Stream<ReadonlyArray<InitiativeWorkerStage>, Error>;
    /** Answers the nth read of its tokens. Left out, the server is too old to add them up. */
    readonly usage?: (index: number) => Effect.Effect<InitiativeUsage, Error>;
    /** The project is a checkout of the repository that `pullRequest` is in, issues included. */
    readonly knowsRepository?: boolean;
  } = {},
) {
  useRequestResponses.setState({}, true);
  const stack = new DisposableStack();
  stack.use(
    installFakeEnvironment(threads, {
      initiatives: true,
      initiativeTasks: options.supportsTasks ?? true,
      initiativeLastSeen: options.lastSeen !== undefined,
      initiativeWorkerStages: options.stages !== undefined,
      initiativeUsage: options.usage !== undefined,
      acceptCommands: true,
      ...(options.knowsRepository
        ? { issues: true, withoutProjects: true, extraProjects: [WEBSITE_PROJECT] }
        : {}),
    }),
  );
  const initiatives = liveValue<InitiativeListResult>({ initiatives: [initiative] });
  const list = liveValue({ tasks: options.tasks ?? [] });
  const calls: Array<InitiativeTaskCreateInput | InitiativeTaskUpdateInput> = [];
  const descriptions = new Map<InitiativeTaskId, string>();
  let reads = 0;
  const { listed = Effect.void } = options;
  stack.use(
    answerRpc("initiatives.subscribe", () =>
      Stream.unwrap(
        Effect.sync(() => {
          const live = initiatives.subscribe();
          return options.readInitiatives?.(live) ?? live;
        }).pipe(Effect.tap(() => listed)),
      ),
    ),
  );
  const { familyRead } = options;
  if (familyRead !== undefined) {
    stack.use(
      answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, (_input, usual) =>
        Effect.andThen(familyRead, Effect.suspend(usual as () => Effect.Effect<unknown>)),
      ),
    );
  }
  stack.use(
    answerRpc(WS_METHODS.initiativeTasksSubscribe, () => {
      reads += 1;
      const live = list.subscribe();
      return options.readTasks?.(live) ?? live;
    }),
  );
  stack.use(
    answerRpc(
      WS_METHODS.initiativeTasksSubscribeDetails,
      ({ id }: Pick<InitiativeTaskDetailsInput, "id">) =>
        Stream.map(list.subscribe(), ({ tasks }) => ({
          id,
          description: descriptions.get(id) ?? "",
          updatedAt: tasks.find((task) => task.id === id)?.updatedAt ?? AT,
        })),
    ),
  );
  const save = (input: InitiativeTaskUpdateInput) => {
    const { id, title, description, resolution, after } = input;
    if (description !== undefined) descriptions.set(id, description);
    const updatedAt = new Date(Date.parse(AT) + calls.length * 1_000).toISOString();
    const { tasks } = list.update((before) => {
      const task: InitiativeTask = {
        ...before.tasks.find((entry) => entry.id === id)!,
        ...(title === undefined ? {} : { title }),
        ...(resolution === undefined
          ? {}
          : { resolution: resolution === null ? null : { outcome: resolution, at: AT } }),
        updatedAt,
      };
      if (after === undefined) {
        return { tasks: before.tasks.map((entry) => (entry.id === id ? task : entry)) };
      }
      const others = before.tasks.filter((entry) => entry.id !== id);
      const place = others.findIndex((entry) => entry.id === after) + 1;
      return { tasks: others.toSpliced(place, 0, task) };
    });
    return tasks.find((task) => task.id === id)!;
  };
  const reply =
    <Input extends (typeof calls)[number]>(change: (input: Input) => InitiativeTask) =>
    (input: Input) =>
      Effect.suspend(() => {
        const index = calls.push(input) - 1;
        const saved = Effect.sync(() => change(input));
        return options.replyToTask?.(saved, index) ?? saved;
      });
  stack.use(answerRpc(WS_METHODS.initiativeTasksUpdate, reply(save)));
  stack.use(
    answerRpc(
      WS_METHODS.initiativeTasksCreate,
      reply(({ id, title, description = "" }: InitiativeTaskCreateInput) => {
        const task = savedTask(id, title);
        descriptions.set(id, description);
        list.update(({ tasks }) => ({ tasks: [...tasks, task] }));
        return task;
      }),
    ),
  );
  const lastSeen = liveValue<InitiativeLastSeenResult>({ lastSeen: options.lastSeen ?? null });
  const setLastSeen = (next: InitiativeLastSeen | null) =>
    void lastSeen.update(() => ({ lastSeen: next }));
  let lastSeenReads = 0;
  stack.use(
    answerRpc(WS_METHODS.initiativeLastSeenSubscribe, () => {
      lastSeenReads += 1;
      const live = lastSeen.subscribe();
      return options.readLastSeen?.(live) ?? live;
    }),
  );
  stack.use(answerRpc(WS_METHODS.initiativeWorkerStagesSubscribe, () => options.stages!()));
  let usageReads = 0;
  stack.use(
    answerRpc(WS_METHODS.initiativeUsageRead, () =>
      Effect.suspend(() => options.usage!(usageReads++)),
    ),
  );
  const marks: Array<InitiativeMarkSeenInput> = [];
  stack.use(
    answerRpc(WS_METHODS.initiativeLastSeenMark, (input: InitiativeMarkSeenInput) =>
      Effect.suspend(() => {
        const index = marks.push(input) - 1;
        const save = Effect.map(DateTime.now, (now) => {
          const before = lastSeen.update((same) => same).lastSeen?.tasks ?? [];
          const seen: InitiativeLastSeen = {
            at: DateTime.formatIso(now),
            // A task whose state is unknown keeps its saved column.
            tasks: input.tasks.flatMap(({ id, column }) => {
              const kept = column ?? before.find((task) => task.id === id)?.column;
              return kept === undefined ? [] : [{ id, column: kept }];
            }),
          };
          setLastSeen(seen);
          return seen;
        });
        return options.replyToMark?.(save, index) ?? save;
      }),
    ),
  );
  return {
    calls,
    reads: () => reads,
    /** Every request to mark the initiative as seen. */
    marks,
    lastSeenReads: () => lastSeenReads,
    usageReads: () => usageReads,
    /** As when another device marks it. */
    setLastSeen,
    setTasks: (tasks: ReadonlyArray<InitiativeTask>) => void list.update(() => ({ tasks })),
    setInitiatives: (next: ReadonlyArray<Initiative>) =>
      void initiatives.update(() => ({ initiatives: [...next] })),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

/** The answers the app sent to workers and coordinators. */
export const sentAnswers = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "runtime-request.respond" ? [command] : [],
  );
