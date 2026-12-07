/**
 * ISS-1434 commit A (plan v2.1 section 3.1): the window and the time adapters.
 */
import { describe, expect, it } from "vitest";
import {
  ActivityWindowError, classifyRecordTime, creationTime, handoverTime, inWindow, parseActivityWindow, timePointOf, updateTime,
  type ActivityWindow,
} from "../../src/core/activity.js";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const w = (since: string, until?: string): ActivityWindow => parseActivityWindow(since, until, NOW);
const ms = (iso: string) => Date.parse(iso);

describe("the window", () => {
  it("W1: [since, until) is inclusive at since and exclusive at until", () => {
    const win = w("2026-12-06T00:00:00Z", "2026-12-07T00:00:00Z");
    expect(inWindow(timePointOf("2026-12-06T00:00:00Z", "f"), win)).toBe(true);
    expect(inWindow(timePointOf("2026-12-06T23:59:59.999Z", "f"), win)).toBe(true);
    expect(inWindow(timePointOf("2026-12-07T00:00:00Z", "f"), win)).toBe(false);
    expect(inWindow(timePointOf("2026-12-05T23:59:59.999Z", "f"), win)).toBe(false);
    // An instant with an offset compares as the instant it names.
    expect(inWindow(timePointOf("2026-12-06T05:29:59+05:30", "f"), win)).toBe(false);
    expect(inWindow(timePointOf("2026-12-06T05:30:00+05:30", "f"), win)).toBe(true);
  });

  it("W2: a duration resolves against the tool clock, and until defaults to it", () => {
    expect(w("90m")).toEqual({ since: NOW.getTime() - 90 * 60_000, until: NOW.getTime() });
    expect(w("2h").since).toBe(NOW.getTime() - 2 * 3_600_000);
    expect(w("3d").since).toBe(NOW.getTime() - 3 * 86_400_000);
  });

  it("W3: an offset-less or date-only bound is refused by name, and so is an empty or reversed window", () => {
    expect(() => w("2026-12-06T09:00:00")).toThrow(new ActivityWindowError('--since "2026-12-06T09:00:00" has no offset; give one (for example 2026-12-06T09:00:00+05:30 or ...Z) or a duration (90m, 2h, 3d).'));
    expect(() => w("2026-12-06")).toThrow(/^--since "2026-12-06" has no offset/);
    expect(() => w("2h", "2026-12-07T13:00:00")).toThrow(new ActivityWindowError('--until "2026-12-07T13:00:00" has no offset; give one (for example 2026-12-06T09:00:00+05:30 or ...Z).'));
    expect(() => w("yesterday")).toThrow('--since "yesterday" is not an ISO 8601 time with an offset or a duration (90m, 2h, 3d).');
    expect(() => w("0h")).toThrow(ActivityWindowError);
    expect(() => w("2026-12-07T12:00:00Z")).toThrow("--since must be before --until (or before now).");
    expect(() => w("2026-12-06T00:00:00Z", "2026-12-05T00:00:00Z")).toThrow("--since must be before --until");
  });
});

