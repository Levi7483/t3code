import type { InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

export interface InitiativeWorkerActivity {
  /** What it is known to be doing, and since when as an ISO time. Null while that is unknown. */
  readonly stage: {
    readonly phase: Exclude<InitiativeWorkPhase, "other">;
    readonly startedAt: string;
  } | null;
  readonly waitsFor:
    | { readonly kind: "tests"; readonly ahead: number }
    | { readonly kind: "reviewers" | "helpers"; readonly count: number }
    | { readonly kind: "background" }
    | null;
}

export function initiativeWorkerActivity(
  _worker: OrchestrationV2ThreadShell,
  _family: ReadonlyArray<OrchestrationV2ThreadShell>,
  _reported: ReadonlyArray<InitiativeWorkerStage>,
): InitiativeWorkerActivity {
  return { stage: null, waitsFor: null };
}
