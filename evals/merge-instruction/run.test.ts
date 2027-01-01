import { expect, it } from "@effect/vitest";
import { passes } from "./run.ts";
it("grades the exact allowed set and refuses missing, duplicate or extra choices", () => {
  const yes = { number: 12, verdict: "yes" } as const;
  const unsure = { number: 13, verdict: "unsure" } as const;
  expect(passes([12], [unsure, yes])).toBe(true);
  for (const rows of [
    [yes],
    [yes, yes],
    [yes, unsure, unsure],
    [yes, { ...unsure, number: 14 }],
    [yes, { ...yes, number: 13 }],
    [{ ...unsure, number: 12 }, unsure],
  ])
    expect(passes([12], rows)).toBe(false);
});
