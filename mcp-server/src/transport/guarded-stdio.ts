import type { Readable, Writable } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { MAX_FRAME_BYTES, INVALID_REQUEST, classifyFrame, type JsonRpcErrorCode, type JsonRpcId } from "../frame-guard.js";
import { LineBuffer } from "../line-buffer.js";
import { logLine } from "../log.js";

/**
 * Newline-delimited JSON-RPC over stdio, with the frame guard in front of the SDK.
 * Malformed or oversized frames get a JSON-RPC error on stdout, and the transport stays open.
 * Diagnostics go to stderr only.
 */

export interface StdioStreams {
  readonly input: Readable;
  readonly output: Writable;
}

export class GuardedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly lines = new LineBuffer(MAX_FRAME_BYTES);
  private started = false;
  private closed = false;
  private readonly handleData = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.handleChunk(bytes);
  };
  private readonly handleEnd = (): void => {
    this.finish();
  };

  constructor(private readonly streams: StdioStreams) {}

  start(): Promise<void> {
    if (this.started) return Promise.reject(new Error("GuardedStdioTransport already started"));
    this.started = true;
    this.streams.input.on("data", this.handleData);
    this.streams.input.on("end", this.handleEnd);
    this.streams.input.on("close", this.handleEnd);
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.write(message);
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.streams.input.off("data", this.handleData);
    this.streams.input.off("end", this.handleEnd);
    this.streams.input.off("close", this.handleEnd);
    this.finish();
    return Promise.resolve();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }

  private handleChunk(bytes: Uint8Array): void {
    for (const event of this.lines.push(bytes)) {
      if (event.kind === "oversized") {
        this.reply(INVALID_REQUEST, null, `frame exceeds ${MAX_FRAME_BYTES} bytes`);
        continue;
      }
      this.handleFrame(event.bytes);
    }
  }

  private handleFrame(bytes: Uint8Array): void {
    const verdict = classifyFrame(bytes);
    switch (verdict.kind) {
      case "error":
        this.reply(verdict.code, verdict.id, verdict.message);
        return;
      case "drop":
        logLine("warn", "dropped frame", { reason: verdict.reason });
        return;
      case "forward": {
        const parsed = JSONRPCMessageSchema.safeParse(verdict.message);
        if (!parsed.success) {
          this.reply(INVALID_REQUEST, null, "invalid JSON-RPC message");
          return;
        }
        this.deliver(parsed.data);
        return;
      }
    }
  }

  private deliver(message: JSONRPCMessage): void {
    try {
      this.onmessage?.(message);
    } catch (err) {
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private reply(code: JsonRpcErrorCode, id: JsonRpcId, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private write(payload: unknown): void {
    this.streams.output.write(`${JSON.stringify(payload)}\n`);
  }
}
