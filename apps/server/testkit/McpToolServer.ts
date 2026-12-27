import { EnvironmentId, MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../src/mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../src/mcp/McpToolAccess.ts";
import { liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const capabilities = new Set(["orchestration"] as const);
const decodeFailure = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.String })),
);
/** A tool's own refusal, or the server's plain text when the arguments don't fit the tool. */
const failureOf = (text: string) => (text.startsWith("{") ? decodeFailure(text) : text);

/** The run a thread needs before its agent's tools may change anything. */
export const runningRun = (threadId: ThreadId, requestedAt: DateTime.Utc): OrchestrationV2Run => ({
  id: RunId.make(`run:${threadId}`),
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: liveThreadShell(threadId).modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${threadId}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** The tools `registrations` adds, on a real `/mcp`, called with each thread's own credential. */
export const serve = Effect.fn("serve")(function* <EX, RX>(
  registrations: Layer.Layer<never, EX, RX>,
) {
  const registryContext = yield* Layer.build(McpSessionRegistry.layer);
  const registry = yield* Effect.provide(McpSessionRegistry.McpSessionRegistry, registryContext);
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(registrations).pipe(
      Layer.provide(Layer.succeedContext(registryContext)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = yield* HttpClient.HttpClient;
  return Effect.fn("agentOf")(function* (threadId: ThreadId) {
    const { config } = yield* registry.issue({ threadId, providerInstanceId, capabilities });
    const request = Effect.fn("request")(function* (method: string, name?: string, input?: object) {
      const version = "2026-07-28";
      const response = yield* http.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: config.authorizationHeader,
          "mcp-method": method,
          ...(name === undefined ? {} : { "mcp-name": name }),
          "mcp-protocol-version": version,
        },
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...(name === undefined ? {} : { name, arguments: input }),
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
            },
          },
        }),
      });
      return (yield* response.json) as {
        readonly result: {
          readonly tools: ReadonlyArray<{
            readonly name: string;
            readonly outputSchema: unknown;
            readonly inputSchema: { readonly properties: Readonly<Record<string, unknown>> };
          }>;
          readonly isError?: boolean;
          readonly structuredContent: unknown;
          readonly content: ReadonlyArray<{ readonly text: string }>;
        };
        readonly error?: { readonly message: string };
      };
    });
    return {
      tools: Effect.map(request("tools/list"), ({ result }) =>
        result.tools.map(({ name }) => name).toSorted(),
      ),
      /** What the tools say they return. */
      outputs: Effect.map(request("tools/list"), ({ result }) =>
        JSON.stringify(result.tools.map(({ outputSchema }) => outputSchema)),
      ),
      /** The fields of a tool that say they take null, without which no agent would clear one. */
      clearable: (tool: string) =>
        Effect.map(request("tools/list"), ({ result }) =>
          Object.entries(result.tools.find(({ name }) => name === tool)!.inputSchema.properties)
            .filter(([, schema]) => JSON.stringify(schema).includes('"null"'))
            .map(([field]) => field)
            .toSorted(),
        ),
      /** The tool's result, its refusal, or why there is no such tool for this thread. */
      call: (name: string, input: object) =>
        Effect.map(request("tools/call", name, input), ({ result, error }) =>
          error !== undefined
            ? error.message
            : result.isError === true
              ? failureOf(result.content[0]!.text)
              : result.structuredContent,
        ),
    };
  });
});

/** One toolkit's tools, as `serve` offers them. */
export const serveTools = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) => serve(McpHttpServer.toolkitRegistration(toolkit, handlers));

type Caller = Pick<McpInvocationContext.McpInvocationScope, "thread" | "client">;
export const threadCaller = (threadId: ThreadId): Caller => ({
  thread: { threadId, providerSessionId: `session:${threadId}`, providerInstanceId },
  client: undefined,
});

/** Runs a tool's handler for a caller that would not be shown the tool. */
export const handleAs = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
  caller: Caller,
  name: keyof Tools & string,
  input: object,
) =>
  Effect.gen(function* () {
    const results = yield* (yield* toolkit)
      .handle(name, input as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)?.result;
  }).pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(handlers)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: caller.thread?.providerSessionId ?? "client",
      ...caller,
      capabilities,
      issuedAt: 0,
    } as McpInvocationContext.McpInvocationScope),
  );
