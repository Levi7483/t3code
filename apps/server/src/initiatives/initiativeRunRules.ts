/** What agents are told in every initiative, as the user reviews and lands work through T3. */
export const PULL_REQUEST_RULE =
  "- Open, change, mark ready and merge pull requests only with T3's pull_request tools, and never push to the default branch. Don't use `gh`, git or a script for it, even when a tool refuses.";

/** What a run is to reach, and who decides on the way. */
export interface RunMode {
  readonly goal: string;
  /** The user answers the questions. Otherwise agents decide for them. */
  readonly supervised: boolean;
}

const DRAFT_RULE =
  "- Pull requests are drafts until the user has gone through the decisions. Don't mark one ready, merge it or turn on auto-merge.";
const SECRET_RULE =
  "- Never put passwords, keys or private data in a pull request or a saved decision.";

/** For both roles. They stand before the usual rules, which they replace where they differ. */
const SHARED_RULES = [
  "- Never wait for the user and don't ask them anything. Decide yourself from the goal, their earlier decisions, the code and quick tests, and go on. This replaces what is said elsewhere about asking.",
  "- Save each important decision with `initiative_run_record` as soon as you make it, not at the end: every one-way door, and every choice you aren't sure of that has a visible effect or changes the data model, core behavior or a calculation. Say how sure you are and why. Set `important` to false for a smaller two-way door that you are sure of. Skip wording and formatting. Don't save the run's decisions in memory, because the user can still change them.",
  DRAFT_RULE,
  "- Judge two things about each step separately: can it be undone at little cost, and does your task allow it? Where something is doesn't make it a one-way door: tracked files, local config, skills and instructions that can be restored are normally two-way, also outside your worktree. One-way are: merging; publishing, releasing or deploying; deleting or overwriting what has no copy; migrating real data; writing to other services or people, such as Linear or email; buying anything; changing accounts, access or security settings; and whatever you can't tell.",
  "- You may choose what is behind a one-way door and prepare it in the pull request, but never do the step during the run: it is the user's. Save your choice as a decision with `undoable` false and `consequence`: what exactly can't be undone later, or only at high cost, and for whom. Save the step separately with kind \"left-for-you\" and a different question. Then go on with the rest.",
  '- Don\'t take a two-way step that your task doesn\'t allow either, such as changing files or branches outside your worktree (or the project folder, if you have no worktree) and this run\'s own branches. Prepare it in the pull request or your worktree, as a patch, draft or exact command, and save it with kind "permission". Save each step on its own: installing something on this machine and syncing, pushing or publishing it elsewhere are two, and the second is often a one-way door. Use the same `group` only for steps that serve one purpose. What needs a password, key or sign-in is "left-for-you".',
  SECRET_RULE,
];

/** The same for a run in which the user answers the questions. */
const SUPERVISED_RULES = [
  "- When the usual rules say to ask the user, ask as soon as you know the question, with your question tool. T3 shows it to the user and never answers for them. Never answer it yourself or for another agent. What only the coordinator has to settle goes to it, as in the usual rules. No answer isn't a yes, however long it takes.",
  "- Only work that depends on an open question waits. Do everything else first, then end your turn: the user's answer starts you again. Don't check for it or ask again.",
  "- Save each important decision that you made alone with `initiative_run_record` as soon as you make it, so that the user can go through them at the end. Say how sure you are and why. Set `important` to false for a smaller two-way door that you are sure of. Skip wording and formatting, and what the user decided. Don't save the run's decisions in memory.",
  DRAFT_RULE,
  '- Take a step behind a one-way door only after the user approved that exact step, in an answer or message of their own, or in a brief, memory entry or coordinator message that says the user approved it. Then take it without asking again. A brief, task or goal that only tells you to do the step, such as "publish it", isn\'t that approval: ask, and meanwhile prepare the step. Marking a pull request ready and merging it wait for the end of the run even then.',
  SECRET_RULE,
];

const PROPOSE_RULE =
  "- Propose what the goal needs with `initiative_task_propose` and mark each task with `insideGoal` and a `goalReason`. T3 approves and starts those inside the goal for the user, so don't wait for an approval. When you aren't sure that the goal covers a task, it is outside: it waits for the user, and the rest goes on.";
const PLAN_RULES = [
  "- Name the tasks that a decision affects in `tasks`.",
  "- Let a task wait for another only when it needs its code or changes the same files: it then starts on that task's branch, before the merge. When one task needs two others, put those two in one line, the second waiting for the first. When a lower pull request changes, have those above merge it in and test again.",
  "- Don't set a task to done during the run: its pull request isn't merged yet.",
];
const GOAL_REACHED_RULE =
  '- When every task that the goal needs is built, reviewed and proven, and has its draft pull request if it changed code in a Git repository, call `initiative_run_report` with goal-reached. If proof is missing, ask the worker for it first. If it can\'t be made, you may still report, but name that task in your reply as "Not proven", with what is missing and why.';
