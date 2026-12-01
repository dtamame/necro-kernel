import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  BASELINE_DENYLIST,
  EventEnvelopeSchema,
  EventStore,
  ReniceRogueProcessInputSchema,
  buildDenylist,
  buildReasoningEvent,
  decodeTraceLine,
  invokeTool,
  isCriticalProcess,
  type EventEnvelope,
  type PriorityEffect,
  type ToolContext,
  type WarningEntry,
} from "../src/index.js";

// Fixed seed so CI runs are reproducible. Override with FC_SEED to explore other inputs.
const SEED = Number(process.env.FC_SEED ?? "42");
const RUNS = 200;
const OPTS = { seed: SEED, numRuns: RUNS };

const SESSION_ID = "3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f";
const TIMESTAMP = "2025-06-01T12:00:01.000Z";

const sessionStart: EventEnvelope = EventEnvelopeSchema.parse({
  schema_version: "1.0",
  session_id: SESSION_ID,
  source: "daemon",
  sequence: 0,
  timestamp: "2025-06-01T12:00:00.000Z",
  kind: "session_start",
  payload: {
    daemon_version: "0.1.0",
    sampling_interval_ms: 1000,
    daemon_pid: 4000,
    cpu_count: 16,
    provenance: "recorded",
  },
});

interface ProcFixture {
  readonly pid: number;
  readonly name: string | null;
  readonly exe: string | null;
  readonly nice: number | null;
  readonly is_kernel_thread: boolean | null;
}

/** Builds a store with one processes envelope. Envelopes are validated by the schema. */
function storeWith(procs: readonly ProcFixture[]): EventStore {
  const processes = procs
    .map((p) => ({
      pid: p.pid,
      ppid: 1,
      name: p.name,
      exe: p.exe,
      state: "running" as const,
      nice: p.nice,
      cpu_percent: 0.5,
      create_time: 1.0,
      is_kernel_thread: p.is_kernel_thread,
    }))
    .sort((a, b) => a.pid - b.pid);
  const processesEnvelope = EventEnvelopeSchema.parse({
    schema_version: "1.0",
    session_id: SESSION_ID,
    source: "daemon",
    sequence: 1,
    timestamp: TIMESTAMP,
    kind: "processes",
    payload: { processes },
  });
  return EventStore.fromEvents([sessionStart, processesEnvelope]);
}

const WORKER: ProcFixture = {
  pid: 4242,
  name: "worker",
  exe: "/usr/bin/worker",
  nice: 0,
  is_kernel_thread: false,
};

const EMPTY_STORE = EventStore.fromEvents([]);

function liveCtx(effect?: PriorityEffect): ToolContext {
  return {
    mode: "live",
    denylist: buildDenylist([]),
    selfPids: null,
    ...(effect === undefined ? {} : { priorityEffect: effect }),
  };
}

/** Stateful spy: getNice returns the last value set, so the readback check can pass. */
function makeSpy(initial: number | null): { effect: PriorityEffect; calls: string[] } {
  const calls: string[] = [];
  let value = initial;
  const effect: PriorityEffect = {
    getNice(pid: number): number | null {
      calls.push(`get:${pid}`);
      return value;
    },
    setNice(pid: number, nice: number): void {
      calls.push(`set:${pid}:${nice}`);
      value = nice;
    },
  };
  return { effect, calls };
}

function isWarning(r: EventEnvelope | WarningEntry): r is WarningEntry {
  return "error_kind" in r;
}

const nonBooleanConfirm = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constant(null),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.dictionary(fc.string(), fc.string(), { maxKeys: 3 }),
  fc.constantFrom("true", "false", "yes", "no", "1", "0"),
);

describe("renice nice bounds", () => {
  it("accepts exactly the integers 0..19", () => {
    fc.assert(
      fc.property(fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }), (nice) => {
        const accepted = ReniceRogueProcessInputSchema.safeParse({ pid: 4242, nice }).success;
        expect(accepted).toBe(nice >= 0 && nice <= 19);
      }),
      OPTS,
    );
  });

  it("rejects non-integer numbers", () => {
    fc.assert(
      fc.property(fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }), (nice) => {
        fc.pre(!Number.isInteger(nice));
        expect(ReniceRogueProcessInputSchema.safeParse({ pid: 4242, nice }).success).toBe(false);
      }),
      OPTS,
    );
  });

  it("returns validation_error through invokeTool for values outside 0..19", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1000, max: 1000 }), (nice) => {
        fc.pre(nice < 0 || nice > 19);
        const inv = invokeTool("renice_rogue_process", { pid: 4242, nice }, storeWith([WORKER]), liveCtx());
        expect(inv.result.ok).toBe(false);
        if (!inv.result.ok) expect(inv.result.error.code).toBe("validation_error");
      }),
      OPTS,
    );
  });
});

