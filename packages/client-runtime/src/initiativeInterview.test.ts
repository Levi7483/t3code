import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type InitiativeInterview,
  type InitiativeRunDecision,
  InitiativeRunDecisionId,
  InitiativeRunId,
  type InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { describe, expect, it } from "vite-plus/test";

import {
  attentionOf,
  changeEffect,
  decisionOptions,
  decisionToExplain,
  finishPreview,
  interviewSections,
  interviewStepAfter,
  interviewStepOf,
  interviewSteps,
  nextUnanswered,
  permissionGroups,
  questionPositions,
  pullRequestKey,
  pullRequestStanding,
  withStacked,
} from "./initiativeInterview.ts";
import { questionExplanationDigest } from "./questionExplanation.ts";

const AT = "2026-03-17T19:12:28.000Z";
const key = (number: number) => ({ host: "github.com", repository: "acme/website", number });

const decision = (
  id: string,
  fields: Partial<Omit<InitiativeRunDecision, "pullRequests">> & {
    readonly on?: ReadonlyArray<number>;
  } = {},
): InitiativeRunDecision => {
  const { on = [], ...rest } = fields;
  return {
    id: InitiativeRunDecisionId.make(id),
    round: 1,
    kind: "decision",
    important: true,
    source: "agent",
    threadId: null,
    taskIds: null,
    header: "",
    question: id,
    options: [],
    choice: "A",
    reason: null,
    evidence: null,
    confidence: "high",
    undoable: true,
    answer: null,
    answerText: null,
    answeredAt: null,
    changedTo: null,
    reworkState: null,
    reworkTaskIds: [],
    pullRequests: on.map(key),
    pick: null,
    createdAt: AT,
    updatedAt: AT,
    ...rest,
  };
};

const pullRequest = (
  number: number,
  fields: Partial<InitiativeRunPullRequest> = {},
): InitiativeRunPullRequest => ({
  ...key(number),
  url: `https://github.com/acme/website/pull/${number}`,
  projectId: ProjectId.make("website"),
  taskId: null,
  threadId: null,
  belowNumber: null,
  belowNumbers: fields.belowNumber == null ? [] : [fields.belowNumber],
  mergedIntoNumber: null,
  state: "held",
  headSha: null,
  notDraft: false,
  userReadied: false,
  userMerged: null,
  readyAt: null,
  readyError: null,
  seenState: "open",
  seenDraft: true,
  ...fields,
});

const interview = (
  decisions: ReadonlyArray<InitiativeRunDecision>,
  pullRequests: ReadonlyArray<InitiativeRunPullRequest> = [],
  round = 1,
): InitiativeInterview => ({
  run: {
    id: InitiativeRunId.make("run"),
    initiativeId: ThreadId.make("initiative"),
    goal: "Ship it",
    state: "ended",
    round,
    revision: 1,
    startedAt: AT,
    questionsUntil: null,
    endsAt: null,
    ended: null,
    review: null,
  },
  fingerprint: "1",
  decisions,
  pullRequests,
  approvedTasks: [],
});
/** An action an agent prepared and wasn't allowed to do. */
const permission = (id: string, fields: Parameters<typeof decision>[1] = {}) =>
  decision(id, { kind: "left-for-you", awaitsPermission: true, ...fields });

const ids = (decisions: ReadonlyArray<InitiativeRunDecision>) => decisions.map(({ id }) => id);
const numbers = (prs: ReadonlyArray<InitiativeRunPullRequest>) => prs.map(({ number }) => number);

