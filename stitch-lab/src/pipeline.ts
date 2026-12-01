import { compareEnvelopes, type EventEnvelope } from "@necro-kernel/tool-core";
import { DISPLAY_CAP } from "./replay";

/**
 * Event_Pipeline: the single reducer that holds the ordered, capped display list.
 * Live envelopes are pushed one at a time. Replay does not use it for display, because the
 * replay view is a prefix of the loaded trace. Clear the pipeline by switching to EMPTY_PIPELINE.
 */

export interface PipelineState {
  /** Session of the daemon events currently held, or null when none is held. */
  readonly sessionId: string | null;
  readonly events: readonly EventEnvelope[];
}

export const EMPTY_PIPELINE: PipelineState = { sessionId: null, events: [] };

function keyOf(event: EventEnvelope): string {
  const scope = event.kind === "warning" ? event.payload.scope : "";
  return `${event.source}\u0000${event.sequence}\u0000${event.kind}\u0000${scope}`;
}

/** Inserts keeping order by (timestamp, source, sequence). Equal keys go after existing ones. */
function insertSorted(events: readonly EventEnvelope[], event: EventEnvelope): EventEnvelope[] {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const existing = events[mid];
    if (existing !== undefined && compareEnvelopes(existing, event) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return [...events.slice(0, lo), event, ...events.slice(lo)];
}

function admit(state: PipelineState, event: EventEnvelope): PipelineState {
  // A session_start for a different daemon session starts a fresh display (Req 28.6).
  const isNewSession =
    event.source === "daemon" && event.kind === "session_start" && event.session_id !== state.sessionId;
  const base: PipelineState = isNewSession ? EMPTY_PIPELINE : state;

  // Daemon events from any other session are not shown.
  if (event.source === "daemon" && base.sessionId !== null && event.session_id !== base.sessionId) {
    return base;
  }

  const key = keyOf(event);
  if (base.events.some((existing) => keyOf(existing) === key)) return base;

  const inserted = insertSorted(base.events, event);
  const capped = inserted.length > DISPLAY_CAP ? inserted.slice(inserted.length - DISPLAY_CAP) : inserted;
  const sessionId = event.source === "daemon" ? (base.sessionId ?? event.session_id) : base.sessionId;
  return { sessionId, events: capped };
}

/** Pushes validated envelopes into the pipeline in arrival order. Pure. */
export function pipelineReduce(state: PipelineState, incoming: readonly EventEnvelope[]): PipelineState {
  let current = state;
  for (const event of incoming) {
    current = admit(current, event);
  }
  return current;
}
