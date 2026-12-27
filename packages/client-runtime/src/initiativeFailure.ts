import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type InitiativeBlockingWorker, InitiativeError } from "@t3tools/contracts/initiative";
import { InitiativeRunError } from "@t3tools/contracts/initiativeRun";
import { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";

import { errorDisplayMessage } from "./errors/translatable.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "./rpc/client.ts";

const MAX_CAUSES = 10;
/** What the name of an error type looks like. Anything else could be text from the error. */
const ERROR_TYPE = /^[\w.$~/-]{1,100}$/;

export type InitiativeAction =
  | "create"
  | "pause"
  | "resume"
  | "archive"
  | "unarchive"
  | "delete"
  | "save-instructions"
  | "save-memory"
  | "create-task"
  | "save-task"
  /** Move, finish, cancel, reopen or unlink. */
  | "change-task"
  /** Approve, withdraw or send back. */
  | "change-plan"
  | "set-worker-limit"
  /** Answer, finish, close, reopen or mark ready. */
  | "interview"
  /** Start or stop autonomous mode, or skip its first questions. */
  | "run"
  | "mark-seen";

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
const isInitiativeTaskError = Schema.is(InitiativeTaskError);
const isInitiativeRunError = Schema.is(InitiativeRunError);
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** The type alone, as an error's text can hold secrets. Only an initiative error's is T3 Code's own. */
function describeError(error: unknown): string {
  if (!(error instanceof Error) || typeof error.name !== "string" || !ERROR_TYPE.test(error.name)) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- copied reports are always in English
    return "Unknown error";
  }
  // By name, because an error's cause arrives from the server as a plain `Error`.
  return error.name === "InitiativeError" ||
    error.name === "InitiativeTaskError" ||
    error.name === "InitiativeRunError"
    ? `${error.name}: ${error.message}`
    : error.name;
}

function describeCauses(error: unknown): string {
  const lines = [describeError(error)];
  const seen = new Set([error]);
  let current = error;
  while (Predicate.hasProperty(current, "cause") && lines.length <= MAX_CAUSES) {
    current = current.cause;
    if (current == null || seen.has(current)) break;
    seen.add(current);
    lines.push(`Caused by: ${describeError(current)}`);
  }
  return lines.join("\n");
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

/** Whether the server may have done some or all of it, however well the failure is explained. */
export function mayHaveTakenEffect(cause: Cause.Cause<unknown>): boolean {
  if (isLostReply(cause)) return true;
  const error = Cause.squash(cause);
  if (isInitiativeError(error) || isInitiativeTaskError(error) || isInitiativeRunError(error)) {
    return error.reason === "failed";
  }
  return !isUnavailable(error) && !isAuthorizationError(error);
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
    case "save-task":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether your changes were saved. After reconnecting, check them and save again.",
        ),
      );
    case "create-task":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether the task was saved. After reconnecting, save again. It won't be added twice.",
        ),
      );
    case "change-task":
    case "change-plan":
      return m(
        msg(
          "The connection was lost before T3 Code knew the result. After reconnecting, check the task list.",
        ),
      );
    case "interview":
      return m(
        msg(
          "The connection was lost before T3 Code knew the result. After reconnecting, check the interview.",
        ),
      );
    case "run":
      return m(
        msg(
          "The connection was lost before T3 Code knew the result. After reconnecting, check whether autonomous mode is on.",
        ),
      );
    case "set-worker-limit":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether the limit was saved. After reconnecting, check it.",
        ),
      );
    case "mark-seen":
      return m(
        msg(
          "The connection was lost before T3 Code knew whether the board was marked as seen. After reconnecting, check it.",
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
  if (isInitiativeError(error) || isInitiativeTaskError(error) || isInitiativeRunError(error)) {
    const unexpected = error.reason === "failed" && error.cause !== undefined;
    return {
      kind: unexpected ? "unexpected" : "known",
      message: error.message,
      workers: isInitiativeError(error) ? (error.workers ?? []) : [],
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
