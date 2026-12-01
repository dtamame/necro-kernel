import { EventEnvelopeSchema, type EventEnvelope } from "./schemas.js";

/**
 * Pure JSONL trace line reader. Mirrors the Python Trace_Reader in
 * daemon/src/necro_daemon/codec.py: a bad line yields a local warning entry and
 * never an exception.
 */

export type TraceWarningKind = "empty" | "malformed" | "unsupported_version";

export interface WarningEntry {
  readonly source: "trace_reader";
  readonly scope: "local";
  readonly line_no: number;
  readonly error_kind: TraceWarningKind;
  readonly message: string;
}

const MAX_LINE_CHARS = 1_048_576;
const MAX_MESSAGE_CHARS = 512;
const VERSION_RE = /^([0-9]+)\.([0-9]+)$/;

function warning(lineNo: number, errorKind: TraceWarningKind, message: string): WarningEntry {
  return {
    source: "trace_reader",
    scope: "local",
    line_no: lineNo,
    error_kind: errorKind,
    message: message.slice(0, MAX_MESSAGE_CHARS),
  };
}

/** Returns the schema major version string when the value declares one, otherwise null. */
function schemaMajorOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("schema_version" in value)) return null;
  const version = value.schema_version;
  if (typeof version !== "string") return null;
  const match = VERSION_RE.exec(version);
  return match === null ? null : (match[1] ?? null);
}

interface IssueLike {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

function firstIssueMessage(issues: readonly IssueLike[]): string {
  const first = issues[0];
  if (first === undefined) return "line failed schema validation";
  const path = first.path.map((p) => String(p)).join(".");
  return path.length > 0 ? `${path}: ${first.message}` : first.message;
}

/** Decodes one JSONL line. Never throws for any string input. */
export function decodeTraceLine(line: string, lineNo: number): EventEnvelope | WarningEntry {
  if (line.length > MAX_LINE_CHARS) {
    return warning(lineNo, "malformed", "line exceeds 1 MiB");
  }
  if (line.trim().length === 0) {
    return warning(lineNo, "empty", "line is empty");
  }

  let probe: unknown;
  try {
    probe = JSON.parse(line);
  } catch {
    return warning(lineNo, "malformed", "line is not valid JSON");
  }

  // The version check runs before full validation, as in the Python reader.
  const major = schemaMajorOf(probe);
  if (major !== null && major !== "1") {
    return warning(lineNo, "unsupported_version", `schema major ${major}`);
  }

  try {
    const parsed = EventEnvelopeSchema.safeParse(probe);
    if (parsed.success) return parsed.data;
    return warning(lineNo, "malformed", firstIssueMessage(parsed.error.issues));
  } catch {
    // Defensive: a refinement must never escape as an exception.
    return warning(lineNo, "malformed", "line failed validation");
  }
}

/** Splits text on "\n" (one trailing "\r" removed per line) and decodes each line. */
export function decodeTraceText(text: string): (EventEnvelope | WarningEntry)[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    return decodeTraceLine(line, index + 1);
  });
}
