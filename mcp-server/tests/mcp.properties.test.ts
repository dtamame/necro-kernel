import * as path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  EventEnvelopeSchema,
  EventStore,
  GenerateSystemdOverrideInputSchema,
  ReniceRogueProcessInputSchema,
  buildDenylist,
  invokeTool,
  type EventEnvelope,
  type PriorityEffect,
  type ToolContext,
} from "@necro-kernel/tool-core";
import { resolveTracePath } from "../src/config.js";
import { MAX_FRAME_BYTES, classifyFrame, type FrameVerdict } from "../src/frame-guard.js";
import { LineBuffer } from "../src/line-buffer.js";

const SEED = Number(process.env.FC_SEED ?? "42");
const PROPS = { seed: Number.isInteger(SEED) ? SEED : 42, numRuns: 100 };
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** JSON-RPC 2.0 error codes the frame guard may return. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const KNOWN_CODES: readonly number[] = [PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND];

/** The complete set of verdict kinds. Any other value is a defect. */
const VERDICT_KINDS: readonly FrameVerdict["kind"][] = ["forward", "error", "drop"];

/**
 * Concrete output invariants for every verdict:
 * - forward: the message is a JSON object with jsonrpc "2.0".
 * - error: the code is one of the three JSON-RPC codes above, and the id is null, a string, or a number.
 * - drop: the reason is a non-empty string.
 */
function assertVerdictInvariants(verdict: FrameVerdict): void {
  expect(VERDICT_KINDS).toContain(verdict.kind);
  if (verdict.kind === "forward") {
    const message: unknown = verdict.message;
    expect(message).toMatchObject({ jsonrpc: "2.0" });
  } else if (verdict.kind === "error") {
    expect(KNOWN_CODES).toContain(verdict.code);
    const id: unknown = verdict.id;
    expect(id === null || typeof id === "string" || typeof id === "number").toBe(true);
  } else {
    expect(verdict.reason.length).toBeGreaterThan(0);
  }
}

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Spy adapter. Counts every call so tests can assert that no priority change happened. */
function spyEffect(): { readonly effect: PriorityEffect; readonly counts: { get: number; set: number } } {
  const counts = { get: 0, set: 0 };
  const effect: PriorityEffect = {
    getNice(): number | null {
      counts.get += 1;
      return 0;
    },
    setNice(): void {
      counts.set += 1;
    },
  };
  return { effect, counts };
}

const SESSION_ID = "3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f";

function fixtureStore(): EventStore {
  const sessionStart = EventEnvelopeSchema.parse({
    schema_version: "1.0",
    session_id: SESSION_ID,
    source: "daemon",
    sequence: 0,
    timestamp: "2025-01-01T00:00:00.000Z",
    kind: "session_start",
    payload: {
      daemon_version: "0.1.0",
      sampling_interval_ms: 1000,
      daemon_pid: 4242,
      cpu_count: 8,
      provenance: "synthesized",
    },
  });
  const processes = EventEnvelopeSchema.parse({
    schema_version: "1.0",
    session_id: SESSION_ID,
    source: "daemon",
    sequence: 1,
    timestamp: "2025-01-01T00:00:01.000Z",
    kind: "processes",
    payload: {
      processes: [
        {
          pid: 5000,
          ppid: 1,
          name: "worker",
          exe: "/usr/bin/worker",
          state: "running",
          nice: 0,
          cpu_percent: 99.5,
          create_time: 1.5,
          is_kernel_thread: false,
        },
      ],
    },
  });
  const events: EventEnvelope[] = [sessionStart, processes];
  return EventStore.fromEvents(events);
}

describe("(a) classifyFrame totality and verdict invariants", () => {
  it("returns a verdict that satisfies the invariants for arbitrary bytes and strings", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.uint8Array({ maxLength: 512 }),
          fc.string({ maxLength: 256 }).map((s) => encode(s)),
        ),
        (bytes) => {
          assertVerdictInvariants(classifyFrame(bytes));
        },
      ),
      PROPS,
    );
  });

  it("answers -32700 for every frame that is not valid UTF-8", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }).filter((bytes) => !isValidUtf8(bytes)),
        (bytes) => {
          expect(classifyFrame(bytes)).toMatchObject({ kind: "error", code: PARSE_ERROR, id: null });
        },
      ),
      PROPS,
    );
  });
});

