import * as Context from "effect/Context";

/** Whether this server offers autonomous runs. Read when a layer is built. */
export const InitiativeRuns = Context.Reference<boolean>("t3/initiatives/InitiativeRuns", {
  defaultValue: () => false,
});
