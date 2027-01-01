import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { InitiativeQueueAction } from "@t3tools/contracts/initiativeQueue";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { TaskHold } from "@t3tools/shared/initiativeHolds";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as InitiativeQueueControl from "../../../initiatives/InitiativeQueueControl.ts";
import * as InitiativeStore from "../../../initiatives/InitiativeStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    InitiativeStore.InitiativeStore,
    InitiativeQueueControl.InitiativeQueueControl,
  ],
};

const Who = Schema.Literals(["user", "coordinator", "t3"]);

const QueueReadTool = Tool.make("initiative_queue_read", {
  ...shared,
  description:
    "Read this initiative's queue: the user's worker limit and yours, how many workers run, what holds the queue and who can clear it, why each approved task waits, and the latest actions. Changes nothing.",
  parameters: Schema.Struct({
    offset: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: "Queued task to start at. Pass nextOffset to read on.",
      }),
    ),
  }),
  success: Schema.Struct({
    limit: Schema.Struct({
      user: Schema.Int,
      coordinator: Schema.NullOr(Schema.Int),
      inEffect: Schema.Int,
    }),
    running: Schema.NullOr(Schema.Int),
    holders: Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        by: Who,
        clearedBy: Schema.Array(Who),
        reason: Schema.String,
        since: Schema.optionalKey(IsoDateTime),
      }),
    ),
    stoppedAt: Schema.NullOr(IsoDateTime),
    queued: Schema.Array(
      Schema.Struct({
        id: InitiativeTaskId,
        title: Schema.String,
        starting: Schema.optionalKey(Schema.Literal(true)),
        hold: Schema.optionalKey(TaskHold),
        problem: Schema.optionalKey(Schema.String),
      }),
    ),
    queuedTotal: Schema.Int,
    nextOffset: Schema.optionalKey(Schema.Int),
    actions: Schema.Array(InitiativeQueueAction),
    note: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Title, "Read the initiative's queue")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

const QueueControlTool = Tool.make("initiative_queue_control", {
  ...shared,
  description:
    "Slow this initiative's queue down, or undo that. hold: start no new worker. resume: end your own hold. set-limit: run fewer workers at once than the user allows. continue: go on after two workers in a row failed, once you fixed the cause; a second time only the user can. Running workers go on. It can't clear what the user paused, stopped or limited. applied is false when it was refused, and message says why.",
  parameters: Schema.Struct({
    action: Schema.Literals(["hold", "resume", "set-limit", "continue"]),
    reason: Schema.String.annotate({
      description: "Why, for the user, at most 500 characters. For continue, what you fixed.",
    }),
    requestId: OrchestratorMcpClientRequestId.annotate({
      description:
        "A new id for each change. To try a failed call again, send the same id: nothing is applied twice.",
    }),
    limit: Schema.optionalKey(
      Schema.Number.annotate({ description: "set-limit: from 1 to the user's limit." }),
    ),
    until: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "hold: when it ends by itself, like 2027-01-01T18:00:00Z. Needed during an autonomous run.",
      }),
    ),
    stoppedAt: Schema.optionalKey(
      Schema.String.annotate({ description: "continue: stoppedAt from initiative_queue_read." }),
    ),
  }),
  success: Schema.Struct({
    ...InitiativeQueueControl.QueueControlResult.fields,
    /** The first answer to this requestId. Nothing was applied again. */
    replayed: Schema.optionalKey(Schema.Literal(true)),
  }),
})
  .annotate(Tool.Title, "Control the initiative's queue")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForCoordinator);

/** For the coordinator alone. Neither tool approves a task, or clears what the user set. */
export const InitiativeQueueToolkit = Toolkit.make(QueueReadTool, QueueControlTool);
