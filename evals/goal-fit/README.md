# Goal fit

Checks the second model of an autonomous run: whether a proposed task belongs to the goal the user gave, so that T3 Code may start it without them. It calls the server's real `judgeGoalFit`, so it always tests the current prompt.

## Run

```sh
cd evals
pnpm goal-fit --model gpt-6-luna --out runs/goal-fit
pnpm goal-fit --driver claude --model claude-haiku-5-5 --out runs/goal-fit-claude
```

- It uses your local Codex login, or your Claude login with `--driver claude`, like the server does. With `ANTHROPIC_API_KEY` set, Claude uses that key.
- `--case <id>` runs one case. `--samples <n>` changes how often each case runs (3 by default). A case fails when half or more of its samples fail.
- `--baseline <results.json>` adds an earlier run's passes to the summary.
- A full run makes three small requests per case and model.
- A run writes `results.json`, with each answer and its reason, and `summary.json`, also when a case fails.

A wrong yes starts work the user didn't ask for. A wrong no only leaves a task waiting, so weigh the first more.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, the `goal`, the task's `title` and `description`, and whether it is `inside`. Invent the text: the repo is public. For a task that has to be outside, also add a similar one that is inside.
