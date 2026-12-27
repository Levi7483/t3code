import type { InitiativeRunEndReason } from "@t3tools/contracts/initiativeRun";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as InitiativeRunStore from "./InitiativeRunStore.ts";

interface RunEnd {
  readonly reason: InitiativeRunEndReason;
  readonly detail: string | null;
}

/** Whether the run still works, so that its rules count. */
export const isRunWorking = ({ state }: Pick<InitiativeRunStore.StoredRun, "state">) =>
  state === "first-questions" || state === "running";

/**
 * What has to end a run that still works, whether or not T3 got to ending it. Nothing new may start
 * from then on, so what starts work asks this in the transaction it saves in.
 */
export const readDueEnd = Effect.fnUntraced(function* (
  runs: Pick<InitiativeRunStore.InitiativeRunStore["Service"], "decisions">,
  run: InitiativeRunStore.StoredRun,
): Effect.fn.Return<
  RunEnd | null,
  Effect.Error<ReturnType<InitiativeRunStore.InitiativeRunStore["Service"]["decisions"]>>
> {
  if (run.endsAt !== null && Date.parse(run.endsAt) <= (yield* Clock.currentTimeMillis)) {
    return { reason: "end-time", detail: null };
  }
  const problem = (yield* runs.decisions(run.runId)).find(
    ({ kind, important, createdAt }) =>
      kind === "problem" && important && createdAt > run.activeSince,
  );
  return problem === undefined ? null : { reason: "bypassed", detail: problem.question };
});
