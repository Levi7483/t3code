import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type InitiativeRunDecision,
  InitiativeRunError,
  type InitiativeRunOption,
} from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { getClientSettings, updateClientSettings } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";

import {
  addThread,
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { plannedTask, proposed } from "../../../../test/initiativePlanFixtures";
import {
  decision,
  heldPullRequest,
  keyOf,
  permission,
  refusedInterview,
  serveInterview,
  type ServeInterviewOptions,
} from "../../../../test/initiativeRunFixtures";
import { openApp } from "../../../../test/openApp";
import { fakeTimers } from "../../../../test/render";
import { SAVE_LIMIT_MS } from "./decisionSaves";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer, and openApp needs it mocked from the test file
vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const FRAMEWORK = "Which framework should the site use?";
const COLORS = "Which colors should the header have?";
const HOSTING = "Where should the site be hosted?";

/** Needs an answer though it is easy to undo, so the user keeps it instead of approving it. */
const ASKED = { reworkState: "ready" } as const;

async function openInterview(id: string, options: ServeInterviewOptions, path = "/interview") {
  await using stack = new AsyncDisposableStack();
  const server = stack.use(serveInterview(id, options));
  await page.viewport(1400, 900);
  const app = stack.use(await openApp(`/initiatives/${ENVIRONMENT_ID}/${id}${path}`));
  stack.defer(startWorkspaceFocus(app.router));
  const opened = stack.move();
  return { server, app, [Symbol.asyncDispose]: () => opened.disposeAsync() };
}

/** Its name starts with its number, if it has one. */
const card = (question: string) => {
  const escaped = question.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.getByRole("article", { name: new RegExp(`(^|\\d )${escaped}$`) });
};
const button = (question: string, name: string) =>
  card(question).getByRole("button", { name, exact: true });
const finish = () => page.getByRole("button", { name: "Finish…" });
const dialog = () => page.getByRole("dialog");
const confirmation = () => page.getByRole("alertdialog");
const methods = (server: ReturnType<typeof serveInterview>) =>
  server.calls.map(({ method }) => method);

it("Keep all waits for drafts, retries a refusal and leaves Finish to the user", async () => {
  const refused = "The interview changed. Review it before trying again.";
  await using opened = await openInterview("interview-keep-all", {
    decisions: [decision(FRAMEWORK, []), decision(COLORS, [])],
    keepAllCount: 2,
    reply: (save, index) => (index === 0 ? refusedInterview("changed", refused) : save),
  });
  const keepAll = page.getByRole("button", { name: "Keep all", exact: true });
  await expect.element(keepAll).toBeEnabled();
  await button(FRAMEWORK, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Astro");
  await expect.element(keepAll).toBeDisabled();
  await button(FRAMEWORK, "Cancel").click();
  await keepAll.click();
  await expect.element(page.getByText(refused)).toBeVisible();
  await expect.element(button(FRAMEWORK, "Keep")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button(COLORS, "Keep")).toHaveAttribute("aria-pressed", "false");
  await keepAll.click();
  await expect.element(button(FRAMEWORK, "Keep")).toHaveAttribute("aria-pressed", "true");
  await expect.element(keepAll).not.toBeInTheDocument();
  await expect.element(button(COLORS, "Keep")).toHaveAttribute("aria-pressed", "true");
  await expect.element(button(COLORS, "Change")).toBeEnabled();
  await finish().click();
  await expect.element(dialog()).toBeVisible();
  const sent = { method: WS_METHODS.initiativeRunKeepAll, input: { fingerprint: "seen-1" } };
  expect(opened.server.calls).toMatchObject([sent, sent]);
});

it("puts what matters most first, and small choices apart", async () => {
  await using _ = await openInterview("interview-order", {
    decisions: [
      decision("Easy and sure", []),
      decision("Easy and unsure", [], { confidence: "low" }),
      decision("Hard to undo", [], { undoable: false }),
      decision("A small choice", [], { important: false }),
      decision("Buy the domain", [], { kind: "left-for-you", choice: null }),
      decision("A worker failed", [], { kind: "problem", choice: null }),
      decision("Which country first?", [], { kind: "fundamental", choice: null }),
    ],
    pullRequests: [heldPullRequest(1)],
    approvedTasks: [
      { taskId: InitiativeTaskId.make("approved"), title: "Build the header", reason: "Needed" },
    ],
  });
  await expect.element(card("Hard to undo")).toBeVisible();
  const text = document.querySelector("main")!.textContent;
  const order = [
    "A worker failed",
    "Which country first?",
    "Build the header",
    "Hard to undo",
    "Easy and unsure",
    "Easy and sure",
    "A small choice",
    "Buy the domain",
    "Pull requests of this run",
  ].map((entry) => text.indexOf(entry));
  expect(order).toEqual(order.toSorted((left, right) => left - right));
  expect(order).not.toContain(-1);
  // Only shown, as there is nothing to answer.
  await expect.element(button("Buy the domain", "Change")).not.toBeInTheDocument();
  await expect.element(button("Which country first?", "Keep")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /keep all/i })).not.toBeInTheDocument();
  await expect.element(finish()).toBeDisabled();
  for (const question of ["Which country first?", "Hard to undo"]) {
    await page.getByRole("button", { name: "Next without an answer" }).click();
    await expect.element(card(question)).toHaveFocus();
  }
});

