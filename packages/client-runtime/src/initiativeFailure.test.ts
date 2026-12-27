import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import { InitiativeTaskError } from "@t3tools/contracts/initiativeTask";
import * as Cause from "effect/Cause";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { describeInitiativeFailure } from "./initiativeFailure.ts";
import { EnvironmentRpcUnavailableError, scopeRequiredError } from "./rpc/client.ts";

const initiativeId = ThreadId.make("0198f2c4-7d1e-7a53-9c1b-2f6e8a4b5c3d");

const failure = (
  cause: Cause.Cause<unknown>,
  action: Parameters<typeof describeInitiativeFailure>[0]["action"] = "archive",
) =>
  describeInitiativeFailure(
    { action, initiativeId, cause, appVersion: "1.2.3", time: "2026-12-24T12:00:00.000Z" },
    mSource,
  );

const wire = Schema.toCodecJson(InitiativeError);
/** The error as a client gets it from the server. */
const received = (error: InitiativeError) =>
  Cause.fail(Schema.decodeSync(wire)(Schema.encodeSync(wire)(error)));
const taskWire = Schema.toCodecJson(InitiativeTaskError);
const receivedTask = (error: InitiativeTaskError) =>
  Cause.fail(Schema.decodeSync(taskWire)(Schema.encodeSync(taskWire)(error)));

const LOST =
  "The connection was lost before T3 Code knew the result. After reconnecting, check the initiative's status.";

