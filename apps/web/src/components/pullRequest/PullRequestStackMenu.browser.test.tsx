import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  detail: "",
  sent: [] as unknown[],
  /** The question what a click would land. */
  heldPullRequest: vi.fn(),
}));

vi.mock(import("~/state/use-atom-command"), async () => {
  const { PullRequestOperationError } = await import("@t3tools/contracts/pullRequest");
  const { Cause } = await import("effect");
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: ((command: { readonly label: string }) =>
      command.label.endsWith(":run-action")
        ? async (call: { readonly input: unknown }) => {
            state.sent.push(call.input);
            return AsyncResult.failure(
              Cause.fail(
                new PullRequestOperationError({ operation: "runAction", detail: state.detail }),
              ),
            );
          }
        : state.heldPullRequest) as never,
  };
});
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

import "~/index.css";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { PullRequestStackMenu } from "./PullRequestStackMenu";

function setup(detail: string) {
  state.detail = detail;
  state.sent = [];
  state.heldPullRequest.mockReset();
}

const HEAD_MOVED = "The stack head moved. Refresh the stack before trying again.";

it.each([{ label: "Merge stack", detail: HEAD_MOVED, description: HEAD_MOVED }])(
  "$label refused with $detail shows $description",
  async (row) => {
    setup(row.detail);
    await using screen = await render(
      <ToastProvider>
        <PullRequestStackMenu
          environmentId={EnvironmentId.make("environment")}
          reference={{
            projectId: ProjectId.make("project"),
            repository: "owner/repository",
            number: 2,
          }}
          hostLabel="GitHub"
          terminology={sourceControlClients.get("github").changeRequest}
          stack={{
            id: "stack",
            number: 1,
            url: "https://github.com/owner/repository/stack/1",
            base: "main",
            layers: [{ number: 2, headBranch: "feature", headSha: "abc123", state: "open" }],
          }}
          canMerge
          shownHeadSha="shown"
          stale={false}
          canRebase
          canAutoMerge={false}
          preferAutoMerge={false}
          autoMergeArmed={false}
          canCancelAutoMerge={false}
          mergeMethod="squash"
          onActed={() => {}}
        />
      </ToastProvider>,
    );
    if (row.label === "Rebase stack") {
      await screen.getByRole("button", { name: "Stack 1, layer 1 of 1" }).click();
      await page.getByRole("menuitem", { name: row.label }).click();
    } else {
      await screen.getByRole("button", { name: row.label, exact: true }).click();
    }
    await page.getByRole("dialog").getByRole("button", { name: row.label, exact: true }).click();
    await expect.element(page.getByText(row.description, { exact: true })).toBeInTheDocument();
    // The stack's own read can be ahead of the head the reader was shown; a merge lands only that one.
    expect(state.sent).toEqual([
      expect.objectContaining(
        row.label === "Merge stack"
          ? { expectedHeadSha: "shown", expectedStackHeads: [{ number: 2, headSha: "abc123" }] }
          : { action: "update-branch" },
      ),
    ]);
    if (row.label !== "Merge stack") expect(state.sent[0]).not.toHaveProperty("expectedHeadSha");
  },
);

it("asks a second time before it merges a stack that waits for an interview", async () => {
  setup(HEAD_MOVED);
  state.heldPullRequest.mockResolvedValue({
    _tag: "Success",
    value: {
      initiatives: [
        {
          initiativeId: ThreadId.make("cleanup"),
          name: "Clean up dates",
          unanswered: ["Which library parses dates?"],
        },
      ],
      lands: [{ repository: "owner/repository", number: 1 }],
      into: [],
      unchecked: false,
    },
  });
  const reference = {
    projectId: ProjectId.make("project"),
    repository: "owner/repository",
    number: 2,
  };
  await using screen = await render(
    <ToastProvider>
      <PullRequestStackMenu
        environmentId={EnvironmentId.make("with-runs")}
        reference={reference}
        hostLabel="GitHub"
        terminology={sourceControlClients.get("github").changeRequest}
        stack={{
          id: "stack",
          number: 7,
          url: "https://github.com/owner/repository/stack/7",
          base: "main",
          layers: [
            { number: 1, headBranch: "lower", headSha: "abc", state: "open" },
            { number: 2, headBranch: "feature", headSha: "abc123", state: "open" },
          ],
        }}
        canMerge
        shownHeadSha="shown"
        stale={false}
        canRebase
        canAutoMerge={false}
        preferAutoMerge={false}
        autoMergeArmed={false}
        canCancelAutoMerge={false}
        mergeMethod="squash"
        onActed={() => {}}
      />
    </ToastProvider>,
  );
  const mergeStack = async () => {
    await screen.getByRole("button", { name: "Merge stack", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Merge stack", exact: true })
      .click();
  };
  const question = page.getByRole("alertdialog", {
    name: "This pull request waits for an interview",
  });

  await mergeStack();
  for (const text of ["Clean up dates", "#1", "Which library parses dates?"]) {
    await expect.element(question).toMatchTextContent(text);
  }
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect.element(question).not.toBeInTheDocument();
  expect(state.sent).toEqual([]);

  await mergeStack();
  await question.getByRole("button", { name: "Merge anyway" }).click();
  await expect.element(page.getByText(HEAD_MOVED, { exact: true })).toBeInTheDocument();
  expect(state.sent).toEqual([
    {
      ...reference,
      action: "merge",
      stackNumber: 7,
      expectedHeadSha: "shown",
      expectedStackHeads: [
        { number: 1, headSha: "abc" },
        { number: 2, headSha: "abc123" },
      ],
      mergeMethod: "squash",
      confirmHeld: true,
    },
  ]);
  expect(state.heldPullRequest.mock.calls[0]![0].input).toEqual({
    ...reference,
    action: "merge",
    stackNumbers: [1, 2],
  });
});
