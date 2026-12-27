import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as InitiativeStore from "./InitiativeStore.ts";

export const NEEDS_APPROVAL_MESSAGE =
  "Nothing was started. In an initiative, new work needs the user's approval in the app. Propose it with initiative_task_propose, then end your turn: T3 starts each task once the user approves it. A go-ahead in chat, memory or instructions doesn't count. Only a review of existing work may start directly, with role \"review\". To continue with an existing worker, use t3_thread_send.";

/** The only providers whose own agents T3 can switch off, so nothing starts without approval. */
export const COORDINATOR_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

export const COORDINATOR_PROVIDER_MESSAGE =
  "An initiative's coordinator can only run on Claude or Codex: with other providers, T3 Code can't keep work from starting without your approval. Choose a Claude or Codex model.";

export const membershipUnreadable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "T3 couldn't check whether this thread runs an initiative, so nothing was started. Try again.",
  });

/** Why this thread may not start new work itself, or null. Paused or archived comes first. */
export const startRefusal = (membership: InitiativeStore.InitiativeMembership | null) => {
  if (membership?.role !== "coordinator") return null;
  return membership.halt === null
    ? new OrchestratorMcpFailure({ code: "capability_denied", message: NEEDS_APPROVAL_MESSAGE })
    : new OrchestratorMcpFailure({
        code: "thread_not_sendable",
        message: InitiativeStore.INITIATIVE_HALT_MESSAGES[membership.halt],
      });
};

/** Does nothing while plan approval is off. */
export const refuseUnapprovedStart = Effect.fn("coordinatorStartGate.refuseUnapprovedStart")(
  function* (threadId: ThreadId | undefined) {
    const initiatives = yield* InitiativeStore.InitiativeStore;
    if (!initiatives.planApproval || threadId === undefined) return;
    const refusal = startRefusal(
      yield* initiatives.membershipOf(threadId).pipe(Effect.mapError(membershipUnreadable)),
    );
    if (refusal !== null) return yield* refusal;
  },
);

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

/** The refusal `scheduledStartGuard` put in the error, if that is what failed. */
export const scheduledStartRefusal = ({ cause }: ScheduledTaskError) =>
  isOrchestratorMcpFailure(cause) ? cause : undefined;

/** The same for a scheduled task that would open a thread, with the refusal as `cause`. */
export const scheduledStartGuard = (threadId: ThreadId | undefined) =>
  refuseUnapprovedStart(threadId).pipe(
    Effect.mapError((cause) => new ScheduledTaskError({ message: cause.message, cause })),
  );
