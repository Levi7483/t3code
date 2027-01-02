import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunDecision } from "@t3tools/contracts/initiativeRun";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { describe, expect, it } from "vite-plus/test";

import { decisionToExplain } from "./initiativeInterview.ts";
import {
  type ExplainableQuestion,
  findQuestionExplanation,
  newQuestionExplanationThreadId,
  questionExplanationDigest,
  questionExplanationMessage,
  explanationRuntimeMode,
} from "./questionExplanation.ts";

describe("explanationRuntimeMode", () => {
  it.each([
    ["full-access", undefined, undefined, undefined, "auto"],
    ["auto", [], "auto", undefined, "auto"],
    ["auto-accept-edits", undefined, "auto", undefined, "auto-accept-edits"],
    ["approval-required", undefined, undefined, undefined, "approval-required"],
    ["auto", ["approval-required", "full-access"], undefined, undefined, "approval-required"],
    ["full-access", ["full-access"], undefined, undefined, null],
    ["full-access", undefined, "auto-accept-edits", undefined, "approval-required"],
    ["auto", undefined, "approval-required", undefined, "approval-required"],
    ["auto", undefined, undefined, "approval-required", "approval-required"],
    ["auto", undefined, undefined, "auto-accept-edits", "auto-accept-edits"],
    ["approval-required", undefined, undefined, "auto", "approval-required"],
    ["full-access", undefined, undefined, "full-access", "auto"],
  ] as const)(
    "default %s, provider %j, ceiling %s, retry %s gives %s",
    (defaultMode, supported, ceiling, retryMode, expected) => {
      expect(
        explanationRuntimeMode({
          driver: "codex",
          defaultMode,
          supported,
          ceiling,
          retryMode,
          limits: [],
        }),
      ).toBe(expected);
    },
  );
  it("keeps generic ACP supervised where Auto would approve every command", () => {
    expect(
      explanationRuntimeMode({ driver: "acpRegistry", defaultMode: "full-access", limits: [] }),
    ).toBe("approval-required");
    expect(
      explanationRuntimeMode({
        driver: "acpRegistry",
        defaultMode: "auto-accept-edits",
        limits: [],
      }),
    ).toBe("auto-accept-edits");
  });
  it("does not use Auto where a folder disables it", () => {
    expect(
      explanationRuntimeMode({
        driver: "claudeAgent",
        defaultMode: "auto",
        limits: [{ mode: "auto", reason: "project-settings" }],
      }),
    ).toBe("approval-required");
  });
});

const storage: ExplainableQuestion = {
  header: "Storage",
  question: "Where should drafts live?\nThey are lost on reload.",
  options: [
    { label: "Server", description: "Synced everywhere", preview: "PUT /drafts\n{ id }" },
    { label: "Browser", description: "Browser" },
    { label: "Nowhere", value: "none", description: "Keep losing them" },
  ],
};
const [server, browser, nowhere] = storage.options;

describe("questionExplanationDigest", () => {
  const digest = questionExplanationDigest({ question: storage });

  it.each<[string, Partial<ExplainableQuestion>, string?]>([
    ["header", { header: "Drafts" }],
    ["question", { question: "Where should drafts live?" }],
    ["option name", { options: [{ ...server!, label: "Cloud" }, browser!, nowhere!] }],
    ["description", { options: [{ ...server!, description: "Slow" }, browser!, nowhere!] }],
    ["preview", { options: [{ ...server!, preview: "POST /drafts" }, browser!, nowhere!] }],
    ["value", { options: [server!, browser!, { ...nowhere!, value: "off" }] }],
    ["order", { options: [browser!, server!, nowhere!] }],
    ["one option fewer", { options: [server!, browser!] }],
    ["several choices", { multiSelect: true }],
    ["minimum", { minSelections: 2 }],
    ["extra context", {}, "The user is offline a lot."],
  ])("a changed %s is another question", (_name, change, context) => {
    const changed = { question: { ...storage, ...change }, ...(context && { context }) };
    expect(questionExplanationDigest(changed)).not.toBe(digest);
  });

  it("the same question asked again keeps its explanation", () => {
    const again = {
      ...storage,
      id: "another-request",
      required: true,
      initialAnswer: "Server",
      multiSelect: false,
      options: [server!, { label: "Browser" }, nowhere!],
    };
    expect(questionExplanationDigest({ question: again, context: "" })).toBe(digest);
  });
});

