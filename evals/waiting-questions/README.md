# Waiting questions

Checks whether the text generation model notices that an agent stopped with a question it only wrote in its reply, and whether it leaves finished reports alone. It calls the server's real `findWaitingQuestions`, so it always tests the current prompt.

## Run

```sh
cd evals
pnpm waiting-questions --model gpt-6-luna --out runs/waiting
pnpm waiting-questions --driver claude --model claude-haiku-5-5 --out runs/waiting-claude
pnpm waiting-questions --model gpt-6-luna --out runs/waiting-new --baseline runs/waiting/results.json
```

- It uses your local Codex login, or your Claude login with `--driver claude`, like the server does.
- `--case <id>` runs one case. `--samples <n>` changes how often each case runs (3 by default). A case fails when half or more of its samples fail.
- A full run makes three small requests per case and model.
- A run writes `results.json` (the questions found and what is wrong with them) and `summary.json`, also when a case fails.

The grader checks whether a question was found, how many, that each ends with a question mark and names its subject, and which choices the first one has. A case can also name the choices of the first question by pattern (`offers`: all of them, one label each, no others), and what it or its context must say (`mentions`). Read the wording in `results.json` yourself.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, the agent's `finalReply`, optional `earlierReplies` (oldest first) and what is `expected`. Invent the text: the repo is public, so never paste a real reply. For a question that already shows, list it in `shownQuestions`, and put the positions of those the reply settles in `settled`. For a missed question also add a control, a similar reply that isn't waiting. For a worker whose coordinator can settle some questions, set `hasCoordinator`, and `forCoordinator` in `expected` when the coordinator should get them.
