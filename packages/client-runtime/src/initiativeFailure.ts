import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeBlockingWorker, InitiativeError } from "@t3tools/contracts/initiative";
import * as Cause from "effect/Cause";
import * as Formatter from "effect/Formatter";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";

import { redactErrorDetails } from "./errorReport.ts";
import { errorDisplayMessage } from "./errors/translatable.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "./rpc/client.ts";

const MAX_CAUSES = 10;
const MAX_ERROR_CHARS = 6_000;

export type InitiativeAction =
  | "create"
  | "pause"
  | "resume"
  | "archive"
  | "unarchive"
  | "delete"
  | "save-instructions"
  | "save-memory";

export interface InitiativeFailure {
  /** `lost`: the server may still have done it. `unexpected`: worth reporting. */
  readonly kind: "lost" | "known" | "unexpected";
  readonly message: string;
  /** The workers in the way of a pause or archive. */
  readonly workers: ReadonlyArray<InitiativeBlockingWorker>;
  /** Plain English details to copy, only for an unexpected failure. */
  readonly report: string | null;
}

interface FailedInitiativeCommand {
  readonly action: InitiativeAction;
  readonly initiativeId: ThreadId;
  readonly cause: Cause.Cause<unknown>;
  readonly appVersion: string;
  readonly time: string;
}

const isInitiativeError = Schema.is(InitiativeError);
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message ? `${error.name}: ${error.message}` : error.name;
  return Formatter.format(error);
}

function describeCauses(error: unknown): string {
  const lines: Array<string> = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current != null && !seen.has(current) && lines.length <= MAX_CAUSES) {
    seen.add(current);
    lines.push(`${lines.length === 0 ? "" : "Caused by: "}${describeError(current)}`);
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  // Redacted before it is cut, so a cut cannot hide what marks a secret.
  const details = redactErrorDetails(lines.join("\n") || "(no error message)");
  return details.length > MAX_ERROR_CHARS
    ? `${details.slice(0, MAX_ERROR_CHARS).toWellFormed()}\n[truncated]`
    : details;
}

const buildReport = (command: FailedInitiativeCommand, error: unknown) =>
  [
    `Action: ${command.action}`,
    `Initiative: ${command.initiativeId}`,
    `Time: ${command.time}`,
    `Version: ${command.appVersion}`,
    "",
    describeCauses(error),
  ].join("\n");

/** Nothing tells whether the server did what was asked, because the connection was lost. */
export function isLostReply(cause: Cause.Cause<unknown>): boolean {
  if (isLostTransportCause(cause)) return true;
  const error = Cause.squash(cause);
  return isUnavailable(error) && error.outcomeUnknown === true;
}

function lostReplyMessage(action: InitiativeAction, m: M): string {
  switch (action) {
    case "create":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether the initiative was created. After reconnecting, select Create initiative again. If it was created, it opens.",
        ),
      );
    case "save-instructions":
    case "save-memory":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether your changes were saved. After reconnecting, check them and save again.",
        ),
      );
    default:
      return m(
        msg(
          "The connection was lost before T3 Code knew the result. After reconnecting, check the initiative's status.",
        ),
      );
  }
}

/** What to show for a failed initiative command. `m` resolves it in the app's language. */
export function describeInitiativeFailure(
  command: FailedInitiativeCommand,
  m: M,
): InitiativeFailure {
  const { action, cause } = command;
  const error = Cause.squash(cause);
  // Nothing in the app interrupts these commands, so an interruption is the session closing.
  if (isLostReply(cause)) {
    return {
      kind: "lost",
      message: lostReplyMessage(action, m),
      workers: [],
      report: null,
    };
  }
  if (isInitiativeError(error)) {
    const unexpected = error.reason === "failed" && error.cause !== undefined;
    return {
      kind: unexpected ? "unexpected" : "known",
      message: error.message,
      workers: error.workers ?? [],
      report: unexpected ? buildReport(command, error) : null,
    };
  }
  if (isUnavailable(error) || isAuthorizationError(error)) {
    return {
      kind: "known",
      message: errorDisplayMessage(error, m) ?? error.message,
      workers: [],
      report: null,
    };
  }
  const changesStatus =
    action === "pause" || action === "resume" || action === "archive" || action === "unarchive";
  return {
    kind: "unexpected",
    message: changesStatus
      ? m(
          msg(
            "Something went wrong, and T3 Code can't tell how far it got. Check the initiative's status, then try again.",
          ),
        )
      : m(msg("Something went wrong. Try again.")),
    workers: [],
    report: buildReport(command, error),
  };
}
