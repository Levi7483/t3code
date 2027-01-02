import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeRunDecisionId } from "@t3tools/contracts/initiativeRun";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { ToastProvider } from "../ui/toast";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { PullRequestSpeedActions, PullRequestSpeedModeProvider } from "./PullRequestSpeedActions";
import { usePullRequestActionRunner, usePullRequestHandoffs } from "./usePullRequestActions";

const state = vi.hoisted(() => ({
  runAction: vi.fn(),
  /** The question what a click would land. */
  heldPullRequest: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      runAction: { ...actual.pullRequestEnvironment.runAction, permissionAtom: () => allowed },
    },
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) =>
    command.label.endsWith(":run-action") ? state.runAction : state.heldPullRequest) as never,
}));
vi.mock(import("~/state/use-atom-query-runner"), () => ({
  useAtomQueryRunner: (() => state.heldPullRequest) as never,
}));
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const configs = new Map([
    ["with-runs", { environment: { capabilities: { initiativeRuns: true } } }],
  ]);
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: Atom.make(configs) as never,
    },
  };
});
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), () => ({
  usePreparePullRequestThreadAction: (() => ({ run: state.prepareThread })) as never,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function MergeButton({
  reference,
  environment = "environment",
}: {
  reference: PullRequestRef;
  environment?: string;
}) {
  const { actionPending, confirmation, pendingAction, perform } = usePullRequestActionRunner({
    environmentId: EnvironmentId.make(environment),
    reference,
    headSha: `head-${reference.number}`,
    terminology: sourceControlClients.get(undefined).changeRequest,
  });
  return (
    <>
      <button type="button" disabled={actionPending} onClick={() => void perform("merge")}>
        {pendingAction === "merge" ? "Merging..." : "Merge"}
      </button>
      {confirmation}
    </>
  );
}

function setup() {
  state.runAction.mockReset();
  state.heldPullRequest.mockReset();
  state.newThread.mockReset();
  state.prepareThread.mockReset();
}

it("blocks immediate actions when the window missed Shift being released", async () => {
  setup();
  const onCloseSweepStart = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <PullRequestSpeedModeProvider>
        <PullRequestSpeedActions
          entry={{
            environmentId: EnvironmentId.make("environment"),
            projectId: ProjectId.make("project"),
            host: "github.com",
            repository: "owner/repo",
            number: 1,
            state: "open",
            isDraft: false,
          }}
          hostActions={new Set(["close", "merge"])}
          terminology={sourceControlClients.get(undefined).changeRequest}
          onCloseSweepStart={onCloseSweepStart}
        />
      </PullRequestSpeedModeProvider>
    </SharedTooltipProvider>,
  );
  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
  });
  const close = screen.getByRole("button", { name: "Close #1" }).element();
  const merge = screen.getByRole("button", { name: "Merge #1" }).element();
  await act(() => {
    merge.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    close.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
  });
  expect(state.runAction).not.toHaveBeenCalled();
  expect(onCloseSweepStart).not.toHaveBeenCalled();
  await expect.element(close).not.toBeVisible();
});

it("keeps pending merges with their pull request when navigating between threads", async () => {
  setup();
  const first: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 1,
  };
  const second = { ...first, number: 2 };
  const firstResult = deferred<{ _tag: "Success"; value: void }>();
  const secondResult = deferred<{ _tag: "Success"; value: void }>();
  state.runAction
    .mockReturnValueOnce(firstResult.promise)
    .mockReturnValueOnce(secondResult.promise);
  await using screen = await render(<MergeButton reference={first} />);
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("Merging...");
  await screen.rerender(
    <MergeButton reference={{ ...first, projectId: ProjectId.make("other-project") }} />,
  );
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
  expect(state.runAction).toHaveBeenCalledTimes(2);
  // This environment doesn't know autonomous runs.
  expect(state.heldPullRequest).not.toHaveBeenCalled();
  // Each merge is pinned to the head its own row showed.
  expect(state.runAction.mock.calls.map(([call]) => call.input.expectedHeadSha)).toEqual([
    "head-1",
    "head-2",
  ]);

  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await act(async () => {
    firstResult.resolve({ _tag: "Success", value: undefined });
    await firstResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await act(async () => {
    secondResult.resolve({ _tag: "Success", value: undefined });
    await secondResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
});

function FixChecksButton({ mode = "worktree" }: { mode?: "worktree" | "local" }) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: "https://github.com/owner/repo/pull/1",
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() => void startHandoff("fix", { prompt: "Fix the checks" }, mode)}
    >
      Fix
    </button>
  );
}

