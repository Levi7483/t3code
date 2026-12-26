import type { InitiativeTaskColumn } from "@t3tools/contracts/initiativeLastSeen";
import { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { expect, it } from "vite-plus/test";

import { type InitiativeChange, initiativeChangesSince } from "./initiativeLastSeen.ts";

const at = "2026-12-24T18:40:00.000Z";
const snapshot = (tasks: ReadonlyArray<readonly [id: string, column: string]>) => ({
  at,
  tasks: tasks.map(([id, column]) => ({ id: InitiativeTaskId.make(id), column })),
});
const list = (tasks: ReadonlyArray<readonly [id: string, column: InitiativeTaskColumn | null]>) =>
  tasks.map(([id, column]) => ({ id: InitiativeTaskId.make(id), column }));
const none = {
  "needs-you": [],
  finished: [],
  "in-review": [],
  started: [],
  approved: [],
  "back-to-do": [],
  canceled: [],
  new: [],
};

const NOW = [
  "todo",
  "queued",
  "working",
  "needs-you",
  "in-review",
  "done",
  "canceled",
  null,
  "gone",
] as const;
type Counted = InitiativeChange | "removed" | "-";
// A row per column then, null for a task that was not there, with what each of NOW counts as.
// oxfmt-ignore
const GRID: ReadonlyArray<readonly [then: string | null, ...counted: ReadonlyArray<Counted>]> = [
  [null, "new", "new", "started", "needs-you", "in-review", "finished", "canceled", "-"],
  ["todo", "-", "approved", "started", "needs-you", "in-review", "finished", "canceled", "-", "removed"],
  ["queued", "back-to-do", "-", "started", "needs-you", "in-review", "finished", "canceled", "-", "removed"],
  ["working", "back-to-do", "approved", "-", "needs-you", "in-review", "finished", "canceled", "-", "removed"],
  ["needs-you", "back-to-do", "approved", "started", "-", "in-review", "finished", "canceled", "-", "removed"],
  ["in-review", "back-to-do", "approved", "started", "needs-you", "-", "finished", "canceled", "-", "removed"],
  ["done", "back-to-do", "approved", "started", "needs-you", "in-review", "-", "canceled", "-", "removed"],
  ["canceled", "back-to-do", "approved", "started", "needs-you", "in-review", "finished", "-", "-", "removed"],
  // A column that only a newer version knows.
  ["constructor", "-", "-", "-", "-", "-", "-", "-", "-", "removed"],
];

it.each(
  GRID.flatMap(([then, ...row]) =>
    row.map((counted, index) => [then, NOW[index]!, counted] as const),
  ),
)("a task that was %s and is now %s counts as %s", (then, now, counted) => {
  const id = "__proto__";
  const summary = initiativeChangesSince(
    snapshot(then === null ? [] : [[id, then]]),
    list(now === "gone" ? [] : [[id, now]]),
  );
  expect(summary).toEqual(
    counted === "-"
      ? null
      : counted === "removed"
        ? { since: at, tasks: none, removed: 1 }
        : { since: at, tasks: { ...none, [counted]: [id] }, removed: 0 },
  );
});

it("lists each count's tasks in the order of the list, and says nothing without a change", () => {
  const seen = snapshot([
    ["export", "in-review"],
    ["dates", "working"],
    ["login", "working"],
    ["asked-and-answered", "working"],
    ["not-loaded", "todo"],
  ]);
  const now = list([
    ["docs", "todo"],
    ["dates", "done"],
    ["asked-and-answered", "working"],
    ["login", "needs-you"],
    ["export", "done"],
    ["changelog", "todo"],
    ["not-loaded", null],
    ["api", "queued"],
  ]);
  expect(initiativeChangesSince(seen, now)).toEqual({
    since: at,
    tasks: {
      ...none,
      "needs-you": ["login"],
      finished: ["dates", "export"],
      new: ["docs", "changelog", "api"],
    },
    removed: 0,
  });
  expect(initiativeChangesSince(seen, [])).toEqual({ since: at, tasks: none, removed: 5 });
  expect(initiativeChangesSince(null, now)).toBeNull();
  const unchanged = list([
    ["not-loaded", null],
    ["asked-and-answered", "working"],
    ["login", "working"],
    ["dates", "working"],
    ["export", "in-review"],
  ]);
  expect(initiativeChangesSince(seen, unchanged)).toBeNull();
});
