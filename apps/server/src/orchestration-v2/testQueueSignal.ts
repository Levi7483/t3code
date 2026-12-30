import * as DateTime from "effect/DateTime";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";

type Update = Extract<ProviderAdapterEvent, { type: "turn_item.updated" }>;
type Delta = Extract<ProviderAdapterEvent, { type: "command_output.delta" }>;

// Only the first output line can opt in. Stop looking at ordinary output after the first mismatch.
const prefix = "T3_TEST_QUEUE ";
export function makeTestQueueTracker() {
  const commands = new Map<string, { update: Update; partial: string }>();
  function read(delta: Delta, now: number): Update | undefined {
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
      if (end < 0 && size <= 32 && (prefix.startsWith(line) || line.startsWith(prefix))) {
        command.partial = text.slice(offset);
        break;
      }
      const match = /^T3_TEST_QUEUE (0|[1-9]\d{0,8})$/.exec(line);
      if (!match || end < 0) {
        commands.delete(delta.itemId);
        queue = null;
        break;
      }
      queue = { ahead: Number(match[1]), since: queue?.since ?? now };
      command.partial = "";
      offset = end + 1;
    }
    if (queue?.ahead === item.testQueue?.ahead) return;
    command.update = { ...command.update, turnItem: { ...item, testQueue: queue } };
    return command.update;
  }

  return {
    read,
    observe(update: Update, active: boolean): Update {
      const item = update.turnItem;
      if (item.type !== "command_execution") return update;
      const previous = commands.get(item.id);
      if (!active) {
        commands.delete(item.id);
        return previous?.update.turnItem.type === "command_execution" &&
          previous.update.turnItem.testQueue
          ? { ...update, turnItem: { ...item, testQueue: null } }
          : update;
      }
      const wait = previous?.update.turnItem;
      if (wait?.type === "command_execution" && wait.testQueue !== undefined) {
        update = { ...update, turnItem: { ...item, testQueue: wait.testQueue } };
      }
      commands.set(item.id, { update, partial: previous?.partial ?? "" });
      // ACP providers can deliver cumulative output on the active item instead of deltas.
      if (
        item.output &&
        (item.output.startsWith(prefix) || (wait?.type === "command_execution" && wait.testQueue))
      ) {
        return (
          read(
            {
              type: "command_output.delta",
              driver: update.driver,
              threadId: item.threadId,
              itemId: item.id,
              chunk: item.output.endsWith("\n") ? item.output : item.output + "\n",
              replace: true,
            },
            DateTime.toEpochMillis(item.updatedAt),
          ) ?? update
        );
      }
      return update;
    },
    tracks(itemId: string) {
      return commands.has(itemId);
    },
  };
}
