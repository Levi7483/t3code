/** What agents are told in every initiative, as the user reviews and lands work through T3. */
export const PULL_REQUEST_RULE =
  "- Open, change, mark ready and merge pull requests only with T3's pull_request tools, and never push to the default branch. Don't use `gh`, git or a script for it, even when a tool refuses.";

/** For both roles. They stand before the rules for asking the user, which they replace. */
const SHARED_RULES = [
  "- Never wait for the user and don't ask them anything. Decide yourself from the goal, their earlier decisions, the code and quick tests, and go on. This replaces what is said below about asking and about confidence. The usual rules apply again only once the user writes to you in person; your brief and messages from T3 or other agents aren't that.",
  "- Save each important decision with `initiative_run_record` as soon as you make it, not at the end: whatever you would have asked the user otherwise, and every choice you aren't sure of. Say how sure you are and why. Set `important` to false for a small choice that you are sure of.",
  "- Pull requests are drafts until the user has gone through the decisions. Don't mark one ready, merge it or turn on auto-merge.",
  "- Some steps are the user's: merging; publishing, releasing or deploying; deleting or changing data, branches or files that this run didn't create; migrating real data; writing to other services or people, such as Linear or email; buying anything; changing accounts, access or security settings. Prepare all of it in the pull request, don't do the step, and save it with `initiative_run_record` and kind \"left-for-you\". Then go on with the rest.",
];

const COORDINATOR_RULES = [
  "- Propose what the goal needs with `initiative_task_propose` and mark each task with `insideGoal` and a `goalReason`. T3 approves and starts those inside the goal for the user, so don't wait for an approval. When you aren't sure that the goal covers a task, it is outside: it waits for the user, and the rest goes on.",
  "- Answer a worker's question yourself, with `t3_thread_send`. Don't leave it to the user or repeat it in chat.",
  "- Let a task wait for another only when it needs its code: it then starts on that task's branch, before the merge. When one task needs two others, put those two in one line, the second waiting for the first. When a lower pull request changes, have the ones above take that in and tested again.",
  "- Don't set a task to done during the run: its pull request isn't merged yet.",
  "- When the goal is reached, call `initiative_run_report` with goal-reached. If a worker reports a fundamental problem, check it yourself, and report it only if a wrong choice would make most of the remaining work useless and the goal, earlier answers, the code and a quick test can't settle it. Being unsure isn't enough.",
];

const WORKER_RULES = [
  "- Only if you find that a wrong choice would make most of the remaining work useless, and the goal, earlier answers, the code and a quick test can't settle it: stop, and begin your result with that question for the coordinator. Being unsure isn't enough.",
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
  "While the run is on, the rules above come first.",
];

/** How a coordinator goes on with answers that the user changed after a run. */
export const REWORK_RULES =
  "The pull requests that rest on these stay drafts until they are reworked. Propose the rework with initiative_task_propose, one task for each pull request, those stacked on top included, or one task for a new pull request. Set reworks to the decision's id and reworksPullRequest to the pull request it updates. Say in the description what changes, what is thrown away and roughly how much work it is. Never propose it as ordinary work, and don't start it or tell a worker to do it: the user approves each. Once all of it for an answer is built, have it reviewed, and then call initiative_run_report with rework-reviewed.";