describe("the order of an interview", () => {
  it("starts with what is hardest to undo and least certain", () => {
    const ready = { reworkState: "ready" } as const;
    const { needed, optional } = interviewSections(
      interview([
        decision("sure", ready),
        decision("second", {
          ...ready,
          confidence: "medium",
          createdAt: "2026-03-17T20:00:00.000Z",
        }),
        decision("first", { ...ready, confidence: "medium" }),
        decision("unsure", { ...ready, confidence: "low" }),
        decision("hard", { undoable: false }),
        decision("unknown", { undoable: null, confidence: null }),
        decision("small and sure", { important: false }),
        decision("small and less sure", { important: false, confidence: "medium" }),
        decision("important", {}),
        decision("important and unsure", { confidence: "low" }),
      ]),
    );
    expect(ids(needed)).toEqual(["unknown", "hard", "unsure", "first", "second", "sure"]);
    expect(ids(optional)).toEqual([
      "important and unsure",
      "important",
      "small and less sure",
      "small and sure",
    ]);
  });

  it("numbers only what needs an answer, and an answer moves no number", () => {
    const asked = [
      decision("easy"),
      decision("small and hard", { important: false, undoable: false }),
      decision("small", { important: false }),
      decision("small and unknown", { important: false, undoable: null }),
      decision("hard", { undoable: false }),
      decision("open question", { kind: "fundamental", undoable: null }),
      decision("yours", { kind: "left-for-you" }),
    ];
    const places = questionPositions(interview(asked), false);
    // A small choice is the user's as well when it is hard to undo.
    const order = ["open question", "small and hard", "small and unknown", "hard"];
    expect([...places]).toEqual(
      order.map((id, index) => [id, { position: index + 1, total: 4, isAbout: false }]),
    );
    expect(ids(finishPreview(interview(asked)).unanswered)).toEqual(order);
    const answered = asked.map((entry) => ({ ...entry, answer: "keep" as const }));
    expect(questionPositions(interview(answered), false)).toEqual(places);
    expect(ids(interviewSections(interview(asked)).optional)).toEqual(["easy", "small"]);
  });

  it("puts each item in one place", () => {
    const shown = interviewSections(
      interview(
        [
          decision("important", { round: 2 }),
          decision("small", { round: 2, important: false }),
          decision("small, reworked", { round: 2, important: false, reworkState: "ready" }),
          decision("open question", { round: 2, kind: "fundamental" }),
          decision("problem", { round: 2, kind: "problem" }),
          decision("seen problem", { kind: "problem" }),
          decision("changed", { answer: "change", reworkState: "waiting" }),
          decision("kept", { answer: "keep" }),
          decision("yours", { kind: "left-for-you", important: false }),
          permission("prepared", { round: 2 }),
          permission("allowed", { round: 2, answer: "keep" }),
          permission("prepared earlier"),
          permission("allowed earlier", { answer: "keep" }),
        ],
        [],
        2,
      ),
    );
    expect(Object.fromEntries(Object.entries(shown).map(([name, of]) => [name, ids(of)]))).toEqual({
      problems: ["problem"],
      fundamental: ["open question"],
      needed: ["small, reworked"],
      optional: ["important", "small"],
      waiting: ["changed"],
      settled: ["seen problem", "kept", "allowed earlier"],
      permissions: ["prepared", "allowed", "prepared earlier"],
      leftForYou: ["yours"],
    });
  });
});

describe("changing a decision", () => {
  const prs = [
    pullRequest(1),
    pullRequest(2, { belowNumber: 1 }),
    pullRequest(3, { seenState: "merged", mergedIntoNumber: 1 }),
    pullRequest(4, { state: "released" }),
    pullRequest(5, { state: "before" }),
    pullRequest(6, { seenState: "closed" }),
    pullRequest(7, { seenState: "merged", mergedIntoNumber: 3 }),
    pullRequest(8, { seenState: "merged", mergedIntoNumber: 4 }),
  ];
  it.each([
    ["one pull request", [1], [1], [], false],
    ["one with another on top", [1, 2], [1, 2], [], true],
    ["one that was merged into another", [1, 3], [1, 3], [], true],
    ["one that got there over a third", [7], [7], [], false],
    ["one that was merged into one that is out", [8], [], [8], false],
    ["one that is already out", [4], [], [4], false],
    ["none", [], [], [], false],
    ["only one from before the run", [5], [], [], false],
    ["only a closed one", [6], [], [], false],
  ])("that rests in %s", (_, on, reworked, out, needsConfirmation) => {
    const effect = changeEffect(decision("a", { on }), prs);
    expect(numbers(effect.reworked)).toEqual(reworked);
    expect(numbers(effect.out)).toEqual(out);
    expect(effect.needsConfirmation).toBe(needsConfirmation);
  });

  it.each([false, null])("asks first when undoable is %s", (undoable) => {
    expect(changeEffect(decision("a", { undoable, on: [1] }), prs).needsConfirmation).toBe(true);
  });
});

