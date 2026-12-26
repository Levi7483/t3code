/**
 * Sends the operations in `LinearProjects.graphql` for the project reader and writer, and turns
 * each failed answer into one of `LinearProjectErrors.ts`. Nothing raw leaves `send`: Node's
 * fetch error can quote the API key, and Linear's messages can quote the text that was sent.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import type * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as LinearApi from "./LinearApi.ts";
import * as LinearProjectErrors from "./LinearProjectErrors.ts";
import { LinearProjectsGraphQLGroup } from "./LinearProjects.graphql.ts";

const LinearGroup = LinearProjectsGraphQLGroup.middleware(LinearApi.LinearAuth);
export type LinearClient = GraphQLClient.FromGroup<typeof LinearGroup>;

type SendKind = "read" | "write";
/** Why an answer that arrived whole is still a failure. */
type Rejection = "not-found" | "refused" | "unexpected";

export type Send = <A>(
  kind: SendKind,
  run: (linear: LinearClient) => Effect.Effect<A, LinearApi.LinearCallError, LinearApi.LinearToken>,
  reject?: (answer: A) => Rejection | undefined,
) => Effect.Effect<A, LinearProjectErrors.LinearRequestError>;

/** Where one request's HTTP response is kept: a GraphQL decode error carries no status. */
const CapturedResponse = Context.Reference<{
  response?: Pick<HttpClientResponse.HttpClientResponse, "status" | "headers">;
}>("@t3tools/issue-tracker-linear/server/linearProjectRequests/CapturedResponse", {
  defaultValue: () => ({}),
});

/** The HTTP status of the answer, for use inside `send`'s `run` once an operation has answered. */
export const answerStatus = Effect.map(CapturedResponse, ({ response }) => response?.status);

const wholeNumber = (value: string | undefined) => {
  const parsed = /^-?\d+$/.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

/** Linear's reset headers are epoch milliseconds, one per limit; `Retry-After` is seconds. */
const retryAtFrom = (headers: Readonly<Record<string, string | undefined>>, now: number) => {
  const seconds = wholeNumber(headers["retry-after"]);
  if (seconds !== undefined && seconds >= 0 && Number.isSafeInteger(now + seconds * 1000)) {
    return now + seconds * 1000;
  }
  const resets = Object.entries(headers).flatMap(([header, value]) => {
    const limit = /^x-ratelimit-(.+)-reset$/.exec(header)?.[1];
    const at = wholeNumber(value);
    if (limit === undefined || at === undefined || at <= now) return [];
    const remaining = wholeNumber(headers[`x-ratelimit-${limit}-remaining`]);
    return [{ at, ranOut: remaining !== undefined && remaining <= 0 }];
  });
  const ranOut = resets.filter((reset) => reset.ranOut);
  const times = (ranOut.length > 0 ? ranOut : resets).map((reset) => reset.at);
  return times.length === 0 ? undefined : Math.max(...times);
};

const networkCodeOf = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code: unknown = Reflect.get(current, "code");
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
    current = Reflect.get(current, "cause");
  }
  return undefined;
};

/** The connection dropped while the body was arriving; a body that arrived but isn't JSON didn't. */
const lostBody = (cause: unknown) =>
  HttpClientError.isHttpClientError(cause) &&
  cause.reason._tag === "DecodeError" &&
  !(cause.reason.cause instanceof SyntaxError);