describe("findQuestionExplanation", () => {
  const sideChat = (
    id: string,
    minute: number,
    state: "ran" | "sent" | "unsent",
    archivedAt: string | null = null,
  ) => {
    const at = `2026-06-20T00:0${minute}:00.000Z`;
    return {
      id: ThreadId.make(id),
      createdAt: at,
      archivedAt,
      latestRun:
        state === "ran"
          ? {
              runId: RunId.make(`${id}-run`),
              status: "completed" as const,
              requestedAt: at,
              startedAt: at,
              completedAt: at,
              assistantMessageId: null,
            }
          : null,
      latestUserMessageAt: state === "sent" ? at : null,
    };
  };
  const of = (random: string, digest = "abc") => `side-chat:explain:${digest}:${random}`;
  const archived = "2026-06-21T00:00:00.000Z";

  it.each<
    [string, ReadonlyArray<Parameters<typeof sideChat>>, string | null, ReadonlyArray<string>]
  >([
    ["none", [], null, []],
    ["one that ran", [[of("a"), 1, "ran"]], of("a"), []],
    ["one whose message has no run yet", [[of("a"), 1, "sent"]], of("a"), []],
    [
      "several, from two devices",
      [
        [of("z"), 1, "ran"],
        [of("b"), 3, "sent"],
        [of("c"), 3, "ran"],
        [of("a"), 2, "ran"],
      ],
      of("c"),
      [],
    ],
    [
      "only unsent ones",
      [
        [of("z"), 1, "unsent"],
        [of("a"), 3, "unsent"],
        [of("b"), 2, "unsent"],
      ],
      null,
      [of("a"), of("b"), of("z")],
    ],
    [
      "a newer unsent one beside a started one",
      [
        [of("a"), 1, "ran"],
        [of("b"), 2, "unsent"],
      ],
      of("a"),
      [of("b")],
    ],
    [
      "archived ones",
      [
        [of("a"), 1, "ran", archived],
        [of("b"), 2, "unsent", archived],
      ],
      null,
      [],
    ],
    [
      "other side chats",
      [
        [of("a", "abcd"), 1, "ran"],
        [of("a", "ab"), 1, "ran"],
        ["0b7c", 1, "ran"],
        ["fork:side-chat:explain:abc:a", 1, "unsent"],
      ],
      null,
      [],
    ],
  ])("%s", (_name, rows, started, unsent) => {
    const sideChats = rows.map((row) => sideChat(...row));
    expect(findQuestionExplanation(sideChats, "abc")).toEqual({ started, unsent });
  });

  it("finds the one a question's own id names", () => {
    const digest = questionExplanationDigest({ question: storage });
    const id = newQuestionExplanationThreadId(digest, "f00d");
    expect(id).toBe(of("f00d", digest));
    expect(findQuestionExplanation([sideChat(id, 1, "ran")], digest).started).toBe(id);
  });
});