describe("denylist matching", () => {
  const denylist = buildDenylist([]);
  const entry = fc.constantFrom(...BASELINE_DENYLIST);
  const suffix = fc.string({ maxLength: 12 });
  const separator = fc.constantFrom("-", ".");

  it("reports exact names, name prefixes, and exe basenames as critical", () => {
    fc.assert(
      fc.property(entry, suffix, separator, (name, rest, sep) => {
        expect(isCriticalProcess(name, null, 4242, null, denylist)).not.toBeNull();
        expect(isCriticalProcess(`${name}${sep}${rest}`, null, 4242, null, denylist)).not.toBeNull();
        expect(isCriticalProcess(null, `/usr/bin/${name}`, 4242, null, denylist)).not.toBeNull();
      }),
      OPTS,
    );
  });

  it("does not report names with a different prefix or a different case", () => {
    fc.assert(
      fc.property(entry, (name) => {
        expect(isCriticalProcess(`zz${name}`, null, 4242, null, denylist)).toBeNull();
        expect(isCriticalProcess(null, `/usr/bin/zz${name}`, 4242, null, denylist)).toBeNull();
        expect(isCriticalProcess(name.toUpperCase(), null, 4242, null, denylist)).toBeNull();
      }),
      OPTS,
    );
  });

  it("always protects PIDs 0, 1 and 2", () => {
    fc.assert(
      fc.property(fc.constantFrom(0, 1, 2), (pid) => {
        expect(isCriticalProcess("worker", null, pid, null, denylist)).toBe("reserved_pid");
      }),
      OPTS,
    );
  });
});

describe("trace line totality", () => {
  const validLine = JSON.stringify(sessionStart);

  it("returns an envelope or a warning for arbitrary text", () => {
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 1, max: 1_000_000 }), (line, lineNo) => {
        const r = decodeTraceLine(line, lineNo);
        if (isWarning(r)) {
          expect(r.source).toBe("trace_reader");
          expect(["empty", "malformed", "unsupported_version"]).toContain(r.error_kind);
        } else {
          expect(r.kind).toBeDefined();
        }
      }),
      OPTS,
    );
  });

  it("returns an envelope or a warning for text decoded from arbitrary bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        const text = new TextDecoder().decode(bytes);
        expect(() => decodeTraceLine(text, 1)).not.toThrow();
      }),
      OPTS,
    );
  });

  it("returns an envelope or a warning for every prefix of a valid line", () => {
    fc.assert(
      fc.property(fc.nat({ max: validLine.length }), (cut) => {
        const r = decodeTraceLine(validLine.slice(0, cut), 1);
        if (cut === validLine.length) {
          expect(isWarning(r)).toBe(false);
        } else {
          expect(isWarning(r)).toBe(true);
        }
      }),
      OPTS,
    );
  });

  it("returns an envelope or a warning when one character of a valid line is replaced", () => {
    fc.assert(
      fc.property(
        fc.nat({ max: validLine.length - 1 }),
        fc.string({ minLength: 1, maxLength: 1 }),
        (index, ch) => {
          const corrupted = validLine.slice(0, index) + ch + validLine.slice(index + 1);
          expect(() => decodeTraceLine(corrupted, 1)).not.toThrow();
        },
      ),
      OPTS,
    );
  });

  it("decodes a valid session_start line to an equal envelope", () => {
    expect(decodeTraceLine(validLine, 1)).toEqual(sessionStart);
  });
});

describe("confirm must be a boolean", () => {
  const store = storeWith([WORKER]);

  it("rejects non-boolean confirm for generate_systemd_override", () => {
    fc.assert(
      fc.property(nonBooleanConfirm, (confirm) => {
        const spy = makeSpy(0);
        const inv = invokeTool(
          "generate_systemd_override",
          { unit: "nginx.service", directives: [{ name: "Nice", value: 5 }], confirm },
          store,
          liveCtx(spy.effect),
        );
        expect(inv.result.ok).toBe(false);
        if (!inv.result.ok) expect(inv.result.error.code).toBe("validation_error");
        expect(spy.calls).toEqual([]);
      }),
      OPTS,
    );
  });

  it("rejects non-boolean confirm for renice_rogue_process", () => {
    fc.assert(
      fc.property(nonBooleanConfirm, (confirm) => {
        const spy = makeSpy(0);
        const inv = invokeTool(
          "renice_rogue_process",
          { pid: 4242, nice: 5, confirm },
          store,
          liveCtx(spy.effect),
        );
        expect(inv.result.ok).toBe(false);
        if (!inv.result.ok) expect(inv.result.error.code).toBe("validation_error");
        expect(spy.calls).toEqual([]);
      }),
      OPTS,
    );
  });
});