it("numbers what needs an answer, and marks one-way doors as the user's to approve", async () => {
  const oneWay = "Where are orders saved?";
  const unknown = "Who hosts the shop?";
  const twoWay = "Which colors do links have?";
  const small = "Which date format?";
  await using opened = await openInterview("interview-numbers", {
    decisions: [
      decision(twoWay, [], ASKED),
      decision(small, [], { important: false }),
      decision(unknown, [], { undoable: null }),
      decision(oneWay, [], { important: false, undoable: false }),
    ],
  });
  const place = (question: string, position: number) =>
    page.getByRole("article", { name: `Question ${position} of 3 ${question}` });
  await expect.element(place(unknown, 1)).toBeVisible();
  await expect.element(place(oneWay, 2)).toBeVisible();
  await expect.element(place(twoWay, 3).getByText("3/3")).toBeVisible();
  await expect.element(card(small).getByText(/^Question/)).not.toBeInTheDocument();

  await expect
    .element(button(unknown, "One-way door"))
    .toHaveAccessibleDescription(/didn't say whether/);
  await expect
    .element(button(twoWay, "Two-way door"))
    .toHaveAccessibleDescription("You can still change this later at little cost.");
  await button(oneWay, "One-way door").hover();
  await expect.element(page.getByText("Hard or impossible to undo later.").last()).toBeVisible();

  await expect.element(button(twoWay, "Keep")).toBeVisible();
  await expect.element(button(oneWay, "Keep")).not.toBeInTheDocument();
  await button(oneWay, "Approve").click();
  await expect.element(button(oneWay, "Approve")).toHaveAttribute("aria-pressed", "true");
  expect(opened.server.calls).toMatchObject([{ input: { answer: "keep" } }]);
  await expect.element(page.getByText("1 of 3 decisions answered")).toBeVisible();
  await expect.element(place(oneWay, 2)).toBeVisible();

  opened.server.setRun({ review: { threadId: null, state: "running" } });
  await expect
    .element(card(oneWay).getByText("Question 2 of about 3", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("1 of about 3 answered")).toBeVisible();
  opened.server.setRun({ state: "closed" });
  await expect.element(card(oneWay).getByText("You approved this.")).toBeVisible();
  await expect.element(card(oneWay).getByText(/^Question/)).not.toBeInTheDocument();
});

it("says why an answer didn't count when the agent changed the decision meanwhile", async () => {
  const question = "Where are orders saved?";
  const refused = "The agent changed this decision. Look at it again.";
  await using opened = await openInterview("interview-changed-door", {
    decisions: [decision(question, [], { version: "1" })],
    reply: () =>
      Effect.suspend(() => {
        opened.server.setDecision(question, { undoable: false, version: "2" });
        return refusedInterview("changed", refused);
      }),
  });
  await button(question, "Keep").click();
  await expect.element(card(question).getByText(refused)).toBeVisible();
  await expect.element(button(question, "Approve")).toHaveAttribute("aria-pressed", "false");
  expect(opened.server.calls).toMatchObject([{ input: { version: "1" } }]);
});

it("names every pull request a change reworks, asks first, and starts nothing", async () => {
  await using opened = await openInterview("interview-change", {
    decisions: [decision(FRAMEWORK, [11, 12])],
    pullRequests: [
      heldPullRequest(11),
      heldPullRequest(12, { belowNumber: 11 }),
      heldPullRequest(13),
    ],
  });
  await button(FRAMEWORK, "Change").click();
  await expect.element(card(FRAMEWORK).getByText(/These may be reworked/)).toBeVisible();
  await page.getByLabelText("What do you want instead?").fill("Use Astro");
  await button(FRAMEWORK, "Save answer").click();
  await expect.element(confirmation().getByRole("link", { name: "#11" })).toBeVisible();
  await expect.element(confirmation().getByRole("link", { name: "#12" })).toBeVisible();
  await expect.element(confirmation().getByRole("link", { name: "#13" })).not.toBeInTheDocument();
  expect(opened.server.calls).toEqual([]);
  await confirmation().getByRole("button", { name: "Save answer" }).click();
  await expect.element(button(FRAMEWORK, "Change")).toHaveAttribute("aria-pressed", "true");
  await expect.element(card(FRAMEWORK).getByText("Use Astro")).toBeVisible();
  expect(opened.server.calls).toMatchObject([
    { method: WS_METHODS.initiativeRunAnswer, input: { answer: "change", text: "Use Astro" } },
  ]);
  expect(opened.server.planCalls).toEqual([]);
});

const pane = () => page.getByTestId("side-thread-pane");
/** Explains a decision, and has the agent of its side chat answer. */
async function explain(server: ReturnType<typeof serveInterview>, question: string) {
  const before = dispatchedCommands().length;
  await button(question, "Explain").click();
  const id = await vi.waitFor(() => {
    const send = dispatchedCommands()
      .slice(before)
      .find((command) => command.type === "message.dispatch");
    if (send?.type !== "message.dispatch") throw new Error("The explanation was not sent");
    return send.threadId;
  });
  expect(dispatchedCommands().slice(before)).toContainEqual(
    expect.objectContaining({
      type: "thread.runtime-mode.set",
      threadId: id,
      runtimeMode: "auto",
    }),
  );
  addThread({
    ...threadWithHistory(id, 1),
    title: `Explain: ${question}`,
    sideChatOf: server.initiative.id,
  });
  await expect.element(button(question, "Close explanation")).toBeVisible();
  await expect.element(pane().getByRole("heading", { name: `Explain: ${question}` })).toBeVisible();
  return id;
}

const interviewPath = (id: string) => `/initiatives/${ENVIRONMENT_ID}/${id}/interview`;
const topOf = (question: string) => card(question).element().getBoundingClientRect().top;
const explained = (question: string, index: number) =>
  decision(question, [], {
    ...ASKED,
    choice: `Choice ${index}`,
    reason: "It is the simplest. ".repeat(20),
  });

it("explains a decision beside the interview, which keeps its place and what was typed", async () => {
  const domain = "Buy the domain";
  const many = Array.from({ length: 8 }, (_, index) => `Which page comes at place ${index}?`);
  await using opened = await openInterview("interview-explain", {
    decisions: [
      ...many.map(explained),
      explained(FRAMEWORK, 8),
      explained(COLORS, 9),
      // At its very end the page has no room to keep a card in place when it gets shorter.
      ...["Which picture is first?", "Which one is second?", "Which one is last?"].map(explained),
      decision(domain, [], { kind: "left-for-you", choice: null }),
    ],
  });
  await expect.element(card(domain)).toBeVisible();
  await expect.element(button(domain, "Explain")).not.toBeInTheDocument();
  await button(FRAMEWORK, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Astro");
  button(FRAMEWORK, "Explain").element().scrollIntoView({ block: "nearest" });
  const top = topOf(FRAMEWORK);
  const fullWidth = card(FRAMEWORK).element().clientWidth;
  await explain(opened.server, FRAMEWORK);
  await expect.element(card(FRAMEWORK)).toHaveAttribute("aria-current", "true");
  await vi.waitFor(() => expect(topOf(FRAMEWORK)).toBeCloseTo(top, -1));
  expect(card(FRAMEWORK).element().clientWidth).toBeLessThan(fullWidth);
  expect(opened.server.calls).toEqual([]);

  // Another decision takes its place, and an answer can be saved meanwhile.
  await explain(opened.server, COLORS);
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  await expect.element(card(FRAMEWORK)).not.toHaveAttribute("aria-current");
  await button(FRAMEWORK, "Save answer").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  await button(FRAMEWORK, "Open explanation").click();
  await expect.element(button(FRAMEWORK, "Close explanation")).toBeVisible();
  expect(pane().elements()).toHaveLength(1);

  const beside = topOf(FRAMEWORK);
  await page.getByRole("button", { name: "Close side chat" }).click();
  await expect.element(pane()).not.toBeInTheDocument();
  await expect.element(button(FRAMEWORK, "Open explanation")).toHaveFocus();
  await vi.waitFor(() => expect(topOf(FRAMEWORK)).toBeCloseTo(beside, -1));
  expect(card(FRAMEWORK).element().clientWidth).toBe(fullWidth);
  opened.app.router.history.forward();
  await expect.element(pane()).toBeVisible();
  await page.getByRole("button", { name: "Close side chat" }).click();
  await expect.element(pane()).not.toBeInTheDocument();

  // However many were read, they are one step to go back.
  await button(FRAMEWORK, "Open explanation").click();
  await button(COLORS, "Open explanation").click();
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  opened.app.router.history.back();
  await expect.element(pane()).not.toBeInTheDocument();
  expect(opened.app.router.state.location.pathname).toBe(interviewPath("interview-explain"));
});

it("a link opens the explanation beside its decision, also in a narrow window, and nothing else", async () => {
  const id = "interview-explain-link";
  const many = Array.from({ length: 8 }, (_, index) => `Which text comes at place ${index}?`);
  const options = { decisions: [...many, HOSTING].map(explained) };
  {
    await using opened = await openInterview(id, options);
    const explanationId = await explain(opened.server, HOSTING);
    const { href } = opened.app.router.state.location;
    await opened.app.router.navigate({ to: "/initiatives" });
    await expect.element(card(HOSTING)).not.toBeInTheDocument();
    await opened.app.router.navigate({ href });
    await expect.element(pane()).toBeVisible();
    await expect.element(card(HOSTING)).toBeInViewport();
    await page.viewport(800, 900);
    await expect.element(dialog()).toBeVisible();
    await expect.element(dialog().getByTestId("side-thread-pane")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane()).not.toBeInTheDocument();
    await expect.element(button(HOSTING, "Open explanation")).toHaveFocus();

    // Another initiative was asked the very same.
    const elsewhere = threadWithHistory("interview-explain-elsewhere", 1);
    const foreign = threadWithHistory(`${explanationId}-elsewhere`, 1);
    addThread(elsewhere);
    addThread({ ...foreign, sideChatOf: elsewhere.id });
    for (const explain of [foreign.id, elsewhere.id]) {
      await opened.app.router.navigate({ href: href.replace(/\?.*/, `?explain=${explain}`) });
      await vi.waitFor(() => expect(opened.app.router.state.location.searchStr).toBe(""));
      await expect.element(card(HOSTING)).toBeVisible();
      await expect.element(pane()).not.toBeInTheDocument();
    }
  }
});

/** Turns the setting on or off, as in Settings. */
async function showOneAtATime(interviewOneAtATime: boolean) {
  await updateClientSettings({ interviewOneAtATime });
  onTestFinished(() => localStorage.clear());
}
const navigation = (name: string) => page.getByRole("button", { name, exact: true });

it("goes one question at a time to a summary, and an answer leads to the next open one", async () => {
  await using opened = await openInterview("interview-steps", {
    decisions: [
      // Small, but hard to undo, so it needs an answer as well.
      decision(FRAMEWORK, [], { undoable: false, important: false }),
      decision(COLORS, [11, 12], ASKED),
      decision(HOSTING, [], ASKED),
      decision("A small choice", [], { important: false }),
      decision("A worker failed", [], { kind: "problem", choice: null }),
      decision("Buy the domain", [], { kind: "left-for-you", choice: null }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12)],
  });
  const { calls } = opened.server;
  const isAlone = async (question: string) => {
    await expect.element(card(question)).toHaveFocus();
    expect(page.getByRole("article").elements()).toHaveLength(1);
  };
  expect(getClientSettings().interviewOneAtATime).toBe(false);
  await expect.element(card(COLORS)).toBeVisible();
  await showOneAtATime(true);
  await expect.element(card("A worker failed")).toBeVisible();
  await expect.element(page.getByText("Relaunch the website").last()).toBeVisible();
  await expect.element(card(COLORS)).not.toBeInTheDocument();
  await expect.element(navigation("Back")).not.toBeInTheDocument();

  navigation("Next").element().focus();
  await userEvent.keyboard("{Enter}");
  await isAlone(FRAMEWORK);
  await expect.element(card(FRAMEWORK).getByText("1/3")).toBeVisible();
  await button(FRAMEWORK, "Approve").click();
  await isAlone(COLORS);
  await navigation("Next").click();
  await isAlone(HOSTING);
  expect(calls).toHaveLength(1);
  await expect.element(finish()).not.toBeInTheDocument();
  await navigation("Skip to unanswered").click();
  await isAlone(COLORS);

  // Asks before it saves, and moves on only after that.
  await button(COLORS, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Green");
  await button(COLORS, "Save answer").click();
  await confirmation().getByRole("button", { name: "Save answer" }).click();
  await isAlone(HOSTING);
  await expect.element(navigation("Skip to unanswered")).not.toBeInTheDocument();
  await navigation("Next").click();
  await expect
    .element(page.getByRole("region", { name: "Summary of the interview" }))
    .toHaveFocus();
  const answers = page.getByRole("region", { name: "Your answers" }).getByRole("listitem");
  await expect.element(answers.nth(0).getByText("You approved this.")).toBeVisible();
  await expect.element(answers.nth(1).getByText("Green")).toBeVisible();
  await expect.element(answers.nth(2).getByText("No answer")).toBeVisible();
  for (const question of ["A small choice", "Buy the domain"]) {
    await expect.element(card(question)).toBeVisible();
  }
  await expect.element(page.getByRole("heading", { name: /^Pull requests of/ })).toBeVisible();
  await expect.element(finish()).toBeDisabled();
  await answers
    .nth(2)
    .getByRole("button", { name: /^Go to question/ })
    .click();
  await isAlone(HOSTING);

  await button(HOSTING, "Keep").click();
  await expect.element(finish()).toBeEnabled();
  // A small choice needs no answer, so nothing comes after it.
  await button("A small choice", "Keep").click();
  await expect.element(card("A small choice").getByText("Saved")).toBeVisible();
  await expect.element(answers.nth(2).getByText("You kept this.")).toBeVisible();
  await finish().click();
  await dialog().getByRole("button", { name: "Finish interview" }).click();
  await expect.element(page.getByText("You finished this interview.")).toBeVisible();
  await expect.element(card(FRAMEWORK)).toBeVisible();
  await expect.element(card(HOSTING)).toBeVisible();
});

it("keeps the place, what was typed and a failed answer when the way to show them changes", async () => {
  const id = "interview-steps-switch";
  const many = Array.from({ length: 9 }, (_, index) => `Which photo comes at place ${index}?`);
  const last = many[8]!;
  const release = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()] as const;
  await using opened = await openInterview(id, {
    decisions: many.map((question, index) => explained(question, index)),
    reply: (save, index) =>
      index === 0
        ? Effect.andThen(
            Deferred.await(release[0]),
            refusedInterview("changed", "The server is busy."),
          )
        : Effect.andThen(Deferred.await(release[1]), save),
  });
  const { router } = opened.app;
  await button(last, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("The harbor");
  await showOneAtATime(true);
  await expect.element(card(last).getByRole("textbox")).toHaveValue("The harbor");
  expect(page.getByRole("article").elements()).toHaveLength(1);
  // Also over another page, such as Settings.
  await navigation("Back").click();
  await expect.element(card(many[7]!)).toHaveFocus();
  await button(many[7]!, "Keep").click();
  await navigation("Back").click();
  await expect.element(card(many[6]!)).toHaveFocus();
  Deferred.doneUnsafe(release[0], Effect.void);
  await navigation("Next").click();
  await expect.element(card(many[7]!).getByRole("alert")).toHaveTextContent("The server is busy.");
  await expect.element(card(many[7]!)).toHaveFocus();
  // An answer that is saved late leaves the user where they went.
  await button(many[7]!, "Keep").click();
  await navigation("Back").click();
  await navigation("Next").click();
  Deferred.doneUnsafe(release[1], Effect.void);
  await expect.element(card(many[7]!).getByText("Saved")).toBeVisible();
  await expect.element(card(many[7]!)).toHaveFocus();
  await navigation("Back").click();
  await navigation("Back").click();
  await expect.element(card(many[5]!)).toHaveFocus();
  await navigation("Next").click();
  await navigation("Next").click();
  await expect.element(card(many[7]!).getByText("Saved")).toBeVisible();
  await router.navigate({ to: "/initiatives" });
  await router.navigate({ href: interviewPath(id) });
  await expect.element(card(many[7]!)).toBeVisible();
  expect(page.getByRole("article").elements()).toHaveLength(1);
  await showOneAtATime(false);
  await expect.element(card(many[7]!)).toBeInViewport();
  await expect.element(card(last).getByRole("textbox")).toHaveValue("The harbor");
  // A scroll counts too.
  card(many[1]!).element().scrollIntoView({ block: "start" });
  await vi.waitFor(() =>
    expect(sessionStorage.getItem("t3code:interview-place:v1")).toContain(many[1]),
  );
  await showOneAtATime(true);
  await expect.element(card(many[1]!)).toBeVisible();
  expect(page.getByRole("article").elements()).toHaveLength(1);
  await navigation("Summary").click();
  await expect
    .element(page.getByText("You began an answer here and haven't saved it."))
    .toBeVisible();
});

it("one at a time, the explanation beside the question is always its own", async () => {
  await using opened = await openInterview("interview-steps-explain", {
    decisions: [FRAMEWORK, COLORS, HOSTING].map(explained),
  });
  const { router } = opened.app;
  await showOneAtATime(true);
  await navigation("Questions").click();
  await explain(opened.server, FRAMEWORK);
  // One without an explanation closes the panel, and nothing is started for it.
  await navigation("Next").click();
  await expect.element(card(COLORS)).toHaveFocus();
  await expect.element(pane()).not.toBeInTheDocument();
  await explain(opened.server, COLORS);
  await navigation("Back").click();
  await expect.element(card(FRAMEWORK)).toHaveAttribute("aria-current", "true");
  await expect
    .element(pane().getByRole("heading", { name: `Explain: ${FRAMEWORK}` }))
    .toBeVisible();
  await expect.element(card(FRAMEWORK)).toHaveFocus();
  // Saving an answer goes on in the same way.
  await button(FRAMEWORK, "Keep").click();
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  await expect.element(card(COLORS)).toHaveFocus();
  router.history.back();
  await expect.element(pane()).not.toBeInTheDocument();
  await navigation("Next").click();
  await expect.element(card(HOSTING)).toHaveFocus();
  router.history.forward();
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  await expect.element(pane()).toBeVisible();
  await expect.element(card(HOSTING)).not.toBeInTheDocument();
});

it("one at a time, whatever changes the question settles the explanation too", async () => {
  await using opened = await openInterview("interview-steps-settle", {
    decisions: [FRAMEWORK, COLORS, HOSTING].map(explained),
  });
  const { router } = opened.app;
  await explain(opened.server, FRAMEWORK);
  const { href } = router.state.location;
  await button(HOSTING, "Change").click();
  await showOneAtATime(true);
  await expect.element(card(HOSTING)).toBeVisible();
  await expect.element(pane()).not.toBeInTheDocument();
  await button(HOSTING, "Cancel").click();

  await explain(opened.server, HOSTING);
  opened.server.setDecision(HOSTING, { reworkState: null });
  await expect
    .element(page.getByRole("region", { name: "Overview of the interview" }))
    .toBeVisible();
  await expect.element(pane()).not.toBeInTheDocument();

  // A link leads to its question, wherever the user was.
  await router.navigate({ to: "/initiatives" });
  await router.navigate({ href });
  await expect.element(card(FRAMEWORK)).toHaveAttribute("aria-current", "true");
  await expect.element(pane()).toBeVisible();
});

it("one at a time, ignores only the rest of a double-click after the question changed", async () => {
  await using opened = await openInterview("interview-steps-clicks", {
    decisions: [FRAMEWORK, COLORS, HOSTING].map(explained),
  });
  const { calls } = opened.server;
  await showOneAtATime(true);
  await navigation("Next").click();
  await expect.element(card(FRAMEWORK)).toHaveFocus();
  button(FRAMEWORK, "Keep").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(card(COLORS)).toHaveFocus();
  expect(calls).toHaveLength(1);
  const clickKeep = (question: string, detail: number) => {
    const keep = button(question, "Keep").element();
    const { x, y } = keep.getBoundingClientRect();
    keep.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail,
        clientX: x + 5,
        clientY: y + 5,
      }),
    );
  };
  clickKeep(COLORS, 1);
  await expect.element(card(HOSTING)).toHaveFocus();
  clickKeep(HOSTING, 2);
  button(HOSTING, "Keep").element().focus();
  expect(calls).toHaveLength(2);
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("region", { name: "Summary of the interview" }))
    .toBeVisible();
  expect(calls).toHaveLength(3);
});

