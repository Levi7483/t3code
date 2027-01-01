import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { InitiativeRunStartInput } from "@t3tools/contracts/initiativeRun";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import { plannedTask, proposed, servePlan } from "../../../test/initiativePlanFixtures";
import {
  refusedInterview,
  serveInterview,
  type ServeInterviewOptions,
} from "../../../test/initiativeRunFixtures";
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

const CSV = "Add CSV export";
const SPEED = "Speed up search";
const TASKS = [plannedTask("csv", CSV, proposed), plannedTask("speed", SPEED, proposed)];

/** Opens an initiative's chat, with its panel beside it. */
async function openPanel(id: string, name: string) {
  await page.viewport(1400, 900);
  const app = await openApp("/initiatives");
  await page.getByRole("main").getByText(name, { exact: true }).click();
  await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${id}`);
  });
  return app;
}

async function openRun(id: string, options: ServeInterviewOptions) {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(serveInterview(id, options));
  stack.use(await openPanel(id, server.initiative.name));
  const opened = stack.move();
  return { server, [Symbol.asyncDispose]: () => opened.disposeAsync() };
}

const mode = () => page.getByRole("switch", { name: "Autonomous mode", exact: true });
const form = () => page.getByRole("dialog", { name: "Turn on autonomous mode" });
const approval = (title: string) => form().getByRole("checkbox", { name: `Approve: ${title}` });
const turnOn = () => form().getByRole("button", { name: "Turn on", exact: true });
const startsOf = (server: ReturnType<typeof serveInterview>) =>
  server.calls.flatMap(({ method, input }) =>
    method === WS_METHODS.initiativeRunStart ? [input as InitiativeRunStartInput] : [],
  );

it("starts with the goal and the ticked tasks, and leaves the others to the user", async () => {
  await using run = await openRun("run-start", { neverRan: true, plan: { tasks: TASKS } });
  const { server } = run;

  await mode().click();
  await expect.element(form().getByLabelText("Goal")).toHaveValue(server.initiative.goal);
  await expect.element(approval(CSV)).toBeChecked();
  await expect.element(form().getByText(/Automatic resume is off/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(form()).not.toBeInTheDocument();
  await expect.element(mode()).not.toBeChecked();
  expect(server.calls).toEqual([]);

  await mode().click();
  await approval(SPEED).click();
  await form().getByLabelText("Goal").fill("  ");
  await turnOn().click();
  await expect.element(form().getByRole("alert")).toHaveTextContent("Enter a goal.");
  await form().getByLabelText("Goal").fill("Relaunch the website");
  await form().getByLabelText("End time (optional)").fill("2020-01-01T10:00");
  await turnOn().click();
  await expect.element(form().getByText("The end time has passed.")).toBeVisible();
  await form().getByLabelText("End time (optional)").fill("");
  await turnOn().click();

  await expect.element(form()).not.toBeInTheDocument();
  await expect.element(mode()).toBeChecked();
  expect(startsOf(server)).toEqual([
    expect.objectContaining({
      goal: "Relaunch the website",
      endsAt: null,
      goalCheck: { enabled: false, modelSelection: null },
      approve: [{ id: "csv", fingerprint: "csv-1" }],
      leave: ["speed"],
    }),
  ]);

  await page.getByRole("button", { name: "Skip questions" }).click();
  await expect.element(page.getByText(/^Running since/)).toBeVisible();
  await mode().click();
  await expect.element(mode()).not.toBeChecked();
  await expect.element(page.getByText("Interview ready", { exact: true }).first()).toBeVisible();
});

it("unticks a task that changes while the form is open", async () => {
  await using run = await openRun("run-changed", { neverRan: true, plan: { tasks: TASKS } });
  const { server } = run;
  await mode().click();
  await expect.element(approval(CSV)).toBeChecked();
  server.changeTask("csv", { fingerprint: "csv-2" });
  await expect.element(form().getByText(/^It changed since you opened this form/)).toBeVisible();
  await expect.element(approval(CSV)).not.toBeChecked();
  await approval(CSV).click();
  await turnOn().click();
  await expect.element(form()).not.toBeInTheDocument();
  expect(startsOf(server)[0]?.approve).toEqual([
    { id: "csv", fingerprint: "csv-2" },
    { id: "speed", fingerprint: "speed-1" },
  ]);
});

it("keeps the form and its run id when the start is refused", async () => {
  await using run = await openRun("run-refused", {
    neverRan: true,
    reply: (save, index) =>
      index === 0
        ? refusedInterview("changed", "A task has changed since you opened this.")
        : save.pipe(Effect.orDie),
  });
  await mode().click();
  await turnOn().click();
  await expect
    .element(form().getByRole("alert"))
    .toHaveTextContent("A task has changed since you opened this.");
  await turnOn().click();
  await expect.element(mode()).toBeChecked();
  const [first, second] = startsOf(run.server);
  expect(second?.runId).toBe(first?.runId);
});

it("goes on with a run that ended", async () => {
  await using run = await openRun("run-again", { workersWorking: 1 });
  await expect.element(page.getByText("1 worker is finishing.")).toBeVisible();
  await mode().click();
  await expect.element(form().getByLabelText("Goal")).toHaveValue("Relaunch the website");
  await turnOn().click();
  await expect.element(mode()).toBeChecked();
  expect(startsOf(run.server)[0]).toMatchObject({
    runId: "run-again-run",
    continues: expect.any(String),
  });
});

it("leaves the questions to the user when they ask for it, also when the run goes on", async () => {
  await using run = await openRun("run-supervised", { neverRan: true });
  const { server } = run;
  const asksMe = () => form().getByRole("switch", { name: "Ask me when a question comes up" });
  await mode().click();
  await expect.element(asksMe()).not.toBeChecked();
  await asksMe().click();
  await turnOn().click();
  await expect.element(page.getByText(/It asks you its questions\.$/)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Skip questions" }))
    .not.toBeInTheDocument();
  await mode().click();
  await expect.element(mode()).not.toBeChecked();

  await mode().click();
  await expect.element(asksMe()).toBeChecked();
  await asksMe().click();
  await turnOn().click();
  await expect.element(mode()).toBeChecked();
  expect(startsOf(server).map(({ supervised }) => supervised)).toEqual([true, false]);
});

it("doesn't offer to ask on a server that would answer anyway", async () => {
  await using run = await openRun("run-older", { neverRan: true, plan: { supervisedRuns: false } });
  await mode().click();
  await expect.element(turnOn()).toBeVisible();
  expect(
    form().getByRole("switch", { name: "Ask me when a question comes up" }).query(),
  ).toBeNull();
  await turnOn().click();
  await expect.element(form()).not.toBeInTheDocument();
  expect(startsOf(run.server)[0]).not.toHaveProperty("supervised");
});

it("isn't there on a server without autonomous runs", async () => {
  using server = servePlan("run-none", { tasks: [] });
  await using _app = await openPanel("run-none", server.initiative.name);
  await expect.element(page.getByRole("button", { name: "Open board" }).first()).toBeVisible();
  expect(mode().query()).toBeNull();
});
