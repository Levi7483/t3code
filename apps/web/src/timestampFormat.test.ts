import { describe, expect, it } from "vite-plus/test";

import { formatDayAwareTimestamp, formatUpcomingTimestamp, timestampDay } from "./timestampFormat";

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

// In the host's own zone, where the hours alone never say which day it was.
it.each([
  ["2026-03-18T00:00", "2026-03-18T23:59", "today"],
  // A server's clock that is ahead.
  ["2026-03-19T00:01", "2026-03-18T23:59", "today"],
  ["2026-03-17T23:59", "2026-03-18T00:00", "yesterday"],
  ["2026-03-17T00:00", "2026-03-18T23:59", "yesterday"],
  ["2025-12-31T18:40", "2026-01-01T09:00", "yesterday"],
  ["2026-03-16T23:59", "2026-03-18T00:00", "earlier"],
  ["2025-03-18T09:00", "2026-03-18T09:00", "earlier"],
] as const)("%s is, on %s, %s", (at, now, day) => {
  expect(timestampDay(new Date(at).toISOString(), Date.parse(now))).toBe(day);
});
