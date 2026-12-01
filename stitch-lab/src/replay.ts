import {
  compareEnvelopes,
  decodeTraceText,
  type EventEnvelope,
  type WarningEntry,
} from "@necro-kernel/tool-core";

/** Pure replay engine. No I/O and no real clock; the player supplies virtual time. */

export const SPEEDS = [0.5, 1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];

/** Maximum number of events kept for display (Req 28.5). */
export const DISPLAY_CAP = 5000;

export interface LoadedTrace {
  /** Envelopes sorted by (timestamp, source, sequence). */
  readonly events: readonly EventEnvelope[];
  /** One entry per invalid line, with its 1-based line number. */
  readonly warnings: readonly WarningEntry[];
}

export function isSpeed(value: number): value is Speed {
  return (SPEEDS as readonly number[]).includes(value);
}

/** tool-core returns an EventEnvelope or a WarningEntry. Only envelopes carry a kind. */
export function isEnvelope(item: EventEnvelope | WarningEntry): item is EventEnvelope {
  return "kind" in item;
}

/** Decodes a whole trace. Invalid lines become warnings and never throw. */
export function loadTrace(text: string): LoadedTrace {
  const events: EventEnvelope[] = [];
  const warnings: WarningEntry[] = [];
  for (const item of decodeTraceText(text)) {
    if (isEnvelope(item)) {
      events.push(item);
    } else {
      warnings.push(item);
    }
  }
  events.sort(compareEnvelopes);
  return { events, warnings };
}

export function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), length);
}

/** The first `index` events. Each larger index returns a longer prefix of the same array. */
export function visibleEvents(events: readonly EventEnvelope[], index: number): readonly EventEnvelope[] {
  return events.slice(0, clampIndex(index, events.length));
}

/** The newest `cap` events of a visible list, for rendering. */
export function displayWindow(visible: readonly EventEnvelope[], cap: number = DISPLAY_CAP): readonly EventEnvelope[] {
  return visible.length <= cap ? visible : visible.slice(visible.length - cap);
}

export function eventTimeMs(event: EventEnvelope): number {
  return Date.parse(event.timestamp);
}

/** Virtual playback time of the last delivered event, relative to t0Ms. Zero at index 0. */
export function timeAtIndex(events: readonly EventEnvelope[], t0Ms: number, index: number): number {
  const i = clampIndex(index, events.length);
  if (i === 0) return 0;
  const last = events[i - 1];
  return last === undefined ? 0 : eventTimeMs(last) - t0Ms;
}

/** Number of events whose time, relative to t0Ms, is at most virtualMs. Events must be sorted. */
export function indexAtTime(events: readonly EventEnvelope[], t0Ms: number, virtualMs: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const event = events[mid];
    if (event !== undefined && eventTimeMs(event) - t0Ms <= virtualMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Advances virtual time by real elapsed milliseconds scaled by the playback speed. */
export function nextVirtualTime(current: number, elapsedMs: number, speed: Speed): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return current;
  return current + elapsedMs * speed;
}
