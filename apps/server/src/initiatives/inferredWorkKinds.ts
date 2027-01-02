import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import type { DelegatedTaskRole } from "@t3tools/contracts/orchestrationV2";

import { ROLE_PHASES } from "./initiativeUsageTotals.ts";

/** What T3 Code saved about a worker's turn, next to the phase its agent may have named. */
export interface RunEvidence {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly ordinal: number;
  /** False when the message is gone, and with it what the turn was for. */
  readonly hasMessage: boolean;
  /** The start of the message the turn answered. */
  readonly text: string;
  /**
   * `helper-result`: the report of a helper, T3 Code's or the provider's own. `continuation`: a
   * command of the earlier turn has ended, or a restart cut that turn short.
   */
  readonly source: "message" | "helper-result" | "continuation" | "record-decisions";
  /** The helpers whose results the message holds. */
  readonly helperIds: ReadonlyArray<ThreadId>;
  /** The helpers the turn started. */
  readonly startedIds: ReadonlyArray<ThreadId>;
  /** Whether files in the thread's folder changed during the turn. Null when nothing was saved. */
  readonly changedFiles: boolean | null;
}

export interface EvidenceThread {
  readonly title: string;
  readonly role: DelegatedTaskRole | null;
}

/** Without the turns whose evidence settles nothing. */
export type InferredKinds = ReadonlyMap<RunId, InitiativeWorkPhase>;

const any = (...words: ReadonlyArray<string>) => new RegExp(`\\b(?:${words.join("|")})\\b`, "iu");

/** What a thread was started for, from its title. The first match wins. */
const TITLE_KINDS: ReadonlyArray<readonly [RegExp, InitiativeWorkPhase]> = [
  [
    any("break check", "breaker", "test writer", "write (?:the )?tests", "missing tests"),
    "testing",
  ],
  [/\btests? for\b|: tests?$|\b(?:round \d+|[A-Z]\d\w*) tests$/iu, "testing"],
  [
    any(
      "(?:fix|intent|code|outside) review",
      "re-?check",
      "re-?review",
      "reviewer",
      "review (?:of|round|\\d+)",
      "(?:case|intent|final|last|second|third|closing) check(?:er)?",
      "counterexamples?",
    ),
    "review",
  ],
  [/^(?:\w+ )?review\b/iu, "review"],
  [any("planner", "explorer?"), "planning"],
  [/^(?:\w+: )?(?:plan|explore|scout)\b/iu, "planning"],
  [/^(?:research|compare|audit)\b/iu, "research"],
];
/** A helper that works on what an earlier review found. */
const FIX_TITLE = any("fix(?:es)?", "findings?", "round [1-9]\\d*");
const BUILD_TITLE = any("implement(?:er|ation)?", "build(?:er)?", "owner");

const REJECTED = any(
  "not ready",
  "needs? (?:changes|fix(?:es|ing)?)",
  "request(?:ed|s) changes",
  "changes requested",
  "still open",
);
/** An order to fix something, at the start of a sentence. */
const FIX_ORDER =
  /(?:^|[.:;!?)*]\s+|\n\s*|\b(?:please|then|and|to|now|only) )\**(?:bug ?)?fix(?:es)?\b(?! (?:review|check))/iu;
const FINDINGS = any(
  "(?:serious|verified|confirmed|new) (?:bugs?|problems?|blockers?|findings?|defects?|regressions?)",
  "(?:found|reproduced|missed) (?:\\w+ ){0,4}(?:bugs?|problems?|issues?|blockers?|findings?|defects?|regressions?|gaps?)",
);
/** A review passed on in a message. With changed files, it asked for them. */
const REVIEW_REPORT =
  /\b(?:re-?checked|reviewed|(?:review|check|re-?check) of) (?:PR|#|your)|\bround \d+ (?:result|is done)/iu;
const CLEAN = any(
  "no (?:\\w+ ){0,2}(?:blockers?|findings?|defects?|issues|bugs|problems)",
  "approves",
  "approved (?:PR|#|it|this)",
  "ready to merge",
);
const FIXED = any("(?:is|are) (?:all )?fixed", "fixed and committed");
const BUILT = any("(?:is|are) (?:built|implemented)", "built and committed");
const finds = (text: string) =>
  REJECTED.test(text) || (FINDINGS.test(text) && !CLEAN.test(text.slice(0, 400)));

/** Taking in the branch the work stands on, which is part of building. */
const TAKE_IN = any(
  "merge conflicts?",
  "merge (?:the )?(?:current |latest )?`?(?:origin/main|t3/)",
  "ready (?:below you|for your merge)",
  "merge (?:it|that(?: head)?|its \\w+ commit|this) (?:in|into|when|instead|at)",
  "your (?:place is|one merge)",
  "(?:new|newer|final) head",
);
const BUILD_ORDER =
  /(?:^|[.:;!?)*]\s+|\n\s*|\b(?:please|then|and|now|you) )\**(?:build|implement|start building|continue the build)\b/iu;
const APPROVAL = any("do you approve", "approved? (?:the )?(?:plan|examples|intent)");
const RESUME = any(
  "usage limit",
  "your turn stopped",
  "continue",
  "carry on",
  "resume",
  "keep going",
);
/** An order that only closes finished work, or a note that asks for none. */
const CLOSING = any("marked ready and merged", "no reply needed", "please delete");
const RESEARCH = any("read-only (?:\\w+ )?research", "don't implement", "do not implement");