it("one at a time, a saved answer leads to what is open by then", async () => {
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openInterview("interview-steps-newest", {
    decisions: [FRAMEWORK, COLORS, HOSTING].map(explained),
    reply: (save) => Effect.andThen(Deferred.await(release), save),
  });
  await showOneAtATime(true);
  await navigation("Next").click();
  await button(FRAMEWORK, "Keep").click();
  opened.server.setDecision(COLORS, { answer: "keep", answeredAt: "2026-03-17T20:00:00.000Z" });
  await expect.element(page.getByText("1 of 3 decisions answered")).toBeVisible();
  Deferred.doneUnsafe(release, Effect.void);
  await expect.element(card(HOSTING)).toHaveFocus();
});

const PICK = "Change which ones to hold";
const picking = (held: ReadonlyArray<number>, undecided: ReadonlyArray<number>) => ({
  answer: "change" as const,
  answerText: "Astro",
  pick: { hold: held.map(keyOf), letGo: [], undecided: undecided.map(keyOf) },
});
const pickedNone = { ...picking([], []), pick: { hold: [], letGo: [keyOf(11)], undecided: [] } };

it.each([
  {
    name: "approving leads on, also with a pull request to pick from",
    asked: { important: false, undoable: false, pick: picking([], [11]).pick },
    clicks: ["Approve"],
    saved: { answer: "keep" as const },
    isTouched: false,
  },
  {
    name: "a changed pick leads on, and shows by then",
    asked: picking([11], []),
    clicks: [PICK, "#11", "Hold none of them"],
    saved: pickedNone,
    isTouched: false,
  },
  {
    name: "a pick doesn't lead on when the user went on with the question meanwhile",
    asked: picking([], [11]),
    clicks: ["Hold none of them"],
    saved: pickedNone,
    isTouched: true,
  },
])("one at a time, $name", async ({ asked, clicks, saved, isTouched }) => {
  const answeredAt = "2026-03-17T20:00:00.000Z";
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openInterview(`interview-steps-lead-${clicks.length}-${isTouched}`, {
    decisions: [decision(FRAMEWORK, [], { ...ASKED, ...asked }), decision(COLORS, [], ASKED)],
    pullRequests: [heldPullRequest(11)],
    // The page isn't told before the reply.
    reply: () => Effect.as(Deferred.await(release), { answeredAt }),
  });
  await showOneAtATime(true);
  await navigation("Next").click();
  const tick = card(FRAMEWORK).getByRole("checkbox", { name: "Hold #11" });
  for (const name of clicks) await (name === "#11" ? tick : button(FRAMEWORK, name)).click();
  await vi.waitFor(() => expect(opened.server.calls).toHaveLength(1));
  if (isTouched) await card(FRAMEWORK).getByText("Astro").click();
  Deferred.doneUnsafe(release, Effect.void);
  if (!isTouched) {
    await expect.element(card(COLORS)).toHaveFocus();
    await navigation("Back").click();
  }
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  if (clicks.includes(PICK)) {
    await button(FRAMEWORK, PICK).click();
    await expect.element(tick).not.toBeChecked();
    await button(FRAMEWORK, "Cancel").click();
  }

  // The page is told only now, and that moves nobody who types.
  await button(FRAMEWORK, "Change").click();
  const mine = page.getByLabelText("What do you want instead?");
  await mine.fill("Something else");
  opened.server.setDecision(FRAMEWORK, { ...saved, answeredAt });
  opened.server.setDecision(COLORS, { answer: "keep" });
  await expect.element(page.getByText("2 of 2 decisions answered")).toBeVisible();
  await expect.element(mine).toHaveFocus();
  await button(FRAMEWORK, "Cancel").click();
});

it("an answer begun before another one was saved elsewhere replaces it only when the user says so", async () => {
  const answeredAt = "2026-03-17T20:00:00.000Z";
  await using opened = await openInterview("interview-outdated", {
    decisions: [decision(FRAMEWORK, [])],
    reply: (save, index) =>
      index === 0 ? refusedInterview("wrong-status", "The interview is closed.") : save,
  });
  const { router } = opened.app;
  const mine = page.getByLabelText("What do you want instead?");
  await button(FRAMEWORK, "Change").click();
  await mine.fill("Astro");
  const { href } = router.state.location;
  await router.navigate({ to: "/initiatives" });
  await expect.element(card(FRAMEWORK)).not.toBeInTheDocument();
  opened.server.setDecision(FRAMEWORK, { answer: "change", answerText: "SvelteKit", answeredAt });
  await router.navigate({ href });

  await expect.element(card(FRAMEWORK).getByText("SvelteKit")).toBeVisible();
  await expect.element(mine).toHaveValue("Astro");
  await expect.element(button(FRAMEWORK, "Save answer")).toBeDisabled();
  await mine.fill("Astro after all");
  await userEvent.keyboard("{Enter}");
  expect(opened.server.calls).toEqual([]);
  await button(FRAMEWORK, "Use mine instead").click();
  await expect.element(card(FRAMEWORK).getByText("The interview is closed.")).toBeVisible();
  await expect.element(mine).toHaveValue("Astro after all\n");
  await button(FRAMEWORK, "Use mine instead").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  const sent = { input: { answer: "change", answeredAt, text: "Astro after all" } };
  expect(opened.server.calls).toMatchObject([sent, sent]);

  // With no room to save it, nothing older may come back in its place.
  await button(FRAMEWORK, "Change").click();
  await mine.fill("Hugo");
  expect(Object.values(sessionStorage).join()).toContain("Hugo");
  using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  await mine.fill("Hugo, or Jekyll");
  expect(Object.values(sessionStorage).join()).not.toContain("Hugo");
  await expect.element(mine).toHaveValue("Hugo, or Jekyll");
  await button(FRAMEWORK, "Cancel").click();
});

it("an explanation that starts late doesn't replace the one asked for after it, or take the focus", async () => {
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openInterview("interview-explain-late", {
    decisions: [explained(FRAMEWORK, 0), explained(COLORS, 1)],
  });
  await explain(opened.server, COLORS);
  await button(COLORS, "Close explanation").click();
  let forks = 0;
  using _held = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command, usual) =>
      command.type === "thread.fork" && forks++ === 0
        ? Effect.andThen(
            Deferred.await(release),
            Effect.suspend(usual as () => Effect.Effect<unknown>),
          )
        : usual(),
  );
  await button(FRAMEWORK, "Explain").click();
  opened.app.router.history.forward();
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  await button(COLORS, "Change").click();
  const answer = card(COLORS).getByLabelText("What do you want instead?");
  await answer.fill("Green");
  Deferred.doneUnsafe(release, Effect.void);
  await expect.element(button(FRAMEWORK, "Explain")).toBeEnabled();
  await expect.element(card(COLORS)).toHaveAttribute("aria-current", "true");
  await expect.element(answer).toHaveFocus();
  await button(COLORS, "Cancel").click();
});

/** Leaves the interview and comes back to it. */
async function revisit(
  { router }: Awaited<ReturnType<typeof openInterview>>["app"],
  question: string,
) {
  const { href } = router.state.location;
  await router.navigate({ to: "/initiatives" });
  await expect.element(card(question)).not.toBeInTheDocument();
  await router.navigate({ href });
  await expect.element(card(question)).toBeVisible();
}