it("previews what finishing releases", () => {
  const preview = finishPreview(
    interview(
      [
        decision("kept", { round: 2, answer: "keep", on: [1] }),
        decision("changed", { round: 2, answer: "change", on: [2] }),
        decision("small", { round: 2, important: false, on: [1] }),
        decision("open", { round: 2, undoable: false, on: [1] }),
        permission("allowed", { round: 2, answer: "keep", on: [1] }),
        permission("not allowed", { round: 2, on: [1] }),
        decision("waiting", { answer: "change", reworkState: "waiting", on: [3] }),
      ],
      [1, 2, 3].map((number) => pullRequest(number)).concat(pullRequest(4, { state: "released" })),
      2,
    ),
  );
  expect(preview).toMatchObject({ required: 1, canAnswer: true });
  expect(ids(preview.allowed)).toEqual(["allowed"]);
  expect(ids(preview.notAllowed)).toEqual(["not allowed"]);
  expect(ids(preview.unanswered)).toEqual(["open"]);
  expect(ids(preview.changed)).toEqual(["changed"]);
  expect(numbers(preview.released)).toEqual([1]);
  expect(numbers(preview.kept)).toEqual([2, 3]);
});

it("counts what a change without a pick holds, and leads to it", () => {
  const pick = { hold: [key(1)], letGo: [], undecided: [key(3)] };
  const unpicked = decision("unpicked", { answer: "change", on: [1], pick });
  const prs = [1, 2, 3].map((number) => pullRequest(number));
  const page = interview([decision("kept", { answer: "keep" }), unpicked], prs, 1);
  expect(changeEffect(unpicked, prs)).toMatchObject({ needsPick: true, pickedNone: false });
  const preview = finishPreview(page);
  expect(ids(preview.unanswered)).toEqual([]);
  expect(ids(preview.unpicked)).toEqual(["unpicked"]);
  expect(numbers(preview.kept)).toEqual([1, 3]);
  expect(nextUnanswered(page, null)?.id).toBe("unpicked");
  const none = decision("none", {
    answer: "change",
    pick: { hold: [], letGo: [key(1)], undecided: [] },
  });
  expect(changeEffect(none, prs)).toMatchObject({ needsPick: false, pickedNone: true });
  // Changing it once more asks again.
  expect(changeEffect({ ...none, answer: null }, prs)).toMatchObject({
    needsPick: true,
    pickedNone: false,
  });
});

it("holds what is stacked on a picked pull request", () => {
  const prs = [pullRequest(3, { belowNumber: 2 }), pullRequest(2, { belowNumber: 1 })].concat(
    pullRequest(1),
    pullRequest(4),
    pullRequest(5, { seenState: "merged", mergedIntoNumber: 1 }),
    // Moved to another base since, so that only its history says so.
    pullRequest(6, { belowNumber: 4, belowNumbers: [1, 4] }),
  );
  const held = withStacked(new Set([pullRequestKey(key(1))]), prs);
  expect(numbers(prs.filter((pr) => held.has(pullRequestKey(pr))))).toEqual([3, 2, 1, 6]);
  const merged = withStacked(new Set([pullRequestKey(key(5))]), prs);
  expect(merged.size).toBe(5);
});

it("goes from one missing answer to the next, and back to the first", () => {
  const page = interview(
    [
      decision("first", { undoable: false }),
      decision("second", { undoable: false, answer: "keep" }),
      decision("third", { undoable: false }),
      decision("small", { important: false }),
    ],
    [],
    1,
  );
  const after = (id: string | null) =>
    nextUnanswered(page, id === null ? null : InitiativeRunDecisionId.make(id))?.id;
  expect([null, "first", "second", "third", "small", "gone"].map(after)).toEqual([
    "first",
    "third",
    "third",
    "first",
    "first",
    "first",
  ]);
});

