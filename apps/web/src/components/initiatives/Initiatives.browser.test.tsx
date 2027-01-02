import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import {
  EventId,
  ProjectId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type InitiativeChangeStatusInput, InitiativeError } from "@t3tools/contracts/initiative";
import {
  type InitiativeLinearSuggestionCheck,
  type InitiativeLinearSuggestionDetails,
  type InitiativeLinearSuggestionEditInput,
  InitiativeLinearSuggestionError,
  type InitiativeLinearSuggestionPostInput,
} from "@t3tools/contracts/initiativeLinearSuggestion";
import {
  type InitiativeTask,
  type InitiativeTaskCreateInput,
  InitiativeTaskError,
  InitiativeTaskId,
  type InitiativeTaskUpdateInput,
} from "@t3tools/contracts/initiativeTask";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import { expect, it, vi } from "vite-plus/test";
import { commands, type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { openCommandPalette } from "~/commandPaletteBus";
import { useRequestResponses } from "~/components/chat/requestResponses";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { questionAttachmentDraftId } from "~/questionAttachments";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  addThread,
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  connectOtherEnvironment,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  liveValue,
  PROJECT_ID,
  pushThreadEvent,
  rejectPendingCommand,
  signInWith,
  threadWithHistory,
  withoutScopes,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer, and openApp needs it mocked from the test file
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const TODO_CLI = ProjectId.make("project-todo-cli");
const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-03-17T19:12:28.000Z";
const CURSOR_PROVIDER = {
  ...CODEX_PROVIDER,
  instanceId: "cursor",
  driver: "cursor",
  models: [{ slug: "composer-2", name: "Composer 2", isCustom: false, capabilities: null }],
};
const todoCliProject = {
  id: TODO_CLI,
  title: "todo-cli",
  defaultModelSelection: { instanceId: CODEX, model: "gpt-5.5" },
};

interface FakeInitiative {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly goal: string;
  readonly status: "active" | "paused" | "archived";
  readonly createdAt: string;
  readonly updatedAt: string;
}

const cleanup: FakeInitiative = {
  id: ThreadId.make("todo-cleanup"),
  projectId: TODO_CLI,
  name: "Todo cleanup",
  goal: "Make the CLI reliable enough to publish",
  status: "active",
  createdAt: AT,
  updatedAt: AT,
};

const coordinator: FakeThread = {
  ...threadWithHistory(cleanup.id, 1),
  title: cleanup.name,
  shell: { projectId: TODO_CLI },
};

const NO_TASKS: ScheduledTaskListResult = { tasks: [], timeZone: "UTC" };
// Every open chat subscribes, and the app keeps that one subscription between tests, so the whole
// file shares its answer. A test that changes it puts NO_TASKS back.
const scheduledTasks = liveValue(NO_TASKS);
answerRpc(WS_METHODS.scheduledTasksSubscribe, scheduledTasks.subscribe);

// The same holds for the projects' clones.
const projectClones = liveValue<ReadonlyArray<ProjectCloneSnapshot>>([]);
answerRpc(WS_METHODS.subscribeProjectClones, projectClones.subscribe);

/** Reports the clone of todo-cli until disposed. */
function serveClone(phase: ProjectCloneSnapshot["phase"], error: string | null = null) {
  const show = (
    next: ProjectCloneSnapshot["phase"],
    { error = null, stalled = false }: { error?: string | null; stalled?: boolean } = {},
  ) =>
    projectClones.update((current) => [
      {
        projectId: TODO_CLI,
        remoteUrl: "https://github.com/acme/todo-cli.git",
        destinationPath: "/workspace/todo-cli",
        repository: null,
        phase: next,
        stage: "receiving",
        percent: 40,
        detail: null,
        stalled,
        error,
        startedAt: AT,
        endedAt: next === "running" ? null : AT,
        sequence: (current[0]?.sequence ?? 0) + 1,
      },
    ]);
  show(phase, { error });
  return { show, [Symbol.dispose]: () => void projectClones.update(() => []) };
}

const refusal = (error: ConstructorParameters<typeof InitiativeError>[0]) =>
  Effect.fail(new InitiativeError(error));

const refusedTask = (message: string) =>
  Effect.fail(new InitiativeTaskError({ reason: "failed", message }));

interface TasksOptions {
  readonly tasks?: ReadonlyArray<InitiativeTask>;
  readonly descriptions?: Readonly<Record<string, string>>;
  /** Answers the nth change to a task. `save` does what the server does with it. */
  readonly replyToTask?: (
    save: Effect.Effect<InitiativeTask>,
    index: number,
  ) => Effect.Effect<InitiativeTask, Error>;
  /** Answers a read of the list, or of one description, in place of `live`. */
  readonly readTasks?: (
    live: Stream.Stream<unknown>,
    of: "list" | "description",
  ) => Stream.Stream<unknown, Error>;
}

/** Saves tasks the way the server does. `calls` gets every change, `reads` every subscription. */
function serveTasks(
  answers: DisposableStack,
  calls: Array<{ readonly method: string; readonly input: unknown }>,
  options: TasksOptions,
) {
  const list = liveValue({ tasks: options.tasks ?? [] });
  const descriptions: Record<string, string> = { ...options.descriptions };
  const reads: Array<string> = [];
  let changes = 0;
  const now = () => new Date(Date.parse(AT) + (changes += 1) * 1_000).toISOString();
  const change = (id: string, fields: Partial<InitiativeTask>) =>
    list.update(({ tasks }) => ({
      tasks: tasks.map((task) =>
        task.id === id ? { ...task, ...fields, updatedAt: now() } : task,
      ),
    }));
  const current = () => list.update((same) => same).tasks;
  const describe = (id: string, text: string) => {
    descriptions[id] = text;
    change(id, {});
  };
  const read = (of: "list" | "description", live: Stream.Stream<unknown>) => {
    reads.push(of);
    return options.readTasks?.(live, of) ?? live;
  };
  const answer = <Input,>(method: string, save: (input: Input) => InitiativeTask) =>
    answers.use(
      answerRpc(method, (input: Input) =>
        Effect.suspend(() => {
          const index = calls.push({ method, input }) - 1;
          const saved = Effect.sync(() => save(input));
          return options.replyToTask?.(saved, index) ?? saved;
        }),
      ),
    );
  answers.use(answerRpc(WS_METHODS.initiativeTasksSubscribe, () => read("list", list.subscribe())));
  answers.use(
    answerRpc(WS_METHODS.initiativeTasksSubscribeDetails, ({ id }: { readonly id: string }) =>
      read(
        "description",
        Stream.map(list.subscribe(), ({ tasks }) => ({
          id,
          description: descriptions[id] ?? "",
          updatedAt: tasks.find((task) => task.id === id)?.updatedAt,
        })),
      ),
    ),
  );
  answer(
    WS_METHODS.initiativeTasksCreate,
    ({ id, title, description }: InitiativeTaskCreateInput) => {
      const existing = current().find((task) => task.id === id);
      if (existing) return existing;
      const at = now();
      const created = { ...savedTask(id, title), createdAt: at, updatedAt: at };
      if (description) descriptions[id] = description;
      list.update(({ tasks }) => ({ tasks: [...tasks, created] }));
      return created;
    },
  );
  answer(WS_METHODS.initiativeTasksUpdate, (input: InitiativeTaskUpdateInput) => {
    const { id, title, description, worker, resolution, after } = input;
    if (description !== undefined) descriptions[id] = description;
    // One update, as the server saves a change whole before it sends the list again.
    const { tasks } = list.update((before) => {
      const { linear, ...task } = before.tasks.find((entry) => entry.id === id)!;
      const saved: InitiativeTask = {
        ...task,
        // A decision about a task replaces what its Linear issue said.
        ...(linear && { linear: resolution === null ? { ...linear, outcome: null } : linear }),
        ...(title === undefined ? {} : { title }),
        ...(worker === null ? { worker } : {}),
        ...(resolution === undefined
          ? {}
          : { resolution: resolution === null ? null : { outcome: resolution, at: AT } }),
        updatedAt: now(),
      };
      if (after === undefined) {
        return { tasks: before.tasks.map((task) => (task.id === id ? saved : task)) };
      }
      const others = before.tasks.filter((task) => task.id !== id);
      const place = after === null ? 0 : others.findIndex((task) => task.id === after) + 1;
      return { tasks: others.toSpliced(place, 0, saved) };
    });
    return tasks.find((task) => task.id === id)!;
  });
  return {
    reads,
    change,
    describe,
    setTasks: (tasks: ReadonlyArray<InitiativeTask>) => list.update(() => ({ tasks })),
  };
}

const savedTask = (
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

/** Answers the initiative RPCs from `initiatives` and keeps what each one was sent. */
function serveInitiatives(
  initiatives: ReadonlyArray<FakeInitiative>,
  options: {
    readonly instructions?: string;
    readonly memory?: string;
    readonly create?: (input: Omit<FakeInitiative, "status">) => Effect.Effect<unknown, Error>;
    readonly changeStatus?: (input: InitiativeChangeStatusInput) => Effect.Effect<unknown, Error>;
  } & TasksOptions = {},
) {
  const list = liveValue({ initiatives });
  const details = liveValue({
    id: cleanup.id,
    instructions: options.instructions ?? "",
    memory: options.memory ?? "",
    memoryRevision: "revision-1",
  });
  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  const answers = new DisposableStack();
  const answer = <Input,>(method: string, reply: (input: Input) => Effect.Effect<unknown, Error>) =>
    answers.use(
      answerRpc(method, (input: Input) =>
        Effect.suspend(() => {
          calls.push({ method, input });
          return reply(input);
        }),
      ),
    );
  const setDetails = (
    change: Partial<{ instructions: string; memory: string; memoryRevision: string }>,
  ) => details.update((current) => ({ ...current, ...change }));

  answers.use(answerRpc("initiatives.subscribe", list.subscribe));
  answers.use(answerRpc("initiatives.subscribeDetails", details.subscribe));
  answer("initiatives.create", options.create ?? (() => Effect.never));
  answer("initiatives.setInstructions", ({ instructions }: { readonly instructions: string }) =>
    Effect.sync(() => setDetails({ instructions })),
  );
  answer("initiatives.saveMemory", ({ text }: { readonly text: string }) =>
    Effect.sync(() => setDetails({ memory: text, memoryRevision: "revision-saved" })),
  );
  answer(
    "initiatives.changeStatus",
    options.changeStatus ??
      (({ id }: InitiativeChangeStatusInput) =>
        Effect.succeed(initiatives.find((entry) => entry.id === id))),
  );
  answer("initiatives.delete", (input) => Effect.succeed(input));
  const tasks = serveTasks(answers, calls, options);
  return {
    calls,
    tasks,
    setDetails,
    setList: (next: ReadonlyArray<FakeInitiative>) => list.update(() => ({ initiatives: next })),
    [Symbol.dispose]: () => answers.dispose(),
  };
}

const installInitiatives = (
  fixtures: ReadonlyArray<FakeThread>,
  providers: ReadonlyArray<unknown> = [CODEX_PROVIDER],
  holdCommand: NonNullable<Parameters<typeof installFakeEnvironment>[1]>["holdCommand"] = () =>
    false,
  features: Parameters<typeof installFakeEnvironment>[1] = {},
) => {
  useRequestResponses.setState({}, true);
  return installFakeEnvironment(fixtures, {
    holdCommand,
    initiatives: true,
    ...features,
    acceptCommands: true,
    providers,
    extraProjects: [todoCliProject],
  });
};

const main = () => page.getByRole("main");
async function openDesktopApp(path: string, beforeRender?: () => void) {
  await page.viewport(1400, 900);
  return openApp(path, beforeRender);
}

const threadPath = (id: ThreadId) => `/${ENVIRONMENT_ID}/${id}`;

/** Opens the initiative from the Initiatives page and returns its right panel. */
async function openOverview(initiative = cleanup) {
  const app = await openDesktopApp("/initiatives");
  await main().getByText(initiative.name, { exact: true }).click();
  return { app, ...(await openPanel(app, initiative.id)) };
}

/** The right panel of the initiative's chat, once the app shows that chat. */
async function openPanel(app: Awaited<ReturnType<typeof openApp>>, id: ThreadId) {
  const panel = await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe(threadPath(id));
    const content = document.querySelector("[data-right-panel-surface-content]");
    if (!(content instanceof HTMLElement)) throw new Error("The right panel is closed");
    return page.elementLocator(content);
  });
  const show = (tab: string) => panel.getByRole("button", { name: tab, exact: true }).click();
  return { panel, show };
}

const worker = (
  id: string,
  title: string,
  shell: Partial<OrchestrationV2ThreadShell>,
  options: Partial<FakeThread> = {},
): FakeThread => ({
  ...threadWithHistory(id, 1),
  title,
  workerOf: cleanup.id,
  shell: { projectId: TODO_CLI, ...shell },
  ...options,
});

const pullRequest = (
  number: number,
  state: "open" | "merged",
): NonNullable<FakeThread["pullRequests"]>[number] => ({
  host: "github.com",
  repository: "acme/todo-cli",
  number,
  url: `https://github.com/acme/todo-cli/pull/${number}`,
  source: "agent",
  linkedAt: AT,
  snapshot: {
    state,
    title: `Pull request ${number}`,
    headBranch: `change-${number}`,
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: AT,
  },
  stack: null,
});

it("a server without initiatives shows no way in", async () => {
  using _environment = installFakeEnvironment([coordinator]);
  await using _app = await openDesktopApp(threadPath(cleanup.id));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Usage", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initiatives", exact: true }))
    .not.toBeInTheDocument();
  openCommandPalette({ query: "usage" });
  await expect.element(page.getByRole("option", { name: /usage/i }).first()).toBeVisible();
  openCommandPalette({ query: "initiative" });
  await expect.element(page.getByRole("combobox").last()).toHaveValue("initiative");
  await expect.element(page.getByRole("option", { name: /initiative/i })).not.toBeInTheDocument();
});

it("creating an initiative opens its empty chat and overview, and lists it as Active", async () => {
  using _environment = installInitiatives([], [CURSOR_PROVIDER, CLAUDE_PROVIDER, CODEX_PROVIDER]);
  using server = serveInitiatives([], {
    create: (input) =>
      Effect.sync(() => {
        const created: FakeInitiative = {
          id: input.id,
          projectId: input.projectId,
          name: input.name,
          goal: input.goal,
          status: "active",
          createdAt: AT,
          updatedAt: AT,
        };
        addThread({ ...coordinator, id: created.id, runs: [], items: [] });
        server.setList([created]);
        return created;
      }),
  });
  await using app = await openDesktopApp("/initiatives");
  await expect.element(main().getByText("No initiatives yet")).toBeVisible();
  await main().getByRole("button", { name: "New initiative" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "todo-cli" }).click();
  await userEvent.fill(dialog.getByRole("textbox", { name: "Name" }), cleanup.name);
  await userEvent.fill(dialog.getByRole("textbox", { name: "Goal" }), cleanup.goal);
  await dialog.getByRole("button", { name: /^Create/ }).click();

  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  const input = server.calls[0]!.input as { readonly id: ThreadId };
  expect(server.calls).toEqual([
    {
      method: "initiatives.create",
      input: {
        id: expect.any(String),
        commandId: expect.any(String),
        projectId: TODO_CLI,
        name: cleanup.name,
        goal: cleanup.goal,
        modelSelection: { instanceId: CODEX, model: "gpt-5.5" },
      },
    },
  ]);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath(input.id)));
  await expect.element(page.getByText("No workers yet")).toBeVisible();
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);

  app.router.history.push("/initiatives");
  await expect.element(main()).toMatchTextContent(/todo-cli.*Todo cleanup.*Active/s);
});

it("a refused initiative says why and keeps what was typed", async () => {
  using _environment = installInitiatives([]);
  using server = serveInitiatives([], {
    create: () =>
      refusal({ reason: "too-long", message: "The goal can be at most 4,000 characters." }),
  });
  await using _app = await openDesktopApp("/initiatives");
  await main().getByRole("button", { name: "New initiative" }).first().click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: "Name" });
  const create = dialog.getByRole("button", { name: /^Create/ });
  await userEvent.fill(name, "   ");
  await create.click();
  await expect.element(dialog.getByText("Enter a name for the initiative.")).toBeVisible();
  const copyDetails = dialog.getByRole("button", { name: "Copy details" });
  await expect.element(copyDetails).not.toBeInTheDocument();
  expect(server.calls).toEqual([]);

  await userEvent.fill(name, cleanup.name);
  await create.click();
  await expect.element(dialog.getByText("The goal can be at most 4,000 characters.")).toBeVisible();
  await expect.element(copyDetails).not.toBeInTheDocument();
  await expect.element(name).toHaveValue(cleanup.name);
});

