import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), approvalsAtom: null as unknown }));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

const thread = {
  environmentId: EnvironmentId.make("child-env"),
  threadId: ThreadId.make("child"),
};
const approval = (id: string, title: string): ChildThreadApproval => ({
  thread,
  title,
  approval: {
    requestId: RuntimeRequestId.make(id),
    requestKind: "command",
    detail: "Run compiler",
    createdAt: "2026-11-01T00:00:00.000Z",
    responseCapability: "live",
  },
});

function setup() {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    approval("approval", "Compile task"),
  ]);
}

it("shows a failed decision and clears the error when the user retries", async () => {
  setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

/** Shows approvals by id. For tests with fake timers. */
async function showApprovals(...first: ReadonlyArray<string>) {
  state.respond.mockReset();
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  const view = (ids: ReadonlyArray<string>) => {
    state.approvalsAtom = Atom.make(ids.map((id) => approval(id, id)));
    return <ChildThreadApprovals threadRef={{ ...thread }} onOpenThread={() => {}} />;
  };
  const screen = await render(view(first));
  return {
    show: (...ids: ReadonlyArray<string>) => screen.rerender(view(ids)),
    approve: (id: string) => {
      const card = screen.getByRole("region", { name: `Approval from ${id}` });
      card
        .getByRole("button", { name: "Approve", exact: true })
        .query()
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    },
    answered: () => state.respond.mock.calls.map(([{ input }]) => input.requestId),
    pass: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

it("a second click does not approve what replaced an approval that just appeared", async () => {
  using _timers = fakeTimers();
  await using list = await showApprovals("first-a", "first-b");
  list.approve("first-a");
  await list.show("first-b");
  list.approve("first-b");
  expect(list.answered()).not.toContain("first-b");
  await list.pass(500);
  list.approve("first-b");
  expect(list.answered()).toContain("first-b");
});

it("approvals that keep arriving do not block the ones already there", async () => {
  using _timers = fakeTimers();
  await using list = await showApprovals("gone", "early", "waiting");
  await list.pass(500);
  await list.show("early", "waiting");
  await list.pass(300);
  await list.show("early", "waiting", "burst-1");
  list.approve("early");
  expect(list.answered()).toEqual([]);
  await list.pass(200);
  list.approve("early");
  list.approve("burst-1");
  expect(list.answered()).toEqual(["early"]);
  await list.pass(100);
  await list.show("early", "waiting", "burst-1", "burst-2");
  await list.pass(200);
  list.approve("waiting");
  list.approve("burst-1");
  list.approve("burst-2");
  expect(list.answered()).toEqual(["early", "waiting", "burst-1"]);
});
