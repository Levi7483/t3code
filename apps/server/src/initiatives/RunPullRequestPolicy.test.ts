import { expect, it } from "@effect/vitest";
import { InitiativeRunState } from "@t3tools/contracts/initiativeRun";
import { PullRequestAction } from "@t3tools/contracts/pullRequest";

import { decide } from "./RunPullRequestPolicy.ts";

type Facts = Parameters<typeof decide>[0];
type Held = Facts["held"];

const LANDS = ["merge", "enable-auto-merge"];
const CHECKED = ["ready", ...LANDS];
const GOING = ["first-questions", "running"];
const OTHERS = ["thread", "client", "workflow", "unknown", "server"];
const HELD: ReadonlyArray<Held> = ["self", "other", "none", "unreadable"];

/** From the top, the first row whose facts all fit decides. What a row leaves out may be anything. */
const ROWS: ReadonlyArray<
  readonly [
    { readonly [Key in keyof Facts]?: ReadonlyArray<Facts[Key] | string> },
    ReturnType<typeof decide>,
  ]
> = [
  [{ action: PullRequestAction.literals.filter((action) => !CHECKED.includes(action)) }, "allow"],
  // Marking ready lands nothing, so only the pull request itself counts.
  [{ caller: ["user"], action: ["ready"], held: ["other", "none"] }, "allow"],
  [{ caller: ["user"], held: ["none"] }, "allow"],
  [{ caller: ["user"], confirmHeld: [true] }, "note"],
  [{ caller: ["user"], held: ["self", "other"] }, "confirm-held"],
  [{ caller: ["user"], held: ["unreadable"] }, "confirm-unread"],
  [{ held: ["self"] }, "held"],
  [{ action: LANDS, held: ["other"] }, "lands-held"],
  [{ runState: GOING }, "during-run"],
  [{ held: ["unreadable"] }, "unread"],
  [{ runState: ["unreadable"] }, "unread"],
  [{ caller: OTHERS }, "allow"],
];

it("who may land a pull request or mark it ready follows the table", () => {
  const all: ReadonlyArray<Facts> = PullRequestAction.literals.flatMap((action) =>
    (["user", ...OTHERS] as ReadonlyArray<Facts["caller"]>).flatMap((caller) =>
      [true, false].flatMap((confirmHeld) =>
        HELD.flatMap((held) =>
          // Only a thread can be in an initiative.
          (caller === "thread"
            ? [null, "unreadable" as const, ...InitiativeRunState.literals]
            : [null]
          ).map((runState) => ({ action, caller, confirmHeld, held, runState })),
        ),
      ),
    ),
  );
  const used = new Set<number>();
  const expected = all.map((facts) => {
    const row = ROWS.findIndex(([wanted]) =>
      Object.entries(wanted).every(([fact, values]) =>
        (values as ReadonlyArray<unknown>).includes(facts[fact as keyof Facts]),
      ),
    );
    used.add(row);
    return { ...facts, result: ROWS[row]![1] };
  });
  expect(used.size).toBe(ROWS.length);
  expect(all.map((facts) => ({ ...facts, result: decide(facts) }))).toEqual(expected);
});