describe("day precision", () => {
  it("D1: day D is [D-1 10:00Z, D+1 12:00Z), the widest interval any offset from +14:00 to -12:00 allows", () => {
    const p = timePointOf("2026-12-06", "updatedDate");
    expect(p).toEqual({ precision: "day", field: "updatedDate", day: "2026-12-06", start: ms("2026-12-05T10:00:00Z"), end: ms("2026-12-07T12:00:00Z") });
    expect(timePointOf("2026-02-30", "f").precision).toBe("unknown");
    expect(timePointOf("not a date", "f").precision).toBe("unknown");
  });

  it("D2: offset crossings at both edges: +14:00 and -12:00 meet the interval exactly; +05:30 and -08:00 fall inside", () => {
    const day = timePointOf("2026-12-06", "updatedDate");
    // The lower edge is D 00:00 at +14:00: a window ending there misses, one millisecond more meets.
    expect(inWindow(day, w("2026-12-05T00:00:00Z", "2026-12-06T00:00:00+14:00"))).toBe(false);
    expect(inWindow(day, w("2026-12-05T00:00:00Z", "2026-12-06T00:00:00.001+14:00"))).toBe(true);
    // The upper edge is D+1 00:00 at -12:00: a window starting there misses, one millisecond earlier meets.
    expect(inWindow(day, w("2026-12-07T00:00:00-12:00", "2026-12-07T13:00:00Z"))).toBe(false);
    expect(inWindow(day, w("2026-12-06T23:59:59.999-12:00", "2026-12-07T13:00:00Z"))).toBe(true);
    // A writer at +05:30 or -08:00 writing on D wrote inside the interval.
    for (const off of ["+05:30", "-08:00"]) {
      expect(inWindow(day, w(`2026-12-06T23:00:00${off}`, `2026-12-06T23:30:00${off}`))).toBe(true);
      expect(inWindow(day, w(`2026-12-06T00:00:00${off}`, `2026-12-06T00:30:00${off}`))).toBe(true);
    }
  });

  it("D3: a day record on a partial start day and on a partial end day is included and flagged dayPrecision", () => {
    const win = w("2026-12-06T18:00:00Z", "2026-12-07T06:00:00Z");
    for (const day of ["2026-12-06", "2026-12-07"]) {
      const r = classifyRecordTime("note", { createdDate: "2026-01-01", updatedDate: day }, win);
      expect(r).toMatchObject({ kind: "activity", dayPrecision: true, update: { precision: "day", day } });
    }
    // A whole day outside the widened interval is not activity.
    expect(classifyRecordTime("note", { createdDate: "2026-01-01", updatedDate: "2026-12-04" }, win).kind).toBe("none");
  });
});

