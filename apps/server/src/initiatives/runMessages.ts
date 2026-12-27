import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { InitiativeRunId } from "@t3tools/contracts/initiativeRun";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { willResumeAfterLimit } from "../orchestration-v2/usageLimitRecovery.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InitiativeStore from "./InitiativeStore.ts";

/** A refused command's ID stays refused, so each retry has its own. */
const MAX_ATTEMPTS = 5;

interface RunMessage {
  readonly runId: InitiativeRunId;
  /** Names this message within the run. Only the first message with a key is ever sent. */
  readonly key: string;
  /** The coordinator, or a thread below it. */
  readonly threadId: ThreadId;
  readonly text: string;
  /** The short line that the user sees in the thread. */
  readonly summary: string;
}

/** What T3 itself tells the agents of an autonomous run. */
export class RunMessages extends Context.Service<
  RunMessages,
  {
    /**
     * Sends the message after the thread's current turn, unless it was already sent, also before
     * a restart. `later`: nothing was sent, so call it again; nothing else does. `refused`: the
     * thread can't get it, now or later.
     */
    readonly tell: (message: RunMessage) => Effect.Effect<"sent" | "later" | "refused">;
  }
>()("t3/initiatives/runMessages") {}

const make = Effect.gen(function* () {
  const store = yield* InitiativeStore.InitiativeStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  /** Whether T3 still goes on with its last turn, which a new message would replace. */
  const isOwedTurn = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    if (latest === null) return false;
    if (yield* orchestrator.restartContinuationPending(latest)) return true;
    return (
      latest.status === "failed" &&
      (yield* willResumeAfterLimit(projections, threadId, yield* serverSettings.getSettings))
    );
  });

  const tell: RunMessages["Service"]["tell"] = Effect.fn("RunMessages.tell")(
    function* ({ runId, key, threadId, text, summary }) {
      const first = `initiative-run:${runId}:${key}`;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const commandId = CommandId.make(attempt === 0 ? first : `${first}:retry-${attempt}`);
        const receipt = yield* receipts.getByCommandId(commandId);
        if (Option.isSome(receipt)) {
          if (receipt.value.status === "accepted") return "sent";
          continue;
        }
        const membership = yield* store.membershipOf(threadId);
        if (membership === null) return "refused";
        if (membership.halt !== null || (yield* isOwedTurn(threadId))) return "later";
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make(`message:${commandId}`),
          text,
          notification: { source: { kind: "system" }, outcome: "updated", summary },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        return "sent";
      }
      return "refused";
    },
    (effect, { runId, key, threadId }) =>
      Effect.catchCause(effect, (cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not send a message of an autonomous run", {
              runId,
              key,
              threadId,
              cause,
            }).pipe(Effect.as("later" as const)),
      ),
  );

  return RunMessages.of({ tell });
});

export const layer = Layer.effect(RunMessages, make);