it("a new initiative asks for a project first when there is none", async () => {
  using _environment = installFakeEnvironment([], { initiatives: true, withoutProjects: true });
  using _server = serveInitiatives([]);
  await using _app = await openDesktopApp("/initiatives");
  await main().getByRole("button", { name: "New initiative" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New initiative" });
  await expect
    .element(dialog.getByText("Add a project first. An initiative belongs to one."))
    .toBeVisible();
  await expect.element(dialog.getByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
});

/** Opens the New initiative dialog with todo-cli picked and the name and goal typed. */
async function openCreateDialog() {
  const app = await openDesktopApp("/initiatives");
  await main().getByRole("button", { name: "New initiative" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New initiative" });
  await dialog.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "todo-cli" }).click();
  const name = dialog.getByRole("textbox", { name: "Name" });
  await userEvent.fill(name, cleanup.name);
  await userEvent.fill(dialog.getByRole("textbox", { name: "Goal" }), cleanup.goal);
  return { app, dialog, name, create: dialog.getByRole("button", { name: /^Create/ }) };
}

const STILL_CLONING =
  "This project's repo is still cloning. You can create the initiative when it finishes.";

it("creating waits for the project's clone and keeps what was typed", async () => {
  using _environment = installInitiatives([]);
  using server = serveInitiatives([], {
    create: () => refusal({ reason: "invalid", message: "Not today." }),
  });
  using clone = serveClone("running");
  const { app, dialog, name, create } = await openCreateDialog();
  await using _app = app;
  await dialog.getByRole("button", { name: "GPT-5.5" }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await expect.element(dialog.getByRole("status")).toHaveTextContent(STILL_CLONING);
  await expect.element(create).toBeDisabled();
  await expect
    .element(dialog.getByRole("button", { name: "Copy details" }))
    .not.toBeInTheDocument();
  await userEvent.type(name, "{Enter}");
  clone.show("running", { stalled: true });
  await expect.element(dialog.getByText(STILL_CLONING)).toBeVisible();
  await expect.element(create).toBeDisabled();

  clone.show("done");
  await expect.element(dialog.getByText(STILL_CLONING)).not.toBeInTheDocument();
  await create.click();
  await expect.element(dialog.getByText("Not today.")).toBeVisible();
  expect(server.calls).toEqual([
    {
      method: "initiatives.create",
      input: {
        id: expect.any(String),
        commandId: expect.any(String),
        projectId: TODO_CLI,
        name: cleanup.name,
        goal: cleanup.goal,
        modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
      },
    },
  ]);
});

it("a clone that did not finish says why and can be retried from the dialog", async () => {
  using _environment = installInitiatives([]);
  using server = serveInitiatives([]);
  using clone = serveClone("failed", "fatal: repository not found");
  const folderBusy = new SourceControlRepositoryError({
    provider: SourceControlProviderKind.make("github"),
    operation: "discardClone",
    detail: "The folder is in use.",
  });
  const replies = [
    Effect.succeed({ applied: false }),
    Effect.fail(folderBusy),
    Effect.sync(() => {
      clone.show("running");
      return { applied: true };
    }),
  ];
  const retried: Array<unknown> = [];
  using _retry = answerRpc(WS_METHODS.projectCloneRetry, (input: unknown) =>
    Effect.suspend((): Effect.Effect<unknown, Error> => replies[retried.push(input) - 1]!),
  );
  const { app, dialog, name, create } = await openCreateDialog();
  await using _app = app;
  const retry = dialog.getByRole("button", { name: "Retry clone" });
  await expect.element(dialog.getByText("This project's repo wasn't cloned.")).toBeVisible();
  await expect.element(dialog.getByText("fatal: repository not found")).toBeVisible();
  await expect.element(create).toBeDisabled();

  await retry.click();
  await expect
    .element(dialog.getByText("There is no failed clone to retry for this project."))
    .toBeVisible();
  await retry.click();
  await expect.element(dialog.getByText(folderBusy.message)).toBeVisible();
  await retry.click();
  await expect.element(dialog.getByText(STILL_CLONING)).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(create).toBeDisabled();
  expect(retried).toEqual([TODO_CLI, TODO_CLI, TODO_CLI].map((projectId) => ({ projectId })));

  clone.show("cancelled");
  await expect
    .element(dialog.getByText("This project's repo wasn't cloned because the clone was cancelled."))
    .toBeVisible();
  await expect.element(retry).toBeEnabled();
  await userEvent.type(name, "{Enter}");
  await expect.element(create).toBeDisabled();
  clone.show("done");
  await expect.element(create).toBeEnabled();
  await expect.element(retry).not.toBeInTheDocument();
  expect(server.calls).toEqual([]);
});

it("deleting the picked project elsewhere keeps the new initiative and its project", async () => {
  using _environment = installInitiatives([]);
  using _server = serveInitiatives([]);
  const { app, dialog, name } = await openCreateDialog();
  await using _app = app;
  const project = dialog.getByRole("combobox", { name: "Project" });
  // The same environment without todo-cli.
  using _deleted = installFakeEnvironment([], { initiatives: true });
  await project.click();
  await expect.element(page.getByRole("option", { name: "render" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "todo-cli" })).not.toBeInTheDocument();
  await expect.element(project).toHaveTextContent("todo-cli");
  await page.getByRole("option", { name: "render" }).click();
  await expect.element(project).toHaveTextContent("render");
  await expect.element(name).toHaveValue(cleanup.name);
  await expect.element(dialog.getByRole("textbox", { name: "Goal" })).toHaveValue(cleanup.goal);
});

it("creating again after an unexpected failure or a lost connection asks for the same initiative", async () => {
  using _environment = installInitiatives([]);
  const replies = [
    refusal({
      reason: "failed",
      message: "Could not create the initiative. Try again.",
      cause: new Error("disk I/O error from https://studio.tail1234.ts.net/db"),
    }),
    Effect.interrupt,
    refusal({ reason: "invalid", message: "Not today." }),
  ];
  using server = serveInitiatives([], {
    create: () => replies[server.calls.length - 1]!,
  });
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const { app, dialog, create } = await openCreateDialog();
  await using _app = app;
  await create.click();
  await expect
    .element(dialog.getByText("Could not create the initiative. Try again."))
    .toBeVisible();
  await expect.element(dialog).not.toMatchTextContent(/disk I\/O error/);
  const copyDetails = dialog.getByRole("button", { name: "Copy details" });
  await copyDetails.click();
  await expect.element(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  const { id } = server.calls[0]!.input as { readonly id: ThreadId };
  const report = String(writeText.mock.calls[0]?.[0]).split("\n");
  expect(report).toContain("Action: create");
  expect(report).toContain(`Initiative: ${id}`);
  expect(report).toContain("InitiativeError: Could not create the initiative. Try again.");
  expect(report).toContain("Caused by: Error");
  expect(report.join("\n")).not.toMatch(/disk I\/O error|tail1234/);

  await create.click();
  await expect
    .element(
      dialog.getByText(
        "The connection was lost before T3 Code knew whether the initiative was created. After reconnecting, select Create initiative again. If it was created, it opens.",
      ),
    )
    .toBeVisible();
  await expect.element(copyDetails).not.toBeInTheDocument();
  await create.click();
  await expect.element(dialog.getByText("Not today.")).toBeVisible();
  expect(server.calls.map(({ input }) => (input as { readonly id: ThreadId }).id)).toEqual([
    id,
    id,
    id,
  ]);
});

it("a create that may have worked is named after picking another environment, and keeps its ID", async () => {
  using _environment = installInitiatives([]);
  const sentElsewhere: Array<unknown> = [];
  await using _other = await connectOtherEnvironment({
    label: "Studio",
    projectTitle: "notes-app",
    answers: {
      "initiatives.subscribe": () => Stream.concat(Stream.make({ initiatives: [] }), Stream.never),
      "initiatives.create": (input?: unknown) => {
        sentElsewhere.push(input);
        return refusal({ reason: "invalid", message: "Not here." });
      },
    },
  });
  // Explained by T3 Code, so without a cause, though the initiative was made.
  const message = "The initiative was created, but T3 Code could not open it.";
  using server = serveInitiatives([], { create: () => refusal({ reason: "failed", message }) });
  const { app, dialog, create } = await openCreateDialog();
  await using _app = app;
  const notOpened = dialog.getByText(message);
  const mayExist = dialog.getByText(/may already exist in todo-cli/);
  const pick = async (title: string) => {
    await dialog.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("option", { name: title }).click();
  };
  await create.click();
  await expect.element(notOpened).toBeVisible();
  await expect.element(mayExist).not.toBeInTheDocument();

  await pick("notes-app");
  await expect.element(mayExist).toBeVisible();
  await expect.element(notOpened).not.toBeInTheDocument();
  await create.click();
  await expect.element(dialog.getByText("Not here.")).toBeVisible();
  await expect.element(mayExist).toBeVisible();

  await pick("todo-cli");
  await expect.element(mayExist).not.toBeInTheDocument();
  await create.click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  const idOf = (input: unknown) => (input as { readonly id: ThreadId }).id;
  const [first, second] = server.calls.map(({ input }) => idOf(input));
  expect(second).toBe(first);
  expect(idOf(sentElsewhere[0])).not.toBe(first);
});

it.each([
  { alone: true, picked: true, connected: "the only environment" },
  { alone: false, picked: true, connected: "one of two environments" },
  { alone: false, picked: false, connected: "one of two environments, with no project picked" },
])(
  "losing $connected keeps the new initiative until creating it again opens it",
  async ({ alone, picked }) => {
    using _environment = installInitiatives([]);
    const list = { initiatives: [{ ...cleanup, id: ThreadId.make("other"), name: "Elsewhere" }] };
    await using environments = new AsyncDisposableStack();
    if (!alone) {
      environments.use(
        await connectOtherEnvironment({
          label: "Studio",
          projectTitle: "notes-app",
          answers: {
            "initiatives.subscribe": () => Stream.concat(Stream.make(list), Stream.never),
          },
        }),
      );
    }
    const drops: Array<ReturnType<typeof dropConnection>> = [];
    using server = serveInitiatives([], {
      create: (input) =>
        Effect.suspend((): Effect.Effect<unknown, Error> => {
          if (drops.length === 0) {
            drops.push(environments.use(dropConnection()));
            return Effect.interrupt;
          }
          addThread({ ...coordinator, id: input.id, runs: [], items: [] });
          return Effect.succeed({ ...input, status: "active" });
        }),
    });
    const app = environments.use(await openDesktopApp("/initiatives"));
    if (!alone) await expect.element(main().getByText("Studio")).toBeVisible();
    await main().getByRole("button", { name: "New initiative" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New initiative" });
    const project = dialog.getByRole("combobox", { name: "Project" });
    if (picked) {
      await project.click();
      await page.getByRole("option", { name: "todo-cli" }).click();
      await expect.element(project).toHaveTextContent("todo-cli");
    }
    // The project it starts with is the one used last, so an earlier test can change it.
    const projectTitle = project.element().textContent;
    const name = dialog.getByRole("textbox", { name: "Name" });
    const goal = dialog.getByRole("textbox", { name: "Goal" });
    await userEvent.fill(name, cleanup.name);
    await userEvent.fill(goal, cleanup.goal);
    await dialog.getByRole("button", { name: /^GPT-/ }).click();
    await page.getByRole("option", { name: /GPT-5\.4/ }).click();
    const create = dialog.getByRole("button", { name: /^Create/ });
    await create.click();

    // The page behind the dialog shows that the connection is gone.
    await (alone
      ? expect.element(page.getByText("Initiatives are not available")).toBeInTheDocument()
      : expect.element(page.getByText("Studio")).not.toBeInTheDocument());
    await expect
      .element(
        dialog.getByText(
          "The connection was lost before T3 Code knew whether the initiative was created. After reconnecting, select Create initiative again. If it was created, it opens.",
        ),
      )
      .toBeVisible();
    await expect.element(project).toHaveTextContent(projectTitle);
    await expect.element(name).toHaveValue(cleanup.name);
    await expect.element(goal).toHaveValue(cleanup.goal);

    await drops[0]!.reconnect();
    await (alone
      ? expect.element(page.getByText("No initiatives yet")).toBeInTheDocument()
      : expect.element(page.getByText("Studio")).toBeInTheDocument());
    await create.click();
    await vi.waitFor(() => expect(server.calls).toHaveLength(2));
    const { id } = server.calls[0]!.input as { readonly id: ThreadId };
    const sent = {
      method: "initiatives.create",
      input: {
        id,
        commandId: expect.any(String),
        projectId: projectTitle === "render" ? PROJECT_ID : TODO_CLI,
        name: cleanup.name,
        goal: cleanup.goal,
        modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
      },
    };
    expect(server.calls).toEqual([sent, sent]);
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath(id)));
  },
);

it("lists initiatives under their projects with archived ones last, to unarchive or delete", async () => {
  using _environment = installInitiatives([coordinator]);
  const sync = { ...cleanup, id: ThreadId.make("sync"), projectId: PROJECT_ID, name: "Fix sync" };
  const old = { ...cleanup, id: ThreadId.make("old"), name: "Old docs" };
  using server = serveInitiatives([
    { ...old, status: "archived" },
    { ...sync, status: "paused" },
    cleanup,
  ]);
  await using _app = await openDesktopApp("/initiatives");
  await expect.element(main()).toMatchTextContent(/render.*Fix sync.*Paused/s);
  await expect.element(main()).toMatchTextContent(/todo-cli.*Todo cleanup.*Active/s);
  await expect.element(main()).toMatchTextContent(/Fix sync.*Archived.*Old docs/s);
  await expect.element(main()).toMatchTextContent(/Todo cleanup.*Archived.*Old docs/s);

  await main()
    .getByRole("button", { name: /^Unarchive/ })
    .click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      { method: "initiatives.changeStatus", input: { id: old.id, action: "unarchive" } },
    ]),
  );
  await main()
    .getByRole("button", { name: /^Delete/ })
    .click();
  const confirmation = page.getByRole("alertdialog");
  await expect
    .element(confirmation.getByRole("heading", { name: 'Delete "Old docs"?', exact: true }))
    .toBeVisible();
  await confirmation.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(server.calls.slice(1)).toEqual([
      { method: "initiatives.delete", input: { id: old.id } },
    ]),
  );
});

const SETTLED_EXPANDED = "t3code:initiative:settled-expanded";
const settledHeader = (panel: Locator) => panel.getByRole("button", { name: /^Settled/ });

it("the overview groups this initiative's workers, opens them and settles them", async () => {
  const running = RunId.make("tests-run");
  const json = worker(
    "json",
    "Add --json to todo list",
    {},
    { pullRequests: [pullRequest(12, "open")] },
  );
  const settled = { settledOverride: "settled", settledAt: DateTime.makeUnsafe(AT) } as const;
  const config = worker("config", "Rename the config file", {
    ...settled,
    // The newest, so it is listed first.
    latestUserMessageAt: DateTime.add(DateTime.makeUnsafe(AT), { minutes: 1 }),
  });
  const older = Array.from({ length: 36 }, (_, index) =>
    worker(`settled-${index}`, `Old worker ${index}`, settled),
  );
  const dates = worker("dates", "Fix due-date time zones", {
    status: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(AT),
    },
  });
  const tests = worker("tests", "Cover store.js with tests", {
    status: "running",
    latestRunId: running,
    activeRunId: running,
  });
  using _environment = installInitiatives([
    coordinator,
    config,
    ...older,
    tests,
    json,
    dates,
    { ...worker("other", "Write the changelog", {}), workerOf: ThreadId.make("sync") },
    { ...threadWithHistory("ordinary", 1), title: "Ordinary chat" },
  ]);
  using _server = serveInitiatives([cleanup]);
  localStorage.removeItem(SETTLED_EXPANDED);
  using _closedAgain = {
    [Symbol.dispose]: () => localStorage.removeItem(SETTLED_EXPANDED),
  };
  const sidebarSettled = localStorage.getItem("t3code:sidebar:settled-expanded");
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await expect
    .element(panel)
    .toMatchTextContent(
      /Waiting on you\s*\(?1\)?.*Fix due-date time zones.*Approval.*Ready for review\s*\(?1\)?.*Add --json to todo list.*PR #12.*Working\s*\(?1\)?.*Cover store\.js with tests.*Settled\s*\(?37\)?/s,
    );
  await expect
    .element(panel)
    .not.toMatchTextContent(
      /Done \(|resolved|Write the changelog|Ordinary chat|Rename the config file/i,
    );
  const header = settledHeader(panel);
  const reopen = panel.getByRole("button", { name: /^Reopen: / });
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  await expect.element(header).toHaveAttribute("aria-expanded", "true");
  await vi.waitFor(() => expect(reopen.elements()).toHaveLength(10));

  await show("Memory");
  await show("Threads");
  await expect.element(header).toHaveAttribute("aria-expanded", "true");
  expect(localStorage.getItem("t3code:sidebar:settled-expanded")).toBe(sidebarSettled);
  expect(reopen.elements()).toHaveLength(10);
  await panel.getByRole("button", { name: "Show 25 more", exact: true }).click();
  await vi.waitFor(() => expect(reopen.elements()).toHaveLength(35));
  await panel.getByRole("button", { name: "Show 2 more", exact: true }).click();
  await vi.waitFor(() => expect(reopen.elements()).toHaveLength(37));
  await expect.element(panel.getByRole("button", { name: /^Show \d/ })).not.toBeInTheDocument();

  await panel.getByRole("button", { name: `Settle: ${json.title}`, exact: true }).click();
  await expect.element(panel).toMatchTextContent(/Settled\s*\(?38\)?/);
  await expect.element(panel).not.toMatchTextContent(/Ready for review/);
  await panel.getByRole("button", { name: `Reopen: ${config.title}`, exact: true }).click();
  await expect
    .element(panel)
    .toMatchTextContent(/Done\s*\(?1\)?.*Rename the config file.*Settled\s*\(?37\)?/s);
  await vi.waitFor(() =>
    expect(
      dispatchedCommands()
        .filter(({ type }) => type === "thread.settle" || type === "thread.unsettle")
        .map((command) => [command.type, "threadId" in command && command.threadId]),
    ).toEqual([
      ["thread.settle", json.id],
      ["thread.unsettle", config.id],
    ]),
  );

  await panel.getByText(dates.title).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath(dates.id)));
});

it("a pull request found from a worker's branch counts beside its linked ones", async () => {
  const states = {
    7: "open",
    8: "merged",
    9: "closed",
    11: "open",
    13: "open",
    15: "merged",
    16: "closed",
    17: "merged",
    19: "open",
    20: "open",
  } as const;
  using _summaries = answerRpc(
    WS_METHODS.pullRequestsSummary,
    ({ number }: { readonly number: keyof typeof states }) =>
      Effect.succeed({
        provider: "github",
        projectId: TODO_CLI,
        repository: "acme/todo-cli",
        number,
        title: `Pull request ${number}`,
        url: `https://github.com/acme/todo-cli/pull/${number}`,
        state: states[number],
        headBranch: `change-${number}`,
        baseBranch: "main",
        updatedAt: AT,
      }),
  );
  const onBranch = (
    number: keyof typeof states,
    title: string,
    linked: NonNullable<FakeThread["pullRequests"]> = [],
  ) => {
    const { repository, url } = pullRequest(number, "open");
    return worker(
      `branch-${number}`,
      title,
      {
        // The same pull request can be spelled differently on its link.
        branchPullRequest: {
          projectId: TODO_CLI,
          repository,
          number,
          url: url.replace("acme", "Acme"),
        },
        // The highest number is listed first in its group.
        latestUserMessageAt: DateTime.add(DateTime.makeUnsafe(AT), { minutes: number }),
      },
      { pullRequests: linked },
    );
  };
  const merged = onBranch(8, "Rename the config file");
  using _environment = installInitiatives([
    coordinator,
    onBranch(7, "Fix due-date time zones"),
    merged,
    onBranch(9, "Drop the old parser"),
    onBranch(11, "Sort the help text", [{ ...pullRequest(11, "open"), source: "stack-dismissed" }]),
    onBranch(13, "Add --json to todo list", [pullRequest(14, "merged")]),
    onBranch(15, "Cover store.js with tests", [pullRequest(14, "merged")]),
    onBranch(16, "Color the output", [pullRequest(14, "merged")]),
    onBranch(17, "Speed up startup", [pullRequest(18, "open")]),
    onBranch(19, "Validate the input", [pullRequest(21, "open")]),
    // Its link has the state, so what a lookup says about it does not count.
    onBranch(20, "Write the release notes", [pullRequest(20, "merged")]),
  ]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await expect.element(settledHeader(panel)).toBeVisible();
  if (settledHeader(panel).element().getAttribute("aria-expanded") === "false") {
    await settledHeader(panel).click();
  }
  await expect
    .element(panel)
    .toMatchTextContent(
      /Ready for review\s*\(?4\)?.*Validate the input.*PR #21.*Speed up startup.*PR #18.*Add --json to todo list.*PR #13.*Fix due-date time zones.*PR #7.*Done\s*\(?3\)?.*Color the output.*Sort the help text.*Drop the old parser.*Settled\s*\(?3\)?.*Write the release notes.*Cover store\.js with tests.*Rename the config file/s,
    );

  await panel.getByRole("button", { name: `Reopen: ${merged.title}` }).click();
  await expect
    .element(panel)
    .toMatchTextContent(
      /Done\s*\(?4\)?.*Drop the old parser.*Rename the config file.*Settled\s*\(?2\)?.*Write the release notes.*Cover store\.js with tests/s,
    );
  // The row moves before the command goes out.
  await expect
    .poll(() =>
      dispatchedCommands()
        .filter(({ type }) => type === "thread.unsettle")
        .map((command) => "threadId" in command && command.threadId),
    )
    .toEqual([merged.id]);
});

it("a worker waits on the user while its own worker needs an approval or an answer", async () => {
  const dates = worker("dates", "Fix due-date time zones", {});
  // It was woken for its worker's question and left it to the user.
  const config = worker("config", "Rename the config file", {
    latestRunRequestedAt: DateTime.makeUnsafe(AT),
  });
  const helper = (id: string, title: string, parent: ThreadId, kind: "command" | "user_input") =>
    worker(
      id,
      title,
      {
        status: "waiting",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(`request-${id}`),
          kind,
          createdAt: DateTime.makeUnsafe(AT),
        },
        lineage: {
          rootThreadId: cleanup.id,
          parentThreadId: parent,
          relationshipToParent: "subagent",
        },
      },
      { workerOf: parent },
    );
  using _environment = installInitiatives([
    coordinator,
    dates,
    config,
    helper("zones", "List the time zones", dates.id, "command"),
    helper("names", "Pick a file name", config.id, "user_input"),
  ]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await expect.element(panel).toMatchTextContent(/Waiting on you\s*\(?2\)?/);
  await expect.element(panel).toMatchTextContent(/Fix due-date time zones\s*Approval/);
  await expect.element(panel).toMatchTextContent(/Rename the config file\s*Input/);
  await expect.element(panel).not.toMatchTextContent(/Working|Done|Settled|Pick a file name/);
});

it("a failed worker says so, also behind a removed message and once its thread was read", async () => {
  const ran = { latestRunId: RunId.make("run"), latestRunCompletedAt: DateTime.makeUnsafe(AT) };
  const read = { lastVisitedAt: DateTime.add(DateTime.makeUnsafe(AT), { minutes: 1 }) };
  using _environment = installInitiatives([
    coordinator,
    worker("dates", "Fix due-date time zones", {
      ...ran,
      ...read,
      status: "cancelled",
      lastTurnFailed: true,
    }),
    worker("config", "Rename the config file", { ...ran, ...read, status: "failed" }),
    worker("json", "Add --json to todo list", {
      ...ran,
      ...read,
      status: "failed",
      lastErrorClass: "usage_limit",
    }),
    worker("tests", "Cover store.js with tests", { ...ran, ...read, status: "cancelled" }),
  ]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await expect.element(panel).toMatchTextContent(/Waiting on you\s*\(?3\)?/);
  await expect.element(panel).toMatchTextContent(/Fix due-date time zones\s*Failed/);
  await expect.element(panel).toMatchTextContent(/Rename the config file\s*Failed/);
  await expect.element(panel).toMatchTextContent(/Add --json to todo list\s*Limited/);
  await expect.element(panel).not.toMatchTextContent(/Cover store\.js with tests\s*Failed/);
});

type Question = Extract<
  FakeThread["items"][number],
  { readonly type: "user_input_request" }
>["questions"][number];

/** A worker waiting on `questions`, or on an approval when there are none. */
function askingWorker(
  id: string,
  title: string,
  questions: ReadonlyArray<Question> = [],
  askedAtMinutes = 0,
): FakeThread {
  const kind = questions.length > 0 ? "user_input" : "command";
  const requestId = RuntimeRequestId.make(`request-${id}`);
  const nodeId = NodeId.make(`node-${id}`);
  const createdAt = DateTime.add(DateTime.makeUnsafe(AT), { minutes: askedAtMinutes });
  const base = worker(id, title, {
    status: "waiting",
    pendingRuntimeRequest: { id: requestId, kind, createdAt },
  });
  const item = {
    ...base.items[0]!,
    id: TurnItemId.make(`ask-${id}`),
    nodeId,
    providerThreadId: null,
    ordinal: 10,
    requestId,
  };
  return {
    ...base,
    items: [
      ...base.items,
      questions.length > 0
        ? { ...item, type: "user_input_request", questions: [...questions] }
        : { ...item, type: "approval_request", requestKind: "command", prompt: "npm publish" },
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
          providerSessionId: ProviderSessionId.make(`session-${id}`),
        },
        createdAt,
        resolvedAt: null,
      },
    ],
  };
}

const zoneQuestion: Question = {
  id: "zone",
  header: "Time zone",
  question: "Which time zone should due dates use?",
  options: [
    { label: "Local", description: "Follows the computer" },
    { label: "Server", description: "Follows the host" },
  ],
};

const responses = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "runtime-request.respond" ? [command] : [],
  );

it("answers a worker's questions in the panel, then opens the next request", async () => {
  const dates = askingWorker("dates", "Fix due-date time zones", [
    zoneQuestion,
    {
      id: "formats",
      header: "Formats",
      question: "Which formats should it read?",
      multiSelect: true,
      options: [
        { label: "ISO", description: "2026-03-17" },
        { label: "US", description: "3/17/2026" },
        { label: "EU", description: "17.3.2026" },
      ],
    },
  ]);
  const release = askingWorker("release", "Publish the package", [], 5);
  let offline = true;
  using _environment = installInitiatives(
    [coordinator, dates, release],
    undefined,
    ({ type }) => offline && type === "runtime-request.respond",
  );
  using _server = serveInitiatives([cleanup]);
  const { app, panel, show } = await openOverview();
  await using _app = app;

  await expect.element(panel.getByText("Follows the computer")).toBeVisible();
  const typed = panel.getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UTC");
  await show("Memory");
  await show("Threads");
  await expect.element(typed).toHaveValue("UTC");
  await typed.click();
  await userEvent.keyboard("{Enter}");
  await panel.getByRole("button", { name: /ISO/ }).click();
  await panel.getByRole("button", { name: /EU/ }).click();
  const submit = panel.getByRole("button", { name: /^Submit/ });
  await submit.click();
  await vi.waitFor(() => expect(responses()).toHaveLength(1));
  await show("Memory");
  await show("Threads");
  await expect.element(panel.getByRole("button", { name: "Submitting..." })).toBeDisabled();
  await rejectPendingCommand("The worker is offline.");
  await expect.element(panel.getByRole("alert")).toMatchTextContent(/The worker is offline\./);

  offline = false;
  await submit.click();
  await vi.waitFor(() => expect(responses()).toHaveLength(2));
  expect(responses()[1]).toMatchObject({
    threadId: dates.id,
    requestId: "request-dates",
    answers: { zone: "UTC", formats: ["ISO", "EU"] },
  });

  // The answer can arrive before the thread update that removes the request.
  await expect.element(panel.getByText("Which formats should it read?")).not.toBeInTheDocument();
  await expect.element(panel.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect
    .element(panel.getByRole("button", { name: `Answer: ${dates.title}` }))
    .not.toBeInTheDocument();

  const running = RunId.make("dates-run");
  addThread(
    worker("dates", dates.title, {
      status: "running",
      latestRunId: running,
      activeRunId: running,
    }),
  );
  await expect
    .element(panel)
    .toMatchTextContent(
      /Waiting on you\s*\(?1\)?.*Publish the package.*npm publish.*Working\s*\(?1\)?.*Fix due-date time zones/s,
    );
  await expect.element(panel).not.toMatchTextContent(/no longer needs your answer/);
  await vi.waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      `Requests from ${release.title}`,
    ),
  );
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await vi.waitFor(() =>
    expect(responses()[2]).toMatchObject({ threadId: release.id, decision: "accept" }),
  );
  expect(app.router.state.location.pathname).toBe(threadPath(cleanup.id));
});

