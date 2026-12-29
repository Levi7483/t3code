import { InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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
  ],
};

const MemoryReadTool = Tool.make("initiative_memory_read", {
  ...shared,
  description:
    "Read this initiative's MEMORY.md. Use it when the memory you started with was cut, or may have changed.",
  parameters: Schema.Struct({
    offset: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: "Character to start at. Pass nextOffset to read on.",
      }),
    ),
  }),
  success: Schema.Struct({
    text: Schema.String,
    totalCharacters: Schema.Int,
    nextOffset: Schema.optionalKey(Schema.Int),
  }),
})
  .annotate(Tool.Title, "Read initiative memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInInitiative);

const MemoryWriteTool = Tool.make("initiative_memory_write", {
  ...shared,
  description:
    "Save a lasting requirement, decision, preference or pitfall to this initiative's MEMORY.md for later workers. Not for details of the current task. Pass replaces to correct or delete an existing note.",
  parameters: Schema.Struct({
    text: Schema.String.annotate({
      description: "The note, added on a new line. With replaces, empty text deletes the passage.",
    }),
    replaces: Schema.optionalKey(
      Schema.String.annotate({
        description: "The exact passage to replace. It must occur once.",
      }),
    ),
  }),
  success: Schema.Struct({ characters: Schema.Int }),
})
  .annotate(Tool.Title, "Update initiative memory")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInInitiative);

const PhaseTool = Tool.make("initiative_phase", {
  ...shared,
  description:
    "Say what kind of work this turn is mainly for, so the user sees where tokens go. Call it once in every turn, together with your first other tool call: a new message starts a new turn, and an earlier call doesn't count for it. Call it again only if the turn takes on a second job: it then counts as mixed. Only the thread's main agent calls it, not its built-in subagents.",
  parameters: Schema.Struct({
    phase: InitiativeWorkPhase.annotate({
      description:
        "fixing: correcting work that a review, a check or the user found wrong. testing: only when testing is the job. Testing your own change belongs to implementation or fixing.",
    }),
  }),
  success: Schema.Struct({ saved: Schema.Literal(true) }),
})
  .annotate(Tool.Title, "Name this turn's kind of work")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  // Loaded up front: finding it first would cost a request in every turn.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForWorkers);

export const InitiativeToolkit = Toolkit.make(MemoryReadTool, MemoryWriteTool, PhaseTool);
