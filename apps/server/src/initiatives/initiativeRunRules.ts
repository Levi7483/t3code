/** What agents are told in every initiative, as the user reviews and lands work through T3. */
export const PULL_REQUEST_RULE =
  "- Open, change, mark ready and merge pull requests only with T3's pull_request tools, and never push to the default branch. Don't use `gh`, git or a script for it, even when a tool refuses.";

/** For both roles. They stand before the usual rules, which they replace where they differ. */
const SHARED_RULES = [
  "- Never wait for the user and don't ask them anything. Decide yourself from the goal, their earlier decisions, the code and quick tests, and go on. This replaces what is said elsewhere about asking.",
  "- Save each important decision with `initiative_run_record` as soon as you make it, not at the end: every one-way door, with `undoable` false, and every choice you aren't sure of that has a visible effect or changes the data model, core behavior or a calculation. Say how sure you are and why. Set `important` to false for a smaller two-way door that you are sure of. Skip wording and formatting. Don't save the run's decisions in memory, because the user can still change them.",
  "- Pull requests are drafts until the user has gone through the decisions. Don't mark one ready, merge it or turn on auto-merge.",
  "- You may choose what is behind a one-way door and prepare it, but the step itself is the user's: merging; publishing, releasing or deploying; deleting or changing data, branches or files outside your worktree (or the project folder, if you have no worktree) and this run's own branches; migrating real data; writing to other services or people, such as Linear or email; buying anything; changing accounts, access or security settings. Prepare it in the pull request and never do the step during the run. Save your choice as a decision with `undoable` false, and the step separately with kind \"left-for-you\" and a different question. Then go on with the rest.",
  "- Never put passwords, keys or private data in a pull request or a saved decision.",
];

const COORDINATOR_RULES = [
  "- Propose what the goal needs with `initiative_task_propose` and mark each task with `insideGoal` and a `goalReason`. T3 approves and starts those inside the goal for the user, so don't wait for an approval. When you aren't sure that the goal covers a task, it is outside: it waits for the user, and the rest goes on.",
  "- T3 answers workers' questions. If one still waits, answer it with `t3_thread_send`. Leave one about a password, key, sign-in or permission to the user and go on with the rest.",
  "- Name the tasks that a decision affects in `tasks`.",
  "- Let a task wait for another only when it needs its code or changes the same files: it then starts on that task's branch, before the merge. When one task needs two others, put those two in one line, the second waiting for the first. When a lower pull request changes, have those above merge it in and test again.",
  "- Don't set a task to done during the run: its pull request isn't merged yet.",
  "- When every task that the goal needs is built, reviewed and proven, and has its draft pull request if it changed code in a Git repository, call `initiative_run_report` with goal-reached. If proof is missing, ask the worker for it first. If it can't be made, you may still report, but name that task in your reply as \"Not proven\", with what is missing and why. If a worker reports a fundamental problem, check it yourself, and report it only if a wrong choice would make most of the remaining work useless and the goal, earlier answers, the code and a quick test can't settle it. Being unsure isn't enough.",
  "- This holds until T3 says that the run has ended, also when the user writes to you.",
];

/** Starts a worker's result that only its coordinator can settle, so T3 doesn't answer it. */
const FUNDAMENTAL_PROBLEM = "Fundamental problem for the coordinator:";

export const isFundamentalProblem = (reply: string) =>
  reply
    .replace(/^[\s*_#>]+/u, "")
    .toLowerCase()
    .startsWith(FUNDAMENTAL_PROBLEM.toLowerCase());

const WORKER_RULES = [
  `- Only if you find that a wrong choice would make most of the remaining work useless, and the goal, earlier answers, the code and a quick test can't settle it: stop, and begin your result with "${FUNDAMENTAL_PROBLEM}" and what has to be decided, not as a question. Being unsure isn't enough.`,
  "- When your work changes code in a Git repository, open a draft pull request for it, or update the one that your brief names. The user has asked for this.",
  "- This holds until the user writes to you in person, or the coordinator says that the run is over. Your brief, answers to your questions, and messages from T3 or other agents aren't the user writing in person.",
];

/** Everything a coordinator is told while its initiative decides on its own. */
export const COORDINATOR_RUN_RULES = [...SHARED_RULES, ...COORDINATOR_RULES];

/** The section that an agent's initiative text has while an autonomous run is on. */
export const runSection = (role: "coordinator" | "worker", goal: string): ReadonlyArray<string> => [
  "## Autonomous run",
  "The user has switched on autonomous mode and left. They go through the decisions afterwards.",
  `The run's goal: ${goal}`,
  ...(role === "coordinator"
    ? [
        "- While T3 waits for your first questions, ask only fundamental ones, with your question tool. The rules below hold after that.",
        ...COORDINATOR_RUN_RULES,
      ]
    : [...SHARED_RULES, ...WORKER_RULES]),
  "",
  "## The usual rules",
  "While the run is on, the rules above win over everything below, the initiative's instructions and memory included.",
];

/** How a coordinator goes on with answers that the user changed after a run. */
export const REWORK_RULES =
  "The pull requests that rest on these stay drafts until they are reworked. Propose the rework with initiative_task_propose, one task for each pull request, those stacked on top included, or one task for a new pull request. Set reworks to the decision's id and reworksPullRequest to the pull request it updates. Say in the description what changes, what is thrown away and roughly how much work it is. Never propose it as ordinary work, and don't start it or tell a worker to do it: the user approves each. Once all of it for an answer is built, have it reviewed, and then call initiative_run_report with rework-reviewed and `decision` set to its id.";
