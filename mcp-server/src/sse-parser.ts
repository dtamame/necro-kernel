/**
 * Incremental text/event-stream parser (WHATWG rules for LF, CR, and CRLF line endings).
 * Pure: text in, messages out. A message whose data exceeds the cap is flagged as oversized
 * and its data is dropped.
 */

export const MAX_SSE_MESSAGE_CHARS = 1_048_576;

export interface SseMessage {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
  readonly oversized: boolean;
}

export class SseParser {
  private buffer = "";
  private discarding = false;
  private dataLines: string[] = [];
  private dataSize = 0;
  private oversized = false;
  private eventName = "";
  private lastId: string | null = null;

  /** Returns the messages completed by this chunk. */
  feed(chunk: string): SseMessage[] {
    let input = chunk;
    if (this.discarding) {
      const cut = input.search(/[\r\n]/);
      if (cut === -1) return [];
      this.discarding = false;
      input = input.slice(cut);
    }
    this.buffer += input;

    const messages: SseMessage[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const c = this.buffer[i];
      if (c !== "\n" && c !== "\r") continue;
      // A trailing CR may be the first half of CRLF. Wait for the next chunk to decide.
      if (c === "\r" && i + 1 >= this.buffer.length) break;
      const line = this.buffer.slice(start, i);
      const crlf = c === "\r" && this.buffer[i + 1] === "\n";
      start = crlf ? i + 2 : i + 1;
      if (crlf) i += 1;
      const message = this.handleLine(line);
      if (message !== null) messages.push(message);
    }
    this.buffer = this.buffer.slice(start);

    if (this.buffer.length > MAX_SSE_MESSAGE_CHARS) {
      this.buffer = "";
      this.discarding = true;
      this.oversized = true;
    }
    return messages;
  }

  private handleLine(line: string): SseMessage | null {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") {
      if (this.dataSize + value.length > MAX_SSE_MESSAGE_CHARS) {
        this.oversized = true;
      } else {
        this.dataLines.push(value);
        this.dataSize += value.length + 1;
      }
    } else if (field === "event") {
      this.eventName = value;
    } else if (field === "id" && !value.includes("\u0000")) {
      this.lastId = value;
    }
    return null;
  }

  private dispatch(): SseMessage | null {
    if (this.dataLines.length === 0 && !this.oversized) {
      this.eventName = "";
      return null;
    }
    const message: SseMessage = {
      id: this.lastId,
      event: this.eventName === "" ? "message" : this.eventName,
      data: this.oversized ? "" : this.dataLines.join("\n"),
      oversized: this.oversized,
    };
    this.dataLines = [];
    this.dataSize = 0;
    this.oversized = false;
    this.eventName = "";
    return message;
  }
}
