import type {
  InitiativeQueueAction,
  InitiativeQueueControls,
  InitiativeQueueLiftInput,
} from "@t3tools/contracts/initiativeQueue";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  signInWith,
} from "../../../test/fakeEnvironment";
import {
  plannedTask,
  queued,
  refusedChange,
  servePlan,
  type ServePlanOptions,
} from "../../../test/initiativePlanFixtures";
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

const AT = "2026-03-17T19:12:28.000Z";
const DISK = "The disk is almost full";
const controls = (seq: number, change: Partial<InitiativeQueueControls> = {}) => ({
  seq,
  limit: null,
  hold: null,
  ...change,
});
const held = { hold: { reason: DISK, at: AT, until: null } };
const entry = (
  seq: number,
  change: Partial<InitiativeQueueAction> = {},
): InitiativeQueueAction => ({
  seq,
  actor: "coordinator",
  action: "hold",
  limit: null,
  until: null,
  reason: DISK,
  refusal: null,
  at: AT,
  ...change,
});

/** Opens the Tasks tab of an initiative of its own. */
async function openTasks(id: string, options: Partial<ServePlanOptions>) {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(
    servePlan(id, {
      tasks: [plannedTask("csv", "Add CSV export", { ...queued, waiting: { kind: "held" } })],
      ...options,
    }),
  );
  const lifts: Array<number> = [];
  const history: Array<InitiativeQueueAction> = [entry(1)];
  const answers = {
    lift: Effect.sync((): unknown => {
      server.setQueue({ coordinator: controls(9) });
      return {};
    }) as Effect.Effect<unknown, InitiativeTaskError>,
    history: Effect.sync((): unknown => ({ actions: [...history] })) as Effect.Effect<
      unknown,
      InitiativeTaskError
    >,
  };
  stack.use(
    answerRpc(WS_METHODS.initiativeQueueLift, ({ seq }: InitiativeQueueLiftInput) =>
      Effect.suspend(() => {
        lifts.push(seq);
        return answers.lift;
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.initiativeQueueHistory, () => Effect.suspend(() => answers.history)),
  );
  await page.viewport(1400, 900);
  const app = stack.use(await openApp("/initiatives"));
  await page.getByRole("main").getByText(server.initiative.name, { exact: true }).click();
  const panel = await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${id}`);
    const content = document.querySelector("[data-right-panel-surface-content]");
    if (!(content instanceof HTMLElement)) throw new Error("The right panel is closed");
    return page.elementLocator(content);
  });
  await panel.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect.element(panel.getByText("Workers at once", { exact: true })).toBeVisible();
  const opened = stack.move();
  return {
    panel,
    server,
    lifts,
    history,
    answers,
    lift: panel.getByRole("button", { name: "Lift", exact: true }),
    historyButton: panel.getByRole("button", { name: "Queue history" }),
    entries: panel.getByRole("list").filter({ hasText: /Coordinator ·/ }),
    [Symbol.asyncDispose]: () => opened.disposeAsync(),
  };
}

it("the Tasks tab shows the coordinator's hold and limit, and lifts what the user saw", async () => {
  await using opened = await openTasks("held", {
    queue: {
      running: 1,
      coordinator: controls(4, {
        ...held,
        limit: { value: 1, reason: "Usage is running low", at: AT },
      }),
    },
  });
  const { panel, server, lift, lifts, answers } = opened;
  const status = panel.getByRole("status").filter({ hasText: DISK });
  await expect
    .element(status)
    .toMatchTextContent(/The coordinator is holding new tasks\s*The disk is almost full/);
  await expect
    .element(status)
    .toMatchTextContent(/limited workers at once to 1\s*Usage is running low/);
  // The user's own limit stays what they set.
  await expect.element(panel.getByRole("textbox", { name: "Workers at once" })).toHaveValue("3");
  await expect
    .element(panel.getByRole("listitem").filter({ hasText: "Add CSV export" }))
    .toMatchTextContent("The coordinator is holding new tasks");

  const message = "The queue's controls changed since you last looked.";
  const save = answers.lift;
  answers.lift = refusedChange(message);
  await lift.click();
  await expect
    .element(
      page
        .getByRole("dialog")
        .filter({ hasText: "Could not lift the coordinator's hold or limit" })
        .getByText(message),
    )
    .toBeVisible();
  answers.lift = save;
  server.setQueue({
    coordinator: controls(5, { hold: { ...held.hold, until: "2999-01-01T18:00:00.000Z" } }),
  });
  await expect.element(status).toMatchTextContent(/holding new tasks until .*2999/);
  await vi.waitFor(async () => {
    await lift.click({ timeout: 500 });
    expect(lifts).toEqual([4, 5]);
  });
  await expect.element(lift).not.toBeInTheDocument();
  await expect.element(opened.historyButton).toBeVisible();
});

it("the history says who did what and why, what was refused, and follows the queue", async () => {
  const user = { actor: "user", reason: null } as const;
  await using opened = await openTasks("history", { queue: { coordinator: controls(4) } });
  const { panel, server, history, historyButton, answers } = opened;
  await expect.element(panel.getByText(DISK)).not.toBeInTheDocument();
  history.splice(
    0,
    1,
    entry(4, { action: "continue", refusal: "The queue isn't stopped." }),
    entry(3, { ...user, action: "set-limit", limit: 2 }),
    entry(2, { action: "set-limit", limit: 1, reason: "Usage is running low" }),
    entry(1, { until: "tomorrow", refusal: "until must be a future time." }),
  );
  const load = answers.history;
  answers.history = Effect.fail(
    new InitiativeTaskError({
      reason: "failed",
      message: "Could not read the queue's history.",
    }),
  );
  await historyButton.click();
  await expect.element(panel.getByText("Could not read the queue's history.")).toBeVisible();
  answers.history = load;
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  const rows = opened.entries.getByRole("listitem");
  const says = (index: number, text: RegExp) =>
    expect.element(rows.nth(index)).toMatchTextContent(text);
  await says(
    0,
    /Coordinator · Continue the queue · .*The disk.*Refused: The queue isn't stopped\./,
  );
  await says(1, /You · Workers at once: 2 · /);
  await says(2, /Coordinator · Workers at once: 1 · .*Usage is running low/);
  await says(3, /Hold new tasks until tomorrow.*Refused: until must be a future time\./);

  history.unshift(entry(5));
  server.setQueue({ coordinator: controls(5, held) });
  await says(0, /Coordinator · Hold new tasks · /);
  expect(rows.elements()).toHaveLength(5);
});

it("nothing shows before the coordinator acts, and a reader can't lift its hold", async () => {
  await using _signedIn = await signInWith([AuthOrchestrationReadScope]);
  await using opened = await openTasks("reader", {});
  const { panel, server, lift, historyButton } = opened;
  await expect.element(historyButton).not.toBeInTheDocument();
  server.setQueue({ coordinator: controls(1, held) });
  await expect.element(panel.getByText(DISK)).toBeVisible();
  await expect.element(historyButton).toBeVisible();
  await expect.element(lift).not.toBeInTheDocument();
});
