import { decodeTraceLine, type EventEnvelope } from "@necro-kernel/tool-core";

/**
 * Live adapter for the local build only. App.tsx imports this module dynamically and never in
 * cloud builds, so no daemon URL or EventSource code reaches the cloud bundle.
 */

export type LiveStatus = "connecting" | "connected" | "disconnected";

export interface LiveWarning {
  readonly key: string;
  readonly message: string;
}

export interface LiveHandlers {
  readonly onEnvelope: (envelope: EventEnvelope) => void;
  readonly onWarning: (warning: LiveWarning) => void;
  readonly onStatus: (status: LiveStatus) => void;
}

const EVENT_NAMES = [
  "session_start",
  "system_load",
  "memory",
  "pcie_link",
  "gpu_metrics",
  "gpu_processes",
  "processes",
  "kernel_log",
  "warning",
  "agent_reasoning",
] as const;

export const MAX_BACKOFF_SECONDS = 30;

/** Reconnect delay for the given consecutive failure count: min(30, 2^attempt) seconds. */
export function backoffSeconds(attempt: number): number {
  return Math.min(MAX_BACKOFF_SECONDS, 2 ** Math.max(0, attempt));
}

/** Connects to the daemon SSE URL. Returns a function that stops the adapter. */
export function startLiveAdapter(url: string, handlers: LiveHandlers): () => void {
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let stopped = false;
  let counter = 0;

  const onMessage = (event: Event): void => {
    counter += 1;
    const key = `sse-${counter}`;
    if (!(event instanceof MessageEvent)) {
      handlers.onWarning({ key, message: "sse: received a non-message event" });
      return;
    }
    const sseId = event.lastEventId === "" ? "none" : event.lastEventId;
    const data: unknown = event.data;
    if (typeof data !== "string") {
      handlers.onWarning({ key, message: `sse message ${sseId}: data is not text` });
      return;
    }
    const decoded = decodeTraceLine(data, counter);
    if ("kind" in decoded) {
      handlers.onEnvelope(decoded);
    } else {
      handlers.onWarning({ key, message: `sse message ${sseId}: ${decoded.error_kind}: ${decoded.message}` });
    }
  };

  const scheduleRetry = (): void => {
    handlers.onStatus("disconnected");
    if (stopped) return;
    const delaySeconds = backoffSeconds(attempt);
    attempt += 1;
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delaySeconds * 1000);
  };

  const connect = (): void => {
    if (stopped) return;
    handlers.onStatus("connecting");
    let es: EventSource;
    try {
      es = new EventSource(url);
    } catch (err: unknown) {
      handlers.onWarning({
        key: `connect-${attempt}`,
        message: `sse: could not open ${url}: ${err instanceof Error ? err.message : String(err)}`,
      });
      scheduleRetry();
      return;
    }
    source = es;
    es.onopen = () => {
      attempt = 0;
      handlers.onStatus("connected");
    };
    for (const name of EVENT_NAMES) {
      es.addEventListener(name, onMessage);
    }
    es.addEventListener("message", onMessage);
    es.onerror = () => {
      // Close the stream and reconnect with our own backoff, not the browser's retry.
      es.close();
      if (source === es) source = null;
      scheduleRetry();
    };
  };

  connect();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    source?.close();
    source = null;
    handlers.onStatus("disconnected");
  };
}