it("keeps an accepted question closed in chat until a new connection confirms it is pending", async () => {
  const dates = askingWorker("dates", "Fix due-date time zones", [zoneQuestion]);
  using _environment = installInitiatives([coordinator, dates]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await panel.getByRole("button", { name: /^Local/ }).click();
  const question = page.getByText(zoneQuestion.question);
  await expect.element(question).not.toBeInTheDocument();
  app.router.history.push(threadPath(dates.id));
  await expect.element(page.getByText(/Answer 0 for dates/)).toBeVisible();
  await expect.element(question).not.toBeInTheDocument();
  expect(responses()).toHaveLength(1);

  await dropConnection().reconnect();
  await expect.element(question).toBeVisible();
  await page.getByRole("button", { name: /^Server/ }).click();
  await expect.element(question).not.toBeInTheDocument();
  await vi.waitFor(() => expect(responses()).toHaveLength(2));
});

it("a new request neither replaces, moves nor takes focus from the question being answered", async () => {
  const dates = askingWorker("dates", "Fix due-date time zones", [zoneQuestion]);
  using _environment = installInitiatives([coordinator, dates]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const typed = panel.getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UT");
  const release = askingWorker("release", "Publish the package", [], 5);
  addThread(release);
  await expect
    .element(panel)
    .toMatchTextContent(
      /Waiting on you\s*\(?2\)?.*Fix due-date time zones.*Which time zone.*Publish the package/s,
    );
  // The worker's summary now carries its newest request, which came after the other worker's.
  addThread(askingWorker("dates", dates.title, [zoneQuestion], 9));
  addThread(askingWorker("docs", "Write the docs", [], 1));
  await expect
    .element(panel)
    .toMatchTextContent(
      /Waiting on you\s*\(?3\)?.*Fix due-date time zones.*Which time zone.*Publish the package.*Write the docs/s,
    );
  await userEvent.keyboard("C");
  await expect.element(typed).toHaveValue("UTC");
  await expect.element(typed).toHaveFocus();
});

it("says when a question open in the panel was answered elsewhere", async () => {
  const dates = askingWorker("dates", "Fix due-date time zones", [zoneQuestion]);
  using _environment = installInitiatives([coordinator, dates]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  addThread(worker("dates", dates.title, { status: "completed" }));
  await expect
    .element(panel.getByRole("status"))
    .toMatchTextContent(/Fix due-date time zones no longer needs your answer/);
  await expect.element(panel.getByText(zoneQuestion.question)).not.toBeInTheDocument();
  await expect.element(panel).toMatchTextContent(/Done\s*\(?1\)?.*Fix due-date time zones/s);
  expect(responses()).toEqual([]);
});

it("Explain opens a tab beside the Overview, which then shows the same question and typed answer", async () => {
  const first = askingWorker("explain-first", "Publish the package", [
    { ...zoneQuestion, question: "Which registry?" },
  ]);
  const context = "Reminders use it too. Unsure? The agent goes on with UTC.";
  const second = askingWorker(
    "explain-second",
    "Fix due-date time zones",
    [{ ...zoneQuestion, context }],
    5,
  );
  using _environment = installInitiatives([coordinator, first, second]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  using stack = new DisposableStack();
  stack.defer(startWorkspaceFocus(app.router));
  await panel.getByRole("button", { name: `Answer: ${second.title}`, exact: true }).click();
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  await expect.element(panel.getByText(context)).toBeVisible();
  const typed = panel.getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UTC");
  await panel.getByRole("button", { name: "Explain", exact: true }).click();
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toBeVisible();
  expect(app.router.state.location.pathname).toBe(threadPath(cleanup.id));
  const forks = dispatchedCommands().flatMap((command) =>
    command.type === "thread.fork" ? [command] : [],
  );
  expect(forks).toMatchObject([{ sourceThreadId: second.id, sideChat: true }]);
  expect(dispatchedCommands()).toContainEqual(
    expect.objectContaining({
      type: "thread.runtime-mode.set",
      threadId: forks[0]!.targetThreadId,
      runtimeMode: "auto",
    }),
  );
  // Its agent is at work now, in a side chat of the worker.
  addThread({
    ...threadWithHistory(forks[0]!.targetThreadId, 1),
    title: "Explain: Time zone",
    sideChatOf: second.id,
    shell: { projectId: TODO_CLI, status: "running" },
  });
  // The question is above it, with what was typed.
  const above = page.getByRole("group", { name: `Requests from ${second.title}` });
  await expect.element(above.getByText(zoneQuestion.question)).toBeVisible();
  await expect.element(above.getByRole("textbox", { name: "Your answer" })).toHaveValue("UTC");

  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect.element(pane).not.toBeInTheDocument();
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  await expect.element(typed).toHaveValue("UTC");
  await expect.element(panel).toMatchTextContent(/Waiting on you\s*\(?2\)?/);
  await expect.element(panel).not.toMatchTextContent(/Working|Explain: Time zone/);
  await expect
    .element(panel.getByRole("button", { name: "Open explanation", exact: true }))
    .toBeEnabled();
  expect(responses()).toEqual([]);
  // Nothing went to the worker or the coordinator.
  expect(
    dispatchedCommands().filter(
      (command) =>
        command.type === "message.dispatch" && command.threadId !== forks[0]!.targetThreadId,
    ),
  ).toEqual([]);

  // Reading it again through its tab, not the button.
  const reread = async () => {
    await page.getByRole("button", { name: /^Explain: Time zone/ }).click();
    await expect.element(pane).toBeVisible();
  };
  const overview = async () => {
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect.element(pane).not.toBeInTheDocument();
  };
  await reread();
  await overview();
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  await expect.element(typed).toHaveValue("UTC");

  // A question the user picks in between is the one to come back to.
  await panel.getByRole("button", { name: `Answer: ${first.title}`, exact: true }).click();
  await expect.element(panel.getByText("Which registry?")).toBeVisible();
  await reread();
  await overview();
  await expect.element(panel.getByText("Which registry?")).toBeVisible();
  await expect.element(typed).toHaveValue("");

  // One that stopped waiting is not, and nobody was on it to be told.
  await panel.getByRole("button", { name: `Answer: ${second.title}`, exact: true }).click();
  await expect.element(typed).toHaveValue("UTC");
  await reread();
  await expect.element(above).toBeVisible();
  addThread(runningWorker(second));
  await expect.element(above).not.toBeInTheDocument();
  await expect.element(pane).toBeVisible();
  await overview();
  await expect.element(panel.getByText("Which registry?")).toBeVisible();
  await expect.element(panel).not.toMatchTextContent(/no longer needs your answer/);

  // The user asks back at once: the focus goes to the explanation, not to the question above it.
  await panel.getByRole("button", { name: "Explain", exact: true }).click();
  await expect
    .element(page.getByRole("group", { name: `Requests from ${first.title}` }))
    .toMatchTextContent(/Which registry\?.*Close explanation/);
  await expect.element(pane.getByTestId("composer-editor")).toHaveFocus();
});

it("comes back to the question opened after the explained one was answered", async () => {
  const asks = (id: string, title: string, question: string, minutes: number) =>
    askingWorker(id, title, [{ ...zoneQuestion, question }], minutes);
  const first = asks("back-first", "Publish the package", "Which registry?", 0);
  const other = asks("back-other", "Write the docs", "Which language?", 5);
  const explained = asks("back-explained", "Fix due dates", "Which time zone?", 9);
  using _environment = installInitiatives([coordinator, first, other, explained]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const open = (title: string) =>
    panel.getByRole("button", { name: `Answer: ${title}`, exact: true }).click();
  const pane = page.getByTestId("side-thread-pane");
  const overview = async () => {
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect.element(pane).not.toBeInTheDocument();
  };
  await open(explained.title);
  await panel.getByRole("button", { name: "Explain", exact: true }).click();
  await expect.element(pane).toBeVisible();
  await overview();
  await expect.element(panel.getByText("Which time zone?")).toBeVisible();
  addThread(runningWorker(explained));
  await expect.element(panel.getByText("Which time zone?")).not.toBeInTheDocument();

  await open(other.title);
  await expect.element(panel.getByText("Which language?")).toBeVisible();
  await page.getByRole("button", { name: /^Explain: Time zone/ }).click();
  await expect.element(pane).toBeVisible();
  await overview();
  await expect.element(panel.getByText("Which language?")).toBeVisible();
});

const composerText = () => page.getByTestId("composer-editor").element().textContent;

/** The worker once its request is over and its run goes on. */
const runningWorker = ({ id, title }: FakeThread) => {
  const running = RunId.make(`${id}-run`);
  return worker(id, title, {
    status: "running",
    latestRunId: running,
    activeRunId: running,
    pendingRuntimeRequest: null,
  });
};

it("typing in the panel never lands in the coordinator's message box", async () => {
  const dates = askingWorker("printing", "Fix due-date time zones", [
    zoneQuestion,
    { id: "format", header: "Format", question: "Which format should it print?", options: [] },
  ]);
  using _environment = installInitiatives(
    [coordinator, dates],
    undefined,
    ({ type }) => type === "runtime-request.respond",
  );
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const typed = panel.getByRole("textbox", { name: "Your answer" });
  await typed.click();
  await userEvent.keyboard("UTC{Enter}ISO");
  await expect.element(typed).toHaveValue("ISO");
  expect(composerText()).toBe("");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(responses()).toHaveLength(1));
  await userEvent.keyboard("lost?");
  await rejectPendingCommand("The worker is offline.");
  await expect.element(panel.getByRole("alert")).toMatchTextContent(/The worker is offline\./);
  await userEvent.keyboard(" 8601");
  await expect.element(typed).toHaveValue("ISO 8601");

  panel
    .getByRole("group", { name: `Requests from ${dates.title}` })
    .element()
    .focus();
  await userEvent.keyboard("hello{Enter}");
  expect(composerText()).toBe("");
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);

  // Answered from another device while the user is still typing here.
  await typed.click();
  addThread(runningWorker(dates));
  await expect.element(typed).not.toBeInTheDocument();
  await userEvent.keyboard("more{Enter}");
  expect(composerText()).toBe("");
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);
});

/** `newer` asks in the thread `older` already asks in. */
const alsoAsking = (older: FakeThread, newer: FakeThread): FakeThread => ({
  ...older,
  shell: { ...older.shell, pendingRuntimeRequest: newer.shell?.pendingRuntimeRequest ?? null },
  items: [...older.items, { ...newer.items.at(-1)!, threadId: older.id }],
  runtimeRequests: [...(older.runtimeRequests ?? []), ...(newer.runtimeRequests ?? [])],
});

const below = (parent: FakeThread, thread: FakeThread, root = cleanup.id): FakeThread => ({
  ...thread,
  workerOf: parent.id,
  shell: {
    ...thread.shell,
    lineage: {
      rootThreadId: root,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    },
  },
});

/** The server closes the thread's oldest request: first in the loaded thread, then its summary. */
function closeRequest(thread: FakeThread) {
  const [request, ...others] = thread.runtimeRequests ?? [];
  if (request === undefined) throw new Error(`${thread.id} asks nothing`);
  pushThreadEvent({
    id: EventId.make(`closed-${request.id}`),
    type: "runtime-request.updated",
    threadId: thread.id,
    nodeId: request.nodeId,
    occurredAt: request.createdAt,
    payload: { ...request, status: "resolved", resolvedAt: request.createdAt },
  });
  addThread({
    ...thread,
    runtimeRequests: others,
    shell:
      others.length > 0 ? { ...thread.shell } : { ...thread.shell, ...runningWorker(thread).shell },
  });
}

/** It was woken for its workers' questions and left them to the user. */
const parentOf = (id: string) =>
  worker(id, "Release helper", {
    latestRunRequestedAt: DateTime.add(DateTime.makeUnsafe(AT), { minutes: 10 }),
  });
const approvalOf = (id: string, minutes = 0) => askingWorker(id, `Approval ${id}`, [], minutes);
const questionOf = (id: string, minutes = 0) =>
  askingWorker(id, `Question ${id}`, [zoneQuestion], minutes);

it("a new approval of a worker is come back to in front of its question, not in place of an earlier approval", async () => {
  const first = askingWorker("front-first", "Publish the package", [
    { ...zoneQuestion, question: "Which registry?" },
  ]);
  const other = questionOf("front-other", 5);
  const needsApproval = (id: string) =>
    alsoAsking(worker(other.id, other.title, { status: "waiting" }), approvalOf(id, 9));
  using _environment = installInitiatives([coordinator, first, other]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const firstQuestion = panel.getByText("Which registry?");
  const openOther = () =>
    panel.getByRole("button", { name: `Answer: ${other.title}`, exact: true }).click();
  const pane = page.getByTestId("side-thread-pane");
  const overviewAfter = async (change: () => void) => {
    await page.getByRole("button", { name: /^Explain: Time zone/ }).click();
    await expect.element(pane).toBeVisible();
    change();
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect.element(pane).not.toBeInTheDocument();
  };
  await panel.getByRole("button", { name: "Explain", exact: true }).click();
  await expect.element(pane).toBeVisible();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect.element(firstQuestion).toBeVisible();

  await openOther();
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  await overviewAfter(() => addThread(alsoAsking(other, approvalOf("front-approval", 9))));
  await expect
    .element(panel.getByRole("button", { name: `Answer: ${first.title}`, exact: true }))
    .toBeVisible();
  await expect.element(firstQuestion).not.toBeInTheDocument();

  addThread(runningWorker(other));
  await expect.element(firstQuestion).toBeVisible();
  addThread(needsApproval("front-second"));
  await openOther();
  await expect.element(firstQuestion).not.toBeInTheDocument();
  addThread(runningWorker(other));
  await expect.element(firstQuestion).toBeVisible();
  await overviewAfter(() => addThread(needsApproval("front-third")));
  await expect.element(firstQuestion).toBeVisible();
});

it.each<{
  readonly name: string;
  /** Threads on the server; the first request of `leaves` closes. */
  readonly threads: () => ReadonlyArray<FakeThread>;
  readonly leaves: string;
  readonly elsewhere?: boolean;
}>([
  {
    name: "two approvals in one thread",
    threads: () => [alsoAsking(approvalOf("same-a"), approvalOf("same-b", 5))],
    leaves: "same-a",
  },
  {
    name: "approvals in two threads below one worker",
    threads: () => {
      const parent = parentOf("nested");
      return [
        parent,
        below(parent, approvalOf("nested-a")),
        below(parent, approvalOf("nested-b", 5)),
      ];
    },
    leaves: "nested-a",
  },
  {
    name: "approvals of two workers",
    threads: () => [approvalOf("other-a"), approvalOf("other-b", 5)],
    leaves: "other-a",
  },
  {
    name: "an approval above a question in one thread",
    threads: () => [alsoAsking(approvalOf("mixed-a"), questionOf("mixed-b", 5))],
    leaves: "mixed-a",
  },
  {
    name: "an approval above a question in another thread below the worker",
    threads: () => {
      const parent = parentOf("deep");
      return [parent, below(parent, approvalOf("deep-a")), below(parent, questionOf("deep-b", 5))];
    },
    leaves: "deep-a",
  },
  {
    name: "an approval answered elsewhere",
    threads: () => {
      const parent = parentOf("away");
      return [parent, below(parent, approvalOf("away-a")), below(parent, approvalOf("away-b", 5))];
    },
    leaves: "away-a",
    elsewhere: true,
  },
])(
  "the next request gets neither the rest of a click nor the typing: $name",
  async ({ threads, leaves, elsewhere = false }) => {
    const served = threads();
    using _environment = installInitiatives([coordinator, ...served]);
    using _server = serveInitiatives([cleanup]);
    const { app, panel } = await openOverview();
    await using _app = app;
    const approve = panel.getByRole("button", { name: "Approve", exact: true }).first();
    await expect.element(approve).toBeVisible();
    const leaving = approve.element();
    const { x, y, width, height } = leaving.getBoundingClientRect();
    const controls = () =>
      [...panel.element().querySelectorAll<HTMLElement>("[data-worker-row] button")].filter(
        ({ textContent }) => /^(Approve|Local|Server)/.test(textContent),
      );
    if (elsewhere) await panel.getByText("npm publish").first().click();
    else await approve.click();
    const answered = elsewhere ? 0 : 1;
    await vi.waitFor(() => expect(responses()).toHaveLength(answered));
    await userEvent.keyboard("x{Enter}");
    closeRequest(served.find(({ id }) => id === leaves)!);
    await vi.waitFor(() => {
      const next = controls();
      expect(leaving.isConnected).toBe(false);
      expect(next.length).toBeGreaterThan(0);
      const under = document.elementFromPoint(x + width / 2, y + height / 2);
      if (under instanceof HTMLElement) under.click();
      for (const control of next) control.click();
    });
    await userEvent.keyboard("yes{Enter}");
    expect(responses()).toHaveLength(answered);
    expect(composerText()).toBe("");
    expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);
    expect(Object.keys(useRequestResponses.getState())).toEqual([]);

    await panel.getByRole("button", { name: /^(Approve|Local)/ }).click();
    await vi.waitFor(() => expect(responses()).toHaveLength(answered + 1));
  },
);

it("a failed approval keeps typing in the panel, and an accepted one cannot be sent again", async () => {
  const release = askingWorker("retried", "Publish the package");
  let offline = true;
  using _environment = installInitiatives(
    [coordinator, release],
    undefined,
    ({ type }) => offline && type === "runtime-request.respond",
  );
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const approve = panel.getByRole("button", { name: "Approve", exact: true });
  await approve.click();
  await vi.waitFor(() => expect(responses()).toHaveLength(1));
  await userEvent.keyboard("still sending{Enter}");
  await rejectPendingCommand("The worker is offline.");
  await expect.element(panel.getByRole("alert")).toMatchTextContent(/The worker is offline\./);
  await userEvent.keyboard("failed{Enter}");
  expect(composerText()).toBe("");
  expect(responses()).toHaveLength(1);

  offline = false;
  await approve.click();
  await vi.waitFor(() =>
    expect(Object.values(useRequestResponses.getState())).toEqual([{ status: "sent" }]),
  );
  await expect.element(approve).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Approve", exact: true }).first())
    .toBeDisabled();
});

it("a request answered elsewhere leaves focus alone while the user is not in the panel", async () => {
  const dates = questionOf("unattended");
  using _environment = installInitiatives([coordinator, dates]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();
  await page.getByTestId("composer-editor").click();
  page.getByTestId("composer-editor").element().blur();
  closeRequest(dates);
  await expect.element(panel.getByRole("status")).toBeVisible();
  await userEvent.keyboard("hello");
  await vi.waitFor(() => expect(composerText()).toBe("hello"));
});

it("one approval shown twice is sent once, and both copies show that it failed", async () => {
  const release = askingWorker("release", "Publish the package");
  using _environment = installInitiatives(
    [coordinator, release],
    undefined,
    ({ type }) => type === "runtime-request.respond",
  );
  using _server = serveInitiatives([cleanup]);
  const { app, panel, show } = await openOverview();
  await using _app = app;
  const approvals = page.getByRole("region", { name: `Approval from ${release.title}` });
  await vi.waitFor(() => expect(approvals.elements()).toHaveLength(2));
  const approve = page.getByRole("button", { name: "Approve", exact: true });
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  await vi.waitFor(() => expect(responses()).toHaveLength(1));
  await expect.element(approve.nth(0)).toBeDisabled();
  await expect.element(approve.nth(1)).toBeDisabled();
  // Leaving the tab does not forget what is on its way.
  await show("Memory");
  await show("Threads");
  await vi.waitFor(() => expect(approve.elements()).toHaveLength(2));
  await expect.element(approve.nth(0)).toBeDisabled();
  await expect.element(approve.nth(1)).toBeDisabled();

  await rejectPendingCommand("The worker is offline.");
  await vi.waitFor(() =>
    expect(page.getByText("The worker is offline.").elements()).toHaveLength(2),
  );
  expect(responses()).toHaveLength(1);
});

it("a file attached in the worker's thread is shown, and not sent from the panel", async () => {
  const dates = askingWorker("attached", "Fix due-date time zones", [zoneQuestion]);
  using _environment = installInitiatives([coordinator, dates]);
  using _server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  const file = new File(["UTC"], "zones.txt", { type: "text/plain" });
  const attachment = {
    type: "file" as const,
    id: "zones-file",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [attachment.id]: {
        status: "ready",
        environmentId: ENVIRONMENT_ID,
        attachmentId: "uploaded-zones",
      },
    },
  });
  useComposerDraftStore
    .getState()
    .addFiles(questionAttachmentDraftId(ENVIRONMENT_ID, dates.id, "request-attached", "zone"), [
      attachment,
    ]);
  const typed = panel.getByRole("textbox", { name: "Your answer" });
  await userEvent.fill(typed, "UTC");
  await userEvent.keyboard("{Enter}");
  await expect.element(panel.getByText("zones.txt")).toBeVisible();
  await expect.element(panel.getByRole("button", { name: /^Submit/ })).toBeDisabled();
  expect(responses()).toEqual([]);
});

it("memory saves against the version on screen and keeps unsaved edits when it changes", async () => {
  using _environment = installInitiatives([coordinator]);
  using server = serveInitiatives([cleanup], { memory: "- Every change needs a test." });
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await show("Memory");
  const memory = panel.getByRole("textbox");
  await expect.element(memory).toHaveValue("- Every change needs a test.");
  await userEvent.fill(memory, "- My edit.");
  server.setDetails({ memory: "- A worker's note.", memoryRevision: "revision-2" });
  await expect.element(panel.getByText("MEMORY.md changed")).toBeVisible();
  await expect.element(memory).toHaveValue("- My edit.");

  await panel.getByRole("button", { name: "Reload" }).click();
  await expect.element(memory).toHaveValue("- A worker's note.");
  await userEvent.fill(memory, "");
  await panel.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      {
        method: "initiatives.saveMemory",
        input: { id: cleanup.id, text: "", expectedRevision: "revision-2" },
      },
    ]),
  );
});

it("instructions of 16,000 characters save and one more shows the limit", async () => {
  using _environment = installInitiatives([coordinator]);
  using server = serveInitiatives([cleanup], { instructions: "Never add runtime dependencies" });
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await show("Instructions");
  const instructions = panel.getByRole("textbox");
  const limit = panel.getByText("Instructions can be at most 16,000 characters.");
  await expect.element(instructions).toHaveValue("Never add runtime dependencies");
  await userEvent.fill(instructions, "x".repeat(16_001));
  await expect.element(limit).toBeVisible();
  await userEvent.fill(instructions, "x".repeat(16_000));
  await expect.element(limit).not.toBeInTheDocument();
  await panel.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      {
        method: "initiatives.setInstructions",
        input: { id: cleanup.id, instructions: "x".repeat(16_000) },
      },
    ]),
  );
});