it.each([
  ["button", "worktree"],
  ["button", "local"],
] as const)(
  "stops a pull request handoff when its loading toast is dismissed via %s (%s)",
  async (dismissVia, mode) => {
    setup();
    const draftId = DraftId.make(`draft-dismiss-${dismissVia}-${mode}`);
    const threadId = ThreadId.make(`thread-dismiss-${dismissVia}-${mode}`);
    const prepared = deferred<{
      _tag: "Success";
      value: {
        branch: string;
        worktreePath: string;
        isOnPullRequestHead: boolean;
        pullRequest: { url: string };
      };
    }>();
    state.newThread.mockImplementation(async (projectRef) => {
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
          threadId,
        });
      return { draftId, threadId };
    });
    state.prepareThread.mockReturnValueOnce(prepared.promise);
    await using screen = await render(
      <ToastProvider>
        <FixChecksButton mode={mode} />
      </ToastProvider>,
    );

    const fixButton = screen.getByRole("button", { name: "Fix" });
    await userEvent.click(fixButton);
    const toast = screen.getByRole("dialog", { name: "Preparing the pull request checkout..." });
    await expect.element(toast).toBeVisible();
    await vi.waitFor(() => {
      expect(state.prepareThread).toHaveBeenCalledTimes(1);
    });
    const waitingSend = readPendingWorkspaceDefault(draftId);
    expect(waitingSend).not.toBeNull();
    if (dismissVia === "button") {
      await userEvent.click(toast.getByRole("button", { name: "Dismiss notification" }));
    } else {
      await userEvent.click(toast.getByText("Preparing the pull request checkout..."));
      await expect.element(toast).toHaveFocus();
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(toast).not.toBeInTheDocument();
    await expect.element(fixButton).toBeDisabled();
    if (mode === "worktree") {
      await expect(waitingSend).resolves.toBe(false);
      expect(readPendingWorkspaceDefault(draftId)).toBeNull();
    } else {
      // A local checkout still moves the project's ref, so the draft's send keeps waiting.
      expect(readPendingWorkspaceDefault(draftId)).toBe(waitingSend);
    }

    await act(async () => {
      prepared.resolve({
        _tag: "Success",
        value: {
          branch: "pr-1",
          worktreePath: "/repo-worktrees/pr-1",
          isOnPullRequestHead: true,
          pullRequest: { url: "https://github.com/owner/repo/pull/1" },
        },
      });
      await prepared.promise;
    });

    await expect.element(fixButton).toBeEnabled();
    await expect(waitingSend).resolves.toBe(false);
    await vi.waitFor(() => {
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch ?? null).toBeNull();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");
    });
  },
);

function CheckOutButton({
  number = 1,
  label = "Check out",
  prompt,
  onResult,
}: {
  number?: number;
  label?: string;
  prompt?: string;
  onResult?: (result: "failed" | undefined) => void;
}) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: `https://github.com/owner/repo/pull/${number}`,
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() =>
        void startHandoff("checkout", prompt === undefined ? null : { prompt }).then(onResult)
      }
    >
      {label}
    </button>
  );
}

it("moves the draft the user typed into during a checkout onto the checkout", async () => {
  setup();
  const prepared = deferred<{
    _tag: "Success";
    value: {
      branch: string;
      worktreePath: string;
      isOnPullRequestHead: boolean;
      pullRequest: { url: string };
    };
  }>();
  // Like the real handler: a draft with user content is not reused, so a later call opens another.
  state.newThread.mockImplementation(
    async (
      projectRef,
      options?: { branch?: string; worktreePath?: string; environmentSelection?: "manual" },
    ) => {
      const store = useComposerDraftStore.getState();
      const draftId = DraftId.make(
        options?.branch || options?.worktreePath ? "draft-pointed" : "draft-opened",
      );
      store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
        threadId: ThreadId.make(`thread-${draftId}`),
        branch: options?.branch ?? null,
        worktreePath: options?.worktreePath ?? null,
        ...(options?.environmentSelection
          ? { environmentSelection: options.environmentSelection }
          : {}),
      });
      return { draftId, threadId: ThreadId.make(`thread-${draftId}`) };
    },
  );
  state.prepareThread.mockReturnValueOnce(prepared.promise);
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Check out" }));
  await expect.poll(() => state.prepareThread.mock.calls.length).toBe(1);
  const opened = DraftId.make("draft-opened");
  // Auto routing would otherwise move the draft to another machine and drop the checkout.
  expect(useComposerDraftStore.getState().getDraftSession(opened)?.environmentSelection).toBe(
    "manual",
  );
  useComposerDraftStore.getState().setPrompt(opened, "Review this pull request");
  // A send from this draft waits for the checkout.
  expect(readPendingWorkspaceDefault(opened)).not.toBeNull();
  await act(async () => {
    prepared.resolve({
      _tag: "Success",
      value: {
        branch: "pr-1",
        worktreePath: "/repo-worktrees/pr-1",
        isOnPullRequestHead: true,
        pullRequest: { url: "https://github.com/owner/repo/pull/1" },
      },
    });
    await prepared.promise;
  });
  await expect.element(screen.getByRole("dialog", { name: "Checked out" })).toBeVisible();

  expect(useComposerDraftStore.getState().getComposerDraft(opened)?.prompt).toBe(
    "Review this pull request",
  );
  expect(useComposerDraftStore.getState().getDraftSession(opened)).toMatchObject({
    branch: "pr-1",
    worktreePath: "/repo-worktrees/pr-1",
  });
  expect(readPendingWorkspaceDefault(opened)).toBeNull();
});

