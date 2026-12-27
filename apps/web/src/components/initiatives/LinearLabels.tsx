import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import { msg, useMessages } from "gt-react";

import { LINEAR_MARK_LABELS } from "./InitiativeTaskInfo";

const OUTCOME_LABELS = {
  done: msg("Closed in Linear"),
  canceled: msg("Canceled in Linear"),
};

/** What Linear says about a task's issue. The user's own decision about the task goes first. */
export const linearLabelsOf = ({ linear, resolution }: InitiativeTask): ReadonlyArray<string> =>
  linear === undefined
    ? []
    : [
        ...(resolution === null && linear.outcome !== null ? [OUTCOME_LABELS[linear.outcome]] : []),
        ...(linear.mark === null ? [] : [LINEAR_MARK_LABELS[linear.mark]]),
      ];

export function LinearLabels({ task }: { readonly task: InitiativeTask }) {
  const m = useMessages();
  return linearLabelsOf(task).map((label) => (
    <span key={label} className="text-muted-foreground">
      {m(label)}
    </span>
  ));
}