it("a save whose connection was lost says so and keeps the edits", async () => {
  const { initiative, chat } = separateInitiative("lost-save", "Tidy the tests");
  using _environment = installInitiatives([chat]);
  using _server = serveInitiatives([initiative]);
  using _memory = answerRpc("initiatives.saveMemory", () => Effect.interrupt);
  using _instructions = answerRpc("initiatives.setInstructions", () => Effect.interrupt);
  const { app, panel, show } = await openOverview(initiative);
  await using _app = app;
  const popUp = page.getByRole("dialog").filter({ hasText: "Connection lost" });
  for (const tab of ["Memory", "Instructions"]) {
    await show(tab);
    const text = panel.getByRole("textbox", { name: `Initiative ${tab.toLowerCase()}` });
    await userEvent.fill(text, "- My edit.");
    await panel.getByRole("button", { name: "Save" }).click();
    await expect
      .element(
        popUp.getByText(
          "The connection was lost before T3 Code knew whether your changes were saved. After reconnecting, check them and save again.",
        ),
      )
      .toBeVisible();
    await expect.element(text).toHaveValue("- My edit.");
    await popUp.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(popUp).not.toBeInTheDocument();
  }
});

it("pauses, resumes and archives, and deletes only once confirmed", async () => {
  using _environment = installInitiatives([coordinator]);
  using server = serveInitiatives([cleanup]);
  const { app, panel } = await openOverview();
  await using _app = app;
  await panel.getByRole("button", { name: "Pause", exact: true }).click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  server.setList([{ ...cleanup, status: "paused" }]);
  await expect.element(panel.getByText("Paused", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Resume", exact: true }).click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  server.setList([cleanup]);
  await expect.element(panel.getByText("Active", { exact: true })).toBeVisible();

  const menu = panel.getByRole("button", { name: /^(More|Actions)/ });
  await menu.click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual(
      ["pause", "resume", "archive"].map((action) => ({
        method: "initiatives.changeStatus",
        input: { id: cleanup.id, action },
      })),
    ),
  );

  await menu.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect
    .element(confirmation.getByRole("heading", { name: 'Delete "Todo cleanup"?', exact: true }))
    .toBeVisible();
  await expect
    .element(
      confirmation.getByText(
        "Its chat, workers, tasks, instructions, memory and scheduled tasks are deleted. Git branches, worktrees and pull requests stay.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(server.calls).toHaveLength(3);

  await menu.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await confirmation.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(server.calls.slice(3)).toEqual([
      { method: "initiatives.delete", input: { id: cleanup.id } },
    ]),
  );
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/initiatives"));
});

/** An initiative of its own: a notice stays for the session, so also between this file's tests. */
const separateInitiative = (id: string, name: string) => {
  const initiative = { ...cleanup, id: ThreadId.make(id), name };
  return { initiative, chat: { ...coordinator, id: initiative.id, title: name } };
};

it("a pause that did not stop everything names what still runs until trying again works", async () => {
  const { initiative, chat } = separateInitiative("halfway", "Fix sync");
  const dates = worker("dates", "Fix due-date time zones", {}, { workerOf: initiative.id });
  using _environment = installInitiatives([chat, dates]);
  const message =
    "The initiative is paused and no new work will start, but some work may still be running. Try again to stop it.";
  using server = serveInitiatives([initiative], {
    changeStatus: () =>
      Effect.suspend(() => {
        server.setList([{ ...initiative, status: "paused" }]);
        return server.calls.length > 1
          ? Effect.succeed({ ...initiative, status: "paused" })
          : refusal({
              reason: "failed",
              message,
              cause: new Error("disk I/O error"),
              workers: [{ id: dates.id, title: dates.title, hasQueuedMessage: false }],
            });
      }),
  });
  const { app, panel } = await openOverview(initiative);
  await using _app = app;
  await panel.getByRole("button", { name: "Pause", exact: true }).click();
  const notice = page.getByRole("alert").filter({ hasText: "Pausing ran into a problem" });
  await expect.element(notice.getByText(message)).toBeVisible();
  await expect.element(notice.getByText("Running", { exact: true })).toBeVisible();
  await expect.element(notice.getByRole("button", { name: "Copy details" })).toBeVisible();
  await expect.element(notice).not.toMatchTextContent(/disk I\/O error/);

  await notice.getByRole("button", { name: dates.title, exact: true }).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath(dates.id)));
  app.router.history.push(threadPath(initiative.id));
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect.element(notice).not.toBeInTheDocument();
  expect(server.calls).toEqual(
    ["pause", "pause"].map((action) => ({
      method: "initiatives.changeStatus",
      input: { id: initiative.id, action },
    })),
  );
});

/**
 * Opens an initiative whose worker asks the user something, below where its failed pauses show.
 * `fail` answers the pause that is waiting for the server.
 */