it("goes through the questions one at a time, and from an answer to the next open one", () => {
  const page = interview(
    [
      decision("skipped", { undoable: false }),
      decision("answered", { undoable: false, answer: "keep" }),
      decision("open", { undoable: false }),
      decision("last", { undoable: false, answer: "keep" }),
      decision("small", { important: false }),
      decision("failed", { kind: "problem" }),
    ],
    [],
    1,
  );
  const id = (name: string) => InitiativeRunDecisionId.make(name);
  const questions = ["skipped", "answered", "open", "last"];
  expect(interviewSteps(page)).toEqual(["overview", ...questions, "summary"]);
  expect(questions.map((name) => interviewStepAfter(page, id(name)))).toEqual([
    "skipped",
    "open",
    "open",
    "summary",
  ]);
  expect(["open", "small", "failed"].map((name) => interviewStepOf(page, id(name)))).toEqual([
    "open",
    "summary",
    "overview",
  ]);
  const { run, ...rest } = page;
  expect(interviewSteps({ ...rest, run: { ...run, state: "finished" } })).toEqual([]);
});

it("can be finished once nothing waits for rework any more", () => {
  const closed = [pullRequest(1, { seenState: "closed" })];
  const onlyWaits = (reworkState: "waiting" | "kept") => {
    const { run, ...rest } = interview([decision("a", { reworkState, on: [1] })], closed, 2);
    return finishPreview({ run: { ...run, state: "rework" }, ...rest }).onlyWaits;
  };
  expect(onlyWaits("waiting")).toBe(true);
  expect(onlyWaits("kept")).toBe(false);
});

it("can be finished during rework to send an action the user allowed", () => {
  const onlyWaits = (fields: Parameters<typeof permission>[1]) => {
    const rework = decision("a", { reworkState: "waiting", on: [1] });
    const { run, ...rest } = interview([rework, permission("b", fields)], [pullRequest(1)], 2);
    return finishPreview({ run: { ...run, state: "rework" }, ...rest }).onlyWaits;
  };
  expect(onlyWaits({})).toBe(true);
  // An earlier Finish sent it.
  expect(onlyWaits({ answer: "keep" })).toBe(true);
  expect(onlyWaits({ round: 2, answer: "keep" })).toBe(false);
});

it("leaves choices that can be undone to the user, and never counts an action", () => {
  const unsure = decision("unsure", { confidence: "low" });
  const page = interview([unsure, permission("prepared")]);
  const preview = finishPreview(page);
  expect(preview).toMatchObject({ required: 0, unanswered: [], changed: [] });
  // It can still be kept or changed, which an action can't.
  expect(ids(preview.toAnswer)).toEqual(["unsure"]);
  expect(questionPositions(page, false).size).toBe(0);
  expect(interviewSteps(page)).toEqual([]);
});

it("groups actions by name in the order of the first, and leaves the others alone", () => {
  const groups = permissionGroups([
    permission("link", { header: "Skills" }),
    permission("alone"),
    permission("hook", { header: "Git hooks" }),
    permission("edit", { header: "Skills" }),
    permission("also alone"),
  ]);
  expect(groups.map(({ name, permissions }) => [name, ids(permissions)])).toEqual([
    ["Skills", ["link", "edit"]],
    [null, ["alone"]],
    ["Git hooks", ["hook"]],
    [null, ["also alone"]],
  ]);
});