const classify = (input: {
  readonly operation: string;
  readonly kind: SendKind;
  readonly failure: GraphQLClientError.GraphQLClientError | "timeout" | Rejection;
  readonly response: Pick<HttpClientResponse.HttpClientResponse, "status" | "headers"> | undefined;
  readonly now: number;
}): LinearProjectErrors.LinearRequestError => {
  const { operation, failure } = input;
  const reason = typeof failure === "string" ? undefined : failure.reason;
  const refusal = reason?._tag === "ResponseError" ? reason : undefined;
  const transport = reason?._tag === "TransportError" ? reason : undefined;
  const { status, headers } = input.response ?? refusal ?? transport ?? {};
  const errors = refusal?.errors ?? [];
  const codes = errors.flatMap((error) => {
    const code = error.extensions?.["code"];
    // Linear's codes are upper-case constants; anything else could be the key or someone's text.
    return typeof code === "string" && /^(?=.*[A-Z])[A-Z0-9_]+$/.test(code) ? [code] : [];
  });
  /** Names the first of the `deciding` codes Linear sent, else the first code it sent. */
  const answer = (...deciding: ReadonlyArray<string>) => ({
    operation,
    status,
    code: deciding.find((code) => codes.includes(code)) ?? codes[0],
  });

  const rateLimited = status === 429 || codes.includes("RATELIMITED");
  const retryAt = rateLimited ? retryAtFrom(headers ?? {}, input.now) : undefined;

  // Data beside an error means the write may have been applied.
  if (
    input.kind === "write" &&
    typeof refusal?.data === "object" &&
    Object.values(refusal.data ?? {}).some((value) => value !== null)
  ) {
    return new LinearProjectErrors.LinearUnexpectedAnswerError({
      ...answer("RATELIMITED", "AUTHENTICATION_ERROR", "FORBIDDEN"),
      retryAt,
    });
  }
  if (rateLimited) {
    return new LinearProjectErrors.LinearRateLimitedError({ ...answer("RATELIMITED"), retryAt });
  }
  if (status === 401 || codes.includes("AUTHENTICATION_ERROR")) {
    return new LinearProjectErrors.LinearKeyRejectedError(answer("AUTHENTICATION_ERROR"));
  }
  if (status === 403 || codes.includes("FORBIDDEN")) {
    return new LinearProjectErrors.LinearAccessDeniedError(answer("FORBIDDEN"));
  }
  if (failure === "timeout") {
    return new LinearProjectErrors.LinearUnavailableError({ ...answer(), problem: "timeout" });
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return new LinearProjectErrors.LinearUnavailableError({ ...answer(), problem: "server-error" });
  }
  if (transport !== undefined && (status === undefined || lostBody(transport.cause))) {
    return new LinearProjectErrors.LinearUnavailableError({
      ...answer(),
      problem: "network",
      networkCode: networkCodeOf(transport.cause),
    });
  }
  // Linear's code for a missing entity isn't documented, so its wording counts too.
  const missing = ["NOT_FOUND", "ENTITY_NOT_FOUND"];
  if (
    failure === "not-found" ||
    codes.some((code) => missing.includes(code)) ||
    errors.some((error) => /not found/i.test(error.message))
  ) {
    return new LinearProjectErrors.LinearNotFoundError(answer(...missing));
  }
  return failure === "refused" || refusal !== undefined
    ? new LinearProjectErrors.LinearRequestRefusedError(answer())
    : new LinearProjectErrors.LinearUnexpectedAnswerError(answer());
};

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const client = yield* GraphQLClient.make(LinearGroup).pipe(
    Effect.provide(
      LinearApi.layerClient(
        HttpClient.tap(httpClient, (response) =>
          Effect.map(CapturedResponse, (captured) => {
            captured.response = response;
          }),
        ),
      ),
    ),
  );

  /** Reads the saved key once; everything sent with the result carries that key. */
  const open = Effect.fnUntraced(function* (
    operation: string,
  ): Effect.fn.Return<Send, LinearProjectErrors.LinearRequestError> {
    const credential = yield* host.credentials
      .get(LinearApi.KIND)
      .pipe(
        Effect.mapError(
          (cause) => new LinearProjectErrors.LinearKeyUnreadableError({ operation, cause }),
        ),
      );
    if (Option.isNone(credential)) {
      return yield* new LinearProjectErrors.LinearNotConnectedError({ operation });
    }
    const { token } = credential.value;

    return Effect.fn("linearProjectRequests.send")(function* (kind, run, reject) {
      yield* Effect.annotateCurrentSpan({ "linear.operation": operation, "linear.kind": kind });
      const captured: typeof CapturedResponse.Service = {};
      const fail = (failure: Parameters<typeof classify>[0]["failure"]) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.fail(classify({ operation, kind, failure, response: captured.response, now })),
        );
      const answer = yield* run(client).pipe(
        Effect.catch((error) =>
          error._tag === "IssueTrackerWriteRefusedError"
            ? Effect.fail(
                new LinearProjectErrors.LinearWriteNotAllowedError({
                  operation,
                  refusal: error.message,
                }),
              )
            : fail(error),
        ),
        Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => fail("timeout") }),
        Effect.provideService(LinearApi.LinearToken, token),
        Effect.provideService(CapturedResponse, captured),
        // The automatic HTTP span records the fetch error, which can quote a malformed key.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
      const rejection = reject?.(answer);
      return rejection === undefined ? answer : yield* fail(rejection);
    }) satisfies Send;
  });

  return { open };
});
