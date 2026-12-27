import * as Context from "effect/Context";

/**
 * Whether the user can approve tasks, and T3 Code then starts them. Read when a layer is built,
 * so it can't change while the server runs.
 */
export const InitiativePlanApproval = Context.Reference<boolean>(
  "t3/initiatives/InitiativePlanApproval",
  { defaultValue: () => false },
);
