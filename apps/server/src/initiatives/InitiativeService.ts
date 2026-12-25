import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type Initiative,
  type InitiativeChangeStatusInput,
  type InitiativeCreateInput,
  type InitiativeDetails,
  InitiativeError,
  type InitiativeIdInput,
  type InitiativeListResult,
  type InitiativeSaveMemoryInput,
  type InitiativeSetInstructionsInput,
  INITIATIVE_GOAL_MAX_CHARS,
  INITIATIVE_NAME_MAX_CHARS,
} from "@t3tools/contracts/initiative";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { hasActiveDelegatedWork, threadIdsBelow } from "../orchestration-v2/DelegatedWork.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InitiativeStore from "./InitiativeStore.ts";

/** The thread events that change what the list shows. */
const THREAD_CHANGES = [
  "thread.created",
  "thread.metadata-updated",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
] as const;

const COORDINATOR_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

export class InitiativeService extends Context.Service<
  InitiativeService,
  {
    readonly subscribeList: () => Stream.Stream<InitiativeListResult, InitiativeError>;
    readonly subscribeDetails: (id: ThreadId) => Stream.Stream<InitiativeDetails, InitiativeError>;
    readonly create: (input: InitiativeCreateInput) => Effect.Effect<Initiative, InitiativeError>;
    readonly setInstructions: (
      input: InitiativeSetInstructionsInput,
    ) => Effect.Effect<InitiativeDetails, InitiativeError>;
    readonly saveMemory: (
      input: InitiativeSaveMemoryInput,
    ) => Effect.Effect<InitiativeDetails, InitiativeError>;
    readonly changeStatus: (
      input: InitiativeChangeStatusInput,
    ) => Effect.Effect<Initiative, InitiativeError>;
    /** Deletes the coordinator's thread; its workers and saved data follow from that. */
    readonly delete: (id: ThreadId) => Effect.Effect<InitiativeIdInput, InitiativeError>;
  }
>()("t3/initiatives/InitiativeService") {}

const failed = (message: string) => (cause: unknown) =>
  new InitiativeError({ reason: "failed", message, cause });

