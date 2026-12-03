import { type EventEnvelope } from "./schemas.js";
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
/** Decodes one JSONL line. Never throws for any string input. */
export declare function decodeTraceLine(line: string, lineNo: number): EventEnvelope | WarningEntry;
/** Splits text on "\n" (one trailing "\r" removed per line) and decodes each line. */
export declare function decodeTraceText(text: string): (EventEnvelope | WarningEntry)[];
