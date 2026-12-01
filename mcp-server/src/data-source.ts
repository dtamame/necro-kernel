import { realpath as fsRealpath, readFile as fsReadFile } from "node:fs/promises";
import {
  type EventEnvelope,
  type WarningEntry,
  decodeTraceLine,
} from "@necro-kernel/tool-core";
import { isStrictlyInside } from "./config.js";
import { describeError, logLine } from "./log.js";
import { SseParser, type SseMessage } from "./sse-parser.js";

/**
 * Telemetry_Source. The live source follows the Daemon's /events SSE stream. The replay
 * source reads a JSONL trace file. Both validate every line with the Tool_Core decoder.
 * Neither reads /proc, /sys, or NVML.
 */

export interface DataSource {
  readonly mode: "live" | "replay";
  /** Starts consuming the source. Replay loads and validates its trace file here. */
  start(): Promise<void>;
  /** Currently retained valid envelopes. Callers must not mutate the returned array. */
  events(): readonly EventEnvelope[];
  /** Invalid input seen so far (SSE messages or trace lines). */
  localWarnings(): readonly WarningEntry[];
  close(): Promise<void>;
}

export const LIVE_HARDWARE_RETENTION = 3600;
export const LOCAL_WARNING_RETENTION = 512;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/** Reconnect delay: 1 s doubling up to 30 s. attempt 0 gives 1 s. */
export function backoffDelayMs(attempt: number): number {
  const exponent = Math.min(Math.max(0, Math.floor(attempt)), 30);
  return Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** exponent);
}

function pushCapped<T>(list: T[], item: T, cap: number): void {
  list.push(item);
  if (list.length > cap) list.splice(0, list.length - cap);
}

export interface LiveDeps {
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

const defaultLiveDeps: LiveDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (message) => logLine("warn", message),
};

export class LiveSource implements DataSource {
  readonly mode = "live" as const;
  private readonly url: string;
  private readonly deps: LiveDeps;
  private sessionId: string | null = null;
  private sessionStart: EventEnvelope | null = null;
  private hardware: EventEnvelope[] = [];
  private warnings: EventEnvelope[] = [];
  private local: WarningEntry[] = [];
  private lastEventId: string | null = null;
  private messageCount = 0;
  private closed = false;
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;

  constructor(origin: string, deps: Partial<LiveDeps> = {}) {
    this.url = `${origin}/events`;
    this.deps = { ...defaultLiveDeps, ...deps };
  }

  start(): Promise<void> {
    if (this.loop === null) this.loop = this.run();
    return Promise.resolve();
  }

  events(): readonly EventEnvelope[] {
    return this.sessionStart === null ? [...this.hardware, ...this.warnings] : [this.sessionStart, ...this.hardware, ...this.warnings];
  }

  localWarnings(): readonly WarningEntry[] {
    return this.local;
  }

  close(): Promise<void> {
    this.closed = true;
    this.controller?.abort();
    return Promise.resolve();
  }

  private async run(): Promise<void> {
    let attempt = 0;
    while (!this.closed) {
      try {
        await this.connectOnce(() => {
          attempt = 0;
        });
      } catch (err) {
        if (this.closed) break;
        this.deps.log?.(`sse connection failed: ${describeError(err)}`);
      }
      if (this.closed) break;
      const delay = backoffDelayMs(attempt);
      attempt += 1;
      await this.deps.sleep(delay);
    }
  }