const make = Effect.gen(function* () {
  const store = yield* InitiativeStore.InitiativeStore;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  // A resume must not overtake a pause that is still stopping the workers.
  const lifecycle = yield* KeyedLock.make<ThreadId>();

  const find = Effect.fn("InitiativeService.find")(function* (id: ThreadId) {
    const { initiatives } = yield* store.list();
    return initiatives.find((initiative) => initiative.id === id);
  });

  const get = Effect.fn("InitiativeService.get")(function* (id: ThreadId) {
    return (
      (yield* find(id)) ??
      (yield* new InitiativeError({ reason: "not-found", message: "Initiative not found." }))
    );
  });

  const allocateCommandId = (action: string, id: ThreadId) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => CommandId.make(`initiative:${action}:${id}:${uuid}`)),
      Effect.mapError(failed("Could not change the initiative.")),
    );

  /** Emits `read` now and after each change `subscribe` signals, leaving out repeats. */
  const follow = <A>(
    subscribe: (afterSequence: number) => Stream.Stream<unknown, EventSink.EventSinkV2Error>,
    read: Effect.Effect<A, InitiativeError>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Both start before the first read, so a change between the two is not lost.
        const stored = yield* store.subscribeChanges;
        const afterSequence = yield* eventSink
          .latestSequence()
          .pipe(Effect.mapError(failed("Could not follow the initiative.")));
        const threadChanges = subscribe(afterSequence).pipe(
          Stream.mapError(failed("Could not follow the initiative.")),
        );
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.merge(stored, threadChanges).pipe(Stream.mapEffect(() => read)),
        ).pipe(Stream.changes);
      }),
    );

  const create: InitiativeService["Service"]["create"] = Effect.fn("InitiativeService.create")(
    function* (input) {
      const name = input.name.trim();
      const goal = input.goal.trim();
      if (name === "") {
        return yield* new InitiativeError({
          reason: "invalid",
          message: "Enter a name for the initiative.",
        });
      }
      if (name.length > INITIATIVE_NAME_MAX_CHARS) {
        return yield* new InitiativeError({
          reason: "too-long",
          message: "The name can be at most 200 characters.",
        });
      }
      if (goal.length > INITIATIVE_GOAL_MAX_CHARS) {
        return yield* new InitiativeError({
          reason: "too-long",
          message: "The goal can be at most 4,000 characters.",
        });
      }
      const provider = (yield* providers.getProviders).find(
        ({ instanceId }) => instanceId === input.modelSelection.instanceId,
      );
      if (provider === undefined || !COORDINATOR_DRIVERS.has(provider.driver)) {
        return yield* new InitiativeError({
          reason: "invalid",
          message: "Choose a Claude or Codex model for the coordinator.",
        });
      }
      const createFailed = failed("Could not create the initiative.");
      const { settings } = yield* serverSettings.getSettings.pipe(
        Effect.map((current) => resolveProjectSettings(current, input.projectId)),
        Effect.mapError(createFailed),
      );
      return yield* lifecycle.withLock(
        input.id,
        Effect.gen(function* () {
          const existing = yield* find(input.id);
          if (existing !== undefined) return existing;
          if (
            (yield* threads.getThreadShell(input.id).pipe(Effect.mapError(createFailed))) !== null
          ) {
            return yield* new InitiativeError({
              reason: "failed",
              message: "Could not create the initiative.",
            });
          }
          // Saved before the chat exists, so its first turn already has the initiative's text.
          yield* store.insert({ id: input.id, goal });
          yield* launcher
            .launch({
              commandId: input.commandId,
              threadId: input.id,
              projectId: input.projectId,
              title: name,
              titleRenamed: true,
              modelSelection: input.modelSelection,
              runtimeMode: settings.defaultRuntimeMode,
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.mapError((cause) =>
                cause._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? new InitiativeError({ reason: "invalid", message: cause.message, cause })
                  : createFailed(cause),
              ),
              Effect.onError(() => Effect.ignore(store.deleteForThread(input.id))),
            );
          return yield* get(input.id);
        }).pipe(Effect.uninterruptible),
      );
    },
  );

  const setInstructions: InitiativeService["Service"]["setInstructions"] = Effect.fn(
    "InitiativeService.setInstructions",
  )(function* ({ id, instructions }) {
    yield* store.setInstructions(id, instructions);
    return yield* store.details(id);
  });

  const saveMemory: InitiativeService["Service"]["saveMemory"] = Effect.fn(
    "InitiativeService.saveMemory",
  )(function* (input) {
    yield* store.saveMemory(input);
    return yield* store.details(input.id);
  });

  /**
   * Waits until every message and delegation the workers were taking when the halt was saved is
   * recorded. Each holds its thread's lock from before it checks the halt until it is, so a lock
   * that came free after the halt leaves nothing unseen, and nothing more is let in.
   */
  const awaitAcceptedWork = Effect.fn("InitiativeService.awaitAcceptedWork")(function* (
    id: ThreadId,
  ) {
    const settled = new Set<ThreadId>();
    while (true) {
      const added = threadIdsBelow([id], yield* projections.listLiveNestedThreads(id)).filter(
        (threadId) => !settled.has(threadId),
      );
      if (added.length === 0) return;
      for (const threadId of added) {
        yield* threadCommands.withLock(threadId, Effect.void);
        settled.add(threadId);
      }
    }
  });

  /** Runs after the halt is saved. Leaves nothing behind that could stop work started later. */
  const stopWork = Effect.fn("InitiativeService.stopWork")(function* (
    action: "pause" | "archive",
    id: ThreadId,
  ) {
    const stopFailed = failed("Could not stop the initiative's work. Try again.");
    yield* threads
      .dispatch({
        type: "thread.stop",
        commandId: yield* allocateCommandId(action, id),
        threadId: id,
        // The queued pass would run once the coordinator has ended, maybe after a resume.
        stopDelegatedTasks: false,
      })
      .pipe(Effect.mapError(stopFailed));
    yield* awaitAcceptedWork(id).pipe(Effect.mapError(stopFailed));
    yield* threads
      .stopDelegatedTasks({
        threadId: id,
        commandId: yield* allocateCommandId(`${action}-workers`, id),
      })
      .pipe(Effect.mapError(stopFailed));
  });

  const awaitWorkersStopped = Effect.fn("InitiativeService.awaitWorkersStopped")(function* (
    id: ThreadId,
  ) {
    const waitFailed = failed("Could not archive the initiative.");
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.mapError(waitFailed));
    const stopped = yield* Stream.concat(
      Stream.make(undefined),
      // Only the state after the newest event matters, and other chats may be busy.
      eventSink.stream({ afterSequence }).pipe(Stream.buffer({ capacity: 1, strategy: "sliding" })),
    ).pipe(
      Stream.mapEffect(() => hasActiveDelegatedWork(projections, id)),
      Stream.filter((active) => !active),
      Stream.runHead,
      Effect.timeoutOption("30 seconds"),
      Effect.mapError(waitFailed),
    );
    if (Option.isNone(stopped)) {
      return yield* new InitiativeError({
        reason: "failed",
        message: "Some work is still running. Stop it, then archive again.",
      });
    }
  });

  const archive = Effect.fn("InitiativeService.archive")(function* (id: ThreadId) {
    yield* Effect.acquireUseRelease(
      store.setArchiving(id, true),
      Effect.fnUntraced(function* () {
        yield* stopWork("archive", id);
        yield* awaitWorkersStopped(id);
        yield* threads
          .dispatch({
            type: "thread.archive",
            commandId: yield* allocateCommandId("archive-chat", id),
            threadId: id,
          })
          .pipe(Effect.mapError(failed("Could not archive the initiative.")));
      }),
      () => Effect.ignore(store.setArchiving(id, false), { log: true }),
    );
  });

  const changeStatus: InitiativeService["Service"]["changeStatus"] = Effect.fn(
    "InitiativeService.changeStatus",
  )(function* ({ id, action }) {
    const changing = lifecycle.withLock(
      id,
      Effect.gen(function* () {
        const { status } = yield* get(id);
        if (status === "archived" && (action === "pause" || action === "resume")) {
          return yield* new InitiativeError({
            reason: "wrong-status",
            message: InitiativeStore.INITIATIVE_HALT_MESSAGES.archived,
          });
        }
        switch (action) {
          case "pause":
            yield* store.setPaused(id, true);
            yield* stopWork("pause", id);
            break;
          case "resume":
            yield* store.setPaused(id, false);
            break;
          case "archive":
            if (status !== "archived") yield* archive(id);
            break;
          case "unarchive":
            if (status === "archived") {
              yield* threads
                .dispatch({
                  type: "thread.unarchive",
                  commandId: yield* allocateCommandId(action, id),
                  threadId: id,
                })
                .pipe(Effect.mapError(failed("Could not unarchive the initiative.")));
            }
            break;
        }
        return yield* get(id);
      }),
    );
    // A client that disconnects interrupts its request, which must not cut a halt short.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(Effect.forkIn(changing, serviceScope), (change) =>
        restore(Fiber.join(change)).pipe(
          Effect.onInterrupt(() =>
            // Nobody else is left to see how it ends.
            Fiber.await(change).pipe(
              Effect.flatMap((exit) =>
                Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
                  ? Effect.void
                  : Effect.logWarning("Initiative status change failed after its client left", {
                      initiativeId: id,
                      action,
                      cause: exit.cause,
                    }),
              ),
              Effect.forkIn(serviceScope),
            ),
          ),
        ),
      ),
    );
  });

  const remove: InitiativeService["Service"]["delete"] = Effect.fn("InitiativeService.delete")(
    function* (id) {
      return yield* lifecycle.withLock(
        id,
        Effect.gen(function* () {
          yield* get(id);
          yield* threads
            .dispatch({
              type: "thread.delete",
              commandId: yield* allocateCommandId("delete", id),
              threadId: id,
            })
            .pipe(Effect.mapError(failed("Could not delete the initiative.")));
          return { id };
        }),
      );
    },
  );

  return InitiativeService.of({
    subscribeList: () =>
      follow(
        (afterSequence) =>
          Stream.mergeAll(
            THREAD_CHANGES.map((eventType) => eventSink.stream({ afterSequence, eventType })),
            { concurrency: "unbounded" },
          ),
        store.list(),
      ),
    subscribeDetails: (id) =>
      follow(
        (afterSequence) =>
          eventSink.stream({ threadId: id, afterSequence, eventType: "thread.deleted" }),
        store.details(id),
      ),
    create,
    setInstructions,
    saveMemory,
    changeStatus,
    delete: remove,
  });
});

export const layer = Layer.effect(InitiativeService, make);
