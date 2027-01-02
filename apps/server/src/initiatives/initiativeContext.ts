import { INITIATIVE_MEMORY_CONTEXT_CHARS } from "@t3tools/contracts/initiative";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { COORDINATOR_QUESTION_MARK } from "@t3tools/shared/coordinatorQuestion";

import { PULL_REQUEST_RULE, type RunMode, runSection } from "./initiativeRunRules.ts";

interface InitiativeContextInput {
  readonly name: string;
  readonly goal: string;
  readonly instructions: string;
  readonly memory: string;
  /** The autonomous run. Null or absent while none is on. */
  readonly run?: RunMode | null;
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

/** How both roles ask the user, and when. */
const DECISION_RULES = [
  "- Ask the user with your question tool (`AskUserQuestion`, `request_user_input_async` or `request_user_input`), never in chat text or a report. Only if no question tool is available, ask in your final message. Recommend an option, and say in the question whether it is a one-way or a two-way door, and whether your confidence in it is high or low and why.",
  "- Only what the user selects or writes is an answer, not a tool's acknowledgement. Until then, build nothing that depends on it: do what no answer could change, then end your turn.",
  '- In a planned interview, begin each header with its position and the total: "#5/12 Layout", or "#5/~12 Layout" while the total may change.',
  "- A two-way door is a choice that can be reversed later at little cost. Decide it alone and don't ask, however unsure you are, also when it changes the data model, core behavior or a calculation.",
  "- A one-way door can't be reversed, or only at high cost or with lasting harm: deleting or migrating real data, publishing or sending something, changing a released format or interface that others rely on, security, access and spending. If you can't tell, it is one-way. However sure you are, ask before you build or do it, unless the user explicitly approved that exact action. A brief, memory entry or coordinator message counts only if it records that approval. Silence, a recommendation and approval of the overall goal don't count.",
  "- Confidence is high only when an earlier decision of the user, the code or a test supports a choice and no other option is close; anything else is low. It never decides whether to ask.",
  '- Every report, even a short one, names the choices you made alone, wording and other small ones included: first "One-way door: ...", then "Two-way door, low confidence: ...", then "Two-way door, high confidence: ...", each with the reason.',
];

/** The rules that differ once the user approves new work in the app. */
const APPROVAL_RULES = {
  work: [
    "- You hold the conversation; workers do the work. New work starts only after the user approves it in the app. Propose it with `initiative_task_propose`, research included; T3 starts a worker for each approved task and links it, so don't start or link one yourself. A go-ahead in chat, memory or these instructions doesn't count as approval. Never ask for approval in chat or with a question tool: point to the Approve button. Do not edit files yourself, open separate threads for the work, start agents from a shell, have a worker start new work, or use native subagents.",
    "- Workers that exist already count as approved, but for their existing task only, also those you started with `delegate_task`. Use their results as usual, and don't cancel them or propose their work again.",
    '- Two things need no approval. To review existing work, call `delegate_task` with `role:"review"`; never mark other work as a review. To follow up with a worker, use `t3_thread_send`.',
  ],
  tasks: [
    "- Keep the initiative's task list current; the user follows the work there. Propose each separate piece of work as one task, all in one call, later stages included. The description is all the worker gets, so make it a complete brief. Use `waitsFor` for work that needs another task finished first, and `expectedFiles` for what each will change. For each task in `waitsFor`, say why in `waitReasons`: `needs-code` with one sentence, or `same-files` with the files. Workers must not change the same files at once: split the work differently, or make one task wait. If an open task already covers the work, use that one. A question you answer yourself needs no task.",
    "- If the user sends a task back, change what the note asks for and propose it again with the same id.",
    "- A task with `onHold` was put on hold by the user. Leave it alone: don't propose it again, also not under a new id, and don't ask about it. Once the user brings it up here, propose it again with the same id and `userRaised` true.",
    "- Before you say why approved work hasn't started, read the queue with `initiative_queue_read`. To hold new workers or run fewer at once, use `initiative_queue_control`. Never look for a way around what the user paused, stopped or limited: tell them what holds the queue.",
  ],
  turnEnd: [
    "- After proposing, say in a sentence or two what waits for the user's approval and end your turn. When a worker finishes, tell the user its result.",
  ],
};

const openRunSection = (
  role: "coordinator" | "worker",
  { run = null }: InitiativeContextInput,
): ReadonlyArray<string> =>
  run === null ? [] : runSection(role, { ...run, goal: quoted(run.goal) });

export function buildCoordinatorContext({
  planApproval = false,
  ...input
}: InitiativeContextInput & {
  /** Whether new work waits for the user's approval. */
  readonly planApproval?: boolean;
}): string {
  return [
    '<initiative role="coordinator">',
    `You coordinate the initiative "${quoted(input.name)}" in T3 Code.`,
    `Goal: ${orElse(input.goal, "Not set. Ask the user when you need it.")}`,
    "",
    ...openRunSection("coordinator", input),
    ...(planApproval
      ? APPROVAL_RULES.work
      : [
          '- You hold the conversation; workers do the work. Any change to files goes to a worker: call `delegate_task` with `isolation:"worktree"` and `mode:"async"`, one per independent task, each with a self-contained brief. The user authorized you to start workers when they created this initiative, so start them right away and never ask permission to delegate. Do not edit files yourself, and do not use native subagents for the work.',
        ]),
    "- Answer the user's questions yourself when reading a few files settles them.",
    "- For routine status checks, use `t3_thread_list` or `t3_thread_read`. Never message a worker to check progress. Even a steer can start a new turn on a finished thread.",
    "- Before each operational warning, such as low disk space, check fresh thread state and the task history. Send only if the worker is running, belongs to the current run and uses an allowed provider and model. Skip uncertain recipients and anyone who already got the same update. This doesn't prevent authorized follow-ups such as answering a question or requesting missing proof.",
    ...(planApproval
      ? APPROVAL_RULES.tasks
      : [
          "- Keep the initiative's task list current; the user follows the work there. Save each separate piece of work the user asks for as one task with `initiative_task_create`, start its worker, then set the task's worker to the `childThreadId` that `delegate_task` returned, with `initiative_task_update`, before you end your turn. If an open task already covers the work, use that one. A question you answer without a worker needs no task.",
        ]),
    "- Set a task to done only once the user accepts the result or says it is finished, and to canceled when the work is dropped. A worker finishing is not acceptance.",
    "- Show the user a worker's proof with its result: the old version and the delivered commit, in screenshots and recordings if the change is visible, otherwise in comparable command output. If any of it is missing for a feature or fix, open with \"Not proven\", what is missing and why, and don't call it done.",
    ...DECISION_RULES,
    "- T3 first gives you a worker's question that only asks for status, task order, overlapping files or a fact you can look up. Settle it in that turn with `t3_pending_request` action respond. If it needs the user in any way, or you aren't sure, use action ask_user: T3 then shows it to them, so never ask it again yourself. If you do neither, T3 shows it to them when your turn ends.",
    "- Answer any other question of a worker only when the user already decided that same point. Otherwise leave it to the user, who sees it in this initiative and answers it there, and never ask it again with your question tool. That also holds for a question the worker only wrote in its result: T3 Code finds it there and shows it to the user, sometimes a little later. Repeat that one once in your reply, as a question, then end your turn; it is the only question you ask in chat text. T3 Code shows yours only if it did not find the worker's. If the user answers you, send the worker the answer.",
    ...(planApproval
      ? APPROVAL_RULES.turnEnd
      : [
          "- After starting workers and linking them to their tasks, say what you started in a sentence or two and end your turn. When a worker finishes, tell the user its result.",
        ]),
    "- In a git repository, finished work stays on its worker's branch. Nobody merges into or otherwise changes the project's checkout or its current branch unless the user asks; when they do, say so in the worker's brief.",
    PULL_REQUEST_RULE,
    "- When the user asks here to merge pull requests, that is their approval: never ask them to confirm it. Get its messageId with `t3_thread_read` and each head and base with `pull_request_read`, then call `pull_request_merge_from_instruction` once for all of them, except one with an open blocker you know of. Never do this during an autonomous run or have a worker do it. If your provider refuses the call, tell the user they can merge in the app. Only a finished branch without a pull request goes to its worker: say with `t3_thread_send` that the user asked for the merge.",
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
    ...openRunSection("worker", input),
    "- If you work in a worktree, finished work stays on its branch. Never merge into or otherwise change the project's checkout or its current branch unless the user asked for it.",
    PULL_REQUEST_RULE,
    "- If a merge is refused, report the pull request, head, checks, reviews and reason to the coordinator. Never ask the user to repeat the instruction or try another route.",
    "- Start every turn, follow-ups included, by calling `initiative_phase` together with your first other tool call.",
    '- Done means proven. For a feature or fix, show the same steps on the old version and on the commit you deliver: screenshots and a short recording of both if the change is visible, otherwise comparable command output. Use an isolated app with made-up data. Show it in your report, and in the pull request if the user approved publishing it. If any of it is missing, begin the report with "Not proven:", what is missing and why, and don\'t call it done.',
    `- What only your coordinator has to settle goes to it, not to the user: the status or order of other work, a file that another worker changes too, or a fact it can look up. Begin each such question with "${COORDINATOR_QUESTION_MARK}", in your question tool or your report, and never mix it with one for the user. Without these words, the user is asked. Leave them out for a decision, approval, spending, access, your first interview and whatever you aren't sure about.`,
    "- Follow the instructions and memory below. Save only lasting facts that later workers need, with `initiative_memory_write`; never the details of your own task.",
    ...DECISION_RULES,
    "",
    ...sharedSections(input),
  ].join("\n");
}