  private async connectOnce(onSessionStart: () => void): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.lastEventId !== null) headers["Last-Event-ID"] = this.lastEventId;

    const response = await this.deps.fetch(this.url, { headers, signal: controller.signal });
    if (!response.ok || response.body === null) throw new Error(`daemon responded with status ${response.status}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = new SseParser();
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const text = decoder.decode(result.value, { stream: true });
      for (const message of parser.feed(text)) this.handleMessage(message, onSessionStart);
    }
  }

  private handleMessage(message: SseMessage, onSessionStart: () => void): void {
    this.messageCount += 1;
    if (message.oversized) {
      pushCapped(this.local, oversizedWarning(this.messageCount, message.id), LOCAL_WARNING_RETENTION);
      return;
    }
    const decoded = decodeTraceLine(message.data, this.messageCount);
    if (!("kind" in decoded)) {
      pushCapped(this.local, decoded, LOCAL_WARNING_RETENTION);
      return;
    }
    if (decoded.kind === "agent_reasoning") return;

    if (decoded.kind === "session_start") {
      if (this.sessionId !== null && decoded.session_id !== this.sessionId) {
        this.hardware = [];
        this.warnings = [];
        this.lastEventId = null;
      }
      this.sessionId = decoded.session_id;
      this.sessionStart = decoded;
      onSessionStart();
      return;
    }

    if (message.id !== null) this.lastEventId = message.id;
    if (decoded.kind === "warning") {
      pushCapped(this.warnings, decoded, LOCAL_WARNING_RETENTION);
    } else {
      pushCapped(this.hardware, decoded, LIVE_HARDWARE_RETENTION);
    }
  }
}

function oversizedWarning(lineNo: number, id: string | null): WarningEntry {
  return {
    source: "trace_reader",
    scope: "local",
    line_no: lineNo,
    error_kind: "malformed",
    message: id === null ? "SSE message exceeds 1 MiB" : `SSE message ${id} exceeds 1 MiB`,
  };
}

export interface ReplayIo {
  realpath(p: string): Promise<string>;
  readFile(p: string): Promise<Uint8Array>;
}

const defaultReplayIo: ReplayIo = {
  realpath: (p) => fsRealpath(p),
  readFile: (p) => fsReadFile(p),
};

export class TraceGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceGuardError";
  }
}

/** Splits bytes on LF. A trailing empty segment after the final LF is dropped. */
function splitLf(bytes: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x0a) {
      lines.push(bytes.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < bytes.byteLength) lines.push(bytes.subarray(start));
  return lines;
}

export class ReplaySource implements DataSource {
  readonly mode = "replay" as const;
  private loaded: EventEnvelope[] = [];
  private warnings: WarningEntry[] = [];

  constructor(
    private readonly tracePath: string,
    private readonly traceRoot: string,
    private readonly io: ReplayIo = defaultReplayIo,
  ) {}

  /**
   * Resolves symlinks and refuses any file whose real location is outside the real
   * TRACE_ROOT. Then reads and decodes the file. Lines are decoded as UTF-8 one at a time,
   * so an invalid line becomes a warning and the rest of the file still loads.
   */
  async start(): Promise<void> {
    const realRoot = await this.io.realpath(this.traceRoot);
    const realFile = await this.io.realpath(this.tracePath);
    if (!isStrictlyInside(realRoot, realFile)) {
      throw new TraceGuardError("trace file resolves outside TRACE_ROOT");
    }
    const bytes = await this.io.readFile(realFile);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const events: EventEnvelope[] = [];
    const warnings: WarningEntry[] = [];
    splitLf(bytes).forEach((segment, index) => {
      const lineNo = index + 1;
      let text: string;
      try {
        text = decoder.decode(segment);
      } catch {
        warnings.push({
          source: "trace_reader",
          scope: "local",
          line_no: lineNo,
          error_kind: "malformed",
          message: "line is not valid UTF-8",
        });
        return;
      }
      const line = text.endsWith("\r") ? text.slice(0, -1) : text;
      const decoded = decodeTraceLine(line, lineNo);
      if ("kind" in decoded) events.push(decoded);
      else warnings.push(decoded);
    });
    this.loaded = events;
    this.warnings = warnings;
  }

  events(): readonly EventEnvelope[] {
    return this.loaded;
  }

  localWarnings(): readonly WarningEntry[] {
    return this.warnings;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
