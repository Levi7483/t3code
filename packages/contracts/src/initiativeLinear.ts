import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

export const InitiativeLinearSubscribeInput = Schema.Struct({ initiativeId: ThreadId });

export const InitiativeLinearStatus = Schema.Struct({
  /** Whether the initiative's agents may change Linear through T3. */
  agentWritesAllowed: Schema.Boolean,
  project: Schema.Null,
});

export const InitiativeLinearSetAgentWritesInput = Schema.Struct({
  initiativeId: ThreadId,
  allowed: Schema.Boolean,
});
export type InitiativeLinearSetAgentWritesInput = typeof InitiativeLinearSetAgentWritesInput.Type;

export class InitiativeLinearError extends Schema.TaggedError<InitiativeLinearError>()(
  "InitiativeLinearError",
  {
    /** Never add a value: clients already shipped fail to read an error with an unknown one. */
    reason: Schema.Literals([
      "not-found",
      "archived",
      "already-linked",
      "repo-linked",
      "link-changed",
      "linear",
      "failed",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
