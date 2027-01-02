import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { InitiativeError } from "@t3tools/contracts/initiative";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type {
  InitiativeUsage,
  InitiativeUsageAmount,
  InitiativeUsageGaps,
} from "@t3tools/contracts/initiativeUsage";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { CODEX_PROVIDER, ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import { fakeInitiative, serveInitiative } from "../../../test/initiativeFixtures";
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

const amount = (
  newInputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  costUsd: number,
  change: Partial<InitiativeUsageAmount> = {},
): InitiativeUsageAmount => ({
  newInputTokens,
  cachedInputTokens,
  unsplitInputTokens: 0,
  outputTokens,
  costUsd,
  unpricedTokens: 0,
  ...change,
});

it("shows tokens by kind, worker and model, reads them again on request, and says what is missing", async () => {
  const { initiative, coordinator, worker } = fakeInitiative("tokens");
  const builder = worker(
    "builder",
    "Build a landing page for the spring collection and check every link on mobile",
  );
  const reviewer = worker("reviewer", "Review the landing page");
  const chat = amount(10_000, 400_000, 2_000, 0.5);
  const building = amount(200_000, 3_000_000, 40_000, 4.25);
  const old = amount(0, 0, 1_000, 0, { unsplitInputTokens: 90_000, unpricedTokens: 91_000 });
  const gaps = (turns: number, change: Partial<InitiativeUsageGaps> = {}) => ({
    turns,
    silentTurns: 0,
    partialTurns: 0,
    unclearHelperTurns: 0,
    unpricedTurns: 0,
    unattributedTurns: 0,
    ...change,
  });
  const lacking = gaps(3, { silentTurns: 2, unclearHelperTurns: 1, unattributedTurns: 2 });
  const silent = gaps(2, { silentTurns: 2, unattributedTurns: 2 });
  const unclear = gaps(1, { unclearHelperTurns: 1 });
  const codex = { providerInstanceId: "codex", model: "gpt-6.3-astra" };
  // Two accounts can have the same name.
  const accounts = ["codex", "codex_work"].map((instanceId) => ({
    ...CODEX_PROVIDER,
    instanceId,
    displayName: "Work",
  }));
  const unnamed = { providerInstanceId: null, model: null };
  const usage: InitiativeUsage = {
    incomplete: {
      total: lacking,
      sources: [
        { ...codex, gaps: silent },
        { ...unnamed, gaps: unclear },
      ],
      threads: [
        {
          threadId: builder.id,
          title: builder.title,
          deleted: false,
          sources: [codex, unnamed],
          gaps: lacking,
          helpers: [
            {
              threadId: reviewer.id,
              title: reviewer.title,
              deleted: false,
              sources: [codex],
              gaps: silent,
            },
          ],
          otherHelpers: 1,
        },
      ],
      otherThreads: 0,
    },
    total: amount(210_000, 3_400_000, 43_000, 4.75, {
      unsplitInputTokens: 90_000,
      unpricedTokens: 91_000,
    }),
    splitUnattributed: true,
    kinds: [
      { kind: "implementation", total: building, inferred: amount(50_000, 0, 0, 1.5) },
      { kind: "coordination", total: chat },
      { kind: "unattributed", total: old },
    ],
    models: [
      { model: "claude-opus-5-6", total: amount(210_000, 3_400_000, 42_000, 4.75) },
      { model: null, total: old },
    ],
    threads: [
      {
        threadId: builder.id,
        title: builder.title,
        role: "worker",
        deleted: false,
        tasks: [{ id: InitiativeTaskId.make("landing"), title: "Landing page" }],
        total: building,
        helperTokens: 50_000,
      },
      {
        threadId: initiative.id,
        title: initiative.name,
        role: "coordinator",
        deleted: false,
        tasks: [],
        total: chat,
        helperTokens: 0,
      },
      {
        threadId: ThreadId.make("gone"),
        title: "",
        role: "worker",
        deleted: true,
        tasks: [],
        total: old,
        helperTokens: 0,
      },
    ],
    otherThreads: { count: 0, total: amount(0, 0, 0, 0) },
    notCounted: { runningTurns: 1, silentTurns: 2, partialTurns: 0, unclearHelperTurns: 1 },
    pricesFrom: "2026-03-01T00:00:00.000Z",
  };
  const measured = {
    ...building,
    time: { agentMs: 24000, activeMs: 19000, waitingMs: 5000, elapsedMs: 18000, unknownTurns: 2 },
  };
  const timing = {
    ...usage,
    total: measured,
    kinds: [{ kind: "implementation" as const, total: measured }],
    threads: usage.threads
      .slice(0, 1)
      .map((thread) => ({ ...thread, total: measured, helperTokens: 0 })),
    models: [{ model: "claude-opus-5-6", total: measured }],
  };
  using server = serveInitiative(initiative, [coordinator, builder, reviewer], {
    providers: accounts,
    usage: (index) =>
      index === 1
        ? Effect.fail(
            new InitiativeError({
              reason: "failed",
              message: "Could not read this initiative's tokens.",
            }),
          )
        : Effect.succeed(
            index === 3
              ? timing
              : index === 0
                ? usage
                : {
                    ...usage,
                    supportsTime: true,
                    incomplete: {
                      total: gaps(0),
                      sources: [],
                      threads: [],
                      otherThreads: 0,
                    },
                    notCounted: {
                      runningTurns: 0,
                      silentTurns: 0,
                      partialTurns: 0,
                      unclearHelperTurns: 0,
                    },
                    total: {
                      ...usage.total,
                      outputTokens: 1_043_000,
                      costUsd: 0,
                      unpricedTokens: 4_743_000,
                    },
                  },
          ),
  });
  await page.viewport(1400, 900);
  await using app = await openApp("/initiatives");
  await page.getByRole("main").getByText(initiative.name, { exact: true }).click();
  await page.getByRole("button", { name: "Tokens", exact: true }).click();

  await expect.element(page.getByText("3.74M tokens")).toBeVisible();
  await expect.element(page.getByText("about $4.75")).toBeVisible();
  await expect.element(page.getByText(/not a bill.*leaves out 91K tokens/)).toBeVisible();
  const cells = (table: string, row: RegExp) =>
    page
      .getByRole("table", { name: table })
      .getByRole("row", { name: row })
      .getByRole("cell")
      .elements()
      .map(({ textContent }) => textContent);
  expect(
    cells("By kind of work", /^Implementation.*\$1\.50 inferred from the conversation/),
  ).toEqual(["200K", "3M", "0", "40K", "$4.25"]);
  expect(cells("By kind of work", /^Unattributed.*No phase/)).toEqual([
    "0",
    "0",
    "90K",
    "1K",
    "Unpriced",
  ]);
  expect(cells("By task and worker", /Landing page.*50K by its helpers/)).toHaveLength(5);
  expect(cells("By task and worker", /^The initiative's own chat/)).toHaveLength(5);
  expect(cells("By task and worker", /^Deleted worker/)).toHaveLength(5);
  const workerTable = page.getByRole("table", { name: "By task and worker" });
  const link = workerTable.getByRole("link", { name: builder.title }).element();
  const input = workerTable.getByRole("cell", { name: "200K" }).element();
  expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(
    input.getBoundingClientRect().left,
  );
  const heading = page.getByRole("button", { name: "By task and worker" });
  await heading.click();
  await expect.element(heading).toHaveAttribute("aria-expanded", "false");
  await expect.element(workerTable).not.toBeInTheDocument();
  const helpersMissing = page.getByText("Helpers may have used more than shown in 1 turn.");
  await expect.element(helpersMissing).not.toBeInTheDocument();
  await expect.element(page.getByText("3.74M tokens")).toBeVisible();
  expect(cells("By kind of work", /^Total/)).toEqual(["210K", "3.40M", "90K", "43K", "$4.75"]);
  expect(cells("By model", /^Model not reported/)).toHaveLength(5);
  await expect.element(heading).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(heading).toHaveAttribute("aria-expanded", "true");
  await expect.element(workerTable).toBeVisible();
  await expect.element(page.getByText(/^1 turn is still running/)).toBeVisible();
  await expect.element(page.getByText(/^2 turns ended without a token count/)).toBeVisible();
  await expect.element(helpersMissing).toBeVisible();

  const incomplete = page.getByRole("button", { name: "Incomplete data in 3 turns" });
  await expect.element(incomplete).toHaveAttribute("aria-expanded", "false");
  await incomplete.click();
  const headers = page
    .getByRole("table", { name: "By provider and model" })
    .getByRole("columnheader")
    .elements()
    .map(({ textContent }) => textContent);
  expect(headers).toEqual(["Turns", "No count", "No kind of work", "Helpers unclear"]);
  expect(cells("By provider and model", /^Work \(codex\) · gpt-6.3-astra/)).toEqual([
    "2",
    "2",
    "2",
    "0",
  ]);
  expect(cells("By provider and model", /^Provider not reported · Model not reported/)).toEqual([
    "1",
    "0",
    "0",
    "1",
  ]);
  expect(cells("By provider and model", /^Total/)).toEqual(["3", "2", "2", "1"]);
  expect(cells("By worker and conversation", /^Build a landing/)).toEqual(["3", "2", "2", "1"]);
  const sources = page.getByRole("table", { name: "By worker and conversation" });
  await expect.element(sources.getByText("1 more conversation")).toBeVisible();
  await expect
    .element(sources.getByRole("link", { name: reviewer.title }))
    .toHaveAttribute("href", `/${ENVIRONMENT_ID}/${reviewer.id}`);

  const time = page.getByRole("button", { name: "Time", exact: true });
  await expect.element(time).not.toBeInTheDocument();
  expect(server.usageReads()).toBe(1);

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.element(page.getByText("Could not read this initiative's tokens.")).toBeVisible();
  await expect.element(page.getByText("3.74M tokens")).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(page.getByText("4.74M tokens")).toBeVisible();
  await expect.element(page.getByText(/^No price is known for these tokens/)).toBeVisible();
  await expect.element(page.getByText(/^Incomplete data/)).not.toBeInTheDocument();
  await expect.element(page.getByText(/^about /)).not.toBeInTheDocument();
  expect(server.usageReads()).toBe(3);
  await expect.element(helpersMissing).not.toBeInTheDocument();
  expect(page.getByText(/turns? (is|are|ended|was|were) /).elements()).toEqual([]);

  await time.click();
  await expect.element(page.getByText("Combined agent time 24s")).toBeVisible();
  expect(server.usageReads()).toBe(4);
  const durations = ["19s", "5s", "18s", "2"];
  expect(cells("By kind of work", /^Implementation/)).toEqual(durations);
  expect(cells("By task and worker", /Landing page/)).toEqual(durations);
  expect(cells("By model", /^claude-opus/)).toEqual(durations);
  await page.getByRole("button", { name: "Cost", exact: true }).click();
  await expect.element(page.getByText("4.74M tokens")).toBeVisible();
  await page.getByRole("link", { name: builder.title }).click();
  await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${builder.id}`);
  });
});
