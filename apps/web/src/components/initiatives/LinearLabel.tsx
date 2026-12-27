import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import { msg, useMessages } from "gt-react";

import { LINEAR_MARK_LABELS } from "./InitiativeTaskInfo";

const OUTCOME_LABELS = {
  done: msg("Closed in Linear"),
  canceled: msg("Canceled in Linear"),
};

/** What Linear says about a task's issue, unless the user decided the task here. */
export const linearLabelOf = ({ linear, resolution }: InitiativeTask): string | null => {
  if (linear === undefined) return null;
  if (resolution === null && linear.outcome !== null) return OUTCOME_LABELS[linear.outcome];
  return linear.mark === null ? null : LINEAR_MARK_LABELS[linear.mark];
};

export function LinearLabel({ task }: { readonly task: InitiativeTask }) {
  const m = useMessages();
  const label = linearLabelOf(task);
  return label === null ? null : <span className="text-muted-foreground">{m(label)}</span>;
}
