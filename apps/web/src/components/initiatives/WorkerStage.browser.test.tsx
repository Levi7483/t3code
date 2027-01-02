import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import {
  addThread,
  type FakeDriver,
  type FakeThread,
  liveValue,
} from "../../../test/fakeEnvironment";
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

const ago = (minutes: number) =>
  DateTime.formatIso(DateTime.subtract(DateTime.nowUnsafe(), { minutes, seconds: 5 }));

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
        rows === null
          ? Effect.fail(new InitiativeError({ reason: "failed", message: "Could not read" }))
          : Effect.succeed(rows),
      ),
  });
  await page.viewport(1400, 900);
  await using _app = await openApp("/initiatives");
  await page.getByRole("main").getByText(initiative.name, { exact: true }).click();
  // A row that changes group is another element, so look it up each time.
  const row = (thread: typeof menu) =>
    expect.poll(
      () =>
        [...document.querySelectorAll("[data-worker-row]")].find(({ textContent }) =>
          textContent.includes(thread.title),
        )?.textContent ?? "no row",
    );
  await vi.waitFor(() => expect(document.querySelectorAll("[data-worker-row]")).toHaveLength(2));
  await row(menu).toMatch(/Planning\s*10m/);
  await row(search).toMatch(/Implementing\s*25m/);
  // The stage's time is the only one that runs.
  await row(menu).not.toMatch(/Working\s*\d/);

  report(menu, "testing", 0);
  await row(menu).toMatch(/Testing\s*\d+s/);
  await row(search).toMatch(/Implementing\s*25m/);
  report(search, "fixing", 37);
  await row(search).toMatch(/Fixing issues\s*37m/);

  const queued = { ahead: 2, since: Date.parse(ago(3)) };
  addThread({ ...menu, shell: { ...menu.shell, testQueue: queued } });
  await row(menu).toMatch(/Testing\s*\d+s.*Waiting for tests to start, 2 ahead\./);
  await row(menu).not.toMatch(/Tests queued/);
  addThread(menu);
  await row(menu).not.toMatch(/Waiting for tests/);

  addThread({ ...menu, shell: { ...menu.shell, status: "completed", activeRunId: null } });
  await row(menu).not.toMatch(/Testing/);
  await row(search).toMatch(/Fixing issues\s*37m/);

  stages.update(() => null);
  await row(search).not.toMatch(/Fixing issues/);
  await row(search).toMatch(/Working/);
});

it("a reviewer's time is named as its own, and a wait for an unknown thread names none", async () => {
  const { initiative, coordinator, worker } = fakeInitiative("reviewers");
  const menu = running(worker("menu", "Update the menu"));
  const helper = (name: string, minutes: number, role: "review" | "test"): FakeThread => {
    const thread = running(worker(name, name));
    return {
      ...thread,
      workerOf: menu.id,
      shell: {
        ...thread.shell,
        activityRunStatus: "running",
        activityRunStartedAt: DateTime.makeUnsafe(ago(minutes)),
        lineage: {
          rootThreadId: initiative.id,
          parentThreadId: menu.id,
          relationshipToParent: "subagent",
          role,
        },
      },
    };
  };
  const first = helper("first", 15, "review");
  const waiting = { ...menu, shell: { ...menu.shell, blockedOnThreadWait: true } };
  using _server = serveInitiative(initiative, [
    coordinator,
    waiting,
    first,
    helper("second", 1, "review"),
    helper("tester", 1, "test"),
  ]);
  await page.viewport(1400, 900);
  await using _app = await openApp("/initiatives");
  await page.getByRole("main").getByText(initiative.name, { exact: true }).click();
  const row = () =>
    expect.poll(() => document.querySelector("[data-worker-row]")?.textContent ?? "no row");
  await row().toMatch(/Reviewing · longest-running reviewer\s*15m/);
  await row().toMatch(/Waiting for another thread\./);
  await row().not.toMatch(/Waiting for (the|\d+) reviewer/);

  addThread({
    ...first,
    shell: {
      ...first.shell,
      status: "completed",
      activeRunId: null,
      activityRunStatus: null,
      activityRunStartedAt: null,
    },
  });
  await row().toMatch(/Reviewing · current reviewer\s*1m/);
});