describe("(b) oversized frames", () => {
  it("yields -32600 for any valid-looking frame longer than 1 MiB", () => {
    const prefix = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"';
    const suffix = '"}}';
    fc.assert(
      fc.property(fc.integer({ min: MAX_FRAME_BYTES + 1, max: MAX_FRAME_BYTES + 256 }), (length) => {
        const text = prefix + "a".repeat(length - prefix.length - suffix.length) + suffix;
        const bytes = encode(text);
        expect(bytes.byteLength).toBe(length);
        expect(classifyFrame(bytes)).toMatchObject({ kind: "error", code: INVALID_REQUEST, id: null });
      }),
      { seed: PROPS.seed, numRuns: 100 },
    );
  });
});

describe("(c) truncated JSON-RPC requests", () => {
  const requestArb = fc.record({
    id: fc.oneof(fc.integer({ min: 0, max: 1_000_000_000 }), fc.stringMatching(/^[a-z0-9-]{1,12}$/)),
    method: fc.constantFrom("ping", "tools/list", "tools/call"),
  });

  it("forwards a complete request and answers every strict prefix with -32700", () => {
    fc.assert(
      fc.property(requestArb, ({ id, method }) => {
        const text = JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "inspect_pcie_bus", arguments: {} } });
        expect(classifyFrame(encode(text)).kind).toBe("forward");
        // Every strict prefix of a JSON object is invalid JSON, so the guard must answer -32700.
        for (let k = 1; k < text.length; k += 1) {
          expect(classifyFrame(encode(text.slice(0, k)))).toMatchObject({ kind: "error", code: PARSE_ERROR });
        }
      }),
      PROPS,
    );
  });
});

describe("(d) generate_systemd_override input rejection", () => {
  const accepts = (unit: string, confirm?: boolean): boolean =>
    GenerateSystemdOverrideInputSchema.safeParse({
      unit,
      directives: [{ name: "Nice", value: 5 }],
      ...(confirm === undefined ? {} : { confirm }),
    }).success;

  it("rejects unit names with a character outside the allowlist", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 1 }).filter((c) => !/^[a-zA-Z0-9:_.@-]$/.test(c)),
        fc.stringMatching(/^[a-z]{1,8}$/),
        (bad, stem) => {
          expect(accepts(`${stem}${bad}.service`)).toBe(false);
        },
      ),
      PROPS,
    );
  });

  it("rejects '..' and a leading '-' in unit names", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{1,8}$/), (stem) => {
        expect(accepts(`${stem}..${stem}.service`)).toBe(false);
        expect(accepts(`-${stem}.service`)).toBe(false);
      }),
      PROPS,
    );
  });

  it("rejects shell-metacharacter payloads", () => {
    for (const unit of ["x.service; rm -rf /", "x.service && id", "$(reboot).service", "a/b.service", "a b.service", "a\nb.service"]) {
      expect(accepts(unit)).toBe(false);
    }
  });

  it("rejects directive values containing newline, CR, brackets, or '='", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("\n", "\r", "[", "]", "="),
        fc.string({ maxLength: 8 }),
        (injected, rest) => {
          const memory = GenerateSystemdOverrideInputSchema.safeParse({
            unit: "x.service",
            directives: [{ name: "MemoryMax", value: `1G${injected}${rest}` }],
          });
          const cpu = GenerateSystemdOverrideInputSchema.safeParse({
            unit: "x.service",
            directives: [{ name: "CPUQuota", value: `50%${injected}${rest}` }],
          });
          expect(memory.success).toBe(false);
          expect(cpu.success).toBe(false);
        },
      ),
      PROPS,
    );
  });
});

