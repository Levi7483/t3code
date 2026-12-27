import type { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * What must still hold when the thread is locked for this command. Otherwise the command fails with
 * `OrchestratorDispatchConditionError` and leaves no receipt, so its ID can be used again. The
 * check must not dispatch, or wait for a turn. The command ID keeps it off other commands that
 * start from the same fiber.
 */
export const DispatchCondition = Context.Reference<
  { readonly commandId: CommandId; readonly holds: Effect.Effect<boolean> } | undefined
>("t3/orchestration-v2/DispatchCondition", { defaultValue: () => undefined });