async function openPausing(id: string) {
  const { initiative, chat } = separateInitiative(id, `Initiative ${id}`);
  const asking = askingWorker(`${id}-worker`, `Worker ${id}`, [
    { ...zoneQuestion, multiSelect: true },
  ]);
  const stack = new AsyncDisposableStack();
  stack.use(installInitiatives([chat, { ...asking, workerOf: initiative.id }]));
  const waiting: Array<(result: Effect.Effect<unknown, Error>) => void> = [];
  const server = stack.use(
    serveInitiatives([initiative], {
      changeStatus: () =>
        Effect.callback<unknown, Error>((resume) => {
          waiting.push(resume);
        }),
    }),
  );
  const { app, panel } = await openOverview(initiative);
  stack.use(app);
  const reply = async (result: Effect.Effect<unknown, Error>) => {
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    waiting.shift()!(result);
  };
  const notice = panel.getByRole("alert").filter({ hasText: "Pausing ran into a problem" });
  const retry = notice.getByRole("button", { name: "Try again" });
  /** With a cause, the failure is one to report. */
  const fail = (message: string, cause?: Error) =>
    reply(refusal({ reason: "failed", message, cause }));
  return {
    app,
    panel,
    server,
    notice,
    retry,
    fail,
    succeed: () => reply(Effect.succeed(initiative)),
    pause: panel.getByRole("button", { name: "Pause", exact: true }),
    dismiss: notice.getByRole("button", { name: "Dismiss" }),
    answer: panel.getByRole("textbox", { name: "Your answer" }),
    option: panel.getByRole("button", { name: /Local/ }),
    /** Tries the pause again, which fails with `message`, and waits until that shows. */
    failAgain: async (message: string) => {
      await retry.click();
      await fail(message);
      await expect.element(notice.getByText(message)).toBeVisible();
      await expect.element(retry).toBeEnabled();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const heightOf = (target: Locator) => target.element().getBoundingClientRect().height;

/** Makes the right panel this much wider, as dragging its edge does. */
function widenPanel(pixels: number) {
  const host = document
    .querySelector("[data-right-panel-surface-content]")
    ?.closest<HTMLElement>("[data-preview-panel-mode]");
  if (host == null) throw new Error("The right panel is closed");
  const width = host.getBoundingClientRect().width + pixels;
  host.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${width}px`);
}

/** Whether a click in the middle of `target` would reach it. */
function takesClicks(target: Locator) {
  const element = target.element();
  const { x, y, width, height } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}

/** Clicks without waiting until `target` takes clicks. */
function clickNow(target: Locator) {
  const element = target.element();
  if (element instanceof HTMLElement) element.click();
}

const attempt = (number: number) => `Pausing failed on attempt ${number}.`;
const LONG_FAILURE = "The initiative is paused, but some work may still be running. "
  .repeat(4)
  .trim();

it("a request the failure notice moves ignores clicks for a moment", async () => {
  await using opened = await openPausing("moving");
  const { panel, notice, option, pause, retry, dismiss, fail } = opened;
  const pressed = () => option.element().getAttribute("aria-pressed");
  const movedBy = async (change: () => Promise<unknown>) => {
    // Playwright waits until the option takes clicks, which also ends the guard of the last move.
    await option.click();
    await expect.element(option).toHaveAttribute("aria-pressed", "true");
    const top = option.element().getBoundingClientRect().top;
    await change();
    await vi.waitFor(() => {
      expect(option.element().getBoundingClientRect().top).not.toBe(top);
      expect(takesClicks(option)).toBe(false);
      clickNow(option);
    });
    expect(pressed()).toBe("true");
    await option.click();
    await expect.element(option).toHaveAttribute("aria-pressed", "false");
  };

  await movedBy(async () => {
    await pause.click();
    await fail(attempt(1));
  });
  const short = heightOf(notice);
  await movedBy(async () => {
    await retry.click();
    await fail(LONG_FAILURE);
  });
  expect(heightOf(notice)).toBeGreaterThan(short);
  await movedBy(async () => {
    await retry.click();
    await fail(attempt(2));
  });
  expect(heightOf(notice)).toBe(short);
  await movedBy(() => dismiss.click());
  await expect.element(panel.getByRole("alert")).not.toBeInTheDocument();
});

it.each([
  { id: "same", again: "in the same way", messages: [attempt(1), attempt(1), attempt(1)] },
  {
    id: "alike",
    again: "with a message of the same height",
    messages: [attempt(2), attempt(3), attempt(4)],
  },
])("a request takes clicks at once when pausing fails again $again", async ({ id, messages }) => {
  await using opened = await openPausing(id);
  const { notice, option, pause, fail, failAgain } = opened;
  await pause.click();
  await fail(attempt(1));
  await expect.element(notice.getByText(attempt(1))).toBeVisible();
  // Playwright waits until the option takes clicks again.
  await option.click();
  const height = heightOf(notice);
  const { top } = option.element().getBoundingClientRect();
  let pressed = true;
  for (const message of messages) {
    await failAgain(message);
    expect(takesClicks(option)).toBe(true);
    clickNow(option);
    pressed = !pressed;
    await expect.element(option).toHaveAttribute("aria-pressed", String(pressed));
    expect(heightOf(notice)).toBe(height);
    expect(option.element().getBoundingClientRect().top).toBe(top);
  }
});

it("failures that keep coming without moving a request do not keep it from taking clicks", async () => {
  await using opened = await openPausing("repeating");
  const { notice, option, pause, fail, failAgain } = opened;
  await expect.element(option).toBeVisible();
  await pause.click();
  await fail(attempt(1));
  await expect.element(notice.getByText(attempt(1))).toBeVisible();
  const height = heightOf(notice);
  let failures = 1;
  // Each round takes less than the moment after a move, so only the first notice may block it.
  await vi.waitFor(
    async () => {
      failures += 1;
      await failAgain(attempt((failures % 9) + 1));
      expect(heightOf(notice)).toBe(height);
      expect(takesClicks(option)).toBe(true);
    },
    { timeout: 5_000 },
  );
});

it("resizing the panel does not keep a request from taking clicks, nor does the next failure", async () => {
  await using opened = await openPausing("resized");
  const { notice, option, pause, fail, failAgain } = opened;
  await pause.click();
  await fail(LONG_FAILURE);
  await expect.element(notice.getByText(LONG_FAILURE)).toBeVisible();
  // Playwright waits until the option takes clicks again.
  await option.click();
  const height = heightOf(notice);
  widenPanel(-110);
  // Observers hear of a resize in the order they were made, so the app has when this one does.
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(notice.element());
  });
  expect(heightOf(notice)).toBeGreaterThan(height);
  expect(takesClicks(option)).toBe(true);

  await failAgain(LONG_FAILURE);
  expect(takesClicks(option)).toBe(true);
});

it("copying the details does not move a request", async () => {
  await using opened = await openPausing("copying");
  const { notice, option, pause, retry, fail } = opened;
  using _writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await pause.click();
  // Long enough to take all the width there is, which the buttons then share.
  await fail(LONG_FAILURE, new Error("disk I/O error"));
  const copy = notice.getByRole("button", { name: "Copy details", exact: true });
  await expect.element(copy).toBeVisible();
  const boxOf = (target: Locator) => target.element().getBoundingClientRect();
  // Just too narrow for both buttons on one row, so a button that shrinks would join the other.
  const row = retry.element().parentElement!;
  const gap = boxOf(copy).left - boxOf(retry).right;
  const needed = boxOf(retry).width + gap + boxOf(copy).width;
  widenPanel(needed - 2 - row.getBoundingClientRect().width);
  await vi.waitFor(() => expect(boxOf(copy).top).toBeGreaterThan(boxOf(retry).bottom));
  const layout = () => ({ height: heightOf(notice), top: boxOf(option).top });
  const before = layout();

  await copy.click();
  await expect.element(notice.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(layout()).toEqual(before);
  await expect.element(copy).toBeVisible();
  expect(layout()).toEqual(before);
});

it.each([
  { where: "an answer in the panel", inPanel: true },
  { where: "a message to the coordinator", inPanel: false },
])("a failure notice does not interrupt typing $where", async ({ inPanel }) => {
  await using opened = await openPausing(inPanel ? "typing-answer" : "typing-message");
  const { panel, server, notice, answer, pause, retry, fail } = opened;
  const field = inPanel ? answer : page.getByTestId("composer-editor");
  await expect.element(panel.getByText(zoneQuestion.question)).toBeVisible();

  await pause.click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  await field.click();
  await userEvent.keyboard("a");
  await fail(attempt(1));
  await expect.element(notice.getByText(attempt(1))).toBeVisible();
  await userEvent.keyboard("b");
  await expect.element(field).toHaveFocus();

  await retry.click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  await field.click();
  await userEvent.keyboard("{End}c");
  await fail(LONG_FAILURE);
  await expect.element(notice.getByText(LONG_FAILURE)).toBeVisible();
  await userEvent.keyboard("d");
  await expect.element(field).toHaveFocus();
  await (inPanel
    ? expect.element(answer).toHaveValue("abcd")
    : vi.waitFor(() => expect(composerText()).toBe("abcd")));
});

it.each([
  { id: "keys-dismiss", key: "Dismiss", outcome: "removes the notice" },
  { id: "keys-works", key: "Try again", outcome: "works" },
  { id: "keys-fails", key: "Try again", outcome: "fails again" },
])("keys typed after $key, which $outcome, stay in the panel", async ({ id, key, outcome }) => {
  await using opened = await openPausing(id);
  const { panel, server, notice, answer, option, pause, retry, dismiss, fail, succeed } = opened;
  await expect.element(answer).toBeVisible();
  await pause.click();
  await fail(attempt(1));
  const control = key === "Dismiss" ? dismiss : retry;
  await expect.element(control).toBeEnabled();
  control.element().focus();
  const typeOn = async () => {
    await vi.waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(panel.element().contains(document.activeElement)).toBe(true);
    });
    await userEvent.keyboard("hello");
    expect(composerText()).toBe("");
    await expect.element(answer).toHaveValue("");
    await expect.element(option).toHaveAttribute("aria-pressed", "false");
  };
  await userEvent.keyboard("{Enter}");
  if (key === "Try again") {
    await vi.waitFor(() => expect(server.calls).toHaveLength(2));
    await expect.element(retry).toBeDisabled();
    await typeOn();
    await (outcome === "works" ? succeed() : fail(attempt(2)));
  }
  await (outcome === "fails again"
    ? expect.element(notice.getByText(attempt(2))).toBeVisible()
    : expect.element(notice).not.toBeInTheDocument());
  await typeOn();
  expect(responses()).toEqual([]);
});

it("a pause that fails after the user left the Overview says so in a pop-up", async () => {
  await using opened = await openPausing("left");
  const { app, server, notice, pause, fail } = opened;
  await pause.click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  app.router.history.push("/initiatives");
  await expect.element(pause).not.toBeInTheDocument();
  await fail(attempt(1));
  const popUp = page.getByRole("dialog").filter({ hasText: attempt(1) });
  await expect.element(popUp.getByText("Pausing ran into a problem")).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
});

it("leaving the Overview during an archive and returning keeps its actions off, and a failure shows once", async () => {
  const { initiative, chat } = separateInitiative("returning", "Trim the bundle");
  using _environment = installInitiatives([chat]);
  const reply = Promise.withResolvers<Effect.Effect<unknown, Error>>();
  using server = serveInitiatives([initiative], {
    changeStatus: () => Effect.flatten(Effect.promise(() => reply.promise)),
  });
  const { app, panel } = await openOverview(initiative);
  await using _app = app;
  const pause = panel.getByRole("button", { name: "Pause", exact: true });
  const more = panel.getByRole("button", { name: "More actions" });
  await more.click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));

  app.router.history.push("/initiatives");
  await expect.element(pause).not.toBeInTheDocument();
  app.router.history.back();
  await expect.element(pause).toBeDisabled();
  await expect.element(more).toBeDisabled();

  const message = "The archive failed.";
  reply.resolve(refusal({ reason: "failed", message }));
  await expect.element(panel.getByText(message)).toBeVisible();
  await expect.element(pause).toBeEnabled();
  expect(page.getByText(message).elements()).toHaveLength(1);
});

it("a failed resume, unarchive or delete shows the server's reason", async () => {
  const paused = separateInitiative("resumed", "Drop old Node versions");
  const archived = separateInitiative("shelved", "Rewrite the parser");
  using _environment = installInitiatives([paused.chat, archived.chat]);
  const message = (action: string) => `The initiative could not be changed: ${action}.`;
  using _server = serveInitiatives(
    [
      { ...paused.initiative, status: "paused" },
      { ...archived.initiative, status: "archived" },
    ],
    { changeStatus: ({ action }) => refusal({ reason: "failed", message: message(action) }) },
  );
  using _deleting = answerRpc("initiatives.delete", () =>
    refusal({ reason: "failed", message: message("delete") }),
  );
  await using app = await openDesktopApp("/initiatives");
  const failure = async (title: string, action: string) => {
    const notification = page.getByRole("dialog").filter({ hasText: message(action) });
    await expect.element(notification.getByText(title, { exact: true })).toBeVisible();
  };
  const archivedName = archived.initiative.name;
  await main()
    .getByRole("button", { name: `Unarchive ${archivedName}` })
    .click();
  await failure("Unarchiving ran into a problem", "unarchive");
  await main()
    .getByRole("button", { name: `Delete ${archivedName}` })
    .click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Confirm" }).click();
  await failure("Deleting ran into a problem", "delete");
  await main().getByText(paused.initiative.name, { exact: true }).click();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(threadPath(paused.initiative.id)),
  );
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await failure("Resuming ran into a problem", "resume");
});

it("a blocked archive names every worker to clear and stays until dismissed", async () => {
  const { initiative, chat } = separateInitiative("blocked", "Ship the beta");
  const dates = worker("dates", "Fix due-date time zones", {}, { workerOf: initiative.id });
  const notes = worker("notes", "Write the release notes", {}, { workerOf: initiative.id });
  using _environment = installInitiatives([chat, dates, notes]);
  const message =
    "The initiative was not archived. It is still active, but some of its work may have been stopped. Some workers are still running or have a queued message. Stop them and remove the queued messages, then archive again.";
  using server = serveInitiatives([initiative], {
    changeStatus: () =>
      refusal({
        reason: "failed",
        message,
        workers: [
          { id: dates.id, title: dates.title, hasQueuedMessage: false },
          { id: notes.id, title: notes.title, hasQueuedMessage: true },
        ],
      }),
  });
  const { app, panel } = await openOverview(initiative);
  await using _app = app;
  await panel.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  const notice = page.getByRole("alert").filter({ hasText: "Archiving ran into a problem" });
  await expect.element(notice.getByText(message)).toBeVisible();
  await expect
    .element(notice)
    .toMatchTextContent(
      /Fix due-date time zones\s*Running.*Write the release notes\s*Queued message/s,
    );
  await expect
    .element(notice.getByRole("button", { name: "Copy details" }))
    .not.toBeInTheDocument();
  await notice.getByRole("button", { name: "Try again" }).click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual(
      ["archive", "archive"].map((action) => ({
        method: "initiatives.changeStatus",
        input: { id: initiative.id, action },
      })),
    ),
  );
  await expect.element(notice.getByRole("button", { name: "Dismiss" })).toBeEnabled();

  await notice.getByRole("button", { name: notes.title, exact: true }).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(threadPath(notes.id)));
  app.router.history.push(threadPath(initiative.id));
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});

it("a pause whose connection was lost says to check the initiative's status", async () => {
  const { initiative, chat } = separateInitiative("lost", "Tidy the docs");
  using _environment = installInitiatives([chat]);
  using server = serveInitiatives([initiative], {
    changeStatus: () => (server.calls.length > 1 ? Effect.succeed(initiative) : Effect.interrupt),
  });
  const { app, panel } = await openOverview(initiative);
  await using _app = app;
  const pause = panel.getByRole("button", { name: "Pause", exact: true });
  await pause.click();
  const notice = page.getByRole("alert").filter({ hasText: "Connection lost" });
  await expect
    .element(
      notice.getByText(
        "The connection was lost before T3 Code knew the result. After reconnecting, check the initiative's status.",
      ),
    )
    .toBeVisible();
  await expect.element(notice.getByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  await pause.click();
  await expect.element(notice).not.toBeInTheDocument();
});

it.each([
  {
    chat: "an initiative's chat",
    id: "busy-coordinator",
    refused:
      "This chat runs an initiative that is still working. Archive it from the initiative's Overview, which stops the work first.",
  },
  {
    chat: "an ordinary chat",
    id: "busy-ordinary",
    refused: "Cannot archive while the provider is active.",
  },
])("the sidebar says why $chat that is working cannot be archived", async ({ id, refused }) => {
  const { initiative, chat } = separateInitiative("busy-coordinator", "Speed up startup");
  const ordinary = { ...threadWithHistory("busy-ordinary", 1), title: "Ordinary chat" };
  using _environment = installInitiatives([chat, ordinary]);
  using _server = serveInitiatives([initiative]);
  await using _app = await openDesktopApp(threadPath(ordinary.id), () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: AT,
      confirmThreadArchive: true,
    }),
  );
  const archived = id === ordinary.id ? ordinary : chat;
  const row = page.getByTestId("sidebar-row-card").filter({ hasText: archived.title });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Archive/ }).click();
  const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Confirm" });
  await expect.element(confirm).toBeVisible();
  // The menu offers no archive for a busy chat, but this one starts working behind the question.
  const running = RunId.make(`${id}-run`);
  addThread({
    ...archived,
    shell: { ...archived.shell, status: "running", latestRunId: running, activeRunId: running },
  });
  await confirm.click();
  await expect.element(page.getByText(refused)).toBeVisible();
  expect(dispatchedCommands().filter(({ type }) => type === "thread.archive")).toEqual([]);
});

const INITIATIVE_IS_LOST =
  /Its chat, workers, tasks, instructions, memory and scheduled tasks are deleted\./;
const deletions = (server: ReturnType<typeof serveInitiatives>) => [
  ...dispatchedCommands().filter(({ type }) => type === "thread.delete"),
  ...server.calls.filter(({ method }) => method === "initiatives.delete"),
];

it("hides inline Settle only on the initiative row beside an ordinary chat", async () => {
  const ordinary = { ...threadWithHistory("ordinary", 1), title: "Ordinary chat" };
  using _environment = installInitiatives([coordinator, ordinary]);
  using _server = serveInitiatives([cleanup]);
  await using _app = await openDesktopApp(threadPath(ordinary.id));
  const row = (title: string) => page.getByTestId("sidebar-row-card").filter({ hasText: title });
  const initiative = row(cleanup.name);
  await expect.element(initiative.getByRole("img", { name: "Initiative" })).toBeVisible();
  const settle = { name: "Settle thread", exact: true };
  await userEvent.hover(initiative);
  await expect.element(initiative.getByRole("button", { name: "Snooze thread" })).toBeVisible();
  await expect.element(initiative.getByRole("button", settle)).not.toBeInTheDocument();
  await userEvent.hover(row(ordinary.title));
  await expect.element(row(ordinary.title).getByRole("button", settle)).toBeVisible();
});

it("the sidebar says what deleting an initiative's chat loses, and only for that chat", async () => {
  const ordinary = { ...threadWithHistory("ordinary", 1), title: "Ordinary chat" };
  using _environment = installInitiatives([coordinator, ordinary]);
  using server = serveInitiatives([cleanup]);
  await using _app = await openDesktopApp(threadPath(ordinary.id));
  await expect
    .element(page.getByRole("button", { name: /^Todo cleanup, Initiative,/ }))
    .toBeVisible();
  await expect.element(page.getByRole("img", { name: "Initiative" })).toBeVisible();
  const askToDelete = async (title: string) => {
    const row = page.getByTestId("sidebar-row-card").filter({ hasText: title });
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Delete/ }).click();
  };
  const confirmation = page.getByRole("alertdialog");
  await askToDelete(ordinary.title);
  await expect
    .element(
      confirmation.getByRole("heading", { name: 'Delete thread "Ordinary chat"?', exact: true }),
    )
    .toBeVisible();
  await expect
    .element(
      confirmation.getByText("This permanently clears conversation history for this thread.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect.element(confirmation).not.toBeInTheDocument();

  await askToDelete(cleanup.name);
  await expect.element(confirmation).toMatchTextContent(INITIATIVE_IS_LOST);
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(deletions(server)).toEqual([]);
});

it("the chat menu confirms deleting an initiative even when thread deletes are not confirmed", async () => {
  // A chat of its own: commands to one thread run in order, also across this file's tests.
  const docs = { ...cleanup, id: ThreadId.make("docs"), name: "Write the docs" };
  using _environment = installInitiatives([{ ...coordinator, id: docs.id, title: docs.name }]);
  using server = serveInitiatives([docs]);
  // Deleting a thread first looks up its provider sessions to stop them.
  using _sessions = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ providerSessions: [] }),
  );
  await using _app = await openDesktopApp(threadPath(docs.id), () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: AT,
      confirmThreadDelete: false,
    }),
  );
  await main().getByRole("button", { name: "Thread actions for Write the docs" }).click();
  await page.getByRole("menuitem", { name: /^Delete/ }).click();
  const confirmation = page.getByRole("alertdialog");
  await vi.waitFor(() =>
    expect(confirmation.elements().length + deletions(server).length).toBeGreaterThan(0),
  );
  expect(deletions(server)).toEqual([]);
  await expect.element(confirmation).toMatchTextContent(INITIATIVE_IS_LOST);
  await confirmation.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() => expect(deletions(server)).toHaveLength(1));
});

const dailyTask: ScheduledTask = {
  id: ScheduledTaskId.make("daily"),
  title: "Morning summary",
  prompt: "Summarize what is left",
  enabled: true,
  schedule: { type: "interval", everyMs: 86_400_000 },
  projectId: TODO_CLI,
  threadId: cleanup.id,
  threadMode: "continue",
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: AT,
  updatedAt: AT,
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

it("the scheduled tasks tab adds, edits, turns off and deletes only this chat's tasks", async () => {
  using _environment = installInitiatives([coordinator]);
  using _server = serveInitiatives([cleanup]);
  using answers = new DisposableStack();
  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  for (const method of [
    WS_METHODS.scheduledTasksUpsert,
    WS_METHODS.scheduledTasksSetEnabled,
    WS_METHODS.scheduledTasksDelete,
  ]) {
    answers.use(
      answerRpc(method, (input: unknown) => {
        calls.push({ method, input });
        return Effect.succeed({ task: dailyTask });
      }),
    );
  }
  answers.defer(() => scheduledTasks.update(() => NO_TASKS));
  scheduledTasks.update(() => ({
    tasks: [
      { ...dailyTask, id: ScheduledTaskId.make("other"), title: "Unrelated", threadId: null },
      dailyTask,
    ],
    timeZone: "UTC",
  }));
  answers.use(
    answerRpc(WS_METHODS.vcsListRefs, () =>
      Effect.succeed({
        refs: [],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      }),
    ),
  );
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await show("Scheduled tasks");
  await expect.element(panel.getByText("Morning summary")).toBeVisible();
  await expect.element(panel.getByText("Unrelated")).not.toBeInTheDocument();

  await panel.getByRole("button", { name: /^New/ }).click();
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Evening check");
  await userEvent.fill(
    page.getByRole("textbox", { name: "Prompt", exact: true }),
    "Check open pull requests",
  );
  await page.getByRole("button", { name: "Create task" }).click();
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toMatchObject({
    method: WS_METHODS.scheduledTasksUpsert,
    input: {
      title: "Evening check",
      prompt: "Check open pull requests",
      projectId: TODO_CLI,
      threadId: cleanup.id,
      threadMode: "continue",
    },
  });

  await panel.getByRole("button", { name: "Actions for Morning summary" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Weekly summary");
  await page.getByRole("button", { name: "Save task" }).click();
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toMatchObject({
    method: WS_METHODS.scheduledTasksUpsert,
    input: { id: dailyTask.id, title: "Weekly summary", threadId: cleanup.id },
  });

  await panel.getByRole("switch", { name: "Enable Morning summary" }).click();
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  await panel.getByRole("button", { name: "Actions for Morning summary" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(calls.slice(2)).toEqual([
      {
        method: WS_METHODS.scheduledTasksSetEnabled,
        input: { id: dailyTask.id, enabled: false },
      },
      { method: WS_METHODS.scheduledTasksDelete, input: { id: dailyTask.id } },
    ]),
  );
});

it("the Linear tab needs a server that has it, says what differs, and unlinks only once confirmed", async () => {
  using _server = serveInitiatives([cleanup]);
  {
    using _environment = installInitiatives([coordinator]);
    const { app, panel } = await openOverview();
    await using _app = app;
    await expect.element(panel.getByRole("button", { name: "Memory", exact: true })).toBeVisible();
    await expect
      .element(panel.getByRole("button", { name: "Linear", exact: true }))
      .not.toBeInTheDocument();
  }

  const flag = (taskId: string, key: string, title: string) => ({
    taskId,
    key,
    title,
    linkId: "link-1",
    updatedAt: AT,
  });
  const project = {
    linkId: "link-1",
    id: "website",
    name: "Website relaunch",
    url: "https://linear.app/acme/project/website",
    accountId: null,
    issueCount: 24,
    notAdded: 3,
    lastReadAt: AT,
    refreshing: false,
    failure: null as { readonly kind: string; readonly retryAt: string | null } | null,
    flagged: [
      { ...flag("task-14", "ENG-14", "Fix sign-in"), differs: true, mark: null },
      { ...flag("task-15", "ENG-15", "Sort by date"), differs: false, mark: "moved" },
      { ...flag("task-16", "ENG-16", "Old banner"), differs: false, mark: "archived" },
      { ...flag("task-17", "ENG-17", "Dark mode"), differs: false, mark: "deleted" },
      { ...flag("task-18", "ENG-18", "Search"), differs: false, mark: "not-visible" },
    ],
    flaggedCount: 5,
    removes: 20,
    keeps: 7,
    reopens: 2,
  };
  const status = liveValue({ agentWritesAllowed: false, project });
  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  using answers = new DisposableStack();
  answers.use(answerRpc("initiativeLinear.subscribe", status.subscribe));
  for (const [method, reply] of Object.entries({
    "initiativeLinear.setAgentWrites": {},
    "initiativeLinear.useText": {},
    "initiativeLinear.refresh": {},
    "initiativeLinear.link": { added: 0, notAdded: 3 },
    "initiativeLinear.unlink": { removed: 20, kept: 7 },
  })) {
    answers.use(
      answerRpc(method, (input: unknown) => {
        calls.push({ method, input });
        return Effect.succeed(reply);
      }),
    );
  }
  const account = {
    tracker: "linear",
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
    connected: true,
    account: "me@acme.test",
    detail: null,
    workspace: "acme",
    scopes: [],
  };
  answers.use(
    answerRpc(WS_METHODS.issueTrackersList, () =>
      Effect.succeed({ trackers: [account], bindings: {} }),
    ),
  );
  const changes = () => calls.filter(({ method }) => method !== "initiativeLinear.refresh");
  using _environment = installInitiatives([coordinator], undefined, undefined, {
    initiativeLinear: true,
  });
  const { app, panel, show } = await openOverview();
  await using _app = app;
  const tabs = panel.getByRole("group", { name: "Initiative section" }).getByRole("button");
  expect(tabs.elements().map(({ textContent }) => textContent)).toEqual([
    "Threads",
    "Memory",
    "Instructions",
    "Scheduled tasks",
    "Linear",
  ]);
  await show("Linear");
  const allow = panel.getByRole("switch", { name: "Let agents change Linear" });
  await expect.element(allow).not.toBeChecked();
  const off = panel.getByText(/^Off: T3's own tools can't create/);
  const on = panel.getByText(
    "On: this initiative's agents can create, change and comment on Linear issues through T3's own tools.",
    { exact: true },
  );
  const limits = panel.getByText(
    /^T3 can't stop an agent that has its own access to Linear, .* when a branch or pull request names them\.$/,
  );
  for (const text of [off, limits]) await expect.element(text).toBeVisible();
  await expect.element(on).not.toBeInTheDocument();
  await allow.click();
  await vi.waitFor(() =>
    expect(changes()).toEqual([
      {
        method: "initiativeLinear.setAgentWrites",
        input: { initiativeId: cleanup.id, allowed: true },
      },
    ]),
  );
  status.update((current) => ({ ...current, agentWritesAllowed: true }));
  await expect.element(allow).toBeChecked();
  for (const text of [on, limits]) await expect.element(text).toBeVisible();
  await expect.element(off).not.toBeInTheDocument();

  await expect
    .element(panel.getByRole("link", { name: "Open in Linear" }))
    .toHaveAttribute("href", project.url);
  for (const text of [
    "3 issues weren't added because an initiative holds 500 tasks.",
    "Different text than Linear",
    "No longer in this project",
    "Archived in Linear",
    "Deleted in Linear",
    "Deleted in Linear, or hidden from this key",
  ]) {
    await expect.element(panel.getByText(text, { exact: true })).toBeVisible();
  }
  // Only the one whose text differs offers it.
  await panel.getByRole("button", { name: "Use Linear's text" }).click();
  await vi.waitFor(() =>
    expect(changes().slice(1)).toEqual([
      {
        method: "initiativeLinear.useText",
        input: {
          initiativeId: cleanup.id,
          taskId: "task-14",
          linkId: "link-1",
          updatedAt: AT,
        },
      },
    ]),
  );

  const unreadable =
    "Linear's answer couldn't be read. T3 Code tries again by itself, or select Refresh.";
  for (const [kind, text] of [
    ["not-connected", "Linear isn't connected. Connect it in Settings."],
    [
      "account-missing",
      "The Linear account used for this link is no longer saved. Choose another account.",
    ],
    ["key-rejected", "Linear rejected the saved API key. Replace it in Settings."],
    [
      "not-found",
      "The project was deleted in Linear, or this key can't see it. Your tasks didn't change. Check your access in Linear, or unlink the project.",
    ],
    [
      "no-access",
      "This Linear key isn't allowed to read the project. Ask for access, or use another key.",
    ],
    [
      "unavailable",
      "T3 Code couldn't reach Linear, or Linear had a problem. T3 Code tries again by itself, or select Refresh.",
    ],
    ["unexpected", unreadable],
    ["a-kind-of-a-newer-server", unreadable],
  ] as const) {
    status.update((current) => ({
      ...current,
      project: { ...project, failure: { kind, retryAt: null } },
    }));
    await expect.element(panel.getByText(text, { exact: true })).toBeVisible();
    if (kind !== "account-missing") continue;
    await panel.getByRole("button", { name: "Choose account" }).click();
    await page.getByRole("button", { name: "Use this account" }).click();
    await vi.waitFor(() =>
      expect(changes().slice(2)).toEqual([
        {
          method: "initiativeLinear.link",
          input: {
            initiativeId: cleanup.id,
            projectId: "website",
            accountId: null,
            replacesLinkId: "link-1",
          },
        },
      ]),
    );
  }
  status.update((current) => ({ ...current, project }));

  await panel.getByRole("button", { name: "Unlink", exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect
    .element(confirmation)
    .toMatchTextContent(
      /Unlink Website relaunch\?.*20 tasks nobody changed will be removed\. 7 tasks stay\. Nothing changes in Linear\..*2 tasks that Linear had closed go back to To do\./,
    );
  expect(changes()).toHaveLength(3);
  await confirmation.getByRole("button", { name: /^(Unlink|Confirm)$/ }).click();
  await vi.waitFor(() =>
    expect(changes().slice(3)).toEqual([
      {
        method: "initiativeLinear.unlink",
        input: { initiativeId: cleanup.id, linkId: "link-1" },
      },
    ]),
  );
});

type Suggestion = NonNullable<InitiativeLinearSuggestionDetails>;
const POST_URL = "https://linear.app/acme/issue/ENG-14#comment-1";
const suggestion = (id: string, change: Partial<Suggestion> = {}): Suggestion => ({
  id,
  kind: "issue",
  key: "ENG-14",
  title: "Fix sign-in",
  url: "https://linear.app/acme/issue/ENG-14",
  stateName: "In Progress",
  health: null,
  preview: "Sign-in works again.",
  body: "Sign-in works again.",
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
  ...change,
});
const SAM = { id: "org-acme:user-sam", name: "Sam Doe", workspace: "Acme" };
const JO = { id: "org-acme:user-jo", name: "Jo Park", workspace: "Acme" };

/** An initiative with a linked project, whose suggestions the server keeps and posts. */
function serveSuggestions(...initial: ReadonlyArray<Suggestion>) {
  const saved = liveValue(initial);
  let current = initial;
  const update = (change: (all: ReadonlyArray<Suggestion>) => ReadonlyArray<Suggestion>) => {
    current = saved.update(change);
  };
  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  const refuse = (error: ConstructorParameters<typeof InitiativeLinearSuggestionError>[0]) =>
    Effect.fail(new InitiativeLinearSuggestionError(error));
  const change = (id: string, next: Partial<Suggestion>) =>
    update((all) =>
      all.map((draft) =>
        draft.id === id ? { ...draft, revision: draft.revision + 1, ...next } : draft,
      ),
    );
  type Refusal = Effect.Effect<
    never,
    InitiativeLinearSuggestionError | EnvironmentRpcUnavailableError
  >;
  const server = {
    calls: (method: string) =>
      calls.filter((call) => call.method === method).map(({ input }) => input),
    asked: calls,
    refuse,
    change,
    /** Replaces every suggestion, as when others are waiting now. */
    show: (...drafts: ReadonlyArray<Suggestion>) => update(() => drafts),
    poster: SAM,
    warnings: [] as NonNullable<InitiativeLinearSuggestionCheck["target"]>["warnings"],
    otherPoster: false,
    /** What Linear says about the place, where that isn't what the list says. */
    inLinear: {} as Partial<Pick<Suggestion, "key" | "title" | "stateName">>,
    beforeCheck: Effect.void as Effect.Effect<void, InitiativeLinearSuggestionError>,
    beforeEdit: Effect.void as Effect.Effect<void, EnvironmentRpcUnavailableError>,
    /** What happens instead of the post or dismissal, once. */
    instead: null as (() => Refusal) | null,
    [Symbol.dispose]: () => answers.dispose(),
  };
  const answers = new DisposableStack();
  const answer = <Input,>(method: string, reply: (input: Input) => unknown) =>
    answers.use(
      answerRpc(`initiativeLinearSuggestions.${method}`, (input: Input) => {
        calls.push({ method, input });
        return reply(input);
      }),
    );
  /** Does it if the caller saw the latest version. */
  const onLatest = <A,>(
    input: { readonly id: string; readonly revision: number },
    act: (draft: Suggestion) => Effect.Effect<A> | Refusal,
  ) =>
    Effect.suspend(() => {
      const draft = current.find(({ id }) => id === input.id);
      return draft === undefined || draft.revision !== input.revision
        ? refuse({ reason: "changed", message: "This suggestion changed." })
        : act(draft);
    });
  /** The same, unless something happens instead. */
  const unlessInstead =
    <A,>(act: (draft: Suggestion) => Effect.Effect<A>) =>
    (draft: Suggestion): Effect.Effect<A> | Refusal => {
      const { instead } = server;
      server.instead = null;
      return instead === null ? act(draft) : instead();
    };
  const listItem = ({ body: _, ...item }: Suggestion) => item;
  answer("subscribe", () =>
    Stream.map(saved.subscribe(), (all) => ({
      waiting: all.filter(({ closedAt }) => closedAt === null).map(listItem),
      closed: all.filter(({ closedAt }) => closedAt !== null).map(listItem),
    })),
  );
  answer("subscribeDetails", ({ id }: { readonly id: string }) =>
    Stream.map(saved.subscribe(), (all) => all.find((draft) => draft.id === id) ?? null),
  );
  answer("check", ({ id }: { readonly id: string }) =>
    Effect.suspend(() => server.beforeCheck).pipe(
      Effect.map((): InitiativeLinearSuggestionCheck => {
        const { key, title, url, stateName } = current.find((draft) => draft.id === id)!;
        const { poster, warnings, otherPoster, inLinear } = server;
        const target = { key, title, url, stateName, warnings, ...inLinear };
        return { poster, target, otherPoster };
      }),
    ),
  );
  answer("edit", (input: InitiativeLinearSuggestionEditInput) =>
    Effect.andThen(
      Effect.suspend(() => server.beforeEdit),
      onLatest(input, ({ id, revision }) =>
        Effect.sync(() => {
          const { body, health } = input;
          change(id, { body, health, preview: body, edited: true });
          return { revision: revision + 1 };
        }),
      ),
    ),
  );
  answer("post", (input: InitiativeLinearSuggestionPostInput) =>
    onLatest(
      input,
      unlessInstead(({ id }) =>
        Effect.sync(() => {
          change(id, { status: "posted", postUrl: POST_URL, closedAt: AT, mayBePosted: false });
          return { url: POST_URL };
        }),
      ),
    ),
  );
  answer("dismiss", (input: { readonly id: string; readonly revision: number }) =>
    onLatest(
      input,
      unlessInstead(({ id }) =>
        Effect.sync(() => change(id, { status: "dismissed", closedAt: AT })),
      ),
    ),
  );
  answer("restore", (input: { readonly id: string; readonly revision: number }) =>
    onLatest(input, ({ id }) => Effect.sync(() => change(id, { status: "open", closedAt: null }))),
  );
  const project = {
    linkId: "link-1",
    id: "website",
    name: "Website relaunch",
    url: "https://linear.app/acme/project/website",
    accountId: null,
    issueCount: 24,
    notAdded: 0,
    lastReadAt: AT,
    refreshing: false,
    failure: null,
    flagged: [],
    flaggedCount: 0,
    removes: 0,
    keeps: 24,
    reopens: 0,
  };
  const status = liveValue({ agentWritesAllowed: false, project });
  answers.use(answerRpc("initiativeLinear.subscribe", status.subscribe));
  answers.use(answerRpc("initiativeLinear.refresh", () => Effect.succeed({})));
  return server;
}

const installSuggestions = () =>
  installInitiatives([coordinator], [CODEX_PROVIDER], () => false, {
    initiativeLinear: true,
    initiativeLinearSuggestions: true,
  });

/** The Linear tab's suggestions. Only one is open at a time in these tests. */
const suggestionsIn = (panel: Locator) => {
  const button = (name: string | RegExp) => panel.getByRole("button", { name, exact: true });
  const text = panel.getByRole("textbox", { name: "Text to post" });
  return {
    button,
    text,
    post: button("Post to Linear"),
    says: (words: string | RegExp) => expect.element(panel).toMatchTextContent(words),
    open: async (name = /^Comment on ENG-14 Fix sign-in/) => {
      await expect.element(button(name)).toBeVisible();
      if (text.elements().length === 0) await button(name).click();
      await expect.element(text).toBeVisible();
    },
    /** Not shown, or shown and off. */
    off: (name: string | RegExp) =>
      vi.waitFor(() => {
        for (const element of button(name).elements()) {
          expect((element as HTMLButtonElement).disabled).toBe(true);
        }
      }),
    readOnly: () => vi.waitFor(() => expect(text.element().matches(":read-only")).toBe(true)),
  };
};

it("a suggested Linear update shows up by itself, and a click posts exactly what is on screen", async () => {
  using _initiatives = serveInitiatives([cleanup]);
  using server = serveSuggestions(suggestion("early"));
  {
    using _environment = installInitiatives([coordinator], [CODEX_PROVIDER], () => false, {
      initiativeLinear: true,
    });
    const { app, panel, show } = await openOverview();
    await using _app = app;
    await show("Linear");
    await expect
      .element(panel.getByRole("switch", { name: "Let agents change Linear" }))
      .toBeVisible();
    await expect.element(panel).not.toMatchTextContent(/Suggested updates/);
    expect(server.asked).toEqual([]);
  }

  server.show();
  using _environment = installSuggestions();
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await expect.element(panel.getByRole("button", { name: "Linear", exact: true })).toBeVisible();
  const comment = suggestion("comment");
  const update = suggestion("update", {
    kind: "project",
    key: null,
    title: "Website relaunch",
    stateName: null,
    body: "6 of 9 issues are done.",
    preview: "6 of 9 issues are done.",
    health: "atRisk",
  });
  server.show(comment, update);
  await show("Linear, 2 suggestions waiting");
  await expect.element(panel.getByRole("region", { name: "Suggested updates (2)" })).toBeVisible();

  const { button, open, post, says, text } = suggestionsIn(panel);
  await expect.element(button(/^Update on Website relaunch/)).toBeVisible();
  const answered = Deferred.makeUnsafe<void>();
  server.beforeCheck = Deferred.await(answered);
  await open();
  await says(/Checking Linear…/);
  await expect.element(post).toBeDisabled();
  await expect.element(text).toHaveValue("Sign-in works again.");
  Deferred.doneUnsafe(answered, Effect.void);
  await says(/Posts as Sam Doe in Acme/);
  const mine = "  Sign-in works again.\n\nThanks, *Kim*!  ";
  await userEvent.fill(text, mine);
  await post.click();
  await vi.waitFor(() => expect(server.calls("post")).toHaveLength(1));
  const confirmed = { initiativeId: cleanup.id, posterId: SAM.id, acceptedWarnings: [] };
  expect(server.calls("post")[0]).toEqual({
    ...confirmed,
    id: "comment",
    revision: expect.any(Number),
    body: mine,
    health: null,
  });
  await expect.element(panel.getByRole("region", { name: "Suggested updates (1)" })).toBeVisible();
  await button("Posted and dismissed (1)").click();
  await vi.waitFor(() =>
    expect(
      panel
        .getByRole("link", { name: "Open in Linear" })
        .elements()
        .map((link) => link.getAttribute("href")),
    ).toContain(POST_URL),
  );
  await expect.element(button(/^Comment on ENG-14/)).not.toBeInTheDocument();

  // Linear refuses this one at first. The text and health stay, and can be sent again.
  await open(/^Update on Website relaunch/);
  await userEvent.fill(text, "7 of 9 issues are done.");
  const health = panel.getByRole("combobox", { name: "Health" });
  await expect.element(panel).not.toMatchTextContent(/Linear will choose one\./);
  await health.click();
  await page.getByRole("option", { name: "Not set" }).click();
  await says(/Linear will choose one\./);
  await expect.element(health).toHaveAccessibleDescription(/Linear will choose one\./);
  await health.click();
  await page.getByRole("option", { name: "Off track" }).click();
  await expect.element(panel).not.toMatchTextContent(/Linear will choose one\./);
  server.instead = () => {
    server.change("update", {
      body: "7 of 9 issues are done.",
      health: "offTrack",
      edited: true,
      problem: "refused",
    });
    return server.refuse({ reason: "linear", kind: "refused", message: "Nothing was sent." });
  };
  await post.click();
  await says(/Nothing was sent\.\s*Linear refused this post\. Change the text, or try again\./);
  await expect.element(text).toHaveValue("7 of 9 issues are done.");
  await expect.element(panel).not.toMatchTextContent(/aren't saved yet/);
  await post.click();
  await vi.waitFor(() => expect(server.calls("post")).toHaveLength(3));
  for (const input of server.calls("post").slice(1)) {
    expect(input).toEqual({
      ...confirmed,
      id: "update",
      revision: expect.any(Number),
      body: "7 of 9 issues are done.",
      health: "offTrack",
    });
  }
  await expect.element(panel.getByRole("button", { name: "Linear", exact: true })).toBeVisible();
});

it("what changed since a Linear suggestion was opened is shown before anything is posted", async () => {
  using _initiatives = serveInitiatives([cleanup]);
  using server = serveSuggestions(suggestion("archived"));
  using _environment = installSuggestions();
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const { app, panel, show } = await openOverview();
  await using _app = app;
  server.warnings = ["archived"];
  await show("Linear, 1 suggestion waiting");
  const { button, open, post, says, text } = suggestionsIn(panel);
  await open();
  await says(/This issue is archived in Linear\./);
  // The second click of a double click hasn't seen what it would confirm.
  await userEvent.dblClick(post);
  await expect.element(button("Post anyway")).toBeEnabled();
  expect(server.calls("post")).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(server.calls("post")).toHaveLength(1));
  expect(server.calls("post")[0]).toMatchObject({ id: "archived", acceptedWarnings: ["archived"] });

  // The key becomes another person's while the suggestion is open.
  server.warnings = [];
  server.show(suggestion("renamed"));
  await open();
  await says(/Posts as Sam Doe in Acme/);
  const url = "https://linear.app/acme/issue/WEB-3";
  const moved = { key: "WEB-3", title: "Fix login", stateName: "In Review", url };
  server.change("renamed", { ...moved, revision: 1 });
  await expect
    .element(button("Comment on WEB-3 Fix login"))
    .toHaveAccessibleDescription(/In Review/);
  await vi.waitFor(() =>
    expect(
      panel
        .getByRole("link", { name: "Open in Linear" })
        .elements()
        .map((link) => link.getAttribute("href")),
    ).toContain(url),
  );
  server.inLinear = { title: "Fix the login page", stateName: "Done" };
  const otherPoster =
    "Nothing was sent. The Linear key in use now belongs to another person. Check the name, then post again.";
  server.instead = () => {
    server.poster = JO;
    server.change("renamed", {});
    return server.refuse({ reason: "other-poster", message: otherPoster });
  };
  await post.click();
  await says(/Posts as Jo Park in Acme/);
  await says(otherPoster);
  await expect
    .element(button("Comment on WEB-3 Fix the login page"))
    .toHaveAccessibleDescription(/Done/);
  server.inLinear = {};
  // The list moves on and back. What Linear answered before that stays old.
  for (const stateName of ["In Progress", "In Review"]) {
    server.change("renamed", { stateName, revision: 2 });
    await expect
      .element(button(/^Comment on WEB-3/))
      .toHaveAccessibleDescription(new RegExp(stateName));
  }
  await expect.element(button("Comment on WEB-3 Fix login")).toBeVisible();
  expect(server.calls("post")).toHaveLength(2);
  await button(/^Post (to Linear|anyway)$/).click();
  await vi.waitFor(() => expect(server.calls("post")).toHaveLength(3));
  expect(server.calls("post").slice(1)).toMatchObject([{ posterId: SAM.id }, { posterId: JO.id }]);

  // Linear can't say whose key it is.
  server.beforeCheck = server.refuse({
    reason: "linear",
    kind: "unavailable",
    message: "T3 Code couldn't reach Linear, or Linear had a problem. Try again.",
  });
  server.show(suggestion("unknown"));
  await open();
  await says(/T3 Code couldn't reach Linear, or Linear had a problem\. Try again\./);
  await expect.element(post).toBeDisabled();
  await userEvent.fill(text, "My words.");
  await expect.element(text).toHaveValue("My words.");
  server.beforeCheck = Effect.void;
  await button("Try again").click();
  await says(/Posts as Jo Park in Acme/);
  await expect.element(post).toBeEnabled();
  await expect.element(text).toHaveValue("My words.");

  // Another window's change is saved before the text typed in this one.
  const saved = Deferred.makeUnsafe<void>();
  server.beforeEdit = Deferred.await(saved);
  server.show(suggestion("changed"));
  // The words typed above outlive the suggestion they were for.
  await says(/Your text is still here\./);
  await button("Show current version").click();
  await vi.waitFor(() => expect(text.elements()).toHaveLength(0));
  await open();
  await says(/Posts as Jo Park in Acme/);
  await userEvent.fill(text, "My words.");
  server.change("changed", { body: "Their words.", preview: "Their words.", edited: true });
  Deferred.doneUnsafe(saved, Effect.void);
  await says(/This suggestion changed\.\s*Your text is still here\./);
  await expect.element(text).toHaveValue("My words.");
  await button("Copy text").click();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("My words."));
  await button("Show current version").click();
  await expect.element(text).toHaveValue("Their words.");
  expect(server.calls("post")).toHaveLength(3);
});

it("Linear suggestions keep edits across tabs, lock when unsure, and need the right to post", async () => {
  using initiatives = serveInitiatives([cleanup]);
  using server = serveSuggestions(suggestion("edited"));
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  {
    using _environment = installSuggestions();
    const { app, panel, show } = await openOverview();
    await using _app = app;
    await show("Linear, 1 suggestion waiting");
    const { button, off, open, readOnly, says, text } = suggestionsIn(panel);
    await open();
    await userEvent.fill(text, "My words.");
    await show("Memory");
    await vi.waitFor(() =>
      expect(server.calls("edit")).toEqual([
        { initiativeId: cleanup.id, id: "edited", revision: 1, body: "My words.", health: null },
      ]),
    );
    await show("Linear, 1 suggestion waiting");
    await open();
    await expect.element(text).toHaveValue("My words.");

    /** Opens the only dismissed one, whose text can be read and copied but not changed. */
    const readDismissed = async (words: string) => {
      await button("Posted and dismissed (1)").click();
      await button(/^Comment on ENG-14 Fix sign-in/).click();
      await vi.waitFor(() => {
        const fields = [...panel.element().querySelectorAll("textarea")];
        expect(fields.every((field) => field.matches(":read-only"))).toBe(true);
        const shown = [panel.element().textContent, ...fields.map(({ value }) => value)];
        expect(shown.some((part) => part?.includes(words))).toBe(true);
      });
      await button("Copy text").click();
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith(words));
    };
    await button("Dismiss").click();
    await readDismissed("My words.");
    await button("Restore").click();
    await expect
      .element(panel.getByRole("region", { name: "Suggested updates (1)" }))
      .toBeVisible();
    expect(server.calls("dismiss")).toMatchObject([{ id: "edited", revision: 2 }]);
    expect(server.calls("restore")).toMatchObject([{ id: "edited", revision: 3 }]);

    const unsure = { status: "unsure", mayBePosted: true } as const;
    server.show(suggestion("unsure", unsure));
    await open();
    await says(
      /This may already be in Linear\. Check and try again looks for it first and sends the same text only if it isn't there\./,
    );
    await readOnly();
    await expect.element(button("Copy text")).toBeEnabled();
    await expect.element(button("Dismiss")).toBeEnabled();
    await expect.element(button("Post to Linear")).not.toBeInTheDocument();
    const issueChanged = "The issue changed in Linear. Check it, then try again.";
    server.instead = () => server.refuse({ reason: "warning", message: issueChanged });
    await button("Check and try again").click();
    await says(issueChanged);
    await expect.element(panel).not.toMatchTextContent(/Nothing was sent/);
    await button("Check and try again").click();
    await vi.waitFor(() => expect(server.calls("post")).toHaveLength(2));
    const resent = { id: "unsure", body: "Sign-in works again." };
    expect(server.calls("post")).toMatchObject([resent, resent]);

    server.poster = JO;
    server.otherPoster = true;
    server.show(suggestion("theirs", unsure));
    await open();
    await says(
      "The Linear key in use now belongs to Jo Park, so T3 Code can't look for the post. Check in Linear, then copy the text or dismiss it.",
    );
    await off("Check and try again");

    server.poster = SAM;
    server.otherPoster = false;
    server.show(suggestion("kept"));
    initiatives.setList([{ ...cleanup, status: "archived" }]);
    const checks = server.calls("check").length;
    await expect.element(panel).toMatchTextContent(/This initiative is archived/);
    await open();
    await readOnly();
    await expect.element(button("Copy text")).toBeEnabled();
    await off(/^(Post to Linear|Dismiss)$/);
    expect(server.calls("check")).toHaveLength(checks);
    const long = `${"Sign-in works again. ".repeat(30)}The end.`;
    server.show(suggestion("dismissed", { body: long, status: "dismissed", closedAt: AT }));
    await readDismissed(long);
    await off("Restore");
    initiatives.setList([cleanup]);
  }

  // Posting needs the right to write to Linear, and changing a draft the right to run agents.
  for (const [missing, mayEdit] of [
    [[AuthSourceControlWriteScope], true],
    [[AuthSourceControlWriteScope, AuthOrchestrationOperateScope], false],
  ] as const) {
    using _environment = installSuggestions();
    await using _session = await withoutScopes(...missing);
    server.show(suggestion(`may edit: ${mayEdit}`));
    const { app, panel, show } = await openOverview();
    await using _app = app;
    await show("Linear, 1 suggestion waiting");
    const { button, off, open, readOnly, says, text } = suggestionsIn(panel);
    await open();
    await says(/Posts as Sam Doe in Acme/);
    await off("Post to Linear");
    if (mayEdit) {
      await expect.element(button("Dismiss")).toBeEnabled();
      expect(text.element().matches(":read-only")).toBe(false);
    } else {
      await off("Dismiss");
      await readOnly();
    }
  }
  expect(server.calls("post")).toHaveLength(2);
});

it("an opened Linear suggestion that is replaced can't be posted until its new text is shown", async () => {
  using _initiatives = serveInitiatives([cleanup]);
  using server = serveSuggestions(suggestion("mine"));
  using _environment = installSuggestions();
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await show("Linear, 1 suggestion waiting");
  const { button, off, open, post, says, text } = suggestionsIn(panel);
  const unchanged = () => expect.element(panel).not.toMatchTextContent(/This suggestion changed/);
  const newer = { body: "Newer words.", preview: "Newer words." };

  // This window's own save isn't a change, and neither is a project that is linked again.
  await open();
  const saving = Deferred.makeUnsafe<void>();
  server.beforeEdit = Deferred.await(saving);
  await userEvent.fill(text, "My");
  await vi.waitFor(() => expect(server.calls("edit")).toHaveLength(1), { timeout: 5_000 });
  // Typed while the first part is being saved.
  await userEvent.fill(text, "My words.");
  Deferred.doneUnsafe(saving, Effect.void);
  await vi.waitFor(() => expect(server.calls("edit")).toHaveLength(2), { timeout: 5_000 });
  expect(server.calls("edit")).toMatchObject([
    { revision: 1, body: "My" },
    { revision: 2, body: "My words." },
  ]);
  server.change("mine", { linked: false, revision: 3 });
  await says(/Website relaunch isn't linked to this initiative now\./);
  await unchanged();
  server.change("mine", { linked: true, revision: 3 });
  await expect.element(post).toBeEnabled();
  await unchanged();

  server.change("mine", newer);
  await says("This suggestion changed. Your text is still here.");
  await expect.element(text).toHaveValue("My words.");
  await off(/^Post (to Linear|anyway)$/);
  await expect.element(button("Copy text")).toBeEnabled();
  // It was saved once, but now it is only here.
  const comment = button(/^Comment on ENG-14 Fix sign-in/);
  await comment.click();
  await expect.element(comment).toHaveAccessibleDescription(/Not saved yet/);
  for (const elsewhere of [null, "Memory"]) {
    if (elsewhere !== null) {
      await show(elsewhere);
      await show("Linear, 1 suggestion waiting");
    }
    await open();
    await says("This suggestion changed. Your text is still here.");
    await expect.element(text).toHaveValue("My words.");
    await off(/^Post (to Linear|anyway)$/);
  }
  await button("Show current version").click();
  await expect.element(text).toHaveValue("Newer words.");
  await unchanged();
  await post.click();
  await vi.waitFor(() =>
    expect(server.calls("post")).toMatchObject([{ id: "mine", revision: 4, body: "Newer words." }]),
  );

  // The same when it is dismissed elsewhere, with the row closed.
  await expect.element(text).not.toBeInTheDocument();
  server.show(suggestion("dismissed"));
  await open();
  await userEvent.fill(text, "My words.");
  await vi.waitFor(() => expect(server.calls("edit")).toHaveLength(3), { timeout: 5_000 });
  server.change("dismissed", newer);
  await says("This suggestion changed. Your text is still here.");
  await comment.click();
  server.change("dismissed", { status: "dismissed", closedAt: AT });
  await says("This suggestion changed. Your text is still here.");
  await expect.element(text).toHaveValue("My words.");
  await button("Show current version").click();
  await expect.element(text).not.toBeInTheDocument();

  // Nothing was typed into this one, and "Post anyway" was for the old text.
  server.warnings = ["archived"];
  server.show(suggestion("theirs"));
  await open();
  await says(/This issue is archived in Linear\./);
  await post.click();
  await expect.element(button("Post anyway")).toBeVisible();
  server.change("theirs", newer);
  await says(/This suggestion changed\./);
  await expect.element(panel).not.toMatchTextContent(/Your text is still here/);
  await expect.element(text).toHaveValue("Sign-in works again.");
  await off(/^Post (to Linear|anyway)$/);
  await button("Show current version").click();
  await expect.element(text).toHaveValue("Newer words.");
  await post.click();
  await button("Post anyway").click();
  await vi.waitFor(() => expect(server.calls("post")).toHaveLength(2));
  expect(server.calls("post")[1]).toMatchObject({
    id: "theirs",
    revision: 2,
    body: "Newer words.",
  });

  // A new health or status counts too. Opening it again shows it as it is now.
  const row = button(/^Update on Website relaunch/);
  server.show(suggestion("update", { kind: "project", key: null, title: "Website relaunch" }));
  await open(/^Update on Website relaunch/);
  await post.click();
  await expect.element(button("Post anyway")).toBeVisible();
  server.change("update", { health: "offTrack" });
  await says(/This suggestion changed\./);
  const health = panel.getByRole("combobox", { name: "Health" });
  await expect.element(health).toMatchTextContent(/Not set/);
  await row.click();
  await expect.element(text).not.toBeInTheDocument();
  await row.click();
  await expect.element(health).toMatchTextContent(/Off track/);
  await unchanged();
  await expect.element(post).toBeEnabled();
  server.change("update", { status: "unsure", mayBePosted: true });
  await says(/This suggestion changed\./);
  await off(/^(Post to Linear|Post anyway|Check and try again)$/);
  await button("Show current version").click();
  await expect.element(button("Check and try again")).toBeEnabled();
  expect(server.calls("post")).toHaveLength(2);
});

it("Linear suggestion text that isn't saved says so until the server has it", async () => {
  using _initiatives = serveInitiatives([cleanup]);
  using server = serveSuggestions(suggestion("unsaved"));
  using _environment = installSuggestions();
  const { app, panel, show } = await openOverview();
  await using _app = app;
  await show("Linear, 1 suggestion waiting");
  const { button, open, says, text } = suggestionsIn(panel);
  const lost = Effect.fail(
    new EnvironmentRpcUnavailableError({
      environmentId: ENVIRONMENT_ID,
      message: "The laptop disconnected.",
      outcomeUnknown: true,
    }),
  );
  server.beforeEdit = lost;
  const row = button(/^Comment on ENG-14 Fix sign-in/);
  await open();
  await says(/Posts as Sam Doe in Acme/);
  await userEvent.fill(text, "My words.");
  await says(/Your changes aren't saved yet\./);

  // A post or dismissal that fails before the server has the text doesn't save it.
  for (const [name, method] of [
    ["Post to Linear", "post"],
    ["Dismiss", "dismiss"],
  ] as const) {
    server.instead = () => lost;
    await button(name).click();
    await vi.waitFor(() => expect(server.calls(method)).toHaveLength(1));
    await says(/The connection was lost before T3 Code knew the result\./);
    await expect.element(text).toHaveValue("My words.");
    await expect.element(button(name)).toBeEnabled();
    const saves = server.calls("edit").length;
    await button("Try again").click();
    await vi.waitFor(() => expect(server.calls("edit")).toHaveLength(saves + 1));
    await says(/Your changes aren't saved yet\..*connection was lost/s);
  }
  await row.click();
  await expect.element(row).toHaveAccessibleDescription(/Not saved yet/);
  await expect.element(row).not.toHaveAccessibleDescription(/Suggested/);
  await open();
  server.beforeEdit = Effect.void;
  await button("Try again").click();
  await expect.element(panel).not.toMatchTextContent(/aren't saved yet/);
  expect(server.calls("edit").at(-1)).toMatchObject({ revision: 1, body: "My words." });
  await row.click();
  await expect.element(row).toHaveAccessibleDescription(/Suggested/);

  // Another window posts it before the next words are saved.
  server.beforeEdit = lost;
  await open();
  await userEvent.fill(text, "My last words.");
  await says(/Your changes aren't saved yet\./);
  await row.click();
  server.change("unsaved", { status: "posting" });
  await expect.element(row).toHaveAccessibleDescription(/Posting…/);
  await expect.element(row).toHaveAccessibleDescription(/Not saved yet/);
  await open();
  await button("Show current version").click();
  await expect.element(text).toHaveValue("My words.");
});

it("the sidebar and command palette lead to initiatives", async () => {
  using _environment = installInitiatives([coordinator]);
  using _server = serveInitiatives([cleanup]);
  await using app = await openDesktopApp(threadPath(cleanup.id));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  openCommandPalette({ query: "initiative overview" });
  await page.getByRole("option", { name: /Open initiative overview/ }).click();
  await expect.element(page.getByText("No workers yet")).toBeVisible();

  await page.getByRole("button", { name: "Initiatives", exact: true }).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/initiatives"));
  app.router.history.push(threadPath(cleanup.id));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  openCommandPalette({ query: "Initiatives" });
  await page.getByRole("option", { name: /^Initiatives/ }).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/initiatives"));
});

/** Opens the Tasks tab of an initiative of its own, since unsaved text stays between tests. */
async function openTasks(
  id: string,
  options: TasksOptions & {
    readonly workers?: (initiative: ThreadId) => ReadonlyArray<FakeThread>;
  },
) {
  await using stack = new AsyncDisposableStack();
  const { initiative, chat } = separateInitiative(id, `Initiative ${id}`);
  const workers = (options.workers?.(initiative.id) ?? []).map((thread) =>
    thread.workerOf === cleanup.id ? { ...thread, workerOf: initiative.id } : thread,
  );
  stack.use(
    installInitiatives([chat, ...workers], undefined, undefined, { initiativeTasks: true }),
  );
  const server = stack.use(serveInitiatives([initiative], options));
  const { app, panel, show } = await openOverview(initiative);
  stack.use(app);
  await show("Tasks");
  const opened = stack.move();
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  return {
    app,
    panel,
    show,
    button,
    initiative,
    server,
    open: panel.getByRole("list", { name: "Open tasks" }),
    finished: panel.getByRole("list", { name: "Finished tasks" }),
    finishedHeader: panel.getByRole("button", { name: /^Finished/ }),
    title: panel.getByRole("textbox", { name: "Title", exact: true }),
    description: panel.getByRole("textbox", { name: "Description", exact: true }),
    /** Picks an action from a task's menu. */
    act: async (task: string, action: string) => {
      await button(`Actions for ${task}`).click();
      await page.getByRole("menuitem", { name: action, exact: true }).click();
    },
    [Symbol.asyncDispose]: () => opened.disposeAsync(),
  };
}

/** A change to a task as the server gets it. */
const sentTask = (
  method: "create" | "update",
  initiative: { readonly id: ThreadId },
  input: Record<string, unknown>,
) => ({ method: `initiativeTasks.${method}`, input: { initiativeId: initiative.id, ...input } });

/** The words each row shows, its title first and the rest sorted, so the layout is free. */
const rowTexts = (list: Locator) =>
  [...list.element().querySelectorAll("[data-task-row]")].map((row) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const texts: Array<string> = [];
    while (walker.nextNode()) texts.push(...(walker.currentNode.textContent ?? "").split("·"));
    const [title, ...rest] = texts.map((text) => text.trim()).filter((text) => text !== "");
    return [title, ...rest.toSorted()];
  });
const taskTitles = (list: Locator) => rowTexts(list).map(([title]) => title);
const showsRows = (list: Locator, rows: ReadonlyArray<ReadonlyArray<string>>) =>
  vi.waitFor(() => expect(rowTexts(list)).toEqual(rows));
const showsTasks = (list: Locator, titles: ReadonlyArray<string>) =>
  vi.waitFor(() => expect(taskTitles(list)).toEqual(titles));

const isAbove = (upper: Locator, lower: Locator) =>
  upper.element().getBoundingClientRect().bottom <= lower.element().getBoundingClientRect().top;

const taskWorker = (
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
const taskPullRequest = (number: number, state: "open" | "merged") => {
  const { repository, url } = pullRequest(number, state);
  return { projectId: TODO_CLI, repository, number, url, state };
};
const done = { resolution: { outcome: "done", at: AT } } as const;

const CSV = "Add CSV export";
const SPEED = "Speed up search";
const NOTES = "Write release notes";
/** Three open tasks, with a finished one in between. */
const threeTasks = () => [
  savedTask("csv", CSV),
  savedTask("node", "Drop Node 18", done),
  savedTask("speed", SPEED),
  savedTask("notes", NOTES),
];

it("the tasks tab shows each task's stage, worker and pull requests, and follows changes", async () => {
  const id = ThreadId.make;
  const family = Deferred.makeUnsafe<never, Error>();
  using unread = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    Deferred.await(family),
  );
  using _titles = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, () =>
    Effect.succeed({ "tasks-help": "Help worker", "tasks-config": "Config worker" }),
  );
  const tasks = [
    savedTask("csv", CSV, taskWorker(id("tasks-csv"))),
    savedTask("node", "Drop Node 18", done),
    savedTask(
      "speed",
      SPEED,
      taskWorker(id("tasks-speed"), { pullRequests: [taskPullRequest(12, "open")] }),
    ),
    savedTask("charts", "Compare chart libraries", taskWorker(id("tasks-charts"))),
    savedTask("notes", NOTES),
    savedTask(
      "help",
      "Sort the help text",
      taskWorker(id("tasks-help"), {
        gone: "archived",
        pullRequests: [taskPullRequest(31, "open")],
      }),
    ),
    savedTask("color", "Color the output", taskWorker(id("tasks-color"), { gone: "deleted" })),
    savedTask("config", "Rename the config file", taskWorker(id("tasks-config"))),
  ];
  await using opened = await openTasks("tasks", {
    tasks,
    workers: () => [
      askingWorker("tasks-csv", "Export worker"),
      worker("tasks-speed", "Search worker", {}, { pullRequests: [pullRequest(12, "open")] }),
      worker("tasks-charts", "Research worker", {}),
      // The app gets this one only with the workers' threads, which have not answered yet.
      { ...worker("tasks-config", "Config worker", {}), olderSettled: true },
    ],
  });
  const { app, panel, open, finished, finishedHeader, server } = opened;
  const rows = [
    [CSV, "Answer", "Export worker", "Needs you"],
    [SPEED, "In review", "PR #12", "Search worker"],
    ["Compare chart libraries", "In review", "No PR", "Research worker"],
    [NOTES, "To do"],
    ["Sort the help text", "Archived", "Help worker", "In review", "PR #31"],
    ["Color the output", "Deleted worker", "To do"],
  ];
  await showsRows(open, [...rows, ["Rename the config file", "Config worker"]]);
  await expect.element(open.getByLabelText("Loading status")).toBeVisible();
  Deferred.doneUnsafe(family, refusedTask("The workers could not be read."));
  await showsRows(open, [...rows, ["Rename the config file", "Config worker", "Unknown"]]);
  await expect.element(open.getByLabelText("Loading status")).not.toBeInTheDocument();
  const reason = panel.getByText("Could not load the workers.");
  await expect.element(reason).toBeVisible();
  expect(isAbove(reason, open)).toBe(true);
  // Every other stage is known, so there is nothing to explain.
  server.tasks.setTasks(tasks.slice(0, -1));
  await expect.element(reason).not.toBeInTheDocument();
  server.tasks.setTasks(tasks);
  await expect.element(reason).toBeVisible();
  unread[Symbol.dispose]();
  await opened.button("Retry").click();
  // The worker turns out to be settled, so its task is finished.
  await showsRows(open, rows);
  await expect.element(reason).not.toBeInTheDocument();

  const tabs = panel.getByRole("group", { name: "Initiative section" }).getByRole("button");
  expect(tabs.elements().map(({ textContent }) => textContent)).toEqual([
    "Threads",
    "Tasks",
    "Memory",
    "Instructions",
    "Scheduled tasks",
  ]);
  const links = open.getByRole("link", { name: /^PR/ }).elements();
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "https://github.com/acme/todo-cli/pull/12",
    "https://github.com/acme/todo-cli/pull/31",
  ]);
  // The deleted worker leads nowhere.
  expect(
    open
      .getByLabelText(/^Open thread /)
      .elements()
      .map((link) => link.getAttribute("aria-label")),
  ).toEqual(["Export", "Search", "Research", "Help"].map((name) => `Open thread ${name} worker`));
  await expect.element(finishedHeader).toHaveAttribute("aria-expanded", "false");
  await expect.element(finishedHeader).toMatchTextContent(/^Finished\s*\(?2\)?$/);
  await expect.element(panel.getByText("Drop Node 18")).not.toBeInTheDocument();
  await finishedHeader.click();
  await showsRows(finished, [
    ["Drop Node 18", "Done"],
    ["Rename the config file", "Config worker", "Done", "Done because its worker is settled."],
  ]);

  // Changed by the coordinator, or in another window.
  server.tasks.setTasks([
    { ...tasks[4]!, title: "Write the changelog" },
    { ...tasks[1]!, resolution: null },
    { ...tasks[2]!, resolution: { outcome: "canceled", at: AT } },
    tasks[3]!,
  ]);
  await showsRows(open, [
    ["Write the changelog", "To do"],
    ["Drop Node 18", "To do"],
    ["Compare chart libraries", "In review", "No PR", "Research worker"],
  ]);
  await showsRows(finished, [[SPEED, "Canceled", "PR #12", "Search worker"]]);
  await open.getByLabelText("Open thread Research worker").click();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(threadPath(id("tasks-charts"))),
  );
});

/** The pop-up that says why something failed. */
const failurePopUp = (title: string) => page.getByRole("dialog").filter({ hasText: title });

/** Typing must not change a field whose text is being saved, or it would be lost. */
async function staysWhileSaving(field: Locator, text: string) {
  await userEvent.type(field, "x");
  await expect.element(field).toHaveValue(text);
}

it("a new task is checked first, keeps its text when refused, and is saved last in the list", async () => {
  const refused = Deferred.makeUnsafe<never, Error>();
  await using opened = await openTasks("creating", {
    tasks: threeTasks(),
    replyToTask: (save, index) => (index === 0 ? Deferred.await(refused) : save),
  });
  const { panel, open, title, description, button, initiative, server } = opened;
  await button("New task").click();
  await expect.element(panel.getByRole("form", { name: "New task" })).toBeVisible();
  await userEvent.fill(title, "  ");
  await button("Save").click();
  const alert = (text: string) => panel.getByRole("alert").filter({ hasText: text });
  await expect.element(alert("Enter a title for the task.")).toBeVisible();

  await userEvent.fill(title, "t".repeat(201));
  await userEvent.type(title, "{Enter}");
  const titleLimit = alert("The title can be at most 200 characters.");
  await expect.element(titleLimit).toBeVisible();
  await userEvent.fill(title, "t".repeat(200));
  await expect.element(titleLimit).not.toBeInTheDocument();
  await userEvent.fill(description, "d".repeat(16_001));
  const descriptionLimit = alert("The description can be at most 16,000 characters.");
  await expect.element(descriptionLimit).toBeVisible();
  await userEvent.type(title, "{Enter}");
  expect(server.calls).toEqual([]);

  await userEvent.fill(description, "d".repeat(16_000));
  await expect.element(descriptionLimit).not.toBeInTheDocument();
  await button("Save").click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  await staysWhileSaving(title, "t".repeat(200));
  await staysWhileSaving(description, "d".repeat(16_000));
  Deferred.doneUnsafe(refused, refusedTask("An initiative can have at most 500 tasks."));
  await expect
    .element(failurePopUp("Could not save").getByText("An initiative can have at most 500 tasks."))
    .toBeVisible();
  await expect.element(title).toHaveValue("t".repeat(200));
  await expect.element(description).toHaveValue("d".repeat(16_000));
  await button("Save").click();
  await showsRows(open, [
    [CSV, "To do"],
    [SPEED, "To do"],
    [NOTES, "To do"],
    ["t".repeat(200), "To do"],
  ]);
  const { id } = server.calls[0]!.input as InitiativeTaskCreateInput;
  const sent = sentTask("create", initiative, {
    id,
    title: "t".repeat(200),
    description: "d".repeat(16_000),
  });
  // Sent again unchanged, so there is nothing to correct.
  expect(server.calls).toEqual([sent, sent]);

  await button("New task").click();
  await expect.element(title).toHaveValue("");
});

it("saving a new task again after its reply was lost leaves one task with the last text", async () => {
  await using opened = await openTasks("resending", {
    replyToTask: (save, index) => (index === 0 ? Effect.interrupt : save),
  });
  const { open, title, description, button, initiative, server } = opened;
  await button("New task").click();
  await userEvent.fill(title, "Add exports");
  await userEvent.fill(description, "As CSV");
  await button("Save").click();
  await expect
    .element(
      failurePopUp("Connection lost").getByText(
        "The connection was lost before T3 Code knew whether the task was saved. After reconnecting, save again. It won't be added twice.",
      ),
    )
    .toBeVisible();
  await expect.element(description).toHaveValue("As CSV");
  await userEvent.fill(title, CSV);

  // It was saved after all, and someone else has already changed its description.
  const { id } = server.calls[0]!.input as InitiativeTaskCreateInput;
  server.tasks.describe(id, "As TSV");
  server.tasks.setTasks([savedTask(id, "Add exports")]);
  await button("Back to tasks").click();
  await showsRows(open, [["Add exports", "To do"]]);
  await button("New task").click();
  await expect.element(title).toHaveValue(CSV);
  await expect.element(description).toHaveValue("As CSV");
  await button("Save").click();
  await showsRows(open, [[CSV, "To do"]]);
  expect(server.calls).toEqual([
    sentTask("create", initiative, { id, title: "Add exports", description: "As CSV" }),
    sentTask("create", initiative, { id, title: expect.any(String), description: "As CSV" }),
    sentTask("update", initiative, { id, title: CSV }),
  ]);
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(description).toHaveValue("As TSV");
});

/** Every save loses its reply, the first one once `lost` is done. */
async function openLosingReplies(id: string, lost: Effect.Effect<void> = Effect.void) {
  const opened = await openTasks(id, {
    replyToTask: (_save, index) =>
      (index === 0 ? lost : Effect.void).pipe(Effect.andThen(Effect.interrupt)),
  });
  const { title, description, button, server } = opened;
  const save = async (text: string) => {
    const before = server.calls.length;
    await button("New task").click();
    // Nothing is left of the task before.
    await expect.element(title).toHaveValue("");
    await expect.element(description).toHaveValue("");
    await userEvent.fill(title, text);
    await userEvent.fill(description, "As text");
    await button("Save").click();
    await vi.waitFor(() => expect(server.calls).toHaveLength(before + 1));
    return savedTask((server.calls.at(-1)!.input as InitiativeTaskCreateInput).id, text);
  };
  const saveAndLoseReply = async (text: string) => {
    const saved = await save(text);
    await expect.element(button("Save")).toBeEnabled();
    await expect.element(title).toHaveValue(text);
    return saved;
  };
  /** It covers New task. */
  const closePopUp = () =>
    failurePopUp("Connection lost").getByRole("button", { name: "Dismiss notification" }).click();
  const task = (name: string) => opened.panel.getByRole("button", { name, exact: true });
  return { opened, save, saveAndLoseReply, closePopUp, task };
}

it("a new task whose reply was lost is done once the list shows it, also seen from another tab", async () => {
  const lost = Deferred.makeUnsafe<void>();
  const losing = await openLosingReplies("arriving", Deferred.await(lost));
  await using opened = losing.opened;
  const { panel, show, open, title, button, server } = opened;
  // While its reply can still come, the list settles nothing.
  const help = await losing.save("Print help");
  await button("Back to tasks").click();
  server.tasks.setTasks([help]);
  await showsTasks(open, ["Print help"]);
  await button("New task").click();
  await expect.element(title).toHaveValue("Print help");
  await expect.element(title).toHaveAttribute("readonly");
  Deferred.doneUnsafe(lost, Effect.void);
  await showsTasks(open, ["Print help"]);
  await expect.element(losing.task("Print help")).toHaveFocus();
  await losing.closePopUp();

  const colors = await losing.saveAndLoseReply("Color the output");
  expect(colors.id).not.toBe(help.id);
  await losing.closePopUp();
  await show("Memory");
  await expect.element(title).not.toBeInTheDocument();
  server.tasks.setTasks([help, colors]);
  await show("Tasks");
  await showsTasks(open, ["Print help", "Color the output"]);
  await button("New task").click();
  await expect.element(title).toHaveValue("");
  await expect.element(panel.getByRole("form", { name: "New task" })).toBeVisible();
  expect(server.calls).toHaveLength(2);
});

it("a new task that turns up leaves another task's page open, and shows even when it is finished", async () => {
  const { opened: losing, saveAndLoseReply, closePopUp, task } = await openLosingReplies("found");
  await using opened = losing;
  const { panel, finished, title, button, server } = opened;
  const help = savedTask("help", "Print help");
  server.tasks.setTasks([help]);
  const flags = await saveAndLoseReply("Add flags");
  await closePopUp();
  await button("Back to tasks").click();
  await task("Print help").click();
  // The new title shows that the list has arrived.
  server.tasks.setTasks([{ ...help, title: "Print usage" }, flags]);
  await expect.element(title).toHaveValue("Print usage");
  await expect.element(panel.getByRole("form", { name: "Print usage" })).toBeVisible();
  await button("Back to tasks").click();

  // Someone finished it before the list showed it here.
  const sorted = await saveAndLoseReply("Sort the help text");
  server.tasks.setTasks([help, flags, { ...sorted, ...done }]);
  await showsTasks(finished, ["Sort the help text"]);
  await expect.element(task("Sort the help text")).toHaveFocus();
});

it("a task changed back after a save shows the text it has now, not the text saved here", async () => {
  await using opened = await openTasks("changed-back", {
    tasks: threeTasks(),
    descriptions: { csv: "As CSV" },
    // An older server sends a description without its time.
    readTasks: (live, of) =>
      of === "list"
        ? live
        : Stream.map(live, (sent) => ({ ...Object(sent), updatedAt: undefined })),
    // The list shows a save only later. The second one comes after two changes, a second apart.
    replyToTask: (_save, index) => {
      const updatedAt = new Date(Date.parse(AT) + index * 2_500).toISOString();
      return Effect.succeed(savedTask("csv", "Mine", { updatedAt }));
    },
  });
  const { panel, open, title, description, button, server } = opened;
  const task = (name: string) => open.getByRole("button", { name, exact: true });
  await task(CSV).click();
  await expect.element(description).toHaveValue("As CSV");
  await userEvent.fill(title, "Mine");
  await userEvent.fill(description, "My text");
  await button("Save").click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  await expect.element(title).not.toHaveAttribute("readonly");
  await expect.element(title).toHaveValue("Mine");
  await expect.element(description).toHaveValue("My text");
  await button("Back to tasks").click();

  server.tasks.change("csv", { title: "Mine" });
  await expect.element(task("Mine")).toBeVisible();
  server.tasks.change("csv", { title: CSV });
  await task(CSV).click();
  await expect.element(title).toHaveValue(CSV);
  await expect.element(description).toHaveValue("As CSV");

  await userEvent.fill(title, "Mine");
  await button("Save").click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(2));
  await expect.element(title).not.toHaveAttribute("readonly");
  await userEvent.fill(title, "Mine again");
  server.tasks.change("csv", { title: "Mine" });
  server.tasks.change("csv", { title: CSV });
  await expect
    .element(panel.getByText("The title changed while you were editing it."))
    .toBeVisible();
  await expect.element(title).toHaveValue("Mine again");
  await button("Reload").click();
  await expect.element(title).toHaveValue(CSV);
});

it("a description undone after a save stays undone when the saved one arrives late", async () => {
  const late = Deferred.makeUnsafe<void>();
  // Ends with a reason to show, so the page says when the late description is there.
  const lateRead = (live: Stream.Stream<unknown>) =>
    Stream.unwrap(
      Deferred.await(late).pipe(
        Effect.as(Stream.concat(Stream.take(live, 1), Stream.fromEffect(refusedTask("It ended.")))),
      ),
    );
  await using opened = await openTasks("undoing", {
    tasks: threeTasks(),
    descriptions: { csv: "As CSV" },
    readTasks: (live, of) =>
      of === "list" ? live : Stream.concat(Stream.take(live, 1), lateRead(live)),
  });
  const { panel, open, title, description, button, initiative, server } = opened;
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await userEvent.fill(description, "My text");
  await button("Save").click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  await expect.element(description).not.toHaveAttribute("readonly");
  await userEvent.fill(description, "As CSV");
  await expect.element(button("Save")).toBeEnabled();
  server.tasks.change("csv", { title: "Theirs" });
  await expect.element(title).toHaveValue("Theirs");
  await expect.element(button("Save")).toBeEnabled();
  Deferred.doneUnsafe(late, Effect.void);
  await expect.element(panel.getByText("It ended.")).toBeVisible();
  await expect.element(description).toHaveValue("As CSV");
  await button("Save").click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual(
      ["My text", "As CSV"].map((text) =>
        sentTask("update", initiative, { id: "csv", description: text }),
      ),
    ),
  );
});

it("saving a task sends only what was edited, and never a description that has not loaded", async () => {
  const loaded = Deferred.makeUnsafe<void>();
  const replies = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  await using opened = await openTasks("unloaded", {
    tasks: threeTasks(),
    descriptions: { csv: "One row for each todo" },
    replyToTask: (save, index) => Deferred.await(replies[index]!).pipe(Effect.andThen(save)),
    readTasks: (live, of) =>
      of === "list" ? live : Stream.unwrap(Deferred.await(loaded).pipe(Effect.as(live))),
  });
  const { open, title, description, button, initiative, server } = opened;
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(title).toHaveValue(CSV);
  await expect.element(description).not.toBeInTheDocument();
  await userEvent.fill(title, "Add CSV and JSON export");
  await button("Save").click();
  await vi.waitFor(() => expect(server.calls).toHaveLength(1));
  await staysWhileSaving(title, "Add CSV and JSON export");
  await button("Back to tasks").click();
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(title).toHaveValue("Add CSV and JSON export");
  await expect.element(title).toHaveAttribute("readonly");
  Deferred.doneUnsafe(replies[0]!, Effect.void);
  await expect.element(title).not.toHaveAttribute("readonly");

  Deferred.doneUnsafe(loaded, Effect.void);
  await expect.element(description).toHaveValue("One row for each todo");
  await userEvent.fill(description, "");
  await button("Save").click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      sentTask("update", initiative, { id: "csv", title: "Add CSV and JSON export" }),
      sentTask("update", initiative, { id: "csv", description: "" }),
    ]),
  );
  await staysWhileSaving(description, "");
  Deferred.doneUnsafe(replies[1]!, Effect.void);
  await expect.element(description).not.toHaveAttribute("readonly");
  await expect.element(title).toHaveValue("Add CSV and JSON export");
  await expect.element(description).toHaveValue("");
});

it("text being edited stays when the task changes elsewhere or the user looks at something else", async () => {
  const other = { ...threadWithHistory("beside-tasks", 1), title: "Ordinary chat" };
  await using opened = await openTasks("editing", {
    tasks: threeTasks(),
    descriptions: { csv: "As CSV" },
    workers: () => [other],
  });
  const { app, show, initiative, server } = opened;
  await opened.open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(opened.description).toHaveValue("As CSV");
  await userEvent.fill(opened.title, "Mine");
  server.tasks.change("csv", { title: "Theirs" });
  server.tasks.describe("csv", "As TSV");
  const changed = "The title changed while you were editing it.";
  await expect.element(opened.panel.getByText(changed)).toBeVisible();
  await expect.element(opened.title).toHaveValue("Mine");
  await expect.element(opened.description).toHaveValue("As TSV");

  await show("Memory");
  await show("Tasks");
  await expect.element(opened.title).toHaveValue("Mine");
  app.router.history.push(threadPath(other.id));
  await expect.element(opened.title).not.toBeInTheDocument();
  app.router.history.push(threadPath(initiative.id));
  const again = await openPanel(app, initiative.id);
  await again.show("Tasks");
  const title = again.panel.getByRole("textbox", { name: "Title", exact: true });
  await expect.element(title).toHaveValue("Mine");

  const button = (name: string) => again.panel.getByRole("button", { name, exact: true });
  const description = again.panel.getByRole("textbox", { name: "Description", exact: true });
  await userEvent.fill(description, "My text");
  await button("Reload").click();
  await expect.element(title).toHaveValue("Theirs");
  await expect.element(description).toHaveValue("My text");
  await expect.element(again.panel.getByText(changed)).not.toBeInTheDocument();
  // Undone by hand, so only the title is no longer edited.
  await userEvent.fill(title, "Theirs!");
  await userEvent.fill(title, "Theirs");
  await expect.element(description).toHaveValue("My text");
  await userEvent.fill(title, "Mine again");
  server.tasks.change("csv", { title: "Theirs again" });
  await expect.element(again.panel.getByText(changed)).toBeVisible();
  await button("Save").click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      sentTask("update", initiative, { id: "csv", title: "Mine again", description: "My text" }),
    ]),
  );
  await expect.element(again.panel.getByText(changed)).not.toBeInTheDocument();
  await expect.element(title).toHaveValue("Mine again");
  await expect.element(description).toHaveValue("My text");
});

it("a task moves from its menu at once, and goes back when the move is refused", async () => {
  const refused = Deferred.makeUnsafe<never, Error>();
  await using opened = await openTasks("moving-tasks", {
    tasks: threeTasks(),
    replyToTask: (save, index) => (index === 0 ? Deferred.await(refused) : save),
  });
  const { open, act, initiative, server } = opened;
  await showsTasks(open, [CSV, SPEED, NOTES]);
  await act(NOTES, "Move to top");
  await showsTasks(open, [NOTES, CSV, SPEED]);
  // Asked for in an order that never comes true, so it is not sent either.
  await act(SPEED, "Move up");
  await showsTasks(open, [NOTES, SPEED, CSV]);
  expect(server.calls).toHaveLength(1);
  const reason = "Could not save the task.";
  Deferred.doneUnsafe(refused, refusedTask(reason));
  await expect.element(failurePopUp("Could not move the task").getByText(reason)).toBeVisible();
  await showsTasks(open, [CSV, SPEED, NOTES]);

  await act(NOTES, "Move up");
  await showsTasks(open, [CSV, NOTES, SPEED]);
  await act(CSV, "Move down");
  await showsTasks(open, [NOTES, CSV, SPEED]);
  await vi.waitFor(() =>
    expect(server.calls).toEqual([
      sentTask("update", initiative, { id: "notes", after: null }),
      sentTask("update", initiative, { id: "notes", after: "csv" }),
      sentTask("update", initiative, { id: "csv", after: "notes" }),
    ]),
  );
});

it("moves and decisions still being sent show, and keep their order, after the tab is reopened", async () => {
  const replies = Array.from({ length: 4 }, () => Deferred.makeUnsafe<void>());
  await using opened = await openTasks("reopening", {
    tasks: threeTasks(),
    replyToTask: (save, index) => Deferred.await(replies[index]!).pipe(Effect.andThen(save)),
  });
  const { show, open, act, button, initiative, server } = opened;
  await act(NOTES, "Move to top");
  await showsTasks(open, [NOTES, CSV, SPEED]);
  await act(SPEED, "Move up");
  await act(CSV, "Mark done");
  const deciding = open.getByRole("status", { name: "Loading", exact: true });
  await expect.element(deciding).toBeVisible();
  await show("Memory");
  await expect.element(open).not.toBeInTheDocument();
  await show("Tasks");
  await showsTasks(open, [NOTES, SPEED, CSV]);
  await expect.element(deciding).toBeVisible();
  await expect.element(button(`Actions for ${CSV}`)).not.toBeInTheDocument();
  await act(SPEED, "Move to top");
  await showsTasks(open, [SPEED, NOTES, CSV]);

  const sent = [
    { id: "notes", after: null },
    { id: "speed", after: "notes" },
    { id: "csv", resolution: "done" },
    { id: "speed", after: null },
  ].map((input) => sentTask("update", initiative, input));
  for (const [index, reply] of replies.entries()) {
    await vi.waitFor(() => expect(server.calls).toEqual(sent.slice(0, index + 1)));
    Deferred.doneUnsafe(reply, Effect.void);
  }
  await showsTasks(open, [SPEED, NOTES]);
  await expect.element(deciding).not.toBeInTheDocument();
});

it("a task is dragged with the keyboard, and dropping it where it was sends nothing", async () => {
  await using opened = await openTasks("dragging", { tasks: threeTasks() });
  const { open, title, button, initiative, server } = opened;
  const handle = button(`Reorder ${NOTES}`);
  // Playwright waits until the list takes clicks.
  await handle.click();
  const press = async (key: string, says: string | RegExp) => {
    await userEvent.keyboard(key);
    await expect.element(page.getByText(says, { exact: true })).toBeInTheDocument();
  };
  const pickUp = () =>
    press(" ", new RegExp(`^(Picked up ${NOTES}\\.|${NOTES} is back in its place\\.)$`));
  await pickUp();
  await press("{ArrowUp}", `${NOTES} is over ${SPEED}.`);
  await press("{ArrowDown}", `${NOTES} is back in its place.`);
  await press(" ", `Put ${NOTES} back.`);
  expect(server.calls).toEqual([]);

  await pickUp();
  await press("{ArrowUp}", `${NOTES} is over ${SPEED}.`);
  await userEvent.keyboard(" ");
  await showsTasks(open, [CSV, NOTES, SPEED]);
  await vi.waitFor(() =>
    expect(server.calls).toEqual([sentTask("update", initiative, { id: "notes", after: "csv" })]),
  );
  await expect.element(handle).toHaveFocus();
  // The user moved it, so the next click is not one that landed on it by accident.
  clickNow(open.getByRole("button", { name: NOTES, exact: true }));
  await expect.element(title).toHaveValue(NOTES);
});

it("a dragged task stays where it was when its new neighbor is moved elsewhere meanwhile", async () => {
  const [csv, node, speed, notes] = threeTasks();
  const docs = savedTask("docs", "Write the docs");
  await using opened = await openTasks("neighbor", { tasks: [csv!, node!, speed!, notes!, docs] });
  const { open, button, server } = opened;
  await button(`Reorder ${docs.title}`).click();
  for (const [key, says] of [
    [" ", new RegExp(`^(Picked up ${docs.title}\\.|${docs.title} is back in its place\\.)$`)],
    ["{ArrowUp}", `${docs.title} is over ${NOTES}.`],
  ] as const) {
    await userEvent.keyboard(key);
    await expect.element(page.getByText(says, { exact: true })).toBeInTheDocument();
  }
  // The new title shows that the new order has arrived, which the list holds back during a drag.
  const renamed = { ...csv!, title: "Export as CSV" };
  server.tasks.setTasks([speed!, renamed, node!, notes!, docs]);
  await showsTasks(open, [renamed.title, SPEED, NOTES, docs.title]);
  await userEvent.keyboard(" ");
  await showsTasks(open, [SPEED, renamed.title, NOTES, docs.title]);
  expect(server.calls).toEqual([]);
});

it("a new task past the first 50 can't be dragged or dropped on, and moves from its menu", async () => {
  const tasks = Array.from({ length: 55 }, (_, index) => savedTask(`t${index}`, `Task ${index}`));
  await using opened = await openTasks("past-the-limit", { tasks });
  const { panel, open, title, act, button, initiative, server } = opened;
  await button("New task").click();
  await userEvent.fill(title, NOTES);
  await button("Save").click();
  const first = tasks.slice(0, 50).map((task) => task.title);
  await showsTasks(open, [...first, NOTES]);
  await expect.element(button("Show 5 more")).toBeVisible();
  const { id } = server.calls[0]!.input as InitiativeTaskCreateInput;
  await expect.element(button(`Reorder ${NOTES}`)).not.toBeInTheDocument();

  const over = (name: string) =>
    userEvent.hover(panel.getByRole("button", { name, exact: true }), { force: true });
  const says = (text: string) =>
    expect.element(page.getByText(text, { exact: true })).toBeInTheDocument();
  await button("Reorder Task 49").hover();
  await commands.pointerDown();
  try {
    // The first move only starts the drag.
    await over("Task 47");
    await over("Task 48");
    await says("Task 49 is over Task 48.");
    await over(NOTES);
    await says("Task 49 is back in its place.");
  } finally {
    await commands.pointerUp();
  }
  await says("Put Task 49 back.");
  await showsTasks(open, [...first, NOTES]);
  expect(server.calls).toHaveLength(1);

  await act(NOTES, "Move up");
  await vi.waitFor(() =>
    expect(server.calls.slice(1)).toEqual([sentTask("update", initiative, { id, after: "t53" })]),
  );
});

it("a click that lands on a task someone else just moved is ignored", async () => {
  const tasks = threeTasks();
  await using opened = await openTasks("landing", { tasks });
  const { open, panel, title, button, server } = opened;
  await button(`Reorder ${CSV}`).click();
  const csv = open.getByRole("button", { name: CSV, exact: true });
  server.tasks.setTasks([tasks[2]!, tasks[0]!, tasks[1]!, tasks[3]!]);
  await vi.waitFor(() => {
    expect(taskTitles(open)).toEqual([SPEED, CSV, NOTES]);
    expect(takesClicks(csv)).toBe(false);
    clickNow(csv);
  });
  await showsTasks(open, [SPEED, CSV, NOTES]);
  await expect.element(panel.getByRole("textbox")).not.toBeInTheDocument();
  await csv.click();
  await expect.element(title).toHaveValue(CSV);
});

it("tasks are finished, reopened and unlinked without stopping their worker or losing focus", async () => {
  const id = ThreadId.make;
  const running = runningWorker(worker("deciding-csv", "Export worker", {}));
  using _titles = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, () =>
    Effect.succeed({ "deciding-speed": "Search worker" }),
  );
  await using opened = await openTasks("deciding", {
    tasks: [
      savedTask("csv", CSV, taskWorker(running.id)),
      savedTask("notes", NOTES),
      savedTask(
        "speed",
        SPEED,
        taskWorker(id("deciding-speed"), {
          gone: "archived",
          pullRequests: [taskPullRequest(12, "merged")],
        }),
      ),
      savedTask("config", "Rename the config file", taskWorker(id("deciding-config"))),
    ],
    workers: () => [
      running,
      worker("deciding-config", "Config worker", {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(AT),
      }),
    ],
  });
  const { open, finished, finishedHeader, act, button, initiative, server } = opened;
  const working = [CSV, "Export worker", "Working"];
  const merged = [
    SPEED,
    "Archived",
    "Done",
    "Done because all its worker's pull requests are merged.",
    "PR #12",
    "Search worker",
  ];
  const settled = [
    "Rename the config file",
    "Config worker",
    "Done",
    "Done because its worker is settled.",
  ];
  await showsRows(open, [working, [NOTES, "To do"]]);
  await finishedHeader.click();
  await showsRows(finished, [merged, settled]);

  await open.getByRole("button", { name: CSV, exact: true }).click();
  // The second click of a double-click lands on the button that takes the first one's place.
  for (const [pressed, next] of [
    ["Mark done", "Reopen"],
    ["Reopen", "Mark done"],
  ] as const) {
    await button(pressed).click();
    await vi.waitFor(() => {
      expect(button(next).element()).toHaveProperty("disabled", false);
      expect(takesClicks(button(next))).toBe(false);
      clickNow(button(next));
    });
  }
  await button("Back to tasks").click();
  await act(CSV, "Mark done");
  await showsRows(finished, [[CSV, "Done", "Export worker"], merged, settled]);
  await userEvent.keyboard("hello");
  expect(composerText()).toBe("");
  await act(CSV, "Reopen");
  await showsRows(open, [working, [NOTES, "To do"]]);
  await act(CSV, "Cancel task");
  await showsRows(finished, [[CSV, "Canceled", "Export worker"], merged, settled]);
  await act(SPEED, "Unlink worker");
  await showsRows(open, [
    [NOTES, "To do"],
    [SPEED, "To do"],
  ]);
  await userEvent.keyboard("hello");
  expect(composerText()).toBe("");
  expect(server.calls).toEqual([
    sentTask("update", initiative, { id: "csv", resolution: "done" }),
    sentTask("update", initiative, { id: "csv", resolution: null }),
    sentTask("update", initiative, { id: "csv", resolution: "done" }),
    sentTask("update", initiative, { id: "csv", resolution: null }),
    sentTask("update", initiative, { id: "csv", resolution: "canceled" }),
    sentTask("update", initiative, { id: "speed", worker: null }),
  ]);
  expect(
    dispatchedCommands().filter(
      (command) => "threadId" in command && command.threadId === running.id,
    ),
  ).toEqual([]);
});

it("a task that only Linear closed can be reopened, and its page says what became of its issue", async () => {
  const closed = (
    outcome: "done" | "canceled" | null,
    mark: NonNullable<InitiativeTask["linear"]>["mark"] = null,
  ) => ({ linear: { state: { name: "Closed", type: "completed" }, mark, outcome } });
  const issue = {
    tracker: IssueTrackerKind.make("linear"),
    key: "WEB-12",
    url: "https://linear.app/acme/issue/WEB-12",
  };
  await using opened = await openTasks("closed-in-linear", {
    tasks: [
      savedTask("csv", CSV, { ...closed("done", "archived"), issue }),
      savedTask("speed", SPEED, closed("canceled")),
    ],
  });
  const { panel, open, finished, finishedHeader, act, button, initiative, server } = opened;
  await finishedHeader.click();
  await showsRows(finished, [
    [CSV, "Done"],
    [SPEED, "Canceled"],
  ]);
  await finished.getByRole("button", { name: CSV, exact: true }).click();
  const form = panel.getByRole("form");
  await expect.element(form).toMatchTextContent(/WEB-12\s*Closed in Linear\s*Archived in Linear/);
  await expect.element(button("Unlink worker")).not.toBeInTheDocument();
  await button("Reopen").click();
  await expect.element(button("Mark done")).toBeVisible();
  await button("Back to tasks").click();
  await act(SPEED, "Reopen");
  await showsRows(open, [
    [CSV, "To do"],
    [SPEED, "To do"],
  ]);
  expect(server.calls).toEqual([
    sentTask("update", initiative, { id: "csv", resolution: null }),
    sentTask("update", initiative, { id: "speed", resolution: null }),
  ]);

  await open.getByRole("button", { name: SPEED, exact: true }).click();
  await expect.element(form.getByText("To do", { exact: true })).toBeVisible();
  const moved = form.getByText("No longer in this project", { exact: true });
  await expect.element(moved).not.toBeInTheDocument();
  server.tasks.setTasks([savedTask("speed", SPEED, { ...closed(null, "moved"), issue })]);
  await expect.element(moved).toBeVisible();
});

it("unlinking Linear removes a task whose page is open: the list shows and its save is refused", async () => {
  const reply = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const tasks = threeTasks();
  await using opened = await openTasks("unlinked", {
    tasks,
    replyToTask: () => Deferred.await(reply),
  });
  const { panel, open, title, button, initiative, server } = opened;
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await userEvent.fill(title, "Mine");
  await button("Save").click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([sentTask("update", initiative, { id: "csv", title: "Mine" })]),
  );
  server.tasks.setTasks(tasks.slice(1));
  await showsTasks(open, [SPEED, NOTES]);
  await expect.element(panel.getByRole("textbox")).not.toBeInTheDocument();
  Deferred.doneUnsafe(
    reply,
    Effect.fail(new InitiativeTaskError({ reason: "not-found", message: "Task not found." })),
  );
  await expect.element(failurePopUp("Could not save").getByText("Task not found.")).toBeVisible();
  await showsTasks(open, [SPEED, NOTES]);
  await open.getByRole("button", { name: SPEED, exact: true }).click();
  await expect.element(title).toHaveValue(SPEED);
});

it("Answer opens that worker's request, also one asked below it, and not with a double-click", async () => {
  const parent = parentOf("answering-parent");
  await using opened = await openTasks("answering", {
    tasks: [
      savedTask("csv", CSV, taskWorker(ThreadId.make("answering-first"))),
      savedTask("speed", SPEED, taskWorker(parent.id)),
    ],
    workers: (root) => [
      askingWorker("answering-first", "Export worker"),
      parent,
      below(parent, approvalOf("answering-below", 5), root),
    ],
  });
  const { panel, button } = opened;
  await button(`Answer: ${parent.title}`).click();
  const hide = button(`Hide request: ${parent.title}`);
  await vi.waitFor(() => {
    expect(takesClicks(hide)).toBe(false);
    clickNow(hide);
  });
  const approve = button("Approve");
  await vi.waitFor(() => {
    expect(approve.elements()).toHaveLength(1);
    clickNow(approve);
  });
  await expect
    .element(panel.getByRole("group", { name: `Requests from ${parent.title}` }))
    .toBeVisible();
  // Playwright waits until the button takes clicks.
  await approve.click();
  await vi.waitFor(() => expect(responses()).toHaveLength(1));
  expect(responses()[0]).toMatchObject({ threadId: "answering-below", decision: "accept" });
});

it("a server without tasks gets no request for them and shows no tab", async () => {
  using _environment = installInitiatives([coordinator]);
  using server = serveInitiatives([cleanup], { tasks: threeTasks() });
  const { app, panel, show } = await openOverview();
  await using _app = app;
  const tabs = ["Threads", "Memory", "Instructions", "Scheduled tasks"];
  const section = panel.getByRole("group", { name: "Initiative section" });
  await vi.waitFor(() =>
    expect(
      section
        .getByRole("button")
        .elements()
        .map(({ textContent }) => textContent),
    ).toEqual(tabs),
  );
  for (const tab of tabs) await show(tab);
  await expect.element(panel.getByText("No scheduled tasks yet")).toBeVisible();
  expect(server.tasks.reads).toEqual([]);
});

it("tasks can be changed while paused, and only read while archived or without permission", async () => {
  await using opened = await openTasks("permissions", {
    tasks: threeTasks(),
    descriptions: { csv: "One row for each todo" },
  });
  const { panel, open, title, description, button, initiative, server } = opened;
  const archived = panel.getByText("This initiative is archived. Unarchive it to continue.");
  const controls = () =>
    panel
      .getByRole("button", { name: /^(New task|Reorder|Actions for)/ })
      .elements()
      .map((control) => control.getAttribute("aria-label") ?? control.textContent)
      .toSorted();
  const all = [
    ...[CSV, SPEED, NOTES].map((task) => `Actions for ${task}`),
    "New task",
    ...[CSV, SPEED, NOTES].map((task) => `Reorder ${task}`),
  ].toSorted();
  const showsControls = async (mayOperate: boolean) => {
    for (const status of ["archived", "paused", "active"] as const) {
      server.setList([{ ...initiative, status }]);
      const expected = mayOperate && status !== "archived" ? all : [];
      await vi.waitFor(() => expect([status, controls()]).toEqual([status, expected]));
      await showsTasks(open, [CSV, SPEED, NOTES]);
      await (status === "archived"
        ? expect.element(archived).toBeVisible()
        : expect.element(archived).not.toBeInTheDocument());
    }
  };
  await showsControls(true);
  {
    await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
    await vi.waitFor(() => expect(controls()).toEqual([]));
    await showsControls(false);
  }
  await vi.waitFor(() => expect(controls()).toEqual(all));

  await open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(button("Save")).toBeVisible();
  server.setList([{ ...initiative, status: "archived" }]);
  await expect.element(title).toHaveAttribute("readonly");
  await expect.element(description).toHaveAttribute("readonly");
  await expect.element(description).toHaveValue("One row for each todo");
  for (const change of ["Save", "Mark done", "Cancel task"]) {
    await expect.element(button(change)).not.toBeInTheDocument();
  }
});

it("a list that could not be read says why, and is only then empty when it has no tasks", async () => {
  const reason = "Could not read the tasks.";
  const answer = Deferred.makeUnsafe<never, InitiativeTaskError>();
  const stopped = Deferred.makeUnsafe<never, InitiativeTaskError>();
  let read: NonNullable<TasksOptions["readTasks"]> = () =>
    Stream.fromEffect(Deferred.await(answer));
  await using opened = await openTasks("unread", {
    readTasks: (live, of) => read(live, of),
  });
  const { panel, button } = opened;
  await expect.element(panel.getByRole("status", { name: "Loading", exact: true })).toBeVisible();
  await expect.element(panel.getByText("No tasks yet")).not.toBeInTheDocument();
  Deferred.doneUnsafe(answer, refusedTask(reason));
  await expect.element(panel.getByText(reason)).toBeVisible();
  await expect.element(panel.getByText("No tasks yet")).not.toBeInTheDocument();
  read = (live) => Stream.merge(live, Stream.fromEffect(Deferred.await(stopped)));
  await button("Retry").click();
  await expect.element(panel.getByText("No tasks yet")).toBeVisible();
  await expect.element(panel.getByText(reason)).not.toBeInTheDocument();

  // It was empty, but tasks may have been added since the updates stopped.
  read = (live) => live;
  Deferred.doneUnsafe(stopped, refusedTask(reason));
  await expect.element(panel.getByText(reason)).toBeVisible();
  await expect.element(panel.getByText("No tasks yet")).not.toBeInTheDocument();
  await button("Retry").click();
  await expect.element(panel.getByText("No tasks yet")).toBeVisible();
  await expect.element(panel.getByText(reason)).not.toBeInTheDocument();
  await expect.element(button("New task")).toBeVisible();
});

it("tasks and a description stay when their updates stop, with the reason and a way to go on", async () => {
  const stop = {
    list: Deferred.makeUnsafe<never, InitiativeTaskError>(),
    description: Deferred.makeUnsafe<never, InitiativeTaskError>(),
  };
  const stopped = new Set<string>();
  await using opened = await openTasks("stopped", {
    tasks: threeTasks(),
    descriptions: { csv: "As CSV" },
    readTasks: (live, of) =>
      stopped.has(of) ? live : Stream.merge(live, Stream.fromEffect(Deferred.await(stop[of]))),
  });
  const { panel, open, description, button, server } = opened;
  const csv = open.getByRole("button", { name: CSV, exact: true });
  // Playwright waits until the list takes clicks.
  await button(`Reorder ${CSV}`).click();
  const listReason = panel.getByText("Could not read the tasks.");
  stopped.add("list");
  Deferred.doneUnsafe(stop.list, refusedTask("Could not read the tasks."));
  await vi.waitFor(() => {
    expect(listReason.elements()).toHaveLength(1);
    expect(takesClicks(csv)).toBe(false);
  });
  expect(isAbove(listReason, open)).toBe(true);
  await showsTasks(open, [CSV, SPEED, NOTES]);
  server.tasks.change("speed", { title: "Search faster" });
  await button("Retry").click();
  await vi.waitFor(() => {
    expect(listReason.elements()).toHaveLength(0);
    expect(takesClicks(csv)).toBe(false);
  });
  await showsTasks(open, [CSV, "Search faster", NOTES]);

  await csv.click();
  await expect.element(description).toHaveValue("As CSV");
  const markDone = button("Mark done");
  await opened.title.click();
  const reason = panel.getByText("Could not read the description.");
  stopped.add("description");
  Deferred.doneUnsafe(stop.description, refusedTask("Could not read the description."));
  await vi.waitFor(() => {
    expect(reason.elements()).toHaveLength(1);
    expect(takesClicks(markDone)).toBe(false);
  });
  expect(isAbove(description, reason)).toBe(true);
  await expect.element(description).toHaveValue("As CSV");
  server.tasks.describe("csv", "As TSV");
  await button("Retry").click();
  await vi.waitFor(() => {
    expect(reason.elements()).toHaveLength(0);
    expect(takesClicks(markDone)).toBe(false);
  });
  await expect.element(description).toHaveValue("As TSV");
});

it("losing the connection keeps the tasks and the unsaved text, and a save says why it failed", async () => {
  await using opened = await openTasks("offline", { tasks: threeTasks() });
  const { panel, open, title, button, initiative, server } = opened;
  await showsTasks(open, [CSV, SPEED, NOTES]);
  const connected = panel.element().textContent;
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await userEvent.fill(title, "Mine");
  await using lost = dropConnection();
  // Nothing on this page says so, and a save sent before the app has noticed would still arrive.
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(environmentPresentations.presentationAtom(ENVIRONMENT_ID))?.connection
        .phase,
    ).not.toBe("connected"),
  );
  await button("Save").click();
  await expect
    .element(failurePopUp("Could not save").getByText("Render scenarios is not connected."))
    .toBeVisible();
  await expect.element(title).toHaveValue("Mine");
  expect(server.calls).toEqual([]);
  await expect.element(button("Retry")).not.toBeInTheDocument();
  await button("Back to tasks").click();
  await showsTasks(open, [CSV, SPEED, NOTES]);
  expect(panel.element().textContent).toBe(connected);
  await open.getByRole("button", { name: CSV, exact: true }).click();
  await expect.element(title).toHaveValue("Mine");
  await lost.reconnect();
  await button("Save").click();
  await vi.waitFor(() =>
    expect(server.calls).toEqual([sentTask("update", initiative, { id: "csv", title: "Mine" })]),
  );
});
