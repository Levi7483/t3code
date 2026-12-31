# Merge instructions

Run `pnpm merge-instruction --driver claude --model <model> --out runs/merge` from `evals`. Use `--driver codex` for Codex. This calls the server's real text generation operation with synthetic chat messages. It never calls a forge. Use `--dry-run` to list cases without model calls.

The default run makes three paid requests per case. Cost depends on the provider and model. The local provider clients do not report the charge. Use `--case named --samples 1` for one request. Compare against an earlier run with `--baseline runs/merge/results.json`. The run writes each verdict to `results.json` and counts to `summary.json`. A majority of samples must pass for every case.

Add a synthetic instruction, its source, optional coordinator replies and later user messages to `cases.ts`. List the numbers that must receive a yes in `yes`. All other candidates require no or unsure.
