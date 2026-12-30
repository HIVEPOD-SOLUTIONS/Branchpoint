import { describe, expect, test } from "bun:test";
import type { Status } from "../shared/protocol.ts";
import { decideIdle } from "../src/idle.ts";
import { expired, parseRetention } from "../src/retention.ts";
import { quantile, summarize } from "../src/stats.ts";
import { formatDuration, formatSize, parseDuration, parseMoment, parseSize } from "../src/units.ts";

describe("units", () => {
  test("durations", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("7d")).toBe(604_800_000);
    expect(parseDuration("off")).toBeNull();
    expect(() => parseDuration("5 minutes")).toThrow();
    expect(formatDuration(90_000)).toBe("1.5m");
    expect(formatDuration(null)).toBe("off");
  });

  test("sizes count in powers of 1024", () => {
    expect(parseSize("1GiB")).toBe(1024 ** 3);
    expect(parseSize("512M")).toBe(512 * 1024 ** 2);
    expect(() => parseSize("lots")).toThrow();
    expect(formatSize(1536 * 1024 ** 2)).toBe("1.50 GiB");
  });

  test("moments", () => {
    const now = new Date(2026, 11, 30, 12, 30, 0);
    expect(parseMoment("12:02", now)).toEqual(new Date(2026, 11, 30, 12, 2, 0));
    // A clock time still to come today means yesterday.
    expect(parseMoment("13:00", now)).toEqual(new Date(2026, 11, 29, 13, 0, 0));
    expect(parseMoment("5m ago", now)).toEqual(new Date(now.getTime() - 300_000));
    expect(parseMoment("-90s", now)).toEqual(new Date(now.getTime() - 90_000));
    expect(parseMoment("2026-12-30T11:00:00Z", now).toISOString()).toBe("2026-12-30T11:00:00.000Z");
    expect(() => parseMoment("yesterday-ish", now)).toThrow();
  });
});

describe("retention", () => {
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  test("tiers parse youngest first", () => {
    expect(parseRetention("60m,24h,7d")).toEqual([{ reach: hour, every: 0 }, { reach: day, every: hour }, { reach: 7 * day, every: day }]);
    expect(() => parseRetention("24h,60m")).toThrow(/further back/);
    expect(() => parseRetention("forever")).toThrow();
  });

  test("keeps every recent point, one per hour, one per day, and nothing older", () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const tiers = parseRetention("60m,24h,7d");
    const points = [
      { id: "recent-1", at: now - 1 * minute },
      { id: "recent-2", at: now - 2 * minute },
      { id: "hour-a-new", at: now - 3 * hour + 10 * minute },
      { id: "hour-a-old", at: now - 3 * hour + 5 * minute },
      { id: "day-a-new", at: now - 3 * day + hour },
      { id: "day-a-old", at: now - 3 * day + 30 * minute },
      { id: "ancient", at: now - 30 * day },
      { id: "ancient-pinned", at: now - 40 * day, pinned: true },
      { id: "ancient-needed", at: now - 50 * day, needed: true },
    ];
    expect(expired(points, tiers, now).sort()).toEqual(["ancient", "day-a-old", "hour-a-old"]);
  });

  test("never lets go of the newest point", () => {
    const now = Date.now();
    expect(expired([{ id: "only", at: now - 365 * day }], parseRetention("1h"), now)).toEqual([]);
  });
});

describe("idle", () => {
  const status = (sessions: number, idleForMs: number): Status => ({
    agent: { version: "t", startedAt: "", machine: null, db: null, pid: 1, uptimeMs: 1 },
    pg: { up: true, inRecovery: false },
    activity: { clientSessions: sessions, activeQueries: 0, idleInTransaction: 0, lastSeenAt: "", idleForMs, transactions: 0 },
    cache: { hit: 0, read: 0, ratio: null },
    lastCapture: null,
    captures: 0,
    fork: null,
    wakes: [],
    hooks: [],
  });
  const base = { idleAfterMs: 60_000, now: 1_000_000, awakeSince: null, minAwakeMs: 30_000 };

  test("hibernates only with no client for long enough", () => {
    expect(decideIdle({ ...base, status: status(0, 61_000) }).hibernate).toBe(true);
    expect(decideIdle({ ...base, status: status(0, 59_000) })).toEqual({ hibernate: false, why: "idle for 59s" });
    expect(decideIdle({ ...base, status: status(1, 600_000) })).toEqual({ hibernate: false, why: "1 client session" });
  });

  test("never on doubt", () => {
    expect(decideIdle({ ...base, status: null }).hibernate).toBe(false);
    expect(decideIdle({ ...base, idleAfterMs: null, status: status(0, 1e9) }).hibernate).toBe(false);
    const down = status(0, 1e9);
    down.pg = { up: false };
    expect(decideIdle({ ...base, status: down }).hibernate).toBe(false);
    const forking = status(0, 1e9);
    forking.fork = { done: false } as Status["fork"];
    expect(decideIdle({ ...base, status: forking }).hibernate).toBe(false);
  });

  test("stays up for a while after a wake", () => {
    expect(decideIdle({ ...base, awakeSince: base.now - 10_000, status: status(0, 120_000) })).toEqual({ hibernate: false, why: "woke only just now" });
    expect(decideIdle({ ...base, awakeSince: base.now - 40_000, status: status(0, 120_000) }).hibernate).toBe(true);
  });
});

describe("stats", () => {
  test("median and p95 interpolate", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    const summary = summarize(Array.from({ length: 101 }, (_, index) => index));
    expect(summary.median).toBe(50);
    expect(summary.p95).toBe(95);
    expect(summarize([Number.NaN, 4]).n).toBe(1);
  });
});
