import type { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * Saves something with a command: both or neither. `save` runs in the command's transaction under
 * its thread's lock, so it may only read and write SQL, never dispatch or take a thread's lock.
 * It names its command because a dispatch can start others in the same fiber.
 */
export const SaveWithCommand = Context.Reference<
  { readonly commandId: CommandId; readonly save: Effect.Effect<void, unknown> } | undefined
>("t3/orchestration-v2/SaveWithCommand", { defaultValue: () => undefined });