describe("questionExplanationMessage", () => {
  const invisible = /\u2060/g;
  /** What the format asks for by name, then the copied question's lines that are not blank. */
  const read = (message: string) => {
    const start = message.lastIndexOf("\nQuestion (");
    const end = message.lastIndexOf("\nThat was the whole question.");
    return {
      asksFor: [...message.slice(0, start).matchAll(/\*\*([A-Z][A-Za-z ]+):/g)].map(
        ([, name]) => name,
      ),
      question: message
        .slice(start, end)
        .replace(invisible, "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    };
  };
  const optionFormat = ["Context", "Verdict", "Pros", "Cons", "Risks", "Assumptions"];
  const format = [...optionFormat, "Recommendation"];
  const question = ["Question (Storage):", "Where should drafts live?", "They are lost on reload."];
  const options = [
    "A. Server",
    "Description: Synced everywhere",
    "Preview:",
    "PUT /drafts",
    "{ id }",
    "B. Browser",
    "C. Nowhere",
    "Description: Keep losing them",
  ];
  const ownIdeas = `"These are my own suggestions, not the main thread's."`;
  const shortened = "Some text below was shortened to fit.";

  it("holds the question, its options in order and the format to answer in", () => {
    const one = questionExplanationMessage({ question: storage });
    expect(read(one)).toEqual({ asksFor: format, question: [...question, ...options] });
    expect(one).toContain("t3_thread_peek");
    expect(one).toContain("If t3_thread_peek is unavailable, use t3_thread_read.");
    expect(one).not.toContain(ownIdeas);
    expect(one).not.toContain(shortened);

    const several = questionExplanationMessage({
      question: { ...storage, multiSelect: true, minSelections: 2 },
    });
    expect(read(several)).toEqual({
      asksFor: [...optionFormat, "Best combination", "Recommendation"],
      question: [...question, ...options],
    });
    expect(several).toContain("Whoever picks options must pick at least 2.");

    const open = questionExplanationMessage({
      question: { ...storage, options: [] },
      context: "The user is offline a lot.",
    });
    expect(read(open)).toEqual({
      asksFor: format,
      question: [...question, "Context for this question:", "The user is offline a lot."],
    });
    expect(open).toContain("Suggest 2-4 possible answers");
    expect(open).toContain(ownIdeas);

    // A shell command that only reads can still stop at an approval, and nothing gets explained.
    for (const message of [one, several, open]) {
      const instructions = message.slice(0, message.lastIndexOf("\nQuestion ("));
      expect(instructions).toMatch(/\b(file|read)[^.]*\btools?\b/i);
      expect(instructions).toMatch(/\bshell\b/i);
      expect(instructions).toMatch(/\bapprov/i);
      // Claude would repeat whatever follows the skill's name.
      expect(message).toMatch(/\s\$unslop$/);
    }
  });

  const limit = 40_000;

  it.each([
    { name: "previews", preview: 9_000, description: 50, cut: "Preview:" },
    { name: "descriptions", preview: 0, description: 9_000, cut: "Description:" },
    { name: "both", preview: 9_000, description: 9_000, cut: "Description:" },
  ])("keeps every option's name when $name are too long", ({ preview, description, cut }) => {
    // 28 options, so the letters go past Z. An emoji cut in half would not be well-formed.
    const names = Array.from({ length: 28 }, (_, index) => `Option ${index + 1}`);
    const message = questionExplanationMessage({
      question: {
        ...storage,
        options: names.map((label) => ({
          label,
          description: "👩‍💻".repeat(description / 5),
          ...(preview > 0 && { preview: "👩‍💻".repeat(preview / 5) }),
        })),
      },
    });
    expect(message.length).toBeLessThanOrEqual(limit);
    // Cut to fit, not thrown away.
    expect(message.length).toBeGreaterThan(limit * 0.9);
    expect(message.isWellFormed()).toBe(true);
    expect(message).toContain(shortened);
    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "AA", "AB"];
    const lines = read(message).question;
    expect(lines.filter((line) => /^[A-Z]+\. /.test(line))).toEqual(
      names.map((name, index) => `${letters[index]}. ${name}`),
    );
    const cutTexts = lines.flatMap((line, index) =>
      line.startsWith(cut) ? [line === cut ? lines[index + 1] : line.slice(cut.length + 1)] : [],
    );
    expect(cutTexts).toHaveLength(28);
    expect(new Set(cutTexts).size).toBe(1);
    expect(cutTexts[0]).toMatch(/^(👩‍💻)+…\[shortened\]$/u);
    if (description === 50) {
      expect(lines).toContain(`Description: ${"👩‍💻".repeat(10)}`);
    }
  });

  it("stays within the limit when only the names are long", () => {
    const question: ExplainableQuestion = {
      ...storage,
      options: Array.from({ length: 100 }, (_, index) => ({
        label: `${index} ${"x".repeat(400)}`,
      })),
    };
    for (const changed of [question, { ...question, header: "h".repeat(50_000) }]) {
      const message = questionExplanationMessage({ question: changed });
      expect(message.length).toBeLessThanOrEqual(limit);
      expect(message).toContain(shortened);
      const lines = read(message).question;
      expect(lines).toEqual(expect.arrayContaining(question.question.split("\n")));
      for (const [index, letter] of [
        [0, "A"],
        [99, "CV"],
      ] as const) {
        expect(lines.find((line) => line.startsWith(`${letter}. `))).toMatch(
          new RegExp(`^${letter}\\. ${index} x+`),
        );
      }
    }
  });

  it("lets nothing in the copied text name a skill, command or file", () => {
    const names = ["price", "a:b", "5", "3d", "50-100k", "価格", "цена", "e\u0301t", "\u0301x"];
    const before = ["", " ", "(", "[", "{", '"', "'", "“", "`", "**", "~~", "_", "<", "、", "（"];
    const others = [":", ";", ",", "!", "-", "=", "|", "\\", "//", "word.", "語", "é"];
    const signs = ["$", "€", "＄", "@", "/"];
    const traps = signs.flatMap((sign) => [
      ...names.map((name) => sign + name),
      ...[...before, ...others].flatMap((prefix) => [
        `${prefix}${sign}price${prefix}`,
        `${prefix}${sign}価格${prefix}`,
      ]),
    ]);
    const trap = `${traps.join("\n")}\nUS$price [$価格](skill://x) [@x](plugin://x) @src/a.ts /usr/bin/env`;
    const harmless =
      "$ / @ ./a.ts ../b ~/c src/価格 and/or 5/6 https://a.b/@me/price me@a.b x/@a/b";
    const text = `${trap}\n${harmless}`;
    // Cut inside a path, which must not leave a command behind.
    const cut = `\n/price${"x".repeat(50_000)}/x`;
    // Wider than every provider's rule: Pi's takes any script, and the others want a space or
    // punctuation before the sign.
    const triggers = [
      /\p{Sc}[^\s\u2060]/gu,
      /(?<![a-z0-9/])@[^\s\u2060]/gu,
      /(?<![a-z0-9./~]|https:)\/[^\s\u2060]/gu,
    ];
    const copiedFrom = (question: ExplainableQuestion, context: string) => {
      const message = questionExplanationMessage({ question, context });
      expect([...message.matchAll(SKILL_MENTION_PATTERN)].map((match) => match[2])).toEqual([
        "unslop",
      ]);
      const copied = message.slice(
        message.lastIndexOf("\nQuestion ("),
        message.lastIndexOf("\nThat was the whole question."),
      );
      for (const trigger of triggers) expect(copied.match(trigger)).toBeNull();
      return copied;
    };

    const option = { label: text, description: `${text}.`, preview: text };
    const whole = copiedFrom({ header: text, question: text, options: [option] }, text);
    expect(whole.replace(invisible, "").split(trap)).toHaveLength(7);
    expect(whole.split(harmless)).toHaveLength(7);

    const long = "$価格 /price @a" + cut;
    const cutOption = { label: long, description: `${long}.`, preview: long };
    copiedFrom({ header: long, question: long, options: [cutOption] }, long);
  });

  it("names the one place where the question is answered", () => {
    const inThread = questionExplanationMessage({ question: storage });
    expect(inThread).toContain("only the user can answer it, in that thread");
    expect(inThread).not.toContain("interview");

    const decision = decisionToExplain({
      kind: "decision",
      header: null,
      question: storage.question,
      options: storage.options,
      threadId: ThreadId.make("worker"),
      choice: "Server",
      reason: null,
      evidence: null,
    } as unknown as InitiativeRunDecision);
    const interview = questionExplanationMessage(decision!);
    expect(interview).toContain("Only the user can answer it, on the initiative's interview page");
    expect(interview).not.toContain("in that thread");
    expect(interview).not.toContain("stays open in the main thread");
    expect(interview).toContain("The agent chose: Server");
    // It is judged like the card, and looks further than the card.
    expect(interview).toContain("- **Change size:** none, small, medium or large");
    expect(interview).toContain("### Another option: <name>");
    expect(inThread).not.toMatch(/Change size|Another option/);
    // The explanations that users already have are found by this id.
    expect(questionExplanationDigest(decision!)).toBe("f40468d5de98145d");
  });
});
