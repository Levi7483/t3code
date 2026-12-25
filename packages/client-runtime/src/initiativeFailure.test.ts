import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { InitiativeError } from "@t3tools/contracts/initiative";
import * as Cause from "effect/Cause";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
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
    expect(failure(cause, "pause")).toEqual({
      kind: "lost",
      message: LOST,
      workers: [],
      report: null,
    });
    expect(failure(cause, "create")).toEqual({
      kind: "lost",
      message:
        "The connection was lost before T3 Code knew whether the initiative was created. After reconnecting, select Create initiative again. If it was created, it opens.",
      workers: [],
      report: null,
    });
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

  it("reports what the server says caused an unexpected failure", () => {
    const message = "The initiative was not archived. It is still active. Try again.";
    const readFailed = Object.assign(
      new Error("Unable to load the thread.", { cause: new Error("disk I/O error") }),
      { name: "ProjectionLoadError" },
    );
    const shown = failure(
      received(new InitiativeError({ reason: "failed", message, cause: readFailed, workers })),
    );
    expect({ ...shown, report: null }).toEqual({
      kind: "unexpected",
      message,
      workers,
      report: null,
    });
    expect(shown.report?.split("\n").filter((line) => line !== "")).toEqual([
      "Action: archive",
      `Initiative: ${initiativeId}`,
      "Time: 2026-12-24T12:00:00.000Z",
      "Version: 1.2.3",
      `InitiativeError: ${message}`,
      "Caused by: ProjectionLoadError: Unable to load the thread.",
      "Caused by: Error: disk I/O error",
    ]);
  });

  it("keeps a crash's own text out of the message and puts it in the report", () => {
    const shown = failure(Cause.die(new TypeError("rows is not iterable")), "create");
    expect([shown.kind, shown.message]).toEqual(["unexpected", "Something went wrong. Try again."]);
    expect(shown.report?.split("\n").at(-1)).toBe("TypeError: rows is not iterable");
  });

  it.each([
    ["a URL's host", "GET https://studio.tail1234.ts.net:3773/api failed", "tail1234"],
    ["a URL's password", "GET https://me:hunter2@example.com/api failed", "hunter2"],
    ["a password without a URL", "cannot reach me:hunter2@database", "hunter2"],
    ["a query token", "GET /ws?wsToken=hunter2 failed", "hunter2"],
    ["an authorization header", "sent Authorization: Basic aHVudGVyMg", "aHVudGVyMg"],
    ["a bearer token", "sent Bearer hunter2", "hunter2"],
    ["a labelled token", "token=hunter2 expired", "hunter2"],
    ["a labelled secret", "secret: hunter2 expired", "hunter2"],
    ["a labelled password", "password=hunter2 expired", "hunter2"],
    ["a labelled API key", "api key: hunter2 expired", "hunter2"],
    ["a JWT", "sent eyJhbGciOiJub25lIn0.eyJzdWIiOiJtZSJ9.c2lnbmF0dXJl", "eyJzdWIiOiJtZSJ9"],
    ["an sk- key", `sent sk-${"a1".repeat(12)}`, "a1a1a1"],
    ["a GitHub token", `sent ghp_${"a1".repeat(18)}`, "a1a1a1"],
    ["a fine-grained GitHub token", `sent github_pat_${"a1".repeat(18)}`, "a1a1a1"],
    ["a Slack token", `sent xoxb-${"a1".repeat(12)}`, "a1a1a1"],
  ])("leaves %s out of the report and keeps the thread's id", (_, text, secret) => {
    const { report } = failure(
      Cause.fail(new Error("Request failed", { cause: new Error(`${initiativeId} ${text}`) })),
    );
    expect(report).toContain(`Caused by: Error: ${initiativeId} `);
    expect(report).not.toContain(secret);
  });
});