export function inferWorkKinds(
  runs: ReadonlyArray<RunEvidence>,
  threadsById: ReadonlyMap<ThreadId, EvidenceThread>,
  /** What is recorded or assigned. Null when it is several kinds. */
  known: ReadonlyMap<RunId, InitiativeWorkPhase | null>,
): InferredKinds {
  const threads = Map.groupBy(runs, (run) => run.threadId);
  for (const [id, entries] of threads) {
    threads.set(
      id,
      entries.toSorted((a, b) => a.ordinal - b.ordinal),
    );
  }
  const titleOf = (id: ThreadId) => threadsById.get(id)?.title ?? "";
  const stageOf = (id: ThreadId) =>
    ROLE_PHASES[threadsById.get(id)?.role ?? "general"] ??
    TITLE_KINDS.find(([pattern]) => pattern.test(titleOf(id)))?.[1];
  const found = new Map<RunId, InitiativeWorkPhase>();

  const fromMessage = (run: RunEvidence, before: InitiativeWorkPhase | undefined) => {
    const { text, threadId, changedFiles } = run;
    const stage = stageOf(threadId);
    const isFirst = run.ordinal === 1;
    if (stage !== undefined) {
      // "Code review screen" can be a review, or a screen to build.
      const isUnclear =
        isFirst && changedFiles && stage !== "testing" && BUILD_ORDER.test(text.slice(0, 200));
      return isUnclear ? undefined : stage;
    }
    if (RESEARCH.test(text) && changedFiles !== true) return "research";
    if (isFirst && (/^fix\b/iu.test(titleOf(threadId)) || /\breproduce\b/iu.test(text)))
      return "fixing";
    const head = text.slice(0, 1_200);
    const started = run.startedIds.map(stageOf);
    if (started.includes("planning")) return "planning";
    if (!isFirst && changedFiles === false && started.includes("review")) {
      // The check of a plan is part of planning.
      if (before === "planning") return before;
      return TAKE_IN.test(head) ? undefined : "review";
    }
    if (finds(head)) return "fixing";
    // An order that also takes in another branch names two jobs.
    if (FIX_ORDER.test(head)) return !isFirst && TAKE_IN.test(head) ? undefined : "fixing";
    if (isFirst) {
      if (changedFiles || BUILD_TITLE.test(titleOf(threadId))) return "implementation";
      return changedFiles === false && /\bplan\b/iu.test(head) ? "planning" : undefined;
    }
    if (!changedFiles) {
      if (RESUME.test(head.slice(0, 200))) return before;
      return changedFiles === false && CLOSING.test(head) ? "other" : undefined;
    }
    if (REVIEW_REPORT.test(head)) return "fixing";
    if (started.includes("review")) return undefined;
    if (RESUME.test(head.slice(0, 200)) && before !== undefined) {
      return before === "planning" ? "implementation" : before;
    }
    if (TAKE_IN.test(head) || BUILD_ORDER.test(head) || APPROVAL.test(head))
      return "implementation";
    return undefined;
  };

  const kindOf = (run: RunEvidence, before: InitiativeWorkPhase | undefined) => {
    if (!run.hasMessage) return undefined;
    if (run.source === "record-decisions") return "other";
    if (run.source === "message") return fromMessage(run, before);
    // What an earlier turn started moves on that turn's work, unless the result says otherwise.
    if (run.source === "helper-result") {
      const head = run.text.slice(0, 1_500);
      const stages = run.helperIds.map(stageOf);
      const isReview = stages.includes("review");
      if (isReview || stages.includes("testing")) {
        // The message leaves a long result out. Changing files after a review means it found something.
        if (finds(head) || (isReview && run.changedFiles && !CLEAN.test(head))) {
          // It judged the plan, or the first work done on it.
          if (before === "planning") return run.changedFiles ? undefined : before;
          return "fixing";
        }
      } else if (stages.includes("planning")) {
        return run.changedFiles ? "implementation" : "planning";
      } else if (FIXED.test(head)) {
        return "fixing";
      } else if (BUILT.test(head) || run.helperIds.some((id) => BUILD_TITLE.test(titleOf(id)))) {
        // Work that is built and now under review is two kinds at once.
        return run.startedIds.some((id) => stageOf(id) === "review") ? undefined : "implementation";
      } else if (run.helperIds.length === 0 && finds(head)) {
        return "fixing";
      }
    }
    if (
      before === "implementation" &&
      [...run.helperIds, ...run.startedIds].some((id) => FIX_TITLE.test(titleOf(id)))
    ) {
      return "fixing";
    }
    // A review in an earlier turn is over with its result, unless the thread is a reviewer's own.
    if (before === "review" && stageOf(run.threadId) !== "review") return undefined;
    if (before === "implementation" && run.startedIds.some((id) => stageOf(id) === "review")) {
      return undefined;
    }
    // Changed files don't fit a plan, and nothing says what they were for.
    return before === "planning" && run.changedFiles ? undefined : before;
  };

  for (const entries of threads.values()) {
    let before: InitiativeWorkPhase | undefined;
    let wasInterrupted = false;
    for (const run of entries) {
      const recorded = known.get(run.runId);
      // A command that ends after an interruption may belong to either.
      const isUnclear: boolean = wasInterrupted && run.source === "continuation";
      let kind: InitiativeWorkPhase | undefined = recorded ?? undefined;
      if (recorded === undefined && !isUnclear) kind = kindOf(run, before);
      if (recorded === undefined && kind !== undefined) found.set(run.runId, kind);
      // An interruption such as a cleanup doesn't change what the thread is working on.
      wasInterrupted = kind === "other" || (isUnclear && recorded === undefined);
      if (!wasInterrupted) before = kind;
    }
  }
  return found;
}
