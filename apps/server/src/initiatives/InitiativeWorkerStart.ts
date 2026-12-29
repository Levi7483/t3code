import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GitCommandError } from "@t3tools/contracts/git";
import { PROVIDER_DISPLAY_NAMES, type ProviderOptionSelection } from "@t3tools/contracts/model";
import type {
  DelegatedTaskRole,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveInteractionMode, resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import { firstLineTitle } from "../mcp/firstLineTitle.ts";
import { makeTargetResolver } from "../mcp/OrchestratorMcpService.ts";
import { FOLLOW_UP_OWNER_RUNS } from "../orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { countOccupiedWorkers } from "../orchestration-v2/DelegatedWork.ts";
import {
  initiativeWorkerCommandId,
  InitiativeWorkerStartDispatch,
  isServerStartedWorker,
  pinnedBase,
  serverStartedWorkerOwner,
} from "../orchestration-v2/InitiativeWorkerStartDispatch.ts";
import {
  OrchestratorCoordinatorChangedError,
  OrchestratorInitiativeHaltedError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorV2,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { unfinishedWorkerSetup } from "../orchestration-v2/RestartContinuation.ts";
import { SaveWithCommand } from "../orchestration-v2/SaveWithCommand.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as InitiativeStore from "./InitiativeStore.ts";

export class InitiativeWorkerStartError extends Schema.TaggedError<InitiativeWorkerStartError>()(
  "InitiativeWorkerStartError",
  {
    reason: Schema.Literals([
      "not-found",
      "never-ran",
      "paused",
      "archived",
      "fetch-failed",
      /** The branch of `base` is gone, or has another commit now. */
      "base-changed",
      "provider-unavailable",
      "model-unavailable",
      "invalid-options",
      "workspace",
      /** `onSave` said no. */
      "not-wanted",
      "failed",
    ]),
    /** Can be shown to the user. */
    message: Schema.String,
    /** Whether this command ID will always be refused. If not, sending it again is safe. */
    commandIdSpent: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class InitiativeWorkerCountError extends Schema.TaggedError<InitiativeWorkerCountError>()(
  "InitiativeWorkerCountError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

interface InitiativeWorkerStartInput {
  readonly coordinatorThreadId: ThreadId;
  /** Unique per attempt. The same ID always gives the same worker. */
  readonly commandId: CommandId;
  readonly title: string;
  readonly brief: string;
  readonly role?: DelegatedTaskRole;
  /** What is left out comes from the coordinator. */
  readonly target?: {
    readonly providerInstanceId?: ProviderInstanceId;
    readonly model?: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  };
  /** The branch on origin to start from, and the commit it must still have. */
  readonly base?: { readonly branch: string; readonly commit: string } | undefined;
  /**
   * Runs in the transaction that saves the worker, whose thread is
   * `initiativeWorkerThreadId(commandId)`: what it saves is saved with the worker or not at all,
   * and `false` or a failure keeps the worker from starting. It may only read and write SQL. When
   * the coordinator's settings change meanwhile it is undone and runs again.
   */
  readonly onSave?: (start: {
    readonly commitsLeftOut: number;
    readonly sharesFolder: boolean;
  }) => Effect.Effect<boolean, unknown>;
}

export class InitiativeWorkerStart extends Context.Service<
  InitiativeWorkerStart,
  {
    /**
     * Starts one worker whether or not the coordinator is in a turn, and returns once it is saved.
     * It fetches first, which can take minutes. `commitsLeftOut` counts the local commits the
     * worker doesn't have, and is null when an earlier call already started it.
     */
    readonly start: (
      input: InitiativeWorkerStartInput,
    ) => Effect.Effect<
      { readonly workerThreadId: ThreadId; readonly commitsLeftOut: number | null },
      InitiativeWorkerStartError
    >;
    /** What a start needs to know before it is worth trying. */
    readonly inspect: (coordinatorThreadId: ThreadId) => Effect.Effect<
      {
        /** The coordinator has run, so its workers have a turn to belong to. */
        readonly hasRun: boolean;
        /** Workers have no worktree of their own. Not for a folder that `start` would refuse. */
        readonly sharesFolder: boolean;
      },
      InitiativeWorkerStartError
    >;
    /**
     * The coordinator's direct workers that take a slot. On failure, start nothing. One that
     * waits for its usage limit to reset frees its slot while its provider is switched off,
     * though its half-finished changes stay; `countSwitchedOff` counts it anyway. `except` isn't
     * counted.
     */
    readonly countRunning: (
      coordinatorThreadId: ThreadId,
      options?: { readonly countSwitchedOff?: boolean; readonly except?: ThreadId | null },
    ) => Effect.Effect<number, InitiativeWorkerCountError>;
  }
>()("t3/initiatives/InitiativeWorkerStart") {}

const refuse =
  (reason: InitiativeWorkerStartError["reason"], message: string, commandIdSpent = false) =>
  (cause?: unknown) =>
    new InitiativeWorkerStartError({ reason, message, commandIdSpent, cause });

const notFound = refuse("not-found", "This coordinator no longer exists.");
const readFailed = refuse(
  "failed",
  "T3 Code could not read this initiative, so no worker was started. Try again.",
);
const notConfirmed = refuse(
  "failed",
  "The worker wasn't confirmed as started. Trying again is safe.",
);
const noStartingPoint = refuse(
  "workspace",
  "Git could not read a commit in the project folder, so there is nothing for a worker to start from. Check the folder and make a first commit if it has none.",
);
const gitUnanswered = refuse(
  "failed",
  "Git didn't answer in the project folder, so no worker was started. Try again.",
);
const notWanted = refuse("not-wanted", "This start is no longer wanted, so no worker was started.");
const gitFailed = refuse(
  "failed",
  "Git could not compare the project's branch with origin, so no worker was started. Try again.",
);

const fetchFailed = refuse(
  "fetch-failed",
  "Git could not fetch origin, so no worker was started. Check your connection and that you are signed in to the Git host, then try again.",
);
const baseChanged = refuse(
  "base-changed",
  "The branch this work builds on changed while the worker was starting, so no worker was started yet.",
);

const notCoordinator = refuse(
  "not-found",
  "This thread isn't an initiative's coordinator, so it can't be given workers.",
);
const coordinatorChanged = refuse(
  "failed",
  "The coordinator's settings changed while the worker was starting, so no worker was started. Try again.",
);
const optionsRefused = refuse(
  "invalid-options",
  "The chosen options don't fit this model or would give the worker more access than its coordinator, so no worker was started. Choose other options.",
);

export const providerName = (provider: ServerProvider) =>
  provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;

const providerOffMessage = (name: string) =>
  `${name} is turned off, so no worker was started. Turn it on in Settings, or choose another provider.`;

const providerRefusedMessage = (provider: ServerProvider | undefined) => {
  if (provider === undefined) {
    return "The provider for this worker is no longer set up, so no worker was started. Add it in Settings, or choose another provider.";
  }
  const name = providerName(provider);
  // A provider this build can't run holds placeholders for the rest.
  if (isProviderAvailable(provider)) {
    if (!provider.enabled) return providerOffMessage(name);
    if (!provider.installed) {
      return `${name} isn't installed, so no worker was started. Install it, or choose another provider.`;
    }
    if (provider.auth.status === "unauthenticated") {
      return `${name} is signed out, so no worker was started. Sign in to it in Settings, then try again.`;
    }
  }
  return `${name} can't start a worker right now. Check it in Settings, then try again.`;
};

const isCoordinatorChanged = Schema.is(OrchestratorCoordinatorChangedError);
const isAboveCeiling = Schema.is(OrchestratorRuntimeModeAboveCeilingError);
const isHalted = Schema.is(OrchestratorInitiativeHaltedError);
const isProviderDisabled = Schema.is(
  ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
);

const storageRetry = { times: 4, schedule: Schedule.exponential("500 millis") };

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const initiatives = yield* InitiativeStore.InitiativeStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const { parentWorkspaceCwd, resolveTargetRechecking } = yield* makeTargetResolver;
  /** Workers whose setup this process schedules itself, which the pass after a restart skips. */
  const startedHere = new Set<ThreadId>();

  /** The worker an earlier call with this ID started, or null when none did and one still can. */
  const findStarted = Effect.fn("InitiativeWorkerStart.findStarted")(function* (
    commandId: CommandId,
    coordinatorThreadId: ThreadId,
  ) {
    const receipt = Option.getOrNull(
      yield* receipts.getByCommandId(commandId).pipe(Effect.mapError(notConfirmed)),
    );
    if (receipt === null) return null;
    if (receipt.status === "accepted" && receipt.threadId === coordinatorThreadId) {
      return derive.delegatedTaskThread({ commandId });
    }
    return yield* refuse(
      "failed",
      receipt.status === "accepted"
        ? "This start was already used for another coordinator. Start the worker again."
        : "This start was refused earlier. Start the worker again.",
      true,
    )(receipt.error ?? undefined);
  });

  const loadCoordinator = Effect.fn("InitiativeWorkerStart.loadCoordinator")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(readFailed));
    if (shell === null || shell.deletedAt !== null) return yield* notFound();
    const membership = yield* initiatives.membershipOf(threadId).pipe(Effect.mapError(readFailed));
    if (membership?.role !== "coordinator") return yield* notCoordinator();
    const halt = membership.halt ?? (shell.archivedAt === null ? null : "archived");
    if (halt !== null) {
      return yield* refuse(halt, InitiativeStore.INITIATIVE_HALT_MESSAGES[halt])();
    }
    const { thread, runs } = yield* threads
      .getThreadRecords(threadId, ["runs"], FOLLOW_UP_OWNER_RUNS)
      .pipe(Effect.mapError(readFailed));
    const owner = serverStartedWorkerOwner(runs);
    if (owner === null) {
      return yield* refuse(
        "never-ran",
        "Queued work starts after the coordinator has run at least once.",
      )();
    }
    return { thread, owner };
  });

  const projectRepositories = Effect.fn("InitiativeWorkerStart.projectRepositories")(function* (
    projectId: ProjectId,
  ) {
    const repositories = yield* threadLaunch
      .childWorktreeRepositories({ projectId, parentWorktreePath: null })
      .pipe(Effect.mapError((error) => refuse("workspace", error.detail)(error)));
    return repositories === undefined ? {} : { repositories, discoveredOptional: true as const };
  });

  /** Why Git gave no commit: something the user has to fix, or a failure that may pass by itself. */
  const noCommit = Effect.fnUntraced(function* (cwd: string, error: GitCommandError) {
    if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) {
      return yield* noStartingPoint(error);
    }
    const check = (...args: ReadonlyArray<string>) =>
      git
        .execute({
          operation: "InitiativeWorkerStart.noCommit",
          cwd,
          args: ["rev-parse", ...args],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map(({ exitCode }) => exitCode),
          Effect.mapError(gitUnanswered),
        );
    // With --quiet, 1 means only that HEAD has no commit. Other failures give another code.
    const isMissing =
      (yield* check("--git-dir")) !== 0 ||
      (yield* check("--verify", "--quiet", "HEAD^{commit}")) === 1;
    return yield* isMissing ? noStartingPoint(error) : gitUnanswered(error);
  });

  /** The newer of the project's own branch and the same branch on origin. */
  const newestBase = Effect.fn("InitiativeWorkerStart.newestBase")(function* (cwd: string) {
    // The commit comes from the branch that was read, since another one can be checked out meanwhile.
    const branch = yield* git
      .readCurrentBranch(cwd)
      .pipe(Effect.catch((error) => noCommit(cwd, error)));
    const head = yield* git
      .resolveCommit({ cwd, revision: branch === null ? "HEAD" : `refs/heads/${branch}` })
      .pipe(Effect.catch((error) => noCommit(cwd, error)));
    if (branch === null) return { baseRef: head.commitSha, commitsLeftOut: 0 };
    const local = {
      baseRef: pinnedBase(`refs/heads/${branch}`, head.commitSha),
      commitsLeftOut: 0,
    };
    const remoteName = "origin";
    if (!(yield* git.remoteExists({ cwd, remoteName }).pipe(Effect.mapError(gitFailed)))) {
      return local;
    }
    // Named here because the branch may follow another one, such as `origin/main`.
    const remote = { remoteName, branchName: branch };
    const fetched = yield* git
      .fetchWorktreeBaseCommit({ cwd, refName: branch, remote })
      .pipe(Effect.mapError(fetchFailed));
    if (fetched === null) return local;
    const { stdout } = yield* git
      .execute({
        operation: "InitiativeWorkerStart.newestBase",
        cwd,
        args: ["rev-list", "--left-right", "--count", `${head.commitSha}...${fetched.commitSha}`],
      })
      .pipe(Effect.mapError(gitFailed));
    const [localOnly, originOnly] = stdout.trim().split(/\s+/).map(Number);
    if (localOnly === undefined || originOnly === undefined || Number.isNaN(originOnly)) {
      return yield* gitFailed(stdout);
    }
    return originOnly === 0
      ? local
      : {
          baseRef: pinnedBase(`refs/remotes/${fetched.remoteRefName}`, fetched.commitSha),
          commitsLeftOut: localOnly,
        };
  });

  /** The branch of another worker's pull request, whose commit was chosen before the fetch. */
  const stackedBase = Effect.fn("InitiativeWorkerStart.stackedBase")(function* (
    cwd: string,
    { branch, commit }: NonNullable<InitiativeWorkerStartInput["base"]>,
  ) {
    const remote = { remoteName: "origin", branchName: branch };
    const fetched = yield* git
      .fetchWorktreeBaseCommit({ cwd, refName: branch, remote })
      .pipe(Effect.mapError(fetchFailed));
    if (fetched?.commitSha !== commit) return yield* baseChanged();
    return {
      baseRef: pinnedBase(`refs/remotes/${fetched.remoteRefName}`, commit),
      commitsLeftOut: 0,
    };
  });

  /** The project's folder, and whether its workers get a worktree or share it. */
  const readFolder = Effect.fn("InitiativeWorkerStart.readFolder")(function* (
    projectId: ProjectId,
  ) {
    const project = Option.getOrNull(
      yield* projects.getById(projectId).pipe(Effect.mapError(readFailed)),
    );
    if (
      project === null ||
      !(yield* fileSystem.exists(project.workspaceRoot).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return yield* refuse(
        "workspace",
        "The project folder could not be opened, so no worker was started. Check that it still exists.",
      )();
    }
    const strategy = yield* threadLaunch
      .resolveClientWorkspaceStrategy({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
      })
      .pipe(Effect.mapError((error) => refuse("workspace", error.message)(error)));
    // Only a folder with no repository to check out is shared.
    return { cwd: project.workspaceRoot, isShared: strategy.type === "root" };
  });

  const planWorkspace = Effect.fn("InitiativeWorkerStart.planWorkspace")(function* (
    thread: OrchestrationV2ThreadProjection["thread"],
    base: InitiativeWorkerStartInput["base"],
  ): Effect.fn.Return<
    {
      readonly workspaceStrategy?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      readonly commitsLeftOut: number;
    },
    InitiativeWorkerStartError
  > {
    const { projectId } = thread;
    const { cwd, isShared } = yield* readFolder(projectId);
    if (isShared) return { commitsLeftOut: 0 };
    if (yield* threadLaunch.isNonGitProject(projectId)) {
      // Each repository in the folder starts from this branch, or from its default one.
      return {
        workspaceStrategy: {
          type: "worktree",
          baseRef: thread.branch ?? "HEAD",
          ...(yield* projectRepositories(projectId)),
        },
        commitsLeftOut: 0,
      };
    }
    const repositories = yield* projectRepositories(projectId);
    const { baseRef, commitsLeftOut } = yield* base === undefined
      ? newestBase(cwd)
      : stackedBase(cwd, base);
    return {
      workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: false, ...repositories },
      commitsLeftOut,
    };
  });

  /** Goes on with a setup that is saved but that nothing carries out. */
  const prepare = Effect.fn("InitiativeWorkerStart.prepare")(function* (
    threadId: ThreadId,
    commandId: CommandId,
  ) {
    const { runs } = yield* threads
      .getThreadRecords(threadId, ["runs"], { runStatuses: ["preparing"] })
      .pipe(Effect.retry(storageRetry));
    const run = yield* unfinishedWorkerSetup(threads.getThreadRecords, threadId, runs).pipe(
      Effect.retry(storageRetry),
    );
    if (run !== undefined) yield* threadLaunch.prepareRun({ commandId, threadId, runId: run.id });
  });

  const findProvider = (instanceId: ProviderInstanceId) =>
    providerRegistry.getProviders.pipe(
      Effect.map((providers) => providers.find((provider) => provider.instanceId === instanceId)),
    );

  const providerDisabled = Effect.fnUntraced(function* (
    error: ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
  ) {
    const provider = yield* findProvider(error.instanceId);
    return yield* refuse(
      "provider-unavailable",
      provider === undefined
        ? providerRefusedMessage(provider)
        : providerOffMessage(providerName(provider)),
    )(error);
  });

  /** The resolver words its refusals for an agent; these are for the user. */
  const targetRefused = Effect.fnUntraced(function* (
    error: OrchestratorMcpFailure,
    instanceId: ProviderInstanceId,
    model: string,
  ) {
    switch (error.code) {
      case "provider_unavailable":
        return yield* refuse(
          "provider-unavailable",
          providerRefusedMessage(yield* findProvider(instanceId)),
        )(error);
      case "model_unavailable": {
        const provider = yield* findProvider(instanceId);
        if (provider === undefined) {
          return yield* refuse("provider-unavailable", providerRefusedMessage(provider))(error);
        }
        return yield* refuse(
          "model-unavailable",
          `The model ${model} isn't available from ${providerName(provider)}, so no worker was started. Choose another model.`,
        )(error);
      }
      case "invalid_request":
      case "runtime_mode_escalation_denied":
        return yield* optionsRefused(error);
      default:
        return yield* refuse("failed", error.message)(error);
    }
  });

  /** What the worker would be now. The dispatch refuses it if the coordinator changes before it. */
  const resolveWorker = Effect.fn("InitiativeWorkerStart.resolveWorker")(function* (
    { coordinatorThreadId, target: requested }: InitiativeWorkerStartInput,
    commandId: CommandId,
  ) {
    const { thread, owner } = yield* loadCoordinator(coordinatorThreadId);
    const parent = { thread };
    const inherited = thread.modelSelection;
    const instanceId = requested?.providerInstanceId ?? inherited.instanceId;
    const model = requested?.model ?? inherited.model;
    yield* threads
      .assertProviderInstanceEnabled({ projectId: thread.projectId, commandId, instanceId })
      .pipe(Effect.catch(providerDisabled));
    const { modelSelection, runtimeMode, interactionMode } = yield* Effect.gen(function* () {
      const target = yield* resolveTargetRechecking({
        parent,
        // Never that provider's default model: T3 Code doesn't choose one by itself.
        target: instanceId === inherited.instanceId ? requested : { ...requested, model },
        providers: yield* providerRegistry.getProviders,
        cwd: yield* parentWorkspaceCwd(parent),
        checkInheritedModel: true,
      });
      return {
        modelSelection: target.modelSelection,
        runtimeMode: yield* resolveRuntimeMode(thread.runtimeMode, undefined, target),
        interactionMode: yield* resolveInteractionMode(thread.interactionMode, undefined),
      };
    }).pipe(Effect.catch((error) => targetRefused(error, instanceId, model)));
    return { thread, owner, modelSelection, runtimeMode, interactionMode };
  });

  const start: InitiativeWorkerStart["Service"]["start"] = Effect.fn("InitiativeWorkerStart.start")(
    function* (input) {
      const { coordinatorThreadId } = input;
      const commandId = initiativeWorkerCommandId(input.commandId);
      const started = yield* findStarted(commandId, coordinatorThreadId);
      if (started !== null) return { workerThreadId: started, commitsLeftOut: null };

      const { thread: coordinator } = yield* resolveWorker(input, commandId);
      const { workspaceStrategy, commitsLeftOut } = yield* planWorkspace(coordinator, input.base);
      // The fetch can take minutes, in which a provider can be switched off or signed out.
      const resolved = yield* resolveWorker(input, commandId);

      const workerThreadId = derive.delegatedTaskThread({ commandId });
      const title = firstLineTitle(input.title);
      const { onSave } = input;
      // The worker is saved before its setup is scheduled, so a caller that goes away must not
      // stop it in between.
      const save = Effect.fnUntraced(function* ({
        thread,
        owner,
        modelSelection,
        runtimeMode,
        interactionMode,
      }: Effect.Success<ReturnType<typeof resolveWorker>>) {
        startedHere.add(workerThreadId);
        let isWanted = true;
        const saveWithWorker =
          onSave === undefined
            ? undefined
            : {
                commandId,
                // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The caller's save may fail with anything.
                save: onSave({
                  commitsLeftOut,
                  sharesFolder: workspaceStrategy === undefined,
                }).pipe(
                  Effect.tap((wanted) =>
                    Effect.sync(() => {
                      isWanted = wanted;
                    }),
                  ),
                  Effect.flatMap((wanted) => (wanted ? Effect.void : notWanted())),
                ),
              };
        const { replayed } = yield* threads
          .dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId,
            parentThreadId: coordinatorThreadId,
            parentRunId: owner.run.id,
            parentNodeId: owner.rootNodeId,
            task: input.brief,
            ...(title === undefined ? {} : { title }),
            ...(input.role === undefined ? {} : { role: input.role }),
            modelSelection,
            runtimeMode,
            interactionMode,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
            completionWake: "always",
          })
          .pipe(
            Effect.provideService(InitiativeWorkerStartDispatch, thread),
            Effect.provideService(SaveWithCommand, saveWithWorker),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const error = Cause.squash(cause);
                if (!isWanted) return yield* notWanted(error);
                if (isCoordinatorChanged(error)) return yield* error;
                if (isHalted(error)) return yield* refuse(error.halt, error.message)(error);
                if (isAboveCeiling(error)) {
                  return yield* refuse(
                    "invalid-options",
                    `${error.message} No worker was started. Lower the coordinator's access, then try again.`,
                  )(error);
                }
                if (isProviderDisabled(error)) return yield* providerDisabled(error);
                const receipt = Option.getOrNull(
                  yield* receipts
                    .getByCommandId(commandId)
                    .pipe(Effect.mapError(() => notConfirmed(error))),
                );
                if (receipt === null) return yield* notConfirmed(error);
                if (receipt.status === "rejected") {
                  const detail = userFacingDispatchErrorMessage(error);
                  return yield* refuse(
                    "failed",
                    `The worker could not be started.${detail === undefined ? "" : ` ${detail}`}`,
                    true,
                  )(error);
                }
                // Saved, but the reply was lost, or another coordinator used the ID first.
                yield* findStarted(commandId, coordinatorThreadId);
                return { replayed: false };
              }),
            ),
          );
        if (replayed === true) {
          // A call at the same time saved it, perhaps for another coordinator.
          yield* findStarted(commandId, coordinatorThreadId);
          return { workerThreadId, commitsLeftOut: null };
        }
        yield* prepare(workerThreadId, commandId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not schedule a worker's setup; a restart carries it on", {
              threadId: workerThreadId,
              cause,
            }),
          ),
        );
        return { workerThreadId, commitsLeftOut };
      }, Effect.uninterruptible);

      return yield* save(resolved).pipe(
        Effect.catchIf(isCoordinatorChanged, () =>
          resolveWorker(input, commandId).pipe(
            Effect.flatMap(save),
            Effect.retry({ while: isCoordinatorChanged, times: 2 }),
          ),
        ),
        Effect.catchIf(isCoordinatorChanged, (error) =>
          loadCoordinator(coordinatorThreadId).pipe(Effect.andThen(coordinatorChanged(error))),
        ),
      );
    },
  );

  const inspect: InitiativeWorkerStart["Service"]["inspect"] = Effect.fn(
    "InitiativeWorkerStart.inspect",
  )(function* (coordinatorThreadId) {
    const { thread, runs } = yield* threads
      .getThreadRecords(coordinatorThreadId, ["runs"], FOLLOW_UP_OWNER_RUNS)
      .pipe(Effect.mapError(readFailed));
    const sharesFolder = yield* readFolder(thread.projectId).pipe(
      Effect.map((folder) => folder.isShared),
      Effect.catchIf(
        (error) => error.reason === "workspace",
        () => Effect.succeed(false),
      ),
    );
    return { hasRun: serverStartedWorkerOwner(runs) !== null, sharesFolder };
  });

  const countRunning: InitiativeWorkerStart["Service"]["countRunning"] = Effect.fn(
    "InitiativeWorkerStart.countRunning",
  )(
    function* (coordinatorThreadId, options) {
      const before = yield* serverSettings.getSettings;
      // Switched on before the limit, or off after the resume was armed: it resumes in both cases.
      const limitSettings = Effect.map(serverSettings.getSettings, (after) => ({
        snoozeLimitedThreads: after.snoozeLimitedThreads,
        autoResumeLimitedThreads: before.autoResumeLimitedThreads || after.autoResumeLimitedThreads,
      }));
      return yield* sql
        .withTransaction(
          countOccupiedWorkers(
            {
              projections,
              orchestrator,
              limitSettings,
              isProviderEnabled: options?.countSwitchedOff
                ? () => Effect.succeed(true)
                : ({ projectId, instanceId }) =>
                    Effect.map(serverSettings.getSettings, (settings) =>
                      resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
                    ),
            },
            coordinatorThreadId,
            options?.except,
          ),
        )
        .pipe(NodeSqliteClient.readOnly);
    },
    Effect.mapError(
      (cause) =>
        new InitiativeWorkerCountError({
          message: "Could not read which workers are running.",
          cause,
        }),
    ),
  );

  /** Carries on the setups the last server left unfinished. Recovery ended the ones that must not run. */
  const resumeSetups = Effect.gen(function* () {
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(Effect.retry(storageRetry));
    for (const threadId of threadIds) {
      if (!isServerStartedWorker(threadId) || startedHere.has(threadId)) continue;
      // The steps of the last attempt are saved under its ID, so the same one would replay them.
      const commandId = CommandId.make(`resume-worker-setup:${yield* randomUuidV4}`);
      yield* prepare(threadId, commandId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not carry on a worker's setup", { threadId, cause }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not look for unfinished worker setups", { cause }),
    ),
    Effect.withSpan("InitiativeWorkerStart.resumeSetups"),
  );
  yield* forkParked(resumeSetups);

  return InitiativeWorkerStart.of({ start, inspect, countRunning });
});

export const layer = Layer.effect(InitiativeWorkerStart, make);
