import { describe, expect, it } from "vitest";
import { contrastRatio, THEME } from "../src/theme";
import { SPEEDS, indexAtTime, isSpeed, loadTrace, visibleEvents } from "../src/replay";
import { backoffSeconds } from "../src/live";

const SESSION = "3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f";

const SESSION_START = JSON.stringify({
  schema_version: "1.0",
  session_id: SESSION,
  source: "daemon",
  sequence: 0,
  timestamp: "2025-06-01T12:00:00.000Z",
  kind: "session_start",
  payload: {
    daemon_version: "0.1.0",
    sampling_interval_ms: 1000,
    daemon_pid: 4242,
    cpu_count: 16,
    provenance: "recorded",
  },
});

const SYSTEM_LOAD = JSON.stringify({
  schema_version: "1.0",
  session_id: SESSION,
  source: "daemon",
  sequence: 1,
  timestamp: "2025-06-01T12:00:01.000Z",
  kind: "system_load",
  payload: {
    load1: 2.15,
    load5: 1.8,
    load15: 1.42,
    running: 3,
    total: 812,
    last_pid: 98123,
    cpu_count: 16,
  },
});

const INVALID_LINE = JSON.stringify({ not: "an event envelope" });

describe("loadTrace", () => {
  it("returns one envelope and one warning for one valid and one invalid line", () => {
    const text = `${SESSION_START}\n${INVALID_LINE}\n`;
    const loaded = loadTrace(text);
    expect(loaded.events).toHaveLength(1);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]?.line_no).toBe(2);
    expect(loaded.events[0]?.kind).toBe("session_start");
  });

  it("never throws on arbitrary text", () => {
    expect(() => loadTrace("\u0000\n{\n\r\n[]")).not.toThrow();
  });
});

describe("visibleEvents", () => {
  it("returns a longer prefix for each larger index", () => {
    const events = loadTrace(`${SESSION_START}\n${SYSTEM_LOAD}\n`).events;
    let previous = -1;
    for (let index = 0; index <= events.length + 2; index += 1) {
      const length = visibleEvents(events, index).length;
      expect(length).toBeGreaterThanOrEqual(previous);
      previous = length;
    }
    expect(visibleEvents(events, 1)).toHaveLength(1);
    expect(visibleEvents(events, 99)).toHaveLength(events.length);
  });
});

describe("playback", () => {
  it("has exactly the speeds 0.5, 1, 2, and 4", () => {
    expect([...SPEEDS]).toEqual([0.5, 1, 2, 4]);
    expect(isSpeed(3)).toBe(false);
    expect(isSpeed(2)).toBe(true);
  });

  it("maps virtual time to a monotone event index", () => {
    const events = loadTrace(`${SESSION_START}\n${SYSTEM_LOAD}\n`).events;
    const t0 = Date.parse("2025-06-01T12:00:00.000Z");
    expect(indexAtTime(events, t0, 0)).toBe(1);
    expect(indexAtTime(events, t0, 1000)).toBe(2);
    expect(indexAtTime(events, t0, 500)).toBe(1);
  });
});

describe("backoff", () => {
  it("starts at 1 second and caps at 30 seconds", () => {
    expect(backoffSeconds(0)).toBe(1);
    expect(backoffSeconds(1)).toBe(2);
    expect(backoffSeconds(10)).toBe(30);
  });
});

describe("theme contrast", () => {
  it("meets 4.5:1 for every text token on the surface", () => {
    expect(contrastRatio(THEME.text, THEME.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(THEME.muted, THEME.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(THEME.accent, THEME.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(THEME.warn, THEME.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(THEME.danger, THEME.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("gives black on white the maximum ratio of 21", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
  });
});
