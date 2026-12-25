import * as Schema from "effect/Schema";

import { CommandId, IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/** Limits count JavaScript string length. */
export const INITIATIVE_NAME_MAX_CHARS = 200;
export const INITIATIVE_GOAL_MAX_CHARS = 4_000;
export const INITIATIVE_INSTRUCTIONS_MAX_CHARS = 16_000;
/** How much of MEMORY.md an agent session starts with. */
export const INITIATIVE_MEMORY_CONTEXT_CHARS = 8_000;
export const INITIATIVE_MEMORY_MAX_CHARS = 100_000;

export const InitiativeStatus = Schema.Literals(["active", "paused", "archived"]);
export type InitiativeStatus = typeof InitiativeStatus.Type;

export const Initiative = Schema.Struct({
  /** The coordinator's thread id. */
  id: ThreadId,
  projectId: ProjectId,
  name: Schema.String,
  goal: Schema.String,
  status: InitiativeStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Initiative = typeof Initiative.Type;

export const InitiativeListInput = Schema.Struct({});
export type InitiativeListInput = typeof InitiativeListInput.Type;

export const InitiativeListResult = Schema.Struct({ initiatives: Schema.Array(Initiative) });
export type InitiativeListResult = typeof InitiativeListResult.Type;

export const InitiativeDetails = Schema.Struct({
  id: ThreadId,
  instructions: Schema.String,
  memory: Schema.String,
  /** SHA-256 hex of the memory text. */
  memoryRevision: Schema.String,
});
export type InitiativeDetails = typeof InitiativeDetails.Type;

export const InitiativeCreateInput = Schema.Struct({
  /** Chosen by the client, like `thread.create`. */
  id: ThreadId,
  commandId: CommandId,
  projectId: ProjectId,
  /** Unchecked here so the server can refuse it with a message. */
  name: Schema.String,
  goal: Schema.String,
  modelSelection: ModelSelection,
});
export type InitiativeCreateInput = typeof InitiativeCreateInput.Type;

export const InitiativeIdInput = Schema.Struct({ id: ThreadId });
export type InitiativeIdInput = typeof InitiativeIdInput.Type;

export const InitiativeSetInstructionsInput = Schema.Struct({
  id: ThreadId,
  instructions: Schema.String,
});
export type InitiativeSetInstructionsInput = typeof InitiativeSetInstructionsInput.Type;

export const InitiativeSaveMemoryInput = Schema.Struct({
  id: ThreadId,
  text: Schema.String,
  expectedRevision: Schema.String,
});
export type InitiativeSaveMemoryInput = typeof InitiativeSaveMemoryInput.Type;

export const InitiativeChangeStatusInput = Schema.Struct({
  id: ThreadId,
  action: Schema.Literals(["pause", "resume", "archive", "unarchive"]),
});
export type InitiativeChangeStatusInput = typeof InitiativeChangeStatusInput.Type;

/** A worker that keeps an initiative from stopping. */
export const InitiativeBlockingWorker = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  /** It is not running, but holds a message that would start it again. */
  hasQueuedMessage: Schema.Boolean,
});
export type InitiativeBlockingWorker = typeof InitiativeBlockingWorker.Type;

export class InitiativeError extends Schema.TaggedError<InitiativeError>()("InitiativeError", {
  reason: Schema.Literals([
    "invalid",
    "too-long",
    "memory-changed",
    "not-found",
    "wrong-status",
    "failed",
  ]),
  message: Schema.String,
  /** Set only for an unexpected failure. Clients offer to copy it. */
  cause: Schema.optional(Schema.Defect()),
  /** The workers in the way of a pause or archive. Older servers omit it. */
  workers: Schema.optional(Schema.Array(InitiativeBlockingWorker)),
}) {}
