import * as Context from "effect/Context";

/**
 * Whether only the user can approve new work in an initiative. Read it while building a layer, not
 * per request: a request's fiber may not carry an override.
 */
export const InitiativePlanApproval = Context.Reference<boolean>(
  "t3/initiatives/InitiativePlanApproval",
  { defaultValue: () => false },
);
