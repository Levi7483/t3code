import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

import { makeDynamicToolItem } from "../../testkit/PersistenceFixtures.ts";
import { capToolItemForStorage, expireToolItemOutput } from "./toolItemStorage.ts";

const tool = (input: unknown, output: unknown): OrchestrationV2TurnItem =>
  makeDynamicToolItem(ThreadId.make("thread"), TurnItemId.make("item"), DateTime.makeUnsafe(0), {
    input,
    output,
  });

describe("capToolItemForStorage", () => {
  it("cuts long text from the middle and keeps the value's shape and images", () => {
    const image = { type: "image", mimeType: "image/png", data: "A".repeat(200_000) };
    const text = `start ${"x".repeat(200_000)} end`;
    const capped = capToolItemForStorage(
      tool({ content: text, path: "a.ts" }, { content: [{ type: "text", text }, image] }),
    );
    expect(capped).toMatchObject({
      input: { content: expect.stringMatching(/^start x[^]*x end$/), path: "a.ts" },
      output: { content: [{ type: "text", text: expect.stringContaining("removed") }, image] },
    });
    // Every later update of the item passes through here again.
    expect(capToolItemForStorage(capped)).toBe(capped);
    expect(JSON.stringify({ ...capped, output: null }).length).toBeLessThan(140_000);
  });

  it("keeps a long thread read parseable, because its row shows that thread's title", () => {
    const text = JSON.stringify({
      thread: { threadId: "thread:read", title: "Read" },
      items: ["x".repeat(120_000)],
    });
    const item = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(item)).toBe(item);
    expect(
      compactDynamicToolOutput([{ type: "text", text }], "t3_thread_read")?.thread?.title,
    ).toBe("Read");
  });

  it("leaves an MCP app's call whole, because its frame receives it", () => {
    const item = tool({ html: "x".repeat(200_000) }, { t3McpApp: {}, result: "x".repeat(200_000) });
    expect(capToolItemForStorage(item)).toBe(item);
  });
});

it("a recovery of the interview keeps its action, reason and outcome in a long thread", () => {
  const input = {
    runId: "run",
    action: "retry-check",
    target: "check",
    reason: "Its provider failed.",
  };
  const outcome = "Not done: The user closed this interview.";
  const call = (toolName: string, text: string) => {
    const item = makeDynamicToolItem(
      ThreadId.make("thread"),
      TurnItemId.make("item"),
      DateTime.makeUnsafe(0),
      { toolName, input, output: [{ type: "text", text }] },
    );
    if (item.type !== "dynamic_tool") throw new Error("Not a tool call");
    return expireToolItemOutput(item);
  };
  const name = "mcp__t3-code__initiative_interview_recover";
  const expired = call(name, JSON.stringify({ done: false, outcome }));
  expect(expired).toMatchObject({ input, output: { outcome }, outputExpired: true });
  // It passes through here again each time the thread is compacted.
  expect(expireToolItemOutput(expired as Parameters<typeof expireToolItemOutput>[0])).toEqual(
    expired,
  );
  const long = call(name, JSON.stringify({ done: false, outcome: "x".repeat(5_000) }));
  expect(long).toMatchObject({ output: { outcome: "x".repeat(1_000) } });
  expect(call("mcp__other__tool", JSON.stringify({ outcome }))).not.toHaveProperty("output");
});
