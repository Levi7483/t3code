import type { InitiativeQueueControls } from "@t3tools/contracts/initiativeQueue";

export interface ControlRequest {
  readonly action: "hold" | "resume" | "set-limit" | "continue";
  readonly reason: string;
  readonly limit?: number | undefined;
  readonly until?: string | undefined;
  /** The stop that the coordinator read. */
  readonly stoppedAt?: string | undefined;
}

export interface ControlFacts {
  readonly halt: "paused" | "archived" | null;
  /** Anything but two failed workers counts as the user's, also what isn't known. */
  readonly stop: {
    readonly kind: "user" | "two-failures";
    readonly reason: string | null;
    readonly at: string;
  } | null;
  readonly userLimit: number;
  readonly controls: Pick<InitiativeQueueControls, "limit" | "hold">;
  /** The coordinator continued, and the user hasn't since. */
  readonly isContinueUsed: boolean;
  readonly isRunWorking: boolean;
  readonly isAtFirstQuestions: boolean;
  readonly now: string;
}

/** Why the coordinator may not make this change, or null when it may. */
export const decideControl = (_facts: ControlFacts, _request: ControlRequest): string | null =>
  null;
