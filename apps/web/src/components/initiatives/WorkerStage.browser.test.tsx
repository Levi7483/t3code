import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { addThread, type FakeDriver, liveValue } from "../../../test/fakeEnvironment";
import { fakeInitiative, running, serveInitiative } from "../../../test/initiativeFixtures";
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

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString();

it("each working thread shows its own stage and time, and none once it ends or the read fails", async () => {
  const { initiative, coordinator, worker } = fakeInitiative("stages");
  const menu = running(worker("menu", "Update the menu"));
  const search = running(worker("search", "Add search filters"));
  const runOf = (thread: typeof menu): RunId => thread.shell!.activeRunId!;
  const stages = liveValue<ReadonlyArray<InitiativeWorkerStage> | null>([
    { runId: runOf(menu), phase: "planning", startedAt: ago(10) },
    { runId: runOf(search), phase: "implementation", startedAt: ago(25) },
  ]);
  const report = (thread: typeof menu, phase: string, minutes: number) =>
    stages.update((rows) => [
      ...(rows ?? []).filter(({ runId }) => runId !== runOf(thread)),
      { runId: runOf(thread), phase, startedAt: ago(minutes) },
    ]);
  using _server = serveInitiative(initiative, [coordinator, menu, search], {
    stages: () =>
      Stream.mapEffect(stages.subscribe(), (rows) =>
        rows === null ? Effect.fail(new Error("Could not read")) : Effect.succeed(rows),
      ),
  });
  await page.viewport(1400, 900);
  await using _app = await openApp("/initiatives");
  await page.getByRole("main").getByText(initiative.name, { exact: true }).click();
  const row = (title: string) =>
    page.elementLocator(
      [...document.querySelectorAll<HTMLElement>("[data-worker-row]")].find((element) =>
        element.textContent?.includes(title),
      )!,
    );
  await vi.waitFor(() => expect(document.querySelectorAll("[data-worker-row]")).toHaveLength(2));
  await expect.element(row(menu.title)).toMatchTextContent(/Planning\s*10m/);
  await expect.element(row(search.title)).toMatchTextContent(/Implementing\s*25m/);
  // The stage's time is the only one that runs.
  await expect.element(row(menu.title)).not.toMatchTextContent(/Working\s*\d/);

  report(menu, "testing", 0);
  await expect.element(row(menu.title)).toMatchTextContent(/Testing\s*\d+s/);
  await expect.element(row(search.title)).toMatchTextContent(/Implementing\s*25m/);
  report(search, "fixing", 37);
  await expect.element(row(search.title)).toMatchTextContent(/Fixing issues\s*37m/);

  const queued = { ahead: 2, since: ago(3) };
  addThread({ ...menu, shell: { ...menu.shell, testQueue: queued } });
  await expect
    .element(row(menu.title))
    .toMatchTextContent(/Testing\s*\d+s.*Waiting for tests to start, 2 ahead\./);
  await expect.element(row(menu.title)).not.toMatchTextContent(/Tests queued/);
  addThread(menu);
  await expect.element(row(menu.title)).not.toMatchTextContent(/Waiting for tests/);

  addThread({ ...menu, shell: { ...menu.shell, status: "completed", activeRunId: null } });
  await expect.element(row(menu.title)).not.toMatchTextContent(/Testing/);
  await expect.element(row(search.title)).toMatchTextContent(/Fixing issues\s*37m/);

  stages.update(() => null);
  await expect.element(row(search.title)).not.toMatchTextContent(/Fixing issues/);
  await expect.element(row(search.title)).toMatchTextContent(/Working/);
});
