/**
 * Logging goes to standard error only. On the stdio transport, standard output carries
 * JSON-RPC frames, so a stray write there would corrupt the protocol stream.
 */

export type LogLevel = "info" | "warn" | "error";

export function logLine(level: LogLevel, message: string, fields: Readonly<Record<string, string | number | boolean | null>> = {}): void {
  process.stderr.write(`${JSON.stringify({ level, message, ...fields })}\n`);
}

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
