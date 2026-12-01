import * as path from "node:path";
import { buildDenylist } from "@necro-kernel/tool-core";
import { z } from "zod";

export const DEFAULT_DAEMON_URL = "http://127.0.0.1:8765";
export const DEFAULT_HTTP_PORT = 8766;
export const HTTP_HOST = "127.0.0.1";

const CRITICAL_ENTRY_PATTERN = /^[A-Za-z0-9._:+-]+$/;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const ENV_KEYS = [
  "REPLAY_MODE",
  "TRACE_PATH",
  "TRACE_ROOT",
  "DAEMON_URL",
  "MCP_TRANSPORT",
  "MCP_HTTP_HOST",
  "MCP_HTTP_PORT",
  "NECRO_CRITICAL_PROCESSES",
  "REASONING_TRACE_PATH",
] as const;

const EnvSchema = z
  .object({
    REPLAY_MODE: z.enum(["true", "false"]).default("false"),
    TRACE_PATH: z.string().min(1).optional(),
    TRACE_ROOT: z.string().min(1).optional(),
    DAEMON_URL: z.string().min(1).default(DEFAULT_DAEMON_URL),
    MCP_TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
    MCP_HTTP_HOST: z.string().optional(),
    MCP_HTTP_PORT: z.string().regex(/^[0-9]{1,5}$/, { message: "must be a decimal port number" }).optional(),
    NECRO_CRITICAL_PROCESSES: z.string().optional(),
    REASONING_TRACE_PATH: z.string().min(1).optional(),
  })
  .strict();

export interface ConfigIssue {
  readonly variable: string;
  readonly message: string;
}

export interface McpConfig {
  /** Present only in replay mode: the validated, absolute trace file path. */
  readonly replay: { readonly tracePath: string } | null;
  readonly traceRoot: string;
  /** Daemon origin with no path. "localhost" is rewritten to 127.0.0.1. */
  readonly daemonOrigin: string;
  readonly transport: "stdio" | "http";
  readonly httpHost: typeof HTTP_HOST;
  readonly httpPort: number;
  readonly reasoningTracePath: string | null;
  /** Sorted, deduplicated. Always a superset of the Baseline_Denylist. */
  readonly denylist: readonly string[];
}

export type ConfigResult =
  | { readonly ok: true; readonly config: McpConfig }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] };

export interface LoadOptions {
  /** Base for a relative TRACE_ROOT. Defaults to process.cwd(). */
  readonly cwd?: string;
}

/** True when target is a strict descendant of root. Both must be absolute and normalized. */
export function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

export type TracePathResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Lexical path guard. Refuses NUL bytes, any ".." segment, and any path that does not
 * resolve to a location strictly inside root. The realpath (symlink) check is in data-source.ts.
 */
export function resolveTracePath(root: string, requested: string): TracePathResolution {
  if (requested.includes("\u0000")) return { ok: false, reason: "must not contain NUL" };
  if (requested.split("/").includes("..")) return { ok: false, reason: "must not contain '..' segments" };
  const absolute = path.resolve(root, requested);
  if (!isStrictlyInside(root, absolute)) return { ok: false, reason: "must resolve to a file inside TRACE_ROOT" };
  return { ok: true, path: absolute };
}

export type DaemonUrlResolution = { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly message: string };

/** Accepts only http URLs whose hostname is exactly 127.0.0.1 or localhost, without credentials. */
export function normalizeDaemonUrl(raw: string): DaemonUrlResolution {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "must be an absolute http URL" };
  }
  if (url.protocol !== "http:") return { ok: false, message: "must use the http scheme" };
  if (url.username !== "" || url.password !== "") return { ok: false, message: "must not contain credentials" };
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) return { ok: false, message: "host must be 127.0.0.1 or localhost" };
  const port = url.port === "" ? "80" : url.port;
  return { ok: true, origin: `http://${HTTP_HOST}:${port}` };
}

export interface CriticalParse {
  readonly entries: readonly string[];
  readonly invalid: readonly string[];
}

/** Parses NECRO_CRITICAL_PROCESSES. An empty value means no extra names. */
export function parseCriticalProcesses(raw: string | undefined): CriticalParse {
  if (raw === undefined || raw.trim() === "") return { entries: [], invalid: [] };
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length >= 1 && trimmed.length <= 64 && CRITICAL_ENTRY_PATTERN.test(trimmed)) {
      entries.push(trimmed);
    } else {
      invalid.push(trimmed);
    }
  }
  return { entries, invalid };
}

/** Validates the environment. Never throws. Collects issues rather than stopping at the first one. */
export function loadConfig(env: Readonly<Record<string, string | undefined>>, options: LoadOptions = {}): ConfigResult {
  const picked: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) picked[key] = value;
  }

  const parsed = EnvSchema.safeParse(picked);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? "environment"),
        message: issue.message,
      })),
    };
  }

  const data = parsed.data;
  const issues: ConfigIssue[] = [];
  const traceRoot = path.resolve(options.cwd ?? process.cwd(), data.TRACE_ROOT ?? ".");
  const replayRequested = data.REPLAY_MODE === "true";

  if (replayRequested && data.TRACE_PATH === undefined) {
    issues.push({ variable: "TRACE_PATH", message: "required when REPLAY_MODE is true" });
  }

  let tracePath: string | null = null;
  if (data.TRACE_PATH !== undefined) {
    const resolved = resolveTracePath(traceRoot, data.TRACE_PATH);
    if (resolved.ok) tracePath = resolved.path;
    else issues.push({ variable: "TRACE_PATH", message: resolved.reason });
  }

  let reasoningTracePath: string | null = null;
  if (data.REASONING_TRACE_PATH !== undefined) {
    const resolved = resolveTracePath(traceRoot, data.REASONING_TRACE_PATH);
    if (resolved.ok) reasoningTracePath = resolved.path;
    else issues.push({ variable: "REASONING_TRACE_PATH", message: resolved.reason });
  }

  const daemon = normalizeDaemonUrl(data.DAEMON_URL);
  if (!daemon.ok) issues.push({ variable: "DAEMON_URL", message: daemon.message });

  if (data.MCP_HTTP_HOST !== undefined && data.MCP_HTTP_HOST !== HTTP_HOST) {
    issues.push({ variable: "MCP_HTTP_HOST", message: "must be 127.0.0.1; the HTTP transport binds only to loopback" });
  }

  const httpPort = data.MCP_HTTP_PORT === undefined ? DEFAULT_HTTP_PORT : Number(data.MCP_HTTP_PORT);
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65_535) {
    issues.push({ variable: "MCP_HTTP_PORT", message: "must be an integer from 1 to 65535" });
  }

  const critical = parseCriticalProcesses(data.NECRO_CRITICAL_PROCESSES);
  for (const entry of critical.invalid) {
    issues.push({
      variable: "NECRO_CRITICAL_PROCESSES",
      message: `invalid entry ${JSON.stringify(entry.slice(0, 64))}: must be 1 to 64 characters matching ^[A-Za-z0-9._:+-]+$`,
    });
  }

  if (!daemon.ok || issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    config: {
      replay: replayRequested && tracePath !== null ? { tracePath } : null,
      traceRoot,
      daemonOrigin: daemon.origin,
      transport: data.MCP_TRANSPORT,
      httpHost: HTTP_HOST,
      httpPort,
      reasoningTracePath,
      denylist: buildDenylist(critical.entries),
    },
  };
}