it("an answer on its way can't be edited until the reply, and is the user's own from then on", async () => {
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openInterview("interview-late-reply", {
    decisions: [decision(HOSTING, [])],
    reply: (save, index) =>
      index === 0
        ? Effect.tap(save, () => Deferred.await(release))
        : index === 1
          ? refusedInterview("failed", "The disk is full.")
          : save,
  });
  const mine = card(HOSTING).getByLabelText("What do you want instead?");
  await button(HOSTING, "Change").click();
  await mine.fill("At home");
  await button(HOSTING, "Save answer").click();
  await vi.waitFor(() => expect(opened.server.calls).toHaveLength(1));
  await revisit(opened.app, HOSTING);
  await expect.element(mine).toHaveValue("At home");
  await expect.element(mine).toHaveAttribute("readonly");
  Deferred.doneUnsafe(release, Effect.void);
  await expect.element(card(HOSTING).getByText("Saved")).toBeVisible();

  await button(HOSTING, "Change").click();
  await mine.fill("At home, with a backup");
  await button(HOSTING, "Save answer").click();
  await expect.element(card(HOSTING).getByText("The disk is full.")).toBeVisible();
  await expect.element(mine).toHaveValue("At home, with a backup");
  // Nobody else answered, so there is nothing to choose between.
  await expect.element(card(HOSTING).getByText(/somewhere else/)).not.toBeInTheDocument();
  await button(HOSTING, "Save answer").click();
  await expect.element(card(HOSTING).getByText("Saved")).toBeVisible();
  expect(opened.server.calls.at(-1)).toMatchObject({ input: { text: "At home, with a backup" } });
});

it("ticks that aren't saved yet stay with their own answer", async () => {
  const question = "Which work waits for the server?";
  const release = Deferred.makeUnsafe<void>();
  const picked = (hold: ReadonlyArray<number>, letGo: ReadonlyArray<number>) => ({
    pick: { hold: hold.map(keyOf), letGo: letGo.map(keyOf), undecided: [] },
  });
  await using opened = await openInterview("interview-late-pick", {
    decisions: [
      decision(question, [], {
        answer: "change",
        answerText: "On our own server",
        pick: { hold: [], letGo: [], undecided: [11, 12, 13].map(keyOf) },
      }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12), heldPullRequest(13)],
    reply: (save, index) =>
      index === 0
        ? Effect.andThen(Deferred.await(release), save)
        : refusedInterview("failed", "The disk is full."),
  });
  const hold = (number: number) =>
    card(question).getByRole("checkbox", { name: `Hold #${number}` });
  await hold(11).click();
  await button(question, "Hold the selected ones").click();
  await vi.waitFor(() => expect(opened.server.calls).toHaveLength(1));
  await revisit(opened.app, question);
  // A second pick can't overtake the first.
  await expect.element(hold(11)).toBeDisabled();
  Deferred.doneUnsafe(release, Effect.void);
  await button(question, "Change which ones to hold").click();
  await hold(12).click();
  await button(question, "Hold the selected ones").click();
  await expect.element(card(question).getByText("The disk is full.")).toBeVisible();
  await revisit(opened.app, question);
  await expect.element(card(question).getByText("The disk is full.")).toBeVisible();
  await expect.element(hold(12)).toBeChecked();

  // One that was merged takes only its own tick along.
  opened.server.setDecision(question, picked([], [12, 13]));
  await expect.element(hold(11)).not.toBeInTheDocument();
  await expect.element(hold(12)).toBeChecked();
  await expect.element(hold(13)).not.toBeChecked();

  // Another answer from somewhere else, which happens to hold the same.
  opened.server.setDecision(question, {
    answerText: "At a provider",
    answeredAt: "2026-03-18T19:12:28.000Z",
  });
  await expect.element(card(question).getByText("At a provider")).toBeVisible();
  await expect.element(hold(12)).not.toBeInTheDocument();
  await expect.element(card(question).getByText("The disk is full.")).not.toBeInTheDocument();
});

it("goes by an answer that was saved before the interview shows it", async () => {
  const question = "Which work waits for the server?";
  const answeredAt = "2026-03-18T19:12:28.000Z";
  await using opened = await openInterview("interview-saved-first", {
    decisions: [
      decision(question, [], {
        answer: "change",
        answerText: "On our own server",
        pick: { hold: [], letGo: [], undecided: [11, 12].map(keyOf) },
      }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12)],
    reply: (save, index) =>
      index === 0
        ? Effect.succeed({ answeredAt })
        : index < 3
          ? refusedInterview("failed", "The disk is full.")
          : save,
  });
  const mine = card(question).getByLabelText("What do you want instead?");
  const refusal = card(question).getByText("The disk is full.");
  const hold = card(question).getByRole("checkbox", { name: "Hold #12" });
  await button(question, "Change").click();
  await mine.fill("At a provider");
  await button(question, "Save answer").click();
  await expect.element(card(question).getByText("At a provider")).toBeVisible();

  await button(question, "Change").click();
  await mine.fill("At home");
  await button(question, "Save answer").click();
  await expect.element(refusal).toBeVisible();
  await expect.element(card(question).getByText(/somewhere else/)).not.toBeInTheDocument();
  await button(question, "Cancel").click();

  await hold.click();
  await button(question, "Hold the selected ones").click();
  await expect.element(refusal).toBeVisible();
  await expect.element(hold).toBeChecked();
  opened.server.setDecision(question, { answerText: "At a provider", answeredAt });
  await button(question, "Hold the selected ones").click();
  await expect.element(button(question, "Change which ones to hold")).toBeVisible();
  // The last answer goes along with its own version, never the one before it.
  expect(opened.server.calls.slice(1).map(({ input }) => input)).toMatchObject([
    { text: "At home", answeredAt },
    { text: "At a provider", answeredAt },
    { text: "At a provider", answeredAt },
  ]);
});