describe("describeInitiativeFailure", () => {
  it.each([
    ["the session closing", Cause.interrupt()],
    [
      "the socket dropping",
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "socket closed",
            cause: new Error("socket closed"),
          }),
        }),
      ),
    ],
    [
      "an unanswered request",
      Cause.fail(
        new EnvironmentRpcUnavailableError({
          environmentId: "laptop",
          message: "Laptop disconnected.",
          outcomeUnknown: true,
        }),
      ),
    ],
  ])("says the result is unknown after %s", (_, cause) => {
    const notSaved =
      "The connection was lost before T3 Code knew whether your changes were saved. After reconnecting, check them and save again.";
    for (const [action, message] of [
      ["pause", LOST],
      [
        "create",
        "The connection was lost before T3 Code knew whether the initiative was created. After reconnecting, select Create initiative again. If it was created, it opens.",
      ],
      ["save-instructions", notSaved],
      ["save-memory", notSaved],
      ["save-task", notSaved],
      [
        "create-task",
        "The connection was lost before T3 Code knew whether the task was saved. After reconnecting, save again. It won't be added twice.",
      ],
      [
        "change-task",
        "The connection was lost before T3 Code knew the result. After reconnecting, check the task list.",
      ],
      [
        "mark-seen",
        "The connection was lost before T3 Code knew whether the board was marked as seen. After reconnecting, check it.",
      ],
    ] as const) {
      expect(failure(cause, action)).toEqual({ kind: "lost", message, workers: [], report: null });
    }
  });

  const blocked = "The initiative was not archived. It is still active.";
  const workers = [
    { id: ThreadId.make("dates"), title: "Fix time zones", hasQueuedMessage: false },
    { id: ThreadId.make("notes"), title: "Write the release notes", hasQueuedMessage: true },
  ];
  it.each([
    {
      failed: "a request that was never sent",
      cause: Cause.fail(
        new EnvironmentRpcUnavailableError({
          environmentId: "laptop",
          message: "Laptop is not connected.",
        }),
      ),
      message: "Laptop is not connected.",
      workers: [],
    },
    {
      failed: "a missing permission",
      cause: Cause.fail(scopeRequiredError(AuthOrchestrationOperateScope)),
      message: "This connection requires orchestration:operate.",
      workers: [],
    },
    {
      failed: "a refusal",
      cause: received(
        new InitiativeError({ reason: "invalid", message: "Enter a name for the initiative." }),
      ),
      message: "Enter a name for the initiative.",
      workers: [],
    },
    {
      failed: "a refused task",
      cause: receivedTask(
        new InitiativeTaskError({
          reason: "wrong-status",
          message: "This initiative is archived. Unarchive it to continue.",
        }),
      ),
      message: "This initiative is archived. Unarchive it to continue.",
      workers: [],
    },
    {
      failed: "an archive that workers block",
      cause: received(new InitiativeError({ reason: "failed", message: blocked, workers })),
      message: blocked,
      workers,
    },
    {
      failed: "a blocked archive on a server that names no workers",
      cause: received(new InitiativeError({ reason: "failed", message: blocked })),
      message: blocked,
      workers: [],
    },
  ])("shows $failed as it is, with nothing to report", ({ cause, message, workers }) => {
    expect(failure(cause)).toEqual({ kind: "known", message, workers, report: null });
  });

  /** Stands for a secret in the texts below. */
  const SECRET = /hunter2|swordfish/;

  it("reports T3 Code's own messages and only the types of the other errors", () => {
    const message = "The initiative was not archived. It is still active. Try again.";
    const notSaved = new InitiativeError({
      reason: "failed",
      message: "Could not save the initiative.",
      cause: new SqlError.SqlError({
        reason: new SqlError.ConstraintError({
          message: "INSERT INTO initiatives VALUES ('swordfish')",
          cause: new Error("CHECK constraint failed: hunter2"),
        }),
      }),
    });
    const shown = failure(
      received(new InitiativeError({ reason: "failed", message, cause: notSaved, workers })),
    );
    expect({ ...shown, report: null }).toEqual({
      kind: "unexpected",
      message,
      workers,
      report: null,
    });
    expect(shown.report).not.toMatch(SECRET);
    expect(shown.report?.split("\n")).toEqual([
      "Action: archive",
      `Initiative: ${initiativeId}`,
      "Time: 2026-12-24T12:00:00.000Z",
      "Version: 1.2.3",
      "",
      `InitiativeError: ${message}`,
      "Caused by: InitiativeError: Could not save the initiative.",
      "Caused by: effect/sql/SqlError",
      "Caused by: effect/sql/SqlError/ConstraintError",
      "Caused by: Error",
    ]);
  });

  it("reports a task that could not be saved with T3 Code's own messages", () => {
    const notRead = new InitiativeTaskError({
      reason: "failed",
      message: "Could not read the tasks.",
      cause: new TypeError("token=hunter2"),
    });
    const shown = failure(
      receivedTask(
        new InitiativeTaskError({
          reason: "failed",
          message: "Could not save the task.",
          cause: notRead,
        }),
      ),
      "save-task",
    );
    expect({ ...shown, report: shown.report?.split("\n") }).toEqual({
      kind: "unexpected",
      message: "Could not save the task.",
      workers: [],
      report: [
        "Action: save-task",
        `Initiative: ${initiativeId}`,
        "Time: 2026-12-24T12:00:00.000Z",
        "Version: 1.2.3",
        "",
        "InitiativeTaskError: Could not save the task.",
        "Caused by: InitiativeTaskError: Could not read the tasks.",
        "Caused by: TypeError",
      ],
    });
  });

  it.each([
    { thrown: "a string", value: "hunter2", type: "Unknown error" },
    {
      thrown: "an object that is not an error",
      value: { name: "hunter2", message: "swordfish", token: "hunter2" },
      type: "Unknown error",
    },
    {
      thrown: "an error whose name is a sentence",
      value: Object.assign(new Error("swordfish"), { name: "Login with hunter2 failed" }),
      type: "Unknown error",
    },
    {
      thrown: "an error whose name is too long for a type",
      value: Object.assign(new Error("swordfish"), { name: "hunter2".repeat(15) }),
      type: "Unknown error",
    },
    {
      thrown: "an error with secrets in its message and fields",
      value: Object.assign(new TypeError("token=hunter2"), {
        password: "swordfish",
        request: { headers: { authorization: "Bearer hunter2" } },
      }),
      type: "TypeError",
    },
  ])("copies no text of $thrown", ({ value, type }) => {
    const message = "Could not create the initiative. Try again.";
    const wrapped = new InitiativeError({ reason: "failed", message, cause: value });
    for (const [cause, lines] of [
      [value, [type]],
      [wrapped, [`InitiativeError: ${message}`, `Caused by: ${type}`]],
    ] as const) {
      const { report } = failure(Cause.fail(cause), "create");
      expect(report).not.toMatch(SECRET);
      expect(report?.split("\n").slice(5)).toEqual(lines);
    }
  });

  it.each([
    ...(["pause", "resume", "archive", "unarchive"] as const).map((action) => ({
      action,
      message:
        "Something went wrong, and T3 Code can't tell how far it got. Check the initiative's status, then try again.",
    })),
    ...(
      [
        "create",
        "delete",
        "save-instructions",
        "save-memory",
        "create-task",
        "save-task",
        "change-task",
      ] as const
    ).map((action) => ({
      action,
      message: "Something went wrong. Try again.",
    })),
  ])("a crash during $action says what is known of the result", ({ action, message }) => {
    const shown = failure(Cause.die(new TypeError("rows is not iterable")), action);
    expect([shown.kind, shown.message]).toEqual(["unexpected", message]);
    expect(shown.report?.split("\n").at(-1)).toBe("TypeError");
  });
});
