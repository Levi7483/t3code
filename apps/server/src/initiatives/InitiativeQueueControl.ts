import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  InitiativeQueueHistoryResult,
  InitiativeQueueLiftInput,
} from "@t3tools/contracts/initiativeQueue";
import type { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ControlRequest } from "./queueControls.ts";

export interface QueueControlResult {
  readonly applied: boolean;
  readonly message: string;
  readonly running: number;
  readonly replayed?: true;
}

export class InitiativeQueueControl extends Context.Service<
  InitiativeQueueControl,
  {
    readonly control: (
      input: ControlRequest & { readonly initiativeId: ThreadId; readonly requestId: string },
    ) => Effect.Effect<QueueControlResult, InitiativeTaskError>;
    readonly lift: (input: InitiativeQueueLiftInput) => Effect.Effect<void, InitiativeTaskError>;
    readonly history: (
      initiativeId: ThreadId,
    ) => Effect.Effect<InitiativeQueueHistoryResult, InitiativeTaskError>;
  }
>()("t3/initiatives/InitiativeQueueControl") {}

export const layer = Layer.succeed(
  InitiativeQueueControl,
  InitiativeQueueControl.of({
    control: () => Effect.succeed({ applied: true, message: "", running: 0 }),
    lift: () => Effect.void,
    history: () => Effect.succeed({ actions: [] }),
  }),
);