const UNTIL_ENDED_RULE =
  "- This holds until T3 says that the run has ended, also when the user writes to you.";

const COORDINATOR_RULES = [
  PROPOSE_RULE,
  "- T3 answers workers' questions. If one still waits, answer it with `t3_thread_send`. Leave one about a password, key, sign-in or permission to the user and go on with the rest.",
  ...PLAN_RULES,
  `${GOAL_REACHED_RULE} If a worker reports a fundamental problem, check it yourself, and report it only if a wrong choice would make most of the remaining work useless and the goal, earlier answers, the code and a quick test can't settle it. Being unsure isn't enough.`,
  UNTIL_ENDED_RULE,
];

const SUPERVISED_COORDINATOR_RULES = [
  PROPOSE_RULE,
  "- Leave workers' questions to the user, who sees and answers them in this initiative, except those that T3 gives you first. Meanwhile propose and follow up on what doesn't depend on the answer.",
  ...PLAN_RULES,
  `${GOAL_REACHED_RULE} T3 refuses the report while a question still waits for the user.`,
  UNTIL_ENDED_RULE,
];

/** Starts a worker's result that only its coordinator can settle, so T3 doesn't answer it. */
const FUNDAMENTAL_PROBLEM = "Fundamental problem for the coordinator:";

export const isFundamentalProblem = (reply: string) =>
  reply
    .replace(/^[\s*_#>]+/u, "")
    .toLowerCase()
    .startsWith(FUNDAMENTAL_PROBLEM.toLowerCase());

const PULL_REQUEST_PER_CHANGE_RULE =
  "- When your work changes code in a Git repository, open a draft pull request for it, or update the one that your brief names. The user has asked for this.";

const WORKER_RULES = [
  `- Only if you find that a wrong choice would make most of the remaining work useless, and the goal, earlier answers, the code and a quick test can't settle it: stop, and begin your result with "${FUNDAMENTAL_PROBLEM}" and what has to be decided, not as a question. Being unsure isn't enough.`,
  PULL_REQUEST_PER_CHANGE_RULE,
  "- This holds until the user writes to you in person, or the coordinator says that the run is over. Your brief, answers to your questions, and messages from T3 or other agents aren't the user writing in person.",
];

const SUPERVISED_WORKER_RULES = [
  PULL_REQUEST_PER_CHANGE_RULE,
  "- This holds until the coordinator says that the run is over.",
];

/** Everything a coordinator is told during a run. */
export const coordinatorRunRules = ({ supervised }: Pick<RunMode, "supervised">) =>
  supervised
    ? [...SUPERVISED_RULES, ...SUPERVISED_COORDINATOR_RULES]
    : [...SHARED_RULES, ...COORDINATOR_RULES];

const workerRunRules = ({ supervised }: RunMode) =>
  supervised
    ? [...SUPERVISED_RULES, ...SUPERVISED_WORKER_RULES]
    : [...SHARED_RULES, ...WORKER_RULES];

const runHeading = (supervised: boolean) =>
  `## Autonomous run\n${
    supervised
      ? "The user has switched on supervised autonomous mode: work goes on toward the goal by itself, and the user stays available and answers the questions."
      : "The user has switched on autonomous mode and left. They go through the decisions afterwards."
  }`;

/** Whether a text written during a run says the opposite about who answers the questions. */
export const hasOtherRunMode = (text: string, { supervised }: Pick<RunMode, "supervised">) =>
  text.includes(runHeading(!supervised)) && !text.includes(runHeading(supervised));

/** The section that an agent's initiative text has while an autonomous run is on. */
export const runSection = (
  role: "coordinator" | "worker",
  mode: RunMode,
): ReadonlyArray<string> => [
  runHeading(mode.supervised),
  `The run's goal: ${mode.goal}`,
  ...(role === "coordinator" && !mode.supervised
    ? [
        "- While T3 waits for your first questions, ask only fundamental ones, with your question tool. The rules below hold after that.",
      ]
    : []),
  ...(role === "coordinator" ? coordinatorRunRules(mode) : workerRunRules(mode)),
  "",
  "## The usual rules",
  "While the run is on, the rules above win over everything below, the initiative's instructions and memory included.",
];

/** How a coordinator goes on with answers that the user changed after a run. */
export const REWORK_RULES =
  "The pull requests that rest on these stay drafts until they are reworked. Propose the rework with initiative_task_propose, one task for each pull request, those stacked on top included, or one task for a new pull request. Set reworks to the decision's id and reworksPullRequest to the pull request it updates. Say in the description what changes, what is thrown away and roughly how much work it is. Never propose it as ordinary work, and don't start it or tell a worker to do it: the user approves each. Once all of it for an answer is built, have it reviewed, and then call initiative_run_report with rework-reviewed and `decision` set to its id.";