describe("the options of a decision", () => {
  const option = (label: string, more: object = {}) => ({ label, description: "", ...more });
  const sized = [
    option("Server", { change: "none" }),
    option("Browser", { change: "small", recommended: true }),
    option("Nowhere", { change: "large" }),
  ];
  const older = [option("Server (Recommended)"), option("Browser")];
  /** Each as its name, then c for current, r for recommended, and its change size. */
  const shown = (fields: Parameters<typeof decision>[1]) =>
    decisionOptions(decision("Where?", fields)).map(
      ({ name, isCurrent, isRecommended, change }) =>
        `${name} ${isCurrent ? "c" : ""}${isRecommended ? "r" : ""} ${change ?? "-"}`,
    );

  it.each<readonly [string, Parameters<typeof decision>[1], ReadonlyArray<string>]>([
    [
      "tells what is built from what is advised",
      { options: sized, choice: "Server" },
      ["Server c none", "Browser r small", "Nowhere  large"],
    ],
    [
      "knows an older one by its label",
      { options: older, choice: "Server" },
      ["Server cr none", "Browser  -"],
    ],
    [
      "puts a choice that is none of them first",
      { options: sized, choice: "Server, for now" },
      ["Server, for now c none", "Server  none", "Browser r small", "Nowhere  large"],
    ],
    [
      "has no current one while nothing is chosen",
      { options: sized, choice: null, kind: "fundamental" },
      ["Server  none", "Browser r small", "Nowhere  large"],
    ],
    // What an answer changed is only built once its rework is.
    [
      "keeps the choice while the rework waits",
      { options: sized, choice: "Server", changedTo: "Nowhere", reworkState: "waiting" },
      ["Server c none", "Browser r small", "Nowhere  large"],
    ],
    ...(["ready", "done"] as const).map(
      (reworkState) =>
        [
          `goes by the rework once it is ${reworkState}`,
          { options: sized, choice: "Server", changedTo: "Nowhere", reworkState },
          ["Server  -", "Browser r -", "Nowhere c none"],
        ] as const,
    ),
    [
      "puts a rework in the user's own words first",
      { options: sized, choice: "Server", changedTo: "Both", reworkState: "ready" },
      ["Both c none", "Server  -", "Browser r -", "Nowhere  -"],
    ],
    [
      "goes by the choice after the user kept it after all",
      { options: sized, choice: "Server", changedTo: "Nowhere", reworkState: "kept" },
      ["Server c none", "Browser r small", "Nowhere  large"],
    ],
    // The agent chose another one and left the options as they were.
    [
      "drops sizes that were said of another choice",
      { options: sized, choice: "Browser" },
      ["Server  -", "Browser cr none", "Nowhere  -"],
    ],
    // Marking one that only looks alike would have the user approve something else.
    [
      "tells options apart that differ in case",
      { options: [option("git branch -d"), option("git branch -D")], choice: "git branch -D" },
      ["git branch -d  -", "git branch -D c none"],
    ],
    [
      "never takes another case for the choice",
      { options: [option("git branch -d"), option("Keep it")], choice: "git branch -D" },
      ["git branch -D c none", "git branch -d  -", "Keep it  -"],
    ],
    [
      "goes by the whole label before it leaves out a mark",
      { options: [option("Rented (Recommended)"), option("Rented")], choice: "Rented" },
      ["Rented r -", "Rented c none"],
    ],
    [
      "marks none of two that could both be the choice",
      { options: [option("Cache"), option("Cache")], choice: "Cache" },
      ["Cache c none", "Cache  -", "Cache  -"],
    ],
    ["leaves out what isn't there", { options: [], choice: "Server" }, []],
  ])("%s", (_, fields, expected) => {
    expect(shown(fields)).toEqual(expected);
  });

  it("gives each option an answer of its own", () => {
    const options = [
      { label: "Cache", description: "In memory" },
      { label: "Cache", description: "Shared" },
      { label: " ", description: "" },
      { label: "None ", description: "" },
    ];
    expect(
      decisionOptions(decision("Where?", { options, choice: "Cache" })).map(({ answer }) => answer),
    ).toEqual([
      "Cache",
      "Option 1: Cache. In memory",
      "Option 2: Cache. Shared",
      "Option 3",
      "Option 4: None",
    ]);
  });

  it("never gives an option the label of another as its answer", () => {
    const shared = "Option 2: Cache. Shared";
    const options = [
      option("Cache", { description: "Local" }),
      option("Cache", { description: "Shared" }),
      option(shared),
    ];
    const currentOf = (fields: Parameters<typeof decision>[1]) => {
      const all = decisionOptions(decision("Where?", { options, ...fields }));
      expect(new Set(all.map(({ answer }) => answer)).size).toBe(all.length);
      return all.findIndex(({ isCurrent }) => isCurrent);
    };
    // An agent names a label, and the user's answer names the option they picked.
    expect(currentOf({ choice: shared })).toBe(2);
    expect(currentOf({ choice: ` ${shared} ` })).toBe(2);
    expect(currentOf({ choice: shared, changedTo: shared, reworkState: "ready" })).toBe(1);
    expect(currentOf({ choice: " Option 1: Cache. Local " })).toBe(0);
  });

  it("knows which of two with the same label a rework built", () => {
    const options = [option("Cache"), option("Cache", { description: "Shared" })];
    const changedTo = "Option 2: Cache. Shared";
    const fields = { options, choice: "Cache", changedTo, reworkState: "ready" } as const;
    expect(
      decisionOptions(decision("Where?", fields)).map(({ answer, isCurrent }) => [
        answer,
        isCurrent,
      ]),
    ).toEqual([
      ["Option 1: Cache", false],
      [changedTo, true],
    ]);
  });

  it("gives an explanation all that the card says", () => {
    const judged = option("Browser", {
      change: "small",
      verdict: "maybe",
      rationale: "It is quick.",
      pros: "Works offline",
      cons: "One device",
      risks: "Cleared by the user",
      assumptions: "Few drafts",
      recommended: true,
    });
    const asked = decision("Where?", {
      choice: "Server",
      reason: "Synced",
      evidence: "What this is about: Drafts get lost.\n\nNot known or not checked: Size\n\nRan it",
      confidence: "low",
      undoable: false,
      changedTo: "Both",
      reworkState: "ready",
      options: [option("Server"), judged],
    });
    const explained = decisionToExplain(asked)!;
    for (const part of [
      "Drafts get lost.",
      "Not known or not checked: Size",
      "Ran it",
      "The agent chose: Server",
      "Built now instead, because the user asked for it: Both",
      "How sure the agent was: low",
      "Can it be undone later: no",
      'Option "Both":\n- This is what is built now.',
      'Option "Browser":\n- The agent recommends it.\n- Verdict: maybe\n- Why: It is quick.\n- Pros: Works offline\n- Cons: One device\n- Risks: Cleared by the user\n- Assumptions: Few drafts',
    ]) {
      expect(explained.context).toContain(part);
    }
    const asBuilt = decisionToExplain({ ...asked, changedTo: null, reworkState: null })!;
    expect(asBuilt.context).toContain("- The agent recommends it.\n- Change size: small\n");
    expect(asBuilt.context).not.toContain("Built now instead");
  });

  it("finds the explanation that an older decision already has", () => {
    const before = decision("Where?", {
      choice: "Server",
      reason: "Synced",
      evidence: "Ran it",
      options: [option("Server (Recommended)"), option("Browser")],
    });
    expect(questionExplanationDigest(decisionToExplain(before)!)).toBe("40d6ce5a7a4ccd43");
  });
});