describe("the adapters", () => {
  it("A1: each kind's creation and update adapters, instant preferred over the day field", () => {
    const rec = { createdAt: "2026-12-06T10:00:00Z", createdDate: "2026-11-01", updatedAt: "2026-12-06T11:00:00+01:00", updatedDate: "2026-11-02" };
    for (const kind of ["ticket", "note", "lesson"] as const) {
      expect(creationTime(kind, rec)).toEqual({ precision: "instant", field: "createdAt", at: ms("2026-12-06T10:00:00Z") });
      expect(updateTime(kind, rec)).toEqual({ precision: "instant", field: "updatedAt", at: ms("2026-12-06T10:00:00Z") });
    }
    expect(creationTime("issue", { createdAt: "x", discoveredDate: "2026-12-01" })).toMatchObject({ precision: "day", field: "discoveredDate" });
    expect(creationTime("ticket", { createdDate: "2026-12-01" })).toMatchObject({ precision: "day", field: "createdDate" });
    expect(updateTime("issue", { updatedDate: "2026-12-02" })).toMatchObject({ precision: "day", field: "updatedDate" });
    expect(creationTime("ruling", { createdAt: "2026-12-06T09:00:00Z", date: "2026-12-06" })).toMatchObject({ precision: "instant", field: "createdAt" });
    expect(updateTime("ruling", {
      createdAt: "2026-12-01T00:00:00Z",
      acceptance: { createdAt: "2026-12-03T00:00:00Z" }, withdrawal: { createdAt: "2026-12-05T00:00:00Z" }, narrative: { createdAt: "2026-12-02T00:00:00Z" },
    })).toEqual({ precision: "instant", field: "withdrawal.createdAt", at: ms("2026-12-05T00:00:00Z") });
    expect(updateTime("ruling", { createdAt: "2026-12-01T00:00:00Z" }).precision).toBe("unknown");
    const cp = { ownerCheckpoint: { history: [{ at: "2026-12-01T00:00:00Z" }, { at: "2026-12-04T00:00:00Z" }] } };
    expect(creationTime("checkpoint", cp)).toMatchObject({ field: "history[0].at", at: ms("2026-12-01T00:00:00Z") });
    expect(updateTime("checkpoint", cp)).toMatchObject({ field: "history[1].at", at: ms("2026-12-04T00:00:00Z") });
    expect(creationTime("arrangement", { createdDate: "2026-12-01", updatedAt: "2026-12-06T00:00:00Z" })).toMatchObject({ precision: "day" });
    expect(updateTime("arrangement", { createdDate: "2026-12-01", updatedAt: "2026-12-06T00:00:00Z" })).toMatchObject({ precision: "instant", field: "updatedAt" });
    expect(handoverTime("2026-12-06-211048-22853983-slug.md")).toEqual({ precision: "instant", field: "filename", at: ms("2026-12-06T21:10:48Z") });
    expect(handoverTime("2026-12-06-slug.md")).toMatchObject({ precision: "day", day: "2026-12-06" });
    expect(creationTime("handover", { filename: "notes.md" }).precision).toBe("unknown");
    expect(updateTime("handover", { filename: "2026-12-06-slug.md" }).precision).toBe("unknown");
  });

  it("A2: createdAt is preferred over createdDate even when only the day would fall in the window", () => {
    const win = w("2026-12-06T00:00:00Z", "2026-12-07T00:00:00Z");
    const r = classifyRecordTime("ticket", { createdAt: "2026-11-01T00:00:00Z", createdDate: "2026-12-06" }, win);
    expect(r.kind).toBe("none");
  });

  it("A3: a fresh clone of old records gives zero activity and only observations", () => {
    const win = w("2h");
    const checkout = NOW.getTime() - 60_000;
    const old = [
      ["ticket", { createdDate: "2025-01-01", updatedDate: "2025-02-01" }],
      ["issue", { discoveredDate: "2025-01-01" }],
      ["ruling", { createdAt: "2025-03-01T00:00:00Z" }],
      ["handover", { filename: "2025-04-01-old.md" }],
      ["note", {}],
      ["lesson", { createdAt: "garbage" }],
    ] as const;
    const out = old.map(([kind, rec]) => classifyRecordTime(kind, rec as Record<string, unknown>, win, checkout));
    expect(out.filter((r) => r.kind === "activity")).toEqual([]);
    expect(out.map((r) => r.kind)).toEqual(["none", "none", "none", "none", "observation", "observation"]);
    expect(out[4]).toEqual({ kind: "observation", mtime: checkout, label: "changed on disk (checkout time, not write time)" });
    // An mtime outside the window is not even an observation.
    expect(classifyRecordTime("note", {}, win, NOW.getTime() - 3 * 3_600_000).kind).toBe("none");
  });
});

describe("impossible calendar values (review V1, V2)", () => {
  it("V1: an impossible offset-bearing bound throws, and an impossible record timestamp reads unknown", () => {
    for (const bad of ["2026-02-30T12:00:00Z", "2026-13-01T00:00:00Z", "2025-02-29T00:00:00Z", "2026-04-31T00:00:00+05:30", "2026-12-06T24:00:00Z", "2026-12-06T23:60:00Z", "2026-12-06T23:59:60Z", "2026-12-06T10:00:00+15:00", "2026-12-06T10:00:00+05:60"]) {
      expect(() => w(bad), bad).toThrow(ActivityWindowError);
      expect(timePointOf(bad, "updatedAt").precision, bad).toBe("unknown");
    }
    // A leap day in a leap year is real.
    expect(timePointOf("2028-02-29T12:00:00Z", "f")).toMatchObject({ precision: "instant", at: ms("2028-02-29T12:00:00Z") });
    const win = w("2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z");
    expect(classifyRecordTime("ticket", { createdDate: "2025-01-01", updatedAt: "2026-02-30T12:00:00Z" }, win).kind).toBe("none");
  });

  it("V2: a team handover filename with an impossible month or year rollover reads unknown", () => {
    expect(handoverTime("2026-13-06-211048-22853983-slug.md").precision).toBe("unknown");
    expect(handoverTime("2026-00-06-211048-22853983-slug.md").precision).toBe("unknown");
    expect(handoverTime("2026-02-30-211048-22853983-slug.md").precision).toBe("unknown");
  });
});
