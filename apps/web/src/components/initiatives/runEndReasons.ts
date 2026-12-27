import type { InitiativeRunEndReason } from "@t3tools/contracts/initiativeRun";
import { msg } from "gt-react";

export const RUN_END_REASONS: Record<InitiativeRunEndReason, string> = {
  "goal-reached": msg("The run ended because the goal was reached."),
  "nothing-left": msg("The run ended because the agents could do nothing more."),
  "end-time": msg("The run ended at the time you set."),
  user: msg("You stopped the run."),
  archived: msg("The run ended because its chat was archived."),
  "workers-failed": msg("The run ended because workers kept failing."),
  bypassed: msg(
    "The run ended because a pull request was marked ready or merged before the interview.",
  ),
  fundamental: msg("The run ended because it couldn't go on without your answer."),
};