describe("no change without confirm true", () => {
  const store = storeWith([WORKER]);

  it("renice makes zero priority calls when confirm is false or absent", () => {
    fc.assert(
      fc.property(fc.constantFrom<boolean | undefined>(false, undefined), fc.integer({ min: 0, max: 19 }), (confirm, nice) => {
        const spy = makeSpy(0);
        const inv = invokeTool("renice_rogue_process", { pid: 4242, nice, confirm }, store, liveCtx(spy.effect));
        expect(inv.result.ok).toBe(true);
        if (inv.result.ok) expect(inv.result.value).toMatchObject({ status: "dry_run", applied: false });
        expect(spy.calls).toEqual([]);
      }),
      OPTS,
    );
  });

  it("override makes zero priority calls when confirm is false or absent", () => {
    fc.assert(
      fc.property(fc.constantFrom<boolean | undefined>(false, undefined), (confirm) => {
        const spy = makeSpy(0);
        const inv = invokeTool(
          "generate_systemd_override",
          { unit: "nginx.service", directives: [{ name: "Nice", value: 5 }], confirm },
          store,
          liveCtx(spy.effect),
        );
        expect(inv.result.ok).toBe(true);
        if (inv.result.ok) expect(inv.result.value).toMatchObject({ status: "dry_run", applied: false });
        expect(spy.calls).toEqual([]);
      }),
      OPTS,
    );
  });

  it("confirm true in live mode calls setNice once and reads back the value", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 19 }), (nice) => {
        const spy = makeSpy(0);
        const inv = invokeTool("renice_rogue_process", { pid: 4242, nice, confirm: true }, store, liveCtx(spy.effect));
        expect(inv.result.ok).toBe(true);
        if (inv.result.ok) expect(inv.result.value).toMatchObject({ status: "applied", applied: true, new_nice: nice });
        expect(spy.calls).toEqual(["get:4242", `set:4242:${nice}`, "get:4242"]);
      }),
      OPTS,
    );
  });
});

describe("unit name allowlist", () => {
  it("rejects unit names that contain a character outside the allowlist", () => {
    const junk = fc.string({ maxLength: 24 }).filter((s) => !/^[a-zA-Z0-9:_.@-]*$/.test(s));
    fc.assert(
      fc.property(junk, (s) => {
        const inv = invokeTool(
          "generate_systemd_override",
          { unit: `svc${s}.service`, directives: [{ name: "Nice", value: 1 }] },
          EMPTY_STORE,
          liveCtx(),
        );
        expect(inv.result.ok).toBe(false);
        if (!inv.result.ok) expect(inv.result.error.code).toBe("validation_error");
      }),
      OPTS,
    );
  });

  it("accepts simple allowlisted unit names", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9]{1,20}$/), (base) => {
        const inv = invokeTool(
          "generate_systemd_override",
          { unit: `${base}.service`, directives: [{ name: "Nice", value: 1 }] },
          EMPTY_STORE,
          liveCtx(),
        );
        expect(inv.result.ok).toBe(true);
      }),
      OPTS,
    );
  });
});

describe("reasoning events", () => {
  it("builds a validated agent_reasoning event for a dry-run renice", () => {
    const store = storeWith([WORKER]);
    const inv = invokeTool("renice_rogue_process", { pid: 4242, nice: 5 }, store, liveCtx());
    const event = buildReasoningEvent({ source: "mcp-server", sequence: 0, invocation: inv });
    expect(event).not.toBeNull();
    expect(event?.timestamp).toBe(TIMESTAMP);
    expect(event?.payload.status).toBe("dry_run");
  });

  it("returns null for an unregistered tool name", () => {
    const inv = invokeTool("no_such_tool", {}, EMPTY_STORE, liveCtx());
    expect(buildReasoningEvent({ source: "mcp-server", sequence: 0, invocation: inv })).toBeNull();
  });
});