it("reports a failed checkout so the prompt link can offer it again", async () => {
  setup();
  state.newThread.mockRejectedValueOnce(new Error("no thread"));
  const onResult = vi.fn();
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton onResult={onResult} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Check out" }));
  await expect.poll(() => onResult.mock.calls).toEqual([["failed"]]);
});

it("asks before it merges what waits for an interview", async () => {
  setup();
  const reference: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 3,
  };
  const unanswered = Array.from({ length: 7 }, (_, index) => `Question ${index + 1}?`);
  const door = {
    id: InitiativeRunDecisionId.make("door"),
    version: "2",
    question: "Delete the old data?",
    choice: "All files",
    reason: "Can't be undone later: Nobody has a copy.\n\nIt takes up room.",
    kind: "decision",
    undoable: false,
    changedTo: "Only temporary files",
    reworkState: "ready",
  };
  state.heldPullRequest.mockResolvedValue({
    _tag: "Success",
    value: {
      initiatives: [
        {
          initiativeId: ThreadId.make("cleanup"),
          name: "Clean up dates",
          unanswered: [door.question, ...unanswered],
          oneWayDoors: [door],
        },
        { initiativeId: ThreadId.make("release"), name: "Release notes", unanswered: [] },
      ],
      lands: [
        { repository: "owner/repo", number: 1 },
        { repository: "owner/repo", number: 2 },
      ],
      into: [],
      unchecked: false,
    },
  });
  state.runAction.mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(
    <ToastProvider>
      <MergeButton reference={reference} environment="with-runs" />
    </ToastProvider>,
  );
  const merge = screen.getByRole("button", { name: "Merge", exact: true });
  const dialog = page.getByRole("alertdialog", {
    name: "This pull request waits for an interview",
  });

  await userEvent.click(merge);
  await expect.element(dialog).toBeVisible();
  for (const text of [
    "you approve this one-way door",
    // As on its card in the interview.
    "Delete the old data?Can't be undone laterNobody has a copy.The agent choseAll filesYou asked forOnly temporary filesThe rework is done.",
    "“Clean up dates” still has 7 decisions",
    "Nothing in “Release notes” needs your answer now, but its interview isn't finished.",
    "#1",
    "#2",
    "Question 5?",
    "2 more",
  ]) {
    await expect.element(dialog).toMatchTextContent(text);
  }
  await expect.element(dialog).not.toMatchTextContent("Question 6?");
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(merge).toBeEnabled();
  expect(state.runAction).not.toHaveBeenCalled();

  await userEvent.click(merge);
  await userEvent.click(dialog.getByRole("button", { name: "Approve and merge" }));
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(merge).toBeEnabled();
  expect(state.runAction.mock.calls.map(([call]) => call.input)).toEqual([
    {
      ...reference,
      action: "merge",
      expectedHeadSha: "head-3",
      confirmHeld: true,
      confirmedDecisions: [{ id: "door", version: "2" }],
    },
  ]);
  expect(state.heldPullRequest.mock.calls.map(([call]) => call.input)).toEqual([
    { ...reference, action: "merge" },
    { ...reference, action: "merge" },
  ]);
});

it("merges at once what nothing waits for, and sends nothing if it couldn't ask", async () => {
  setup();
  const reference: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 4,
  };
  state.heldPullRequest
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Not connected"))))
    .mockResolvedValue({ _tag: "Success", value: null });
  state.runAction.mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(
    <ToastProvider>
      <MergeButton reference={reference} environment="with-runs" />
    </ToastProvider>,
  );
  const merge = screen.getByRole("button", { name: "Merge", exact: true });

  await userEvent.click(merge);
  await expect.element(page.getByText("Not connected")).toBeInTheDocument();
  await expect.element(merge).toBeEnabled();
  expect(state.runAction).not.toHaveBeenCalled();

  await userEvent.click(merge);
  await expect.poll(() => state.runAction.mock.calls.length).toBe(1);
  expect(state.runAction.mock.calls[0]![0].input).toEqual({
    ...reference,
    action: "merge",
    expectedHeadSha: "head-4",
  });
});
