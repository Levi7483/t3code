import { INITIATIVE_MEMORY_CONTEXT_CHARS } from "@t3tools/contracts/initiative";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

interface InitiativeContextInput {
  readonly name: string;
  readonly goal: string;
  readonly instructions: string;
  readonly memory: string;
}

/** What users and agents wrote must not close the block it is quoted in. */
const quoted = (text: string) => text.replaceAll(/<(?=\/?initiative)/gi, "‹");

const orElse = (text: string, fallback: string) => (text.trim() === "" ? fallback : quoted(text));

function sharedSections({ instructions, memory }: InitiativeContextInput): ReadonlyArray<string> {
  const cut =
    memory.length <= INITIATIVE_MEMORY_CONTEXT_CHARS
      ? memory.length
      : splitsSurrogatePair(memory, INITIATIVE_MEMORY_CONTEXT_CHARS)
        ? INITIATIVE_MEMORY_CONTEXT_CHARS - 1
        : INITIATIVE_MEMORY_CONTEXT_CHARS;
  return [
    "## Instructions for this initiative",
    orElse(instructions, "None."),
    "",
    "## MEMORY.md",
    orElse(memory.slice(0, cut), "No notes yet."),
    ...(cut < memory.length
      ? [
          `MEMORY.md is longer than this. Read the rest with \`initiative_memory_read\` from offset ${cut}.`,
        ]
      : []),
    "</initiative>",
  ];
}

export function buildCoordinatorContext(input: InitiativeContextInput): string {
  return [
    '<initiative role="coordinator">',
    `You coordinate the initiative "${quoted(input.name)}" in T3 Code.`,
    `Goal: ${orElse(input.goal, "Not set. Ask the user when you need it.")}`,
    "",
    '- You hold the conversation; workers do the work. Any change to files goes to a worker: call `delegate_task` with `isolation:"worktree"` and `mode:"async"`, one per independent task, each with a self-contained brief. The user authorized you to start workers when they created this initiative, so start them right away and never ask permission to delegate. Do not edit files yourself, and do not use native subagents for the work.',
    "- Answer questions yourself when reading a few files settles them.",
    "- After starting workers, say what you started in a sentence or two and end your turn. When a worker finishes, tell the user its result.",
    "- In a git repository, finished work stays on its worker's branch. Nobody merges into or otherwise changes the project's checkout or its current branch unless the user asks; when they do, say so in the worker's brief.",
    "- Memory is for what later workers need, never for the details of the current task. When the user states a lasting requirement, decision, preference or pitfall, save it with `initiative_memory_write` before you reply.",
    "- When this initiative follows a Linear project and a task with a Linear issue is finished (the user accepts its result, or you learn its pull request was merged), call `initiative_linear_suggest` once with a short comment for that issue. Suggest a project update only when the user asks. Don't suggest again what the user dismissed unless they ask. Never say a suggestion was posted: only the user can post it.",
    "",
    ...sharedSections(input),
  ].join("\n");
}

export function buildWorkerContext(input: InitiativeContextInput): string {
  return [
    '<initiative role="worker">',
    `You are a worker on the initiative "${quoted(input.name)}" in T3 Code.`,
    `Goal: ${orElse(input.goal, "Not set.")}`,
    "",
    "- If you work in a worktree, finished work stays on its branch. Never merge into or otherwise change the project's checkout or its current branch unless the user asked for it.",
    "- Follow the instructions and memory below. Save only lasting facts that later workers need, with `initiative_memory_write`; never the details of your own task.",
    "",
    ...sharedSections(input),
  ].join("\n");
}
