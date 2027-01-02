// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps these IDs pure.
import * as NodeCrypto from "node:crypto";
import type { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";

/** What a retry followed. Two failures with one key are the same failure. */
export interface SetupFailure {
  /** Letters and digits only. */
  readonly key: string;
  readonly message: string;
}

/**
 * Set around the one `prepared-run.retry` that an initiative's coordinator asked for, and not the
 * user. That retry leaves a notice in the worker's thread and owes the coordinator its result.
 * Nothing outside the server can set it, unlike a field on the command.
 */
export const CoordinatorSetupRetry = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly reason: string;
      /** Read under the worker's lock, after `DispatchCondition` has settled it. */
      readonly failure: Effect.Effect<SetupFailure>;
    }
  | undefined
>("t3/orchestration-v2/CoordinatorSetupRetryDispatch", { defaultValue: () => undefined });

const SIGNAL = "coordinator-retry:";

/** The ID also keeps what the retry followed, the only saved record of an earlier failure. */
export const setupRetryNoticeId = (runId: RunId, commandId: CommandId, failureKey: string) => {
  const request = NodeCrypto.createHash("sha256").update(commandId).digest("hex").slice(0, 12);
  return derive.runSignalTurnItem({ runId, signal: `${SIGNAL}${failureKey}:${request}` });
};

/**
 * Whether the coordinator asked for the setup that is under way. Every retry cancels the ending
 * before it, and the coordinator's leaves its notice at that same time.
 */
export const isCoordinatorsRetry = (
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
) => {
  const prefix = derive.runSignalTurnItem({ runId, signal: SIGNAL });
  const retriedAt = Math.max(
    ...turnItems.flatMap(({ status, updatedAt }) =>
      status === "cancelled" ? [DateTime.toEpochMillis(updatedAt)] : [],
    ),
  );
  return turnItems.some(
    ({ id, updatedAt }) => id.startsWith(prefix) && DateTime.toEpochMillis(updatedAt) >= retriedAt,
  );
};

/** What each of the coordinator's retries of this run followed. */
export const retriedFailureKeys = (
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<string> => {
  const prefix = derive.runSignalTurnItem({ runId, signal: SIGNAL });
  return turnItems.flatMap(({ id, type }) =>
    type === "system_notice" && id.startsWith(prefix)
      ? (/^[a-z0-9]+/.exec(id.slice(prefix.length)) ?? [])
      : [],
  );
};