it.each<readonly [Parameters<typeof decision>[1], ReturnType<typeof attentionOf>]>([
  [{ undoable: false }, "irreversible"],
  [{ undoable: false, reworkState: "ready" }, "irreversible"],
  [{ undoable: null }, "unknown"],
  [{ undoable: true }, "optional"],
  [{ undoable: true, confidence: "low" }, "unsure"],
  [{ undoable: true, confidence: "low", reworkState: "ready" }, "rework"],
  [{ kind: "fundamental", undoable: null, choice: null }, "question"],
  [{ kind: "left-for-you", awaitsPermission: true }, "permission"],
  [{ kind: "left-for-you" }, null],
  [{ kind: "problem", undoable: null }, null],
])("says of %j why it needs the user", (fields, attention) => {
  expect(attentionOf(decision("Where?", fields))).toBe(attention);
});

it.each([
  [{}, "held"],
  [{ userReadied: true }, "held-ready"],
  [{ notDraft: true }, "held-ready"],
  [{ seenDraft: false }, "held-ready"],
  [{ userReadied: true, userMerged: "auto-merge" as const }, "merging"],
  [{ state: "released" as const }, "readying"],
  [{ state: "released" as const, readyAt: AT }, "ready"],
  [{ state: "released" as const, readyError: "HTTP 504" }, "not-readied"],
  [{ state: "released" as const, readyAt: AT, seenState: "merged" as const }, "merged"],
  [{ seenState: "merged" as const, mergedIntoNumber: 1 }, "merged-into"],
  [{ seenState: "closed" as const }, "closed"],
])("says where a pull request with %j stands", (fields, standing) => {
  expect(pullRequestStanding(pullRequest(1, fields))).toBe(standing);
});
