import { z } from "zod";

/**
 * Pre-SDK frame classification. Pure and total: classifyFrame never throws.
 * Verdicts: forward (pass to the SDK), error (reply with a JSON-RPC error and keep the
 * transport open), drop (a notification that cannot be answered, per JSON-RPC).
 */

export const MAX_FRAME_BYTES = 1_048_576;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export type JsonRpcErrorCode = typeof PARSE_ERROR | typeof INVALID_REQUEST | typeof METHOD_NOT_FOUND;
export type JsonRpcId = string | number | null;

export type FrameVerdict =
  | { readonly kind: "forward"; readonly message: unknown }
  | { readonly kind: "error"; readonly code: JsonRpcErrorCode; readonly id: JsonRpcId; readonly message: string }
  | { readonly kind: "drop"; readonly reason: string };

/** Requests the server answers. Anything else gets -32601. */
export const KNOWN_REQUEST_METHODS: ReadonlySet<string> = new Set(["initialize", "ping", "tools/list", "tools/call"]);
export const KNOWN_NOTIFICATION_METHODS: ReadonlySet<string> = new Set([
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

export interface FrameGuardOptions {
  readonly maxFrameBytes?: number;
  readonly knownRequestMethods?: ReadonlySet<string>;
  readonly knownNotificationMethods?: ReadonlySet<string>;
}

const SAFE_INT = { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER } as const;
const IdSchema = z.union([z.string(), z.number().int().min(SAFE_INT.min).max(SAFE_INT.max)]);

/** Structural check of a JSON-RPC 2.0 message. Extra members are tolerated. */
const EnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([IdSchema, z.null()]).optional(),
  method: z.string().optional(),
  params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copies the id when it is a string, a safe integer, or null. Anything else becomes null. */
function idOf(raw: unknown): JsonRpcId {
  if (!isRecord(raw) || !("id" in raw)) return null;
  const id = raw.id;
  if (typeof id === "string") return id;
  if (typeof id === "number" && Number.isSafeInteger(id)) return id;
  return null;
}

function reject(code: JsonRpcErrorCode, id: JsonRpcId, message: string): FrameVerdict {
  return { kind: "error", code, id, message };
}

function classifyUnchecked(bytes: Uint8Array, options: Required<FrameGuardOptions>): FrameVerdict {
  if (bytes.byteLength > options.maxFrameBytes) {
    return reject(INVALID_REQUEST, null, `frame exceeds ${options.maxFrameBytes} bytes`);
  }

  let text: string;
  try {
    text = STRICT_UTF8.decode(bytes);
  } catch {
    return reject(PARSE_ERROR, null, "parse error: frame is not valid UTF-8");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return reject(PARSE_ERROR, null, "parse error: frame is not valid JSON");
  }

  if (Array.isArray(raw)) return reject(INVALID_REQUEST, null, "batch requests are not supported");

  const parsed = EnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    // A malformed notification has no id and cannot be answered, so it is dropped.
    if (isRecord(raw) && typeof raw.method === "string" && !("id" in raw)) {
      return { kind: "drop", reason: "malformed notification" };
    }
    return reject(INVALID_REQUEST, idOf(raw), "invalid JSON-RPC message");
  }

  const message = parsed.data;
  if (message.method !== undefined) {
    if (message.id !== undefined) {
      if (message.id === null) return reject(INVALID_REQUEST, null, "request id must not be null");
      if (!options.knownRequestMethods.has(message.method)) {
        return reject(METHOD_NOT_FOUND, message.id, `method not found: ${message.method}`);
      }
      return { kind: "forward", message: raw };
    }
    if (options.knownNotificationMethods.has(message.method)) return { kind: "forward", message: raw };
    return { kind: "drop", reason: `unknown notification: ${message.method}` };
  }

  // No method: this must be a response to a server-initiated request.
  if (message.id !== undefined && message.id !== null && (message.result !== undefined || message.error !== undefined)) {
    return { kind: "forward", message: raw };
  }
  return reject(INVALID_REQUEST, idOf(raw), "invalid JSON-RPC message");
}

/** Classifies one frame. Never throws. Any unexpected failure becomes an invalid-request error. */
export function classifyFrame(bytes: Uint8Array, options: FrameGuardOptions = {}): FrameVerdict {
  try {
    return classifyUnchecked(bytes, {
      maxFrameBytes: options.maxFrameBytes ?? MAX_FRAME_BYTES,
      knownRequestMethods: options.knownRequestMethods ?? KNOWN_REQUEST_METHODS,
      knownNotificationMethods: options.knownNotificationMethods ?? KNOWN_NOTIFICATION_METHODS,
    });
  } catch {
    return reject(INVALID_REQUEST, null, "invalid JSON-RPC message");
  }
}