it("gives an answer back when the server never replies", async () => {
  await using opened = await openInterview("interview-no-reply", {
    decisions: [decision(HOSTING, [])],
    reply: (save, index) => (index === 0 ? Effect.never : save),
  });
  const mine = card(HOSTING).getByLabelText("What do you want instead?");
  await button(HOSTING, "Change").click();
  await mine.fill("At home");
  {
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    await button(HOSTING, "Save answer").click();
    await vi.waitFor(() => expect(opened.server.calls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(SAVE_LIMIT_MS);
  }
  await expect.element(card(HOSTING).getByText(/isn't known whether/)).toBeVisible();
  await expect.element(mine).toHaveValue("At home");
  await button(HOSTING, "Save answer").click();
  await expect.element(card(HOSTING).getByText("Saved")).toBeVisible();
});

const judged = (label: string, more: Partial<InitiativeRunOption> = {}): InitiativeRunOption => ({
  label,
  description: `${label} for all pages`,
  change: "small",
  verdict: "maybe",
  rationale: `${label} would do.`,
  pros: `${label} pro`,
  cons: `${label} con`,
  risks: `${label} risk`,
  assumptions: `${label} assumption`,
  ...more,
});
/** Built on one option, while the agent advises another. */
const THREE = {
  choice: "Astro",
  options: [
    judged("Astro", { change: "none", verdict: "implement" }),
    judged("Hugo", { change: "large", recommended: true }),
    judged("Jekyll", { change: "medium", verdict: "avoid" }),
  ],
};
const radio = (question: string, name: string) => card(question).getByRole("radio", { name });
const details = (question: string) => card(question).getByRole("group", { name: /^Details of/ });

it("says what a question is about, what wasn't checked, and why it needs the user", async () => {
  const install = "Install the skill on this machine";
  await using _ = await openInterview("interview-context", {
    decisions: [
      decision(HOSTING, [], {
        undoable: false,
        reason: "Can't be undone later: The old address is lost.\n\nIt is cheaper.",
        evidence:
          "What this is about: The shop moves house.\n\nNot known or not checked: The winter load\n\nI compared the prices.",
      }),
      decision(COLORS, []),
      permission(install, { evidence: "What this is about: The skill was fixed." }),
    ],
  });
  await expect.element(card(HOSTING)).toBeVisible();
  const text = card(HOSTING).element().textContent;
  const parts = [
    "This can't be undone later, or only at high cost, so it needs your answer.",
    "What this is about",
    "The shop moves house.",
    "The old address is lost.",
    "The agent chose",
    "It is cheaper.",
    "Based on",
    "I compared the prices.",
    "Not known or not checked",
    "The winter load",
  ];
  const places = parts.map((part) => text.indexOf(part));
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((left, right) => left - right));
  // Each opening is only said once, as a heading.
  expect(text).not.toMatch(/What this is about:|Not known or not checked:/);

  await expect
    .element(card(COLORS).getByText("It needs no answer, and you can still change it later."))
    .toBeVisible();
  await expect.element(card(COLORS).getByText("What this is about")).not.toBeInTheDocument();
  await expect.element(card(install).getByText("Permission request")).toBeVisible();
  await expect.element(card(install).getByText(/wasn't allowed to do it/)).toBeVisible();
  await expect.element(card(install).getByText("The skill was fixed.")).toBeVisible();
});

it("shows every option side by side, and looking at one is no answer", async () => {
  await using opened = await openInterview("interview-options", {
    decisions: [decision(FRAMEWORK, [11], { ...THREE, undoable: false })],
    pullRequests: [heldPullRequest(11)],
  });
  const row = (name: string) => card(FRAMEWORK).getByRole("radiogroup").getByText(name);
  await expect.element(radio(FRAMEWORK, "Astro")).toBeVisible();
  expect(card(FRAMEWORK).getByRole("radio").elements()).toHaveLength(4);
  for (const name of ["Astro", "Hugo", "Jekyll", "In your own words"]) {
    await expect.element(radio(FRAMEWORK, name)).not.toBeChecked();
  }
  for (const [name, told] of [
    ["Astro", /^Current.*No change.*Verdict: implement.*Astro would do\. Astro for all pages$/],
    ["Hugo", /^Recommended.*Large change.*Verdict: maybe.*Hugo would do\./],
    ["Jekyll", /^Medium change.*Verdict: don't.*Jekyll would do\./],
  ] as const) {
    await expect.element(radio(FRAMEWORK, name)).toHaveAccessibleDescription(told);
  }
  // Until one is picked, these are of what is built.
  const shows = async (name: string) => {
    for (const part of ["pro", "con", "risk", "assumption"]) {
      await expect.element(details(FRAMEWORK).getByText(`${name} ${part}`)).toBeVisible();
    }
    expect(details(FRAMEWORK).elements()).toHaveLength(1);
  };
  await shows("Astro");
  await expect.element(button(FRAMEWORK, "Approve")).toBeEnabled();

  const top = radio(FRAMEWORK, "Jekyll").element().getBoundingClientRect().top;
  await row("Hugo would do.").click();
  await expect.element(radio(FRAMEWORK, "Hugo")).toBeChecked();
  await shows("Hugo");
  expect(radio(FRAMEWORK, "Jekyll").element().getBoundingClientRect().top).toBeCloseTo(top, 0);
  await expect.element(button(FRAMEWORK, "Approve")).not.toBeInTheDocument();
  await expect.element(button(FRAMEWORK, "Save answer")).toBeEnabled();
  await radio(FRAMEWORK, "In your own words").click();
  await expect.element(details(FRAMEWORK)).not.toBeInTheDocument();
  await expect.element(button(FRAMEWORK, "Save answer")).toBeDisabled();
  const ownWords = card(FRAMEWORK).getByRole("textbox", { name: "In your own words" });
  await ownWords.fill("Hugo, but later");
  // Back on what is built, the button accepts just that. What was typed is still there.
  await radio(FRAMEWORK, "Astro").click();
  await shows("Astro");
  await expect.element(button(FRAMEWORK, "Save answer")).not.toBeInTheDocument();
  await radio(FRAMEWORK, "In your own words").click();
  await expect.element(ownWords).toHaveValue("Hugo, but later");
  await button(FRAMEWORK, "Cancel").click();
  await expect.element(radio(FRAMEWORK, "In your own words")).not.toBeChecked();
  expect(opened.server.calls).toEqual([]);

  await radio(FRAMEWORK, "Astro").click();
  await button(FRAMEWORK, "Approve").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  await expect.element(radio(FRAMEWORK, "Astro")).toBeChecked();
  expect(opened.server.calls).toMatchObject([{ input: { answer: "keep", choice: "Astro" } }]);
});

it("keeps a picked option between questions and over a reload, and a saved one until Finish", async () => {
  await using opened = await openInterview("interview-options-return", {
    decisions: [decision(FRAMEWORK, [], { ...THREE, ...ASKED }), decision(COLORS, [], ASKED)],
  });
  const { router } = opened.app;
  await showOneAtATime(true);
  await navigation("Next").click();
  await radio(FRAMEWORK, "Jekyll").click();
  await navigation("Next").click();
  await expect.element(card(COLORS)).toHaveFocus();
  await navigation("Back").click();
  await expect.element(radio(FRAMEWORK, "Jekyll")).toBeChecked();
  await showOneAtATime(false);
  expect(opened.server.calls).toEqual([]);
  await button(FRAMEWORK, "Save answer").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();

  await router.navigate({ to: "/initiatives" });
  await expect.element(card(FRAMEWORK)).not.toBeInTheDocument();
  router.history.back();
  await expect.element(radio(FRAMEWORK, "Jekyll")).toBeChecked();
  await expect.element(details(FRAMEWORK).getByText("Jekyll risk")).toBeVisible();
  await radio(FRAMEWORK, "Hugo").click();
  await radio(FRAMEWORK, "Jekyll").click();
  // That is the saved answer, so nothing is left to save.
  await expect.element(button(FRAMEWORK, "Save answer")).not.toBeInTheDocument();
  await button(FRAMEWORK, "Clear answer").click();
  await expect.element(radio(FRAMEWORK, "Jekyll")).not.toBeChecked();
  await expect.element(button(FRAMEWORK, "Keep")).toHaveAttribute("aria-pressed", "false");
  expect(opened.server.calls).toMatchObject([
    { input: { answer: "change", text: "Jekyll", choice: "Astro" } },
    { input: { answer: null } },
  ]);
});

it("accepts nothing in place of the option the user picked when the agent changed it", async () => {
  await using opened = await openInterview("interview-options-outdated", {
    decisions: [decision(FRAMEWORK, [], { ...THREE, undoable: false, version: "1" })],
  });
  await radio(FRAMEWORK, "Astro").click();
  opened.server.setDecision(FRAMEWORK, { choice: "Hugo", version: "2" });
  await expect.element(card(FRAMEWORK).getByText(/The agent changed this decision/)).toBeVisible();
  await expect.element(radio(FRAMEWORK, "Hugo")).toHaveAccessibleDescription(/^Current/);
  // Astro is no longer what approving would accept.
  await expect.element(button(FRAMEWORK, "Approve")).not.toBeInTheDocument();
  await expect.element(button(FRAMEWORK, "Save answer")).toBeDisabled();
  await radio(FRAMEWORK, "Hugo").click();
  await expect.element(button(FRAMEWORK, "Approve")).toBeDisabled();
  await button(FRAMEWORK, "Use mine instead").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  expect(opened.server.calls).toMatchObject([
    { input: { answer: "keep", choice: "Hugo", version: "2" } },
  ]);
});

it("offers the options of an older decision, with a choice that is none of them as the current one", async () => {
  await using opened = await openInterview("interview-older-options", {
    decisions: [
      decision(HOSTING, [], {
        choice: "Our own server, for now",
        options: [
          { label: "Our own server (Recommended)", description: "In the basement" },
          { label: "Rented", description: "" },
        ],
      }),
    ],
  });
  await expect
    .element(radio(HOSTING, "Our own server, for now"))
    .toHaveAccessibleDescription(/^Current/);
  await expect
    .element(card(HOSTING).getByRole("radio", { name: "Our own server", exact: true }))
    .toHaveAccessibleDescription("Recommended In the basement");
  await expect.element(details(HOSTING)).not.toBeInTheDocument();
  await radio(HOSTING, "Rented").click();
  await button(HOSTING, "Save answer").click();
  await expect.element(card(HOSTING).getByText("Saved")).toBeVisible();
  expect(opened.server.calls).toMatchObject([{ input: { answer: "change", text: "Rented" } }]);

  opened.server.setRun({ state: "closed" });
  // Nothing can be picked any more, and all of it can still be read.
  await expect.element(card(HOSTING).getByRole("radio")).not.toBeInTheDocument();
  await expect.element(card(HOSTING).getByText("In the basement")).toBeVisible();
});

it("never takes one option for another that has the same label", async () => {
  await using opened = await openInterview("interview-same-labels", {
    decisions: [
      decision(HOSTING, [], {
        choice: "Rented",
        undoable: false,
        options: [
          { label: "Rented", description: "One machine" },
          { label: "Rented", description: "Two machines" },
        ],
      }),
    ],
  });
  const radios = card(HOSTING).getByRole("radio");
  await expect.element(radios.nth(0)).toHaveAccessibleDescription(/^Current/);
  await radios.nth(2).click();
  await expect.element(radios.nth(2)).toBeChecked();
  expect(radios.elements().filter((each) => each.ariaChecked === "true")).toHaveLength(1);
  await expect.element(button(HOSTING, "Approve")).not.toBeInTheDocument();
  await button(HOSTING, "Save answer").click();
  await confirmation().getByRole("button", { name: "Save answer" }).click();
  await expect.element(card(HOSTING).getByText("Saved")).toBeVisible();
  await expect.element(radios.nth(2)).toBeChecked();
  expect(opened.server.calls).toMatchObject([
    { input: { answer: "change", text: "Option 2: Rented. Two machines" } },
  ]);
});

it("offers no approval of a choice that the agent never recorded", async () => {
  await using opened = await openInterview("interview-no-choice", {
    decisions: [decision(FRAMEWORK, [], { ...THREE, choice: null, undoable: null })],
  });
  await expect.element(radio(FRAMEWORK, "Hugo")).toHaveAccessibleDescription(/^Recommended/);
  await expect.element(button(FRAMEWORK, "Approve")).not.toBeInTheDocument();
  await radio(FRAMEWORK, "Hugo").click();
  await button(FRAMEWORK, "Save answer").click();
  await expect.element(card(FRAMEWORK).getByText("Saved")).toBeVisible();
  await finish().click();
  await expect.element(dialog().getByText("Approve one-way door")).not.toBeInTheDocument();
  await dialog()
    .getByRole("button", { name: `Put back “${FRAMEWORK}”` })
    .click();
  await expect.element(dialog().getByText(/A question has no answer now/)).toBeVisible();
  expect(opened.server.calls).toMatchObject([
    { input: { answer: "change", text: "Hugo" } },
    { input: { answer: null } },
  ]);
});

it("doesn't turn an empty answer into an approval when the agent adds options", async () => {
  await using opened = await openInterview("interview-options-added", {
    decisions: [decision(HOSTING, [], { options: [], undoable: false, version: "1" })],
  });
  await button(HOSTING, "Change").click();
  opened.server.setDecision(HOSTING, { ...THREE, choice: "Hugo", version: "2" });
  await expect.element(radio(HOSTING, "In your own words")).toBeChecked();
  await expect.element(button(HOSTING, "Use mine instead")).toBeDisabled();
  await expect.element(button(HOSTING, "Approve")).not.toBeInTheDocument();
  // Drafts outlive a test.
  await button(HOSTING, "Cancel").click();
});

it("shows a second change while the interview is closed", async () => {
  await using _ = await openInterview("interview-closed-again", {
    run: { state: "closed", round: 2 },
    decisions: [
      decision(COLORS, [11], {
        round: 2,
        answer: "change",
        answerText: "Green",
        changedTo: "Blue",
        reworkState: "ready",
      }),
    ],
    pullRequests: [heldPullRequest(11)],
  });
  await expect.element(card(COLORS).getByText("Blue")).toBeVisible();
  await expect.element(card(COLORS).getByText("Green")).toBeVisible();
});

it("says why the run ended, what is still going on, and what became of earlier answers", async () => {
  await using _ = await openInterview("interview-standing", {
    run: {
      round: 2,
      ended: { at: "2026-03-17T19:12:28.000Z", reason: "nothing-left", detail: "The host is down" },
    },
    workersWorking: 2,
    decisions: [
      decision(FRAMEWORK, [11], { round: 2, source: "reviewer" }),
      decision(COLORS, [11], { answer: "change", changedTo: "Blue", reworkState: "kept" }),
      decision(HOSTING, [11], { answer: "keep" }),
      decision("A worker failed", [], { kind: "problem", choice: null }),
    ],
    pullRequests: [heldPullRequest(11)],
  });
  await expect.element(page.getByText(/the agents could do nothing more/)).toBeVisible();
  await expect.element(page.getByText("The host is down")).toBeVisible();
  await expect.element(page.getByText(/2 workers are still working/)).toBeVisible();
  await expect.element(card(FRAMEWORK).getByText("Found by the independent check")).toBeVisible();
  await expect.element(card(COLORS).getByText(/after all/)).toBeVisible();
  await expect.element(card(HOSTING).getByText("You kept this.")).toBeVisible();
  await expect.element(card("A worker failed")).toBeVisible();
});

it.for([
  { why: "one pull request, easy to undo", undoable: true, asks: false },
  { why: "one that is hard to undo", undoable: false, asks: true },
  { why: "one that nobody said can be undone", undoable: null, asks: true },
])("asks again only when it should: $why", async ({ undoable, asks }) => {
  // What was typed is kept by decision, also between tests.
  const question = `Can it be undone: ${undoable}?`;
  await using opened = await openInterview(`interview-asks-${undoable}`, {
    decisions: [decision(question, [11], { undoable })],
    pullRequests: [heldPullRequest(11)],
  });
  await button(question, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Use Astro");
  await button(question, "Save answer").click();
  if (asks) {
    await expect.element(confirmation()).toBeVisible();
    expect(opened.server.calls).toEqual([]);
    await confirmation().getByRole("button", { name: "Cancel" }).click();
    await expect.element(confirmation()).not.toBeInTheDocument();
    await expect.element(button(question, "Save answer")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await confirmation().getByRole("button", { name: "Save answer" }).click();
  }
  await expect.element(card(question).getByText("Saved")).toBeVisible();
  expect(opened.server.calls).toHaveLength(1);
  await expect.element(confirmation()).not.toBeInTheDocument();
  await expect.element(button(question, "Change")).toHaveFocus();
});

it("asks which pull requests a change holds when none waited for it, before it finishes", async () => {
  const undecided = [11, 12, 13].map(keyOf);
  await using opened = await openInterview("interview-pick", {
    decisions: [
      decision(HOSTING, [], {
        answer: "change",
        answerText: "On our own server",
        pick: { hold: [], letGo: [], undecided },
      }),
    ],
    pullRequests: [
      heldPullRequest(11, { taskId: InitiativeTaskId.make("header") }),
      heldPullRequest(12, { belowNumber: 11 }),
      heldPullRequest(13),
    ],
    plan: { tasks: [plannedTask("header", "Build the header")] },
  });
  const hold = (name: string) => card(HOSTING).getByRole("checkbox", { name });
  await expect.element(hold("Hold #11: Build the header")).toBeVisible();
  await expect.element(finish()).toBeDisabled();
  await page.getByRole("button", { name: "Pick what to hold" }).click();
  await expect.element(card(HOSTING)).toHaveFocus();
  await expect.element(button(HOSTING, "Hold the selected ones")).toBeDisabled();

  await hold("Hold #11: Build the header").click();
  // It can't go ahead without the one below it.
  await expect.element(hold("Hold #12")).toBeChecked();
  await expect.element(hold("Hold #12")).toBeDisabled();
  await expect.element(hold("Hold #13")).not.toBeChecked();
  await expect.element(button(HOSTING, "Hold none of them")).toBeDisabled();
  await button(HOSTING, "Hold the selected ones").click();
  await expect.element(card(HOSTING).getByText(/They stay drafts until then/)).toBeVisible();
  await expect.element(card(HOSTING)).toHaveFocus();
  expect(opened.server.calls).toMatchObject([
    {
      method: WS_METHODS.initiativeRunAnswer,
      input: {
        answer: "change",
        text: "On our own server",
        pick: { hold: [keyOf(11), keyOf(12)], letGo: [keyOf(13)] },
      },
    },
  ]);

  // What was picked and not saved isn't finished over.
  await button(HOSTING, "Change which ones to hold").click();
  await hold("Hold #11: Build the header").click();
  await hold("Hold #12").click();
  await finish().click();
  await expect.element(dialog().getByText(/haven't saved it/)).toBeVisible();
  await dialog().getByRole("button", { name: "Back to the interview" }).click();
  await button(HOSTING, "Hold none of them").click();
  await expect
    .element(card(HOSTING).getByText("You hold no pull request for this change."))
    .toBeVisible();
  expect(opened.server.calls.at(-1)).toMatchObject({
    input: { pick: { hold: [], letGo: undecided } },
  });
  await finish().click();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeEnabled();
});

it("drops an unsaved pick once the change was answered somewhere else", async () => {
  await using opened = await openInterview("interview-stale-pick", {
    decisions: [
      decision(HOSTING, [], {
        answer: "change",
        answerText: "On our own server",
        pick: { hold: [], letGo: [], undecided: [11, 13].map(keyOf) },
      }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(13)],
  });
  const hold = (name: string) => card(HOSTING).getByRole("checkbox", { name });
  await hold("Hold #13").click();
  opened.server.setDecision(HOSTING, {
    answeredAt: "2026-12-27T10:00:00.000Z",
    pick: { hold: [keyOf(11)], letGo: [keyOf(13)], undecided: [] },
    pullRequests: [keyOf(11)],
  });
  await button(HOSTING, "Change which ones to hold").click();
  await expect.element(hold("Hold #11")).toBeChecked();
  await expect.element(hold("Hold #13")).not.toBeChecked();
});

it("names what waits because nobody can tell whether it rests on a changed answer", async () => {
  await using _ = await openInterview("interview-unsure", {
    run: { state: "rework", round: 2 },
    decisions: [
      decision(HOSTING, [11], {
        answer: "change",
        changedTo: "On our own server",
        reworkState: "waiting",
        pick: { hold: [keyOf(11)], letGo: [], undecided: [keyOf(12)] },
      }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12)],
  });
  await expect.element(card(HOSTING).getByText(/so they wait too/)).toBeVisible();
  await expect.element(card(HOSTING).getByRole("link", { name: "#12" })).toBeVisible();
  await expect.element(finish()).not.toBeInTheDocument();
});

it("names both pull requests when one was merged into the one below it", async () => {
  await using _ = await openInterview("interview-merged", {
    decisions: [decision(FRAMEWORK, [11, 12])],
    pullRequests: [
      heldPullRequest(11),
      heldPullRequest(12, { belowNumber: 11, mergedIntoNumber: 11, seenState: "merged" }),
    ],
  });
  await expect
    .element(card(FRAMEWORK).getByRole("link", { name: "#12 (merged into #11)" }))
    .toBeVisible();
  await expect
    .element(card(FRAMEWORK).getByRole("link", { name: "#11", exact: true }))
    .toBeVisible();
});

it("lists the changed answers before it finishes, and lets a slip be put back", async () => {
  await using opened = await openInterview("interview-finish", {
    decisions: [
      decision(FRAMEWORK, [11], { answer: "change", answerText: "Use Astro" }),
      decision(COLORS, [12], { answer: "change", answerText: "Dark blue" }),
      decision(HOSTING, [13], { answer: "keep" }),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12), heldPullRequest(13)],
  });
  await finish().click();
  await expect.element(dialog().getByText("Use Astro")).toBeVisible();
  await expect.element(dialog().getByText("Dark blue")).toBeVisible();
  await expect.element(dialog().getByText(HOSTING)).not.toBeInTheDocument();
  await dialog()
    .getByRole("button", { name: `Put back “${COLORS}”` })
    .click();
  await expect.element(dialog().getByText("Dark blue")).not.toBeInTheDocument();
  await dialog().getByRole("button", { name: "Finish interview" }).click();
  await expect.element(page.getByText("You finished this interview.")).toBeVisible();
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(opened.server.calls).toMatchObject([
    { method: WS_METHODS.initiativeRunAnswer, input: { decisionId: COLORS, answer: "keep" } },
    // What the user saw after the change of their own.
    { method: WS_METHODS.initiativeRunFinish, input: { fingerprint: "seen-2" } },
  ]);
});

it("says that putting back the choice of a one-way door approves it", async () => {
  await using opened = await openInterview("interview-approve-back", {
    decisions: [
      decision(HOSTING, [], { undoable: false, answer: "change", answerText: "Here" }),
      decision(COLORS, [], { undoable: null, answer: "change", answerText: "Dark blue" }),
      decision(FRAMEWORK, [], { answer: "change", answerText: "Use Astro" }),
    ],
  });
  await finish().click();
  await expect
    .element(dialog().getByRole("button", { name: `Put back “${FRAMEWORK}”` }))
    .toBeVisible();
  await expect
    .element(dialog().getByRole("button", { name: `Approve one-way door: ${COLORS}` }))
    .toHaveTextContent("Approve one-way door");
  await dialog()
    .getByRole("button", { name: `Approve one-way door: ${HOSTING}` })
    .click();
  await expect.element(dialog().getByText(HOSTING)).not.toBeInTheDocument();
  expect(opened.server.calls).toMatchObject([{ input: { decisionId: HOSTING, answer: "keep" } }]);
});

it("doesn't finish once an answered question is put back, and leads to it", async () => {
  await using _ = await openInterview("interview-put-back", {
    decisions: [
      decision(FRAMEWORK, [11], { answer: "keep" }),
      decision(HOSTING, [11], {
        kind: "fundamental",
        choice: null,
        answer: "change",
        answerText: "Here",
      }),
    ],
    pullRequests: [heldPullRequest(11)],
  });
  await finish().click();
  await dialog()
    .getByRole("button", { name: `Put back “${HOSTING}”` })
    .click();
  await expect.element(dialog().getByText(/A question has no answer now/)).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeDisabled();
  await dialog().getByRole("button", { name: "Back to the interview" }).click();
  await expect.element(finish()).toBeDisabled();
  await page.getByRole("button", { name: "Next without an answer" }).click();
  await expect.element(card(HOSTING)).toHaveFocus();
});

it("doesn't finish what the user hasn't seen", async () => {
  await using opened = await openInterview("interview-stale", {
    decisions: [decision(FRAMEWORK, [11], { answer: "keep" })],
    pullRequests: [heldPullRequest(11)],
  });
  await finish().click();
  await expect.element(dialog()).toBeVisible();
  opened.server.addDecision(decision(COLORS, [11], { important: false }));
  await expect.element(dialog().getByText(/Something was added/)).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeDisabled();
  await dialog().getByRole("button", { name: "Back to the interview" }).click();
  await finish().click();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeEnabled();
});

it.each<readonly [string, string, Partial<InitiativeRunDecision>]>([
  ["another change", COLORS, { choice: "Red" }],
  [
    "another answer from a second device",
    FRAMEWORK,
    { answer: "change", answerText: "Hugo", answeredAt: "2026-03-18T19:12:28.000Z" },
  ],
])("doesn't take %s for the answer that was put back", async (name, question, late) => {
  await using opened = await openInterview(`interview-put-back-late-${name.length}`, {
    decisions: [
      decision(FRAMEWORK, [11], { answer: "change", answerText: "Use Astro" }),
      decision(COLORS, [11], { important: false }),
    ],
    pullRequests: [heldPullRequest(11)],
    reply: (save) =>
      Effect.andThen(
        // The page never sees its own answer when the other device's comes right after it.
        question === FRAMEWORK ? Effect.void : save,
        Effect.sync(() => opened.server.setDecision(question, late)),
      ),
  });
  await finish().click();
  await dialog()
    .getByRole("button", { name: `Put back “${FRAMEWORK}”` })
    .click();
  await expect.element(dialog().getByText(/Something was added/)).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeDisabled();
});

it("doesn't call a pull request a draft that is already ready", async () => {
  await using _ = await openInterview("interview-already-ready", {
    decisions: [decision(FRAMEWORK, [11, 12], { answer: "change", answerText: "Use Astro" })],
    pullRequests: [
      heldPullRequest(11, { userReadied: true }),
      heldPullRequest(12),
      heldPullRequest(13, { seenDraft: false }),
    ],
  });
  const under = (label: string | RegExp) =>
    dialog().getByText(label).last().element().parentElement!;
  await finish().click();
  await expect.element(dialog().getByText("No pull request is marked ready.")).toBeVisible();
  expect(under("These stay drafts:").textContent).not.toContain("#11");
  expect(under("These stay drafts:").textContent).toContain("#12");
  expect(under("These are already marked ready:").textContent).toContain("#11");
  expect(under("These are already marked ready:").textContent).toContain("#13");
  expect(under(/but are already marked ready/).textContent).toContain("#11");
});

it("still needs the user while an answer was given but not finished", async () => {
  await using _ = await openInterview(
    "interview-unfinished",
    {
      run: { state: "rework", round: 2 },
      decisions: [
        decision(FRAMEWORK, [11], { round: 2, reworkState: "ready", answer: "keep" }),
        decision(COLORS, [12], { answer: "change", changedTo: "Blue", reworkState: "waiting" }),
      ],
      pullRequests: [heldPullRequest(11), heldPullRequest(12)],
    },
    "",
  );
  await expect.element(page.getByRole("button", { name: "1 needs you" })).toBeVisible();
});

it("doesn't finish over an answer that was typed and not saved", async () => {
  await using _ = await openInterview("interview-unsaved", {
    decisions: [decision("Unsaved question?", [11], { answer: "keep" })],
    pullRequests: [heldPullRequest(11)],
  });
  await button("Unsaved question?", "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Something else");
  await finish().click();
  await expect.element(dialog().getByText(/haven't saved it/)).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Finish interview" })).toBeDisabled();
});

it("keeps saved answers and what was typed when the user comes back later", async () => {
  await using opened = await openInterview("interview-return", {
    decisions: [decision("Kept question?", [11], ASKED), decision("Typed question?", [11], ASKED)],
    pullRequests: [heldPullRequest(11)],
  });
  await button("Kept question?", "Keep").click();
  await expect.element(button("Kept question?", "Keep")).toHaveAttribute("aria-pressed", "true");
  await button("Typed question?", "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Half a thought");
  await opened.app.router.navigate({ to: "/initiatives" });
  await expect.element(card("Kept question?")).not.toBeInTheDocument();
  opened.app.router.history.back();
  await expect.element(button("Kept question?", "Keep")).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByLabelText("What do you want instead?"))
    .toHaveValue("Half a thought");
  await expect.element(page.getByText("1 of 2 decisions answered")).toBeVisible();
});

it("keeps what was typed when saving fails, and says why", async () => {
  const saving = Promise.withResolvers<void>();
  await using _ = await openInterview("interview-refused", {
    decisions: [decision("Refused question?", [11])],
    pullRequests: [heldPullRequest(11)],
    reply: () =>
      Effect.andThen(
        Effect.promise(() => saving.promise),
        refusedInterview("wrong-status", "This interview was closed."),
      ),
  });
  await button("Refused question?", "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Use Astro");
  await button("Refused question?", "Save answer").click();
  // The browser takes the focus from a button that is disabled.
  await vi.waitFor(() => expect(document.activeElement).toBe(document.body));
  saving.resolve();
  await expect
    .element(card("Refused question?").getByRole("alert"))
    .toHaveTextContent("This interview was closed.");
  await expect.element(button("Refused question?", "Save answer")).toHaveFocus();
  await expect.element(page.getByLabelText("What do you want instead?")).toHaveValue("Use Astro");
});

it.for([
  { door: "two-way", undoable: true, keep: "Keep after all", title: /^Keep what the agent chose/ },
  {
    door: "one-way",
    undoable: false,
    keep: "Approve one-way door",
    title: /^Approve this one-way/,
  },
])("shows the proposed rework, and can keep the choice of a $door door after all", async (kind) => {
  const rework = plannedTask("rework-1", "Rebuild it with Astro", proposed);
  await using opened = await openInterview(`interview-rework-${kind.door}`, {
    run: { state: "rework", round: 2 },
    decisions: [
      decision(FRAMEWORK, [11], {
        undoable: kind.undoable,
        answer: "change",
        answerText: "Use Astro",
        changedTo: "Use Astro",
        reworkState: "waiting",
        reworkTaskIds: [rework.id],
      }),
    ],
    pullRequests: [heldPullRequest(11)],
    plan: { tasks: [rework, plannedTask("other", "Unrelated task", proposed)] },
  });
  await expect.element(card(FRAMEWORK).getByText("Rebuild it with Astro")).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: /Waiting for your approval/ }))
    .toBeVisible();
  await expect.element(page.getByText("Unrelated task")).not.toBeInTheDocument();
  // Only the rework is left, so there is nothing to finish.
  await expect.element(finish()).not.toBeInTheDocument();
  await button(FRAMEWORK, `${kind.keep}: ${FRAMEWORK}`).click();
  expect(opened.server.calls).toEqual([]);
  await expect.element(confirmation().getByRole("heading", { name: kind.title })).toBeVisible();
  await confirmation().getByRole("button", { name: kind.keep }).click();
  await expect.element(page.getByRole("heading", { name: "Already settled" })).toBeVisible();
  expect(opened.server.calls).toMatchObject([
    { method: WS_METHODS.initiativeRunKeepAfterAll, input: { round: 1 } },
  ]);
});

it("offers to try a pull request again that couldn't be marked ready", async () => {
  await using opened = await openInterview("interview-retry", {
    run: { state: "finished" },
    pullRequests: [
      heldPullRequest(11, {
        state: "released",
        readyError: "GitHub refused it.",
        headSha: "b".repeat(40),
      }),
      heldPullRequest(12, { state: "released", readyAt: "2026-03-17T19:12:28.000Z" }),
    ],
  });
  await expect.element(page.getByText("GitHub refused it.")).toBeVisible();
  await page.getByRole("button", { name: "Mark #11 ready again" }).click();
  await expect.element(page.getByText("GitHub refused it.")).not.toBeInTheDocument();
  expect(opened.server.calls).toMatchObject([
    { method: WS_METHODS.initiativeRunRetryReady, input: { number: 11, headSha: "b".repeat(40) } },
  ]);
});

it("shows that new commits came instead of what an earlier click ran into", async () => {
  await using opened = await openInterview("interview-retry-newer", {
    run: { state: "finished" },
    pullRequests: [
      heldPullRequest(11, {
        state: "released",
        readyError: "GitHub refused it.",
        headSha: "b".repeat(40),
      }),
    ],
    reply: () =>
      Effect.fail(new InitiativeRunError({ reason: "failed", message: "Could not save this." })),
  });
  await page.getByRole("button", { name: "Mark #11 ready again" }).click();
  await expect.element(page.getByText("Could not save this.")).toBeVisible();
  opened.server.setPullRequest(11, {
    readyError: "It got new commits after the interview.",
    headSha: "c".repeat(40),
  });
  await expect.element(page.getByText("It got new commits after the interview.")).toBeVisible();
  await expect.element(page.getByText("Could not save this.")).not.toBeInTheDocument();
});

it("lets you read a closed interview before choosing to answer", async () => {
  await using opened = await openInterview(
    "interview-view-closed",
    { run: { state: "closed" }, decisions: [decision(FRAMEWORK, [])] },
    "",
  );
  await page.getByRole("link", { name: "View decisions" }).click();
  await expect.element(card(FRAMEWORK)).toBeVisible();
  expect(methods(opened.server)).toEqual([]);
  await page.getByRole("button", { name: "Reopen to answer" }).click();
  await expect.element(finish()).toBeVisible();
  expect(methods(opened.server)).toEqual([WS_METHODS.initiativeRunReopen]);
});

it("can be closed from the board and reopened", async () => {
  await using opened = await openInterview(
    "interview-close",
    { decisions: [decision(FRAMEWORK, [11], ASKED)], pullRequests: [heldPullRequest(11)] },
    "",
  );
  const run = page.getByRole("region", { name: "Autonomous run" });
  await expect.element(run.getByText("Interview ready")).toBeVisible();
  await expect.element(run.getByText("1 decision needs your answer.")).toBeVisible();
  const needsYou = page.getByRole("list", { name: "Needs you" });
  await expect.element(page.getByRole("button", { name: "1 needs you" })).toBeVisible();
  await expect.element(needsYou.getByRole("link", { name: "Open interview" })).toBeVisible();
  await run.getByRole("button", { name: "Interview actions" }).click();
  await page.getByRole("menuitem", { name: "Close without interview" }).click();
  await confirmation().getByRole("button", { name: "Close interview" }).click();
  await expect.element(run.getByText("Interview closed")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "1 needs you" })).not.toBeInTheDocument();
  await expect.element(run.getByRole("link", { name: "View decisions" })).toBeVisible();
  await expect
    .element(run.getByText("1 pull request stays a draft until you finish the interview."))
    .toBeVisible();
  await run.getByRole("button", { name: "Reopen to answer" }).click();
  await expect.element(run.getByText("Interview ready")).toBeVisible();
  // Its rework ended without anything new to decide.
  opened.server.setRun({ state: "rework" });
  await expect.element(run.getByText("Interview ready")).toBeVisible();
  await run.getByRole("link", { name: "Open interview" }).click();
  await expect.element(card(FRAMEWORK)).toBeVisible();
  expect(methods(opened.server)).toEqual([
    WS_METHODS.initiativeRunClose,
    WS_METHODS.initiativeRunReopen,
  ]);
});

it.for([
  { what: "names what is no longer guarded", unreadable: false, text: /: #11\. The decisions/ },
  { what: "says so when it can't tell", unreadable: true, text: /T3 couldn't check/ },
])("before an initiative is deleted, $what", async ({ unreadable, text }) => {
  await using _ = await openInterview(
    `interview-delete-${unreadable}`,
    {
      decisions: [decision(FRAMEWORK, [11])],
      pullRequests: [heldPullRequest(11), heldPullRequest(12, { seenState: "merged" })],
      ...(unreadable ? { readInterview: () => Stream.never } : {}),
    },
    "",
  );
  await page.getByRole("button", { name: "Open chat" }).click();
  await page.getByRole("button", { name: "More actions" }).last().click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect.element(page.getByRole("alertdialog").getByText(text)).toBeVisible();
});

it("works with the keyboard alone, and keeps the focus on the page after finishing", async () => {
  await using opened = await openInterview("interview-keyboard", {
    decisions: [decision("Keyboard question?", [11])],
    pullRequests: [heldPullRequest(11)],
  });
  await expect.element(button("Keyboard question?", "Change")).toBeVisible();
  // One Tab per try, so on a busy machine the usual second is over after a few of them.
  const focus = (name: string) =>
    vi.waitFor(async () => {
      await userEvent.tab();
      expect(document.activeElement?.textContent).toBe(name);
    }, 5_000);
  await focus("Change");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByLabelText("What do you want instead?")).toHaveFocus();
  await userEvent.keyboard("Use Astro");
  await focus("Save answer");
  await userEvent.keyboard("{Enter}");
  await expect.element(card("Keyboard question?").getByText("Saved")).toBeVisible();
  await expect.element(button("Keyboard question?", "Change")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByLabelText("What do you want instead?")).toHaveFocus();
  await focus("Cancel");
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Keyboard question?", "Change")).toHaveFocus();
  await focus("Finish…");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog()).toBeVisible();
  await focus("Finish interview");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("You finished this interview.")).toBeVisible();
  await vi.waitFor(() =>
    expect(document.querySelector("main")!.contains(document.activeElement)).toBe(true),
  );
  expect(methods(opened.server)).toEqual([
    WS_METHODS.initiativeRunAnswer,
    WS_METHODS.initiativeRunFinish,
  ]);
});

it.for([0, 60])("fits a narrow window with %i decisions", async (count) => {
  await using _ = await openInterview(`interview-narrow-${count}`, {
    decisions: Array.from({ length: count }, (_, index) =>
      decision(`Question ${index} ${"unbroken".repeat(12)}`, [11], {
        ...ASKED,
        // Every other one has options, which are as wide.
        ...(index % 2 === 0 ? { options: [judged("unbroken".repeat(12))] } : {}),
      }),
    ),
    pullRequests: count === 0 ? [] : [heldPullRequest(11)],
  });
  await page.viewport(360, 740);
  await expect
    .element(
      page.getByText(count === 0 ? "Nothing needs your answer." : "0 of 60 decisions answered"),
    )
    .toBeInViewport();
  await expect.element(finish()).toBeInViewport();
  if (count === 0) await expect.element(finish()).toBeEnabled();
  expect(page.getByRole("article").elements()).toHaveLength(count);
  const main = document.querySelector("main")!;
  expect(main.scrollWidth).toBeLessThanOrEqual(main.clientWidth);
  // Only the list scrolls, so that the bar with Finish stays at the bottom.
  document.querySelectorAll("article").forEach((article) => article.scrollIntoView());
  await expect.element(finish()).toBeInViewport();
  expect(finish().element().getBoundingClientRect().bottom).toBeGreaterThan(
    window.innerHeight - 40,
  );
  for (const article of page.getByRole("article").elements()) {
    expect(article.scrollWidth).toBeLessThanOrEqual(article.clientWidth);
  }
});

const region = (name: string) => page.getByRole("region", { name });
const WAITING = "Actions awaiting permission";

it("needs no answer for a choice that can be undone, and takes one until Finish", async () => {
  await using opened = await openInterview("interview-optional", {
    decisions: [decision(FRAMEWORK, [], { confidence: "low" }), decision(COLORS, [])],
  });
  const optional = region("Optional decisions");
  await expect.element(optional.getByRole("article").first()).toBeVisible();
  expect(optional.getByRole("article").elements()).toHaveLength(2);
  await expect.element(optional.getByText(/need no answer/)).toBeVisible();
  await expect.element(page.getByText(/^Question \d/)).not.toBeInTheDocument();
  await expect.element(page.getByText("Nothing needs your answer.")).toBeVisible();
  await button(COLORS, "Change").click();
  await page.getByLabelText("What do you want instead?").fill("Green");
  await button(COLORS, "Save answer").click();
  await expect.element(card(COLORS).getByText("Green")).toBeVisible();
  await finish().click();
  await dialog().getByRole("button", { name: "Finish interview" }).click();
  await expect.element(page.getByText("You finished this interview.")).toBeVisible();
  // The one that was skipped isn't called kept.
  await expect.element(card(FRAMEWORK).getByText("You kept this.")).not.toBeInTheDocument();
  expect(opened.server.calls).toMatchObject([
    { method: WS_METHODS.initiativeRunAnswer, input: { decisionId: COLORS, answer: "change" } },
    { method: WS_METHODS.initiativeRunFinish },
  ]);
});

it("says first what can't be undone about a one-way door, and only once", async () => {
  await using _ = await openInterview("interview-consequence", {
    decisions: [
      decision(HOSTING, [], {
        undoable: false,
        reason: "Can't be undone later: The old address is lost.\n\nIt is cheaper.",
      }),
    ],
  });
  await expect.element(card(HOSTING).getByText("The old address is lost.")).toBeVisible();
  const text = card(HOSTING).element().textContent;
  const order = [
    "Can't be undone later",
    "The old address is lost.",
    "The agent chose",
    "It is cheaper.",
  ];
  const places = order.map((entry) => text.indexOf(entry));
  expect(places).toEqual(places.toSorted((left, right) => left - right));
  expect(places).not.toContain(-1);
  expect(text.split("Can't be undone later")).toHaveLength(2);
});

it("lists an action awaiting permission with what is prepared, and allows only the one meant", async () => {
  const install = "Install the skill on this machine";
  const sync = "Sync the skill to the other machines";
  await using opened = await openInterview("interview-permissions", {
    decisions: [
      permission(install, { choice: "./fleet link", reason: "It is outside the worktree." }),
      permission(sync, { choice: "./fleet sync" }),
      decision("Enter the password", [], { kind: "left-for-you", choice: null }),
    ],
  });
  const waiting = region(WAITING);
  await expect.element(waiting.getByText("./fleet link")).toBeVisible();
  await expect.element(waiting.getByText("It is outside the worktree.")).toBeVisible();
  expect(waiting.getByRole("article").elements()).toHaveLength(2);
  expect(region("Left for you").getByRole("article").elements()).toHaveLength(1);
  await expect.element(page.getByText(/^Question \d/)).not.toBeInTheDocument();
  await expect.element(finish()).toBeEnabled();
  await expect.element(page.getByRole("button", { name: /^Allow all/ })).not.toBeInTheDocument();

  await button(install, "Allow").click();
  await expect.element(button(install, "Allow")).toHaveAttribute("aria-pressed", "true");
  await expect.element(button(sync, "Allow")).toHaveAttribute("aria-pressed", "false");
  const sent = { decisionId: install, choice: "./fleet link", version: "1" };
  expect(opened.server.calls).toMatchObject([{ input: { ...sent, answer: "keep" } }]);
  await button(install, "Take back").click();
  await expect.element(button(install, "Allow")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button(install, "Allow")).toHaveFocus();
  expect(opened.server.calls).toMatchObject([{}, { input: { ...sent, answer: null } }]);
});

it("allows a whole group at once, except what changed meanwhile", async () => {
  const [hook, rule, skill, alone] = ["Add the hook", "Edit the rule", "Edit the skill", "Move it"];
  const refused = "The agent changed this decision. Look at it again.";
  const grouped = { header: "Agent setup" };
  await using opened = await openInterview("interview-permission-group", {
    decisions: [
      permission(hook!, grouped),
      permission(alone!),
      permission(rule!, grouped),
      permission(skill!, grouped),
    ],
    reply: (save, index) =>
      index === 1
        ? Effect.suspend(() => {
            opened.server.setDecision(rule!, { choice: "Another patch", version: "2" });
            return refusedInterview("changed", refused);
          })
        : save,
  });
  const group = page.getByRole("group", { name: "Agent setup" });
  await expect.element(group.getByRole("article").first()).toBeVisible();
  expect(group.getByRole("article").elements()).toHaveLength(3);
  await group.getByRole("button", { name: "Allow all 3" }).click();
  await expect.element(button(skill!, "Allow")).toHaveAttribute("aria-pressed", "true");
  await expect.element(button(hook!, "Allow")).toHaveAttribute("aria-pressed", "true");
  await expect.element(card(rule!).getByRole("alert")).toHaveTextContent(refused);
  await expect.element(button(rule!, "Allow")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button(alone!, "Allow")).toHaveAttribute("aria-pressed", "false");
  expect(opened.server.calls).toMatchObject(
    [hook, rule, skill].map((decisionId) => ({
      input: { decisionId, answer: "keep", choice: `A patch for ${decisionId}`, version: "1" },
    })),
  );
  expect(opened.server.calls).toHaveLength(3);
  // The one button that is left says the same.
  await expect.element(group.getByRole("button", { name: /^Allow all/ })).not.toBeInTheDocument();
  await button(hook!, "Take back").click();
  await expect.element(button(hook!, "Allow")).toHaveAttribute("aria-pressed", "false");
  await expect.element(group.getByRole("button", { name: "Allow the other 2" })).toBeVisible();
});

it("asks for a one-way answer when the agents changed an action before its Allow came back", async () => {
  const question = "Sync the skill";
  const release = Deferred.makeUnsafe<void>();
  await using opened = await openInterview("interview-permission-late", {
    decisions: [permission(question)],
    // It was saved, and corrected before this page got the reply.
    reply: () => Effect.as(Deferred.await(release), { answeredAt: "2026-03-17T20:00:00.000Z" }),
  });
  await button(question, "Allow").click();
  await vi.waitFor(() => expect(opened.server.calls).toHaveLength(1));
  opened.server.setDecision(question, {
    kind: "decision",
    header: "",
    awaitsPermission: false,
    undoable: false,
    reason: "Can't be undone later: Others get it.",
    version: "2",
  });
  await expect.element(card(question).getByText("Others get it.")).toBeVisible();
  Deferred.doneUnsafe(release, Effect.void);
  await expect.element(button(question, "Approve")).toBeEnabled();
  await expect.element(button(question, "Approve")).toHaveAttribute("aria-pressed", "false");
  await expect.element(finish()).toBeDisabled();
});

it("finishes with only the one-way answer, and says before which actions stay undone", async () => {
  const actions = ["Edit the rule", "Edit the skill", "Move the notes"];
  await using opened = await openInterview("interview-mixed", {
    decisions: [
      decision(HOSTING, [11], { undoable: false }),
      decision(COLORS, [12]),
      ...actions.map((question) => permission(question)),
    ],
    pullRequests: [heldPullRequest(11), heldPullRequest(12)],
  });
  await expect.element(card(HOSTING).getByText("1/1")).toBeVisible();
  await expect.element(finish()).toBeDisabled();
  await button(HOSTING, "Approve").click();
  await finish().click();
  const undone = dialog().getByRole("group", { name: "Not allowed, so these stay undone:" });
  for (const action of actions) await expect.element(undone.getByText(action)).toBeVisible();
  for (const number of ["#11", "#12"]) {
    await expect.element(dialog().getByRole("link", { name: number })).toBeVisible();
  }
  await expect
    .element(dialog().getByRole("group", { name: /^You allowed/ }))
    .not.toBeInTheDocument();
  await dialog().getByRole("button", { name: "Back to the interview" }).click();
  await button(actions[0]!, "Allow").click();
  await finish().click();
  const allowed = dialog().getByRole("group", { name: /^You allowed these/ });
  await expect.element(allowed.getByText(actions[0]!)).toBeVisible();
  await expect.element(undone.getByText(actions[0]!)).not.toBeInTheDocument();
  await expect.element(undone.getByText(actions[1]!)).toBeVisible();
  await dialog().getByRole("button", { name: "Finish interview" }).click();
  await expect.element(card(actions[0]!).getByText("You allowed this.")).toBeVisible();
  await expect.element(card(actions[1]!).getByText("Not allowed.")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Allow", exact: true }))
    .not.toBeInTheDocument();
  expect(opened.server.calls).toMatchObject([
    { input: { decisionId: HOSTING, answer: "keep" } },
    { input: { decisionId: actions[0], answer: "keep" } },
    { method: WS_METHODS.initiativeRunFinish },
  ]);
});
