/** Loads trace text from the bundled static assets or a local file. The only URL requested is a relative /traces/ path. */

export const INCIDENT_TRACES = ["vram-spike.jsonl", "pcie-downgrade.jsonl", "thermal-throttle.jsonl"] as const;
export type IncidentName = (typeof INCIDENT_TRACES)[number];

export function isIncidentName(value: string): value is IncidentName {
  return (INCIDENT_TRACES as readonly string[]).includes(value);
}

export const MAX_TRACE_BYTES = 50 * 1024 * 1024;
export const MAX_TRACE_LINES = 200_000;

export type SourceResult =
  | { readonly ok: true; readonly name: string; readonly text: string }
  | { readonly ok: false; readonly message: string };

/** Counts lines. A final line without a newline still counts. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1;
}

/** Returns a refusal message when the trace exceeds the byte or line limit, otherwise null. */
export function refusalFor(bytes: number, text: string): string | null {
  if (bytes > MAX_TRACE_BYTES) {
    return `trace is ${bytes} bytes; the limit is ${MAX_TRACE_BYTES} bytes (50 MiB)`;
  }
  const lines = countLines(text);
  if (lines > MAX_TRACE_LINES) {
    return `trace has ${lines} lines; the limit is ${MAX_TRACE_LINES} lines`;
  }
  return null;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function fetchIncident(name: IncidentName): Promise<SourceResult> {
  const url = `${import.meta.env.BASE_URL}traces/${name}`;
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return { ok: false, message: `could not load ${name}: HTTP ${response.status}` };
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_TRACE_BYTES) {
      return { ok: false, message: refusalFor(buffer.byteLength, "") ?? `${name} is too large` };
    }
    const text = new TextDecoder("utf-8").decode(buffer);
    const refusal = refusalFor(buffer.byteLength, text);
    if (refusal !== null) return { ok: false, message: `${name}: ${refusal}` };
    return { ok: true, name, text };
  } catch (err: unknown) {
    return { ok: false, message: `could not load ${name}: ${describe(err)}` };
  }
}

export async function readLocalTrace(file: File): Promise<SourceResult> {
  if (file.size > MAX_TRACE_BYTES) {
    return { ok: false, message: `${file.name}: ${refusalFor(file.size, "") ?? "file is too large"}` };
  }
  try {
    const text = await file.text();
    const refusal = refusalFor(file.size, text);
    if (refusal !== null) return { ok: false, message: `${file.name}: ${refusal}` };
    return { ok: true, name: file.name, text };
  } catch (err: unknown) {
    return { ok: false, message: `could not read ${file.name}: ${describe(err)}` };
  }
}