describe("(e) renice_rogue_process nice bounds and confirm handling", () => {
  it("accepts nice exactly in 0..19 at the input schema level", () => {
    fc.assert(
      fc.property(fc.integer({ min: -2_000_000, max: 2_000_000 }), (nice) => {
        const ok = ReniceRogueProcessInputSchema.safeParse({ pid: 5000, nice }).success;
        expect(ok).toBe(nice >= 0 && nice <= 19);
      }),
      PROPS,
    );
  });

  it("never calls the priority effect unless confirm is the boolean true", () => {
    const store = fixtureStore();
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 19 }),
        fc.constantFrom<unknown>(undefined, false, "true", 1, "yes"),
        (nice, confirm) => {
          const { effect, counts } = spyEffect();
          const ctx: ToolContext = {
            mode: "live",
            denylist: buildDenylist([]),
            selfPids: { server: 99_999, parent: 99_998 },
            priorityEffect: effect,
          };
          const input: Record<string, unknown> = { pid: 5000, nice };
          if (confirm !== undefined) input.confirm = confirm;
          invokeTool("renice_rogue_process", input, store, ctx);
          expect(counts.get).toBe(0);
          expect(counts.set).toBe(0);
        },
      ),
      PROPS,
    );
  });
});

describe("(f) malformed JSON-RPC traffic through the line pipeline", () => {
  const rpcLike = fc.record({
    jsonrpc: fc.constantFrom<unknown>("2.0", "1.0", 2),
    id: fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.double()),
    method: fc.oneof(fc.constantFrom("ping", "tools/call", "tools/list", "initialize", "notifications/initialized", "nope"), fc.string()),
    params: fc.oneof(fc.constant(undefined), fc.array(fc.integer()), fc.string()),
  });

  // A frame is one line: non-empty and free of the newline byte, so the split is exact.
  const isOneLine = (bytes: Uint8Array): boolean => bytes.length > 0 && !bytes.includes(0x0a);
  const frameArb = fc
    .oneof(fc.uint8Array({ maxLength: 200 }), rpcLike.map((v) => encode(JSON.stringify(v))))
    .filter(isOneLine);

  it("yields exactly one valid verdict per line, however the stream is chunked", () => {
    fc.assert(
      fc.property(
        fc.array(frameArb, { maxLength: 20 }),
        fc.array(fc.nat({ max: 400 }), { maxLength: 10 }),
        (frames, cuts) => {
          const joined: number[] = [];
          for (const frame of frames) joined.push(...frame, 0x0a);
          const stream = Uint8Array.from(joined);
          const buffer = new LineBuffer(MAX_FRAME_BYTES);
          const boundaries = [...new Set(cuts.map((c) => Math.min(c, stream.byteLength)))].sort((a, b) => a - b);
          let previous = 0;
          const chunks: Uint8Array[] = [];
          for (const boundary of [...boundaries, stream.byteLength]) {
            chunks.push(stream.subarray(previous, boundary));
            previous = boundary;
          }
          const verdicts: FrameVerdict[] = [];
          for (const chunk of chunks) {
            for (const event of buffer.push(chunk)) {
              if (event.kind === "line") verdicts.push(classifyFrame(event.bytes));
            }
          }
          // One line per frame, and each verdict satisfies the invariants.
          expect(verdicts).toHaveLength(frames.length);
          for (const verdict of verdicts) assertVerdictInvariants(verdict);
        },
      ),
      PROPS,
    );
  });
});

describe("(g) trace path guard", () => {
  const ROOT = "/var/lib/necro-kernel/traces";
  const segmentArb = fc.oneof(
    fc.constant(".."),
    fc.constant("."),
    fc.constant(""),
    fc.stringMatching(/^[a-z]{1,6}$/),
  );

  it("accepts a path only when it has no '..' segment and resolves strictly inside the root", () => {
    fc.assert(
      fc.property(fc.array(segmentArb, { minLength: 1, maxLength: 6 }), fc.boolean(), (segments, absolute) => {
        const requested = (absolute ? "/" : "") + segments.join("/");
        const result = resolveTracePath(ROOT, requested);
        const hasDotDot = requested.split("/").includes("..");
        const resolved = path.resolve(ROOT, requested);
        const inside = resolved.startsWith(`${ROOT}/`);
        expect(result.ok).toBe(!hasDotDot && inside);
        if (result.ok) expect(result.path).toBe(resolved);
      }),
      PROPS,
    );
  });

  it("refuses a classic traversal example", () => {
    expect(resolveTracePath(ROOT, "../etc/passwd").ok).toBe(false);
    expect(resolveTracePath(ROOT, "session.jsonl").ok).toBe(true);
  });
});
