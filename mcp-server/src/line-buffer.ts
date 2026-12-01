/**
 * Splits a byte stream on LF with a hard cap on pending bytes. A line longer than the cap
 * yields one "oversized" event, and its remaining bytes are discarded up to the next LF.
 */

export type LineEvent = { readonly kind: "line"; readonly bytes: Uint8Array } | { readonly kind: "oversized" };

const LF = 0x0a;

function concat(parts: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export class LineBuffer {
  private pending: Uint8Array[] = [];
  private size = 0;
  private discarding = false;

  constructor(private readonly maxLineBytes: number) {}

  /** Returns the events completed by this chunk. Never throws. */
  push(chunk: Uint8Array): LineEvent[] {
    const events: LineEvent[] = [];
    let start = 0;
    for (let i = 0; i < chunk.byteLength; i += 1) {
      if (chunk[i] !== LF) continue;
      const segment = chunk.subarray(start, i);
      start = i + 1;
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      if (this.size + segment.byteLength > this.maxLineBytes) {
        events.push({ kind: "oversized" });
        this.reset();
        continue;
      }
      const line = concat([...this.pending, segment], this.size + segment.byteLength);
      this.reset();
      if (line.byteLength > 0) events.push({ kind: "line", bytes: line });
    }

    if (!this.discarding && start < chunk.byteLength) {
      const tail = chunk.subarray(start);
      if (this.size + tail.byteLength > this.maxLineBytes) {
        events.push({ kind: "oversized" });
        this.reset();
        this.discarding = true;
      } else {
        this.pending.push(tail);
        this.size += tail.byteLength;
      }
    }
    return events;
  }

  private reset(): void {
    this.pending = [];
    this.size = 0;
  }
}
