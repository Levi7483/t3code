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
    for (const action of ["save-instructions", "save-memory"] as const) {
      expect(failure(cause, action)).toEqual({
        kind: "lost",
        message:
          "The connection was lost before T3 Code knew whether your changes were saved. After reconnecting, check them and save again.",
        workers: [],
        report: null,
      });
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

  it.each([
    ...(["pause", "resume", "archive", "unarchive"] as const).map((action) => ({
      action,
      message:
        "Something went wrong, and T3 Code can't tell how far it got. Check the initiative's status, then try again.",
    })),
    ...(["create", "delete", "save-instructions", "save-memory"] as const).map((action) => ({
      action,
      message: "Something went wrong. Try again.",
    })),
  ])("a crash during $action says what is known of the result", ({ action, message }) => {
    const shown = failure(Cause.die(new TypeError("rows is not iterable")), action);
    expect([shown.kind, shown.message]).toEqual(["unexpected", message]);
    expect(shown.report?.split("\n").at(-1)).toBe("TypeError: rows is not iterable");
  });

  /** What stands for a secret in the texts below. */
  const SECRET = /hunter2|swordfish|tail1234|a1b2|dG9rZW4|eyJzdWIi/i;
  it.each([
    ["a URL's host", "GET https://studio.tail1234.ts.net:3773/api failed"],
    ["a host in capitals", "GET HTTPS://HUNTER2.example.com/api failed"],
    ["a URL's password", "GET https://me:hunter2@example.com/api failed"],
    [
      "brackets in a URL's password",
      "GET https://me:hunter2(swordfish)@studio.tail1234.ts.net/api",
    ],
    ["a quote in a URL's password", "GET https://me:hunter2'swordfish@studio.tail1234.ts.net/api"],
    [
      "a double quote in a URL's password",
      'GET https://me:hunter2"swordfish@studio.tail1234.ts.net/api',
    ],
    ["a hash in a URL's password", "GET https://me:hunter2#swordfish@studio.tail1234.ts.net/api"],
    ["a password without a URL", "cannot reach me:hunter2@database"],
    ["a query token", "GET /ws?wsToken=hunter2 failed"],
    ["an authorization header", "sent Authorization: Basic dG9rZW4"],
    ["a quoted authorization header", 'sent {"authorization":"Basic dG9rZW4"}'],
    ["a quoted bearer value", 'sent Authorization: Bearer "hunter2"'],
    [
      "every part of an authorization header",
      'sent Authorization: Digest username="swordfish", realm="todo", response="hunter2"',
    ],
    [
      "every part of a quoted authorization header",
      String.raw`sent {"Authorization":"Digest username=\"swordfish\", response=\"hunter2\""}`,
    ],
    ["a bearer token", "sent Bearer hunter2"],
    ["a quoted bearer token", 'sent Bearer "hunter2"'],
    ["a cookie header", "sent Cookie: t3_session_3773_abc=hunter2; theme=swordfish"],
    ["a cookie header being set", "got Set-Cookie: t3_session=hunter2; Path=/; HttpOnly"],
    ["a quoted cookie header", 'sent {"cookie":"t3_session=hunter2; theme=swordfish"}'],
    ["a cookie header with a label inside", "sent Cookie: a=1; token=x; b=hunter2"],
    ["a list of cookies", "cookies: a=hunter2"],
    [
      "a private key",
      "read -----BEGIN RSA PRIVATE KEY-----\nhunter2\nswordfish\n-----END RSA PRIVATE KEY----- twice",
    ],
    ["a private key that was cut off", "read -----BEGIN PRIVATE KEY-----\nhunter2\nswordfish"],
    ["a labelled token", "token=hunter2 expired"],
    ["a labelled token with its scheme", "token: Basic hunter2"],
    ["a labelled secret", "secret: hunter2 expired"],
    ["a labelled password", "password=hunter2 expired"],
    ["a labelled passwd", "passwd=hunter2 expired"],
    ["a labelled passphrase", "passphrase: hunter2 expired"],
    ["a labelled credential", 'sent {"credential":"hunter2"}'],
    ["a labelled API key", "api key: hunter2 expired"],
    ["an API key with an underscore", "api_key=hunter2 expired"],
    ["an API key header", "sent x-api-key: hunter2"],
    ["a labelled access key", "access key: hunter2 expired"],
    ["a labelled private key", "private_key=hunter2 expired"],
    ["a private key with a hyphen", "Private-Key: hunter2 expired"],
    ["an environment variable's token", "GITHUB_TOKEN=hunter2 expired"],
    ["an environment variable's secret key", "AWS_SECRET_ACCESS_KEY=hunter2 expired"],
    ["a label that goes on after the word", "secret_key=hunter2 expired"],
    ["a label of two words", "Secret Key: hunter2 expired"],
    ["a label with a naming word", "Access Token Value: hunter2 expired"],
    ["a label with another naming word", "password string=hunter2 expired"],
    ["a key that ends in a naming word", 'sent {"client secret value":"hunter2 swordfish"}'],
    ["a key with other words", 'sent {"the password for staging":"hunter2 swordfish"}'],
    [
      "a key with other words in escaped JSON",
      String.raw`sent "{\"client secret value\":\"hunter2 swordfish\"}"`,
    ],
    ["a label in mixed case", "Password: hunter2 expired"],
    ["a camel-case label", 'sent {"accessToken":"hunter2"}'],
    ["a JSON token", 'sent {"token":"hunter2"}'],
    ["a value after an arrow", 'sent {"password"=>"hunter2"}'],
    ["a quoted value of two words", 'password="hunter2 swordfish" expired'],
    ["a value in backticks", "password=`hunter2 swordfish` expired"],
    ["a value with an apostrophe", `password="it's hunter2" expired`],
    ["a value whose quote never closes", 'sent {"password":"hunter2 swordfish'],
    ["a value with an escaped quote", String.raw`sent {"password":"hunter2\"swordfish"}`],
    ["a value in escaped JSON", String.raw`sent "{\"token\":\"hunter2 swordfish\"}"`],
    [
      "a value with an escaped quote in escaped JSON",
      String.raw`sent "{\"password\":\"hunter2\\\"swordfish\"}"`,
    ],
    ["a JWT", "sent eyJhbGciOiJub25lIn0.eyJzdWIiOiJtZSJ9.c2lnbmF0dXJl"],
    ["a JWT's signature", "sent eyJhbGciOiJub25lIn0.eyJzdWIiOiJtZSJ9.hunter2"],
    ["an sk- key", `sent sk-${"a1b2".repeat(6)}`],
    ["a live Stripe key", `sent sk_live_${"a1b2".repeat(6)}`],
    ["a test Stripe key", `sent sk_test_${"a1b2".repeat(6)}`],
    ["a restricted Stripe key", `sent rk_live_${"a1b2".repeat(6)}`],
    ["a GitHub token", `sent ghp_${"a1b2".repeat(9)}`],
    ["a fine-grained GitHub token", `sent github_pat_${"a1b2".repeat(9)}`],
    ["a GitLab token", `sent glpat-${"a1b2".repeat(5)}`],
    ["an npm token", `sent npm_${"a1b2".repeat(9)}`],
    ["an AWS key", `sent AKIA${"A1B2".repeat(4)}`],
    ["a temporary AWS key", `sent ASIA${"A1B2".repeat(4)}`],
    ["a Google key", `sent AIza${"a1b2".repeat(9).slice(1)}`],
    ["a Linear key", `sent lin_api_${"a1b2".repeat(10)}`],
    ["a Slack token", `sent xoxb-${"a1b2".repeat(6)}`],
  ])("leaves %s out of the report and keeps the thread's id", (_, text) => {
    const { report } = failure(
      Cause.fail(new Error("Request failed", { cause: new Error(`${initiativeId} ${text}`) })),
    );
    expect(report).toContain(`Caused by: Error: ${initiativeId} `);
    expect(report).not.toMatch(SECRET);
  });

  it.each([
    "thread:0198f2c4-7d1e-7a53-9c1b-2f6e8a4b5c3d has no run",
    "at refresh (/Users/me/todo-cli/src/token-store.ts:12:5)",
    String.raw`at C:\Users\me\todo-cli\src\secrets.ts:12:5`,
    "at run (/code/node_modules/.pnpm/effect@4.0.0/node_modules/effect/src/Cause.ts:12:5)",
    "/Users/me/.t3/credentials/api-key.json does not exist",
    "Token exchange failed: ECONNREFUSED",
    "password check failed: timeout",
    'got {"error":"Token exchange failed: ECONNREFUSED"}',
    `SyntaxError: Unexpected token ':', "{"a"::1}" is not valid JSON`,
    "TokenExpiredError: jwt expired",
  ])("keeps ids, file paths and ordinary reasons in the report: %s", (text) => {
    const { report } = failure(
      Cause.fail(new Error("sent Authorization: Bearer hunter2", { cause: new Error(text) })),
    );
    expect(report?.split("\n").at(-1)).toBe(`Caused by: Error: ${text}`);
  });

  it("leaves out a secret that a long report is cut in the middle of", () => {
    const text = `${"x".repeat(5_900)} me:${"hunter2".repeat(20)}@database`;
    const { report } = failure(Cause.fail(new Error(text)));
    expect(report).toContain("Error: xxx");
    expect(report).not.toMatch(SECRET);
  });
});
