import * as Schema from "effect/Schema";

import { IsoDateTime, RunId, ThreadId } from "./baseSchemas.ts";

export const InitiativeWorkerStagesInput = Schema.Struct({ initiativeId: ThreadId });

/** The kind of work that the agent of an unfinished run reported last. */
export const InitiativeWorkerStage = Schema.Struct({
  runId: RunId,
  /** Any text: a newer server may send a phase that this version doesn't know. */
  phase: Schema.String,
  startedAt: IsoDateTime,
});
export type InitiativeWorkerStage = typeof InitiativeWorkerStage.Type;
