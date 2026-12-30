import { isExecutionTurnItem } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";

type Update = Extract<ProviderAdapterEvent, { type: "turn_item.updated" }>;
type Delta = Extract<ProviderAdapterEvent, { type: "command_output.delta" }>;

// Only the first output line can opt in. Stop looking at ordinary output after the first mismatch.
const prefix = "T3_TEST_QUEUE ";
export function makeTestQueueTracker() {
  // null keeps an active command ineligible without retaining its output or reading later deltas.
  const commands = new Map<string, { update: Update; partial: string } | null>();
  const queued = new Map<string, Pick<Update["turnItem"], "threadId" | "runId">>();
  const concurrent = new Set<string>();
  function stopWaiting(id: string) {
    queued.delete(id);
    if (!queued.size) concurrent.clear();
  }

  function read(delta: Delta, now: number, snapshot = false): Update | undefined {
    const command = commands.get(delta.itemId);
    const item = command?.update.turnItem;
    if (!command || item?.type !== "command_execution" || item.threadId !== delta.threadId) return;
    const text = (delta.replace ? "" : command.partial) + delta.chunk;
    let queue = item.testQueue;
    let offset = 0;
    while (offset < text.length) {
      const end = text.indexOf("\n", offset);
      const size = (end < 0 ? text.length : end) - offset;
      const line =
        size > 32 ? "" : text.slice(offset, end < 0 ? undefined : end).replace(/\r$/, "");
      const match = /^T3_TEST_QUEUE (0|[1-9]\d{0,8})$/.exec(line);
      if (end < 0 && size <= 32 && (prefix.startsWith(line) || (!snapshot && match))) {
        command.partial = text.slice(offset);
        break;
      }
      if (!match) {
        commands.set(delta.itemId, null);
        stopWaiting(delta.itemId);
        queue = null;
        break;
      }
      queue = { ahead: Number(match[1]), since: queue?.since ?? now };
      command.partial = "";
      if (end < 0) break;
      offset = end + 1;
    }
    if (queue?.ahead === item.testQueue?.ahead) return;
    if (queue) queued.set(item.id, { threadId: item.threadId, runId: item.runId });
    command.update = { ...command.update, turnItem: { ...item, testQueue: queue } };
    return command.update;
  }

  return {
    read,
    observe(update: Update, active: boolean): Update {
      const item = update.turnItem;
      if (queued.size && isExecutionTurnItem(item) && !queued.has(item.id)) {
        // Persist the edge so a cursor after the queue report can replay it in isolation.
        for (const wait of queued.values()) {
          if (wait.threadId !== item.threadId || wait.runId !== item.runId) continue;
          if (!active || !concurrent.has(item.id)) {
            update = { ...update, turnItem: { ...item, affectsTestQueue: true } };
          }
          if (active) concurrent.add(item.id);
          else concurrent.delete(item.id);
          break;
        }
      }
      if (item.type !== "command_execution") return update;
      const previous = commands.get(item.id);
      if (!active) {
        commands.delete(item.id);
        stopWaiting(item.id);
        concurrent.delete(item.id);
        return previous?.update.turnItem.type === "command_execution" &&
          previous.update.turnItem.testQueue
          ? { ...update, turnItem: { ...item, testQueue: null } }
          : update;
      }
      if (previous === null) return update;
      const wait = previous?.update.turnItem;
      if (wait?.type === "command_execution" && wait.testQueue !== undefined) {
        update = { ...update, turnItem: { ...item, testQueue: wait.testQueue } };
      }
      commands.set(item.id, { update, partial: previous?.partial ?? "" });
      // ACP providers can deliver cumulative output on the active item instead of deltas.
      if (item.output) {
        return (
          read(
            {
              type: "command_output.delta",
              driver: update.driver,
              threadId: item.threadId,
              itemId: item.id,
              chunk: item.output,
              replace: true,
            },
            DateTime.toEpochMillis(item.updatedAt),
            true,
          ) ?? update
        );
      }
      return update;
    },
    tracks(itemId: string) {
      return commands.get(itemId) != null;
    },
  };
}
