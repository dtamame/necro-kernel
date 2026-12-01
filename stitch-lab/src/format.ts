import type { EventEnvelope } from "@necro-kernel/tool-core";

/** JSON text that writes bigint values (64-bit throttle masks) as decimal strings. */
export function jsonWithBigInt(value: unknown): string {
  return JSON.stringify(value, (_key: string, v: unknown): unknown =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

/** One-line payload preview, cut to max characters. */
export function compactPayload(event: EventEnvelope, max = 240): string {
  const text = jsonWithBigInt(event.payload);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
