import { useMemo } from "react";
import type { EventEnvelope } from "@necro-kernel/tool-core";
import { compactPayload } from "../format";

/** Hardware kinds and warnings shown in this pane. Session and reasoning events are not telemetry. */
export const TELEMETRY_KINDS: ReadonlySet<string> = new Set([
  "system_load",
  "memory",
  "pcie_link",
  "gpu_metrics",
  "gpu_processes",
  "processes",
  "kernel_log",
  "warning",
]);

/** Rows rendered at once. The newest rows are shown. */
export const ROW_RENDER_LIMIT = 300;
const WARNING_RENDER_LIMIT = 100;

export interface PaneWarning {
  readonly key: string;
  readonly text: string;
}

interface TelemetryPaneProps {
  readonly rows: readonly EventEnvelope[];
  readonly warnings: readonly PaneWarning[];
}

export function TelemetryPane({ rows, warnings }: TelemetryPaneProps) {
  const telemetry = useMemo(
    () => rows.filter((event) => TELEMETRY_KINDS.has(event.kind)),
    [rows],
  );
  const shown = telemetry.slice(Math.max(0, telemetry.length - ROW_RENDER_LIMIT));

  return (
    <section className="pane telemetry-pane" aria-label="Raw Hardware & Kernel Telemetry Stream">
      <h2>Raw Hardware &amp; Kernel Telemetry Stream</h2>
      <p className="muted">
        Showing {shown.length} of {telemetry.length} telemetry events in view.
      </p>
      {warnings.length > 0 ? (
        <ul className="pane-warnings">
          {warnings.slice(Math.max(0, warnings.length - WARNING_RENDER_LIMIT)).map((warning) => (
            <li key={warning.key} className="warning-line">
              {warning.text}
            </li>
          ))}
        </ul>
      ) : null}
      <ol className="telemetry-rows">
        {shown.map((event) => (
          <TelemetryRow key={`${event.source}:${event.session_id}:${event.sequence}:${event.kind}`} event={event} />
        ))}
      </ol>
    </section>
  );
}

function TelemetryRow({ event }: { readonly event: EventEnvelope }) {
  if (event.kind === "warning") {
    const payload = event.payload;
    return (
      <li className="row row-warning">
        <div className="row-head">
          <span className="muted">{event.timestamp}</span>
          <span className="badge badge-warn">warning</span>
          <span className="muted">{event.source}</span>
        </div>
        <div className="row-body">
          <strong>{payload.error_kind}</strong> {payload.source_path}: {payload.message}
        </div>
      </li>
    );
  }
  const preview = compactPayload(event);
  return (
    <li className="row">
      <div className="row-head">
        <span className="muted">{event.timestamp}</span>
        <span className="badge badge-kind">{event.kind}</span>
        <span className="muted">
          {event.source} #{event.sequence}
        </span>
      </div>
      <div className="row-body payload" title={preview}>
        {preview}
      </div>
    </li>
  );
}
