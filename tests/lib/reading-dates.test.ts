import { describe, it, expect } from "vitest";
import { compareReadingDates, readingDateWithin, serverDate, toServerReadingDate, toServerTime } from "@/lib/reading-dates";
import { formatDate } from "@/lib/format-date";

describe("reading dates in server time", () => {
  it("writes the server's local wall time with its offset", () => {
    const d = new Date(2026, 6, 1, 0, 30, 5, 7);
    const s = toServerTime(d);
    expect(s.substring(0, 23)).toBe("2026-07-01T00:30:05.007");
    expect(Date.parse(s)).toBe(d.getTime());
    expect(serverDate(d)).toBe("2026-07-01");
  });

  it("reads dates without an offset as server local time", () => {
    expect(toServerReadingDate("2026-07-01T00:30")).toBe(toServerTime(new Date(2026, 6, 1, 0, 30)));
    expect(toServerReadingDate("2026-07-01")).toBe(toServerTime(new Date(2026, 6, 1)));
  });

  it("converts UTC and other offsets to server time", () => {
    const utc = "2026-06-30T23:30:00.000Z";
    expect(Date.parse(toServerReadingDate(utc)!)).toBe(Date.parse(utc));
    expect(toServerReadingDate(utc)!.substring(0, 10)).toBe(serverDate(new Date(utc)));
    expect(toServerReadingDate("not a date")).toBeUndefined();
  });

  it("orders readings by instant, not by text", () => {
    // 01:30 summer time is 00:30Z, before 01:10 winter time (01:10Z) on the night clocks go back
    const summer = "2026-10-25T01:30:00.000+01:00";
    const winter = "2026-10-25T01:10:00.000+00:00";
    expect(compareReadingDates(summer, winter)).toBe(-1);
    expect(readingDateWithin("2026-10-25T00:50:00.000Z", summer, winter)).toBe(true);
    expect(readingDateWithin(winter, "2026-10-25T00:00:00.000Z", summer)).toBe(false);
  });

  it("shows dates and reading dates as written", () => {
    expect(formatDate("2026-07-01")).toBe(new Date(2026, 6, 1).toLocaleDateString(undefined, { dateStyle: "short" }));
    expect(formatDate("2026-07-01T00:30:00.000-08:00")).toBe(new Date(2026, 6, 1).toLocaleDateString(undefined, { dateStyle: "short" }));
  });
});
