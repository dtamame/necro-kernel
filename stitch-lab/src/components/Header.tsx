import type { ChangeEvent } from "react";
import type { Mode } from "@necro-kernel/tool-core";
import { INCIDENT_TRACES, isIncidentName, type IncidentName } from "../trace-source";
import type { LiveStatus } from "../live";

interface HeaderProps {
  readonly mode: Mode;
  readonly liveAvailable: boolean;
  readonly liveStatus: LiveStatus;
  readonly sourceName: string | null;
  readonly provenance: "recorded" | "synthesized" | null;
  readonly loadError: string | null;
  readonly onSelectMode: (mode: Mode) => void;
  readonly onOpenIncident: (name: IncidentName) => void;
  readonly onOpenLocal: (file: File) => void;
}

export function Header(props: HeaderProps) {
  const {
    mode,
    liveAvailable,
    liveStatus,
    sourceName,
    provenance,
    loadError,
    onSelectMode,
    onOpenIncident,
    onOpenLocal,
  } = props;

  const onIncidentChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const value = event.target.value;
    if (isIncidentName(value)) onOpenIncident(value);
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file !== undefined) onOpenLocal(file);
  };

  const selectedIncident = sourceName !== null && isIncidentName(sourceName) ? sourceName : "";

  return (
    <header className="app-header">
      <div className="title-row">
        <h1>The Stitch Lab</h1>
        <span className="mode" aria-label="current mode">
          mode: {mode}
        </span>
        {liveAvailable ? (
          <span className="muted">live: {liveStatus}</span>
        ) : (
          <span className="muted">replay only</span>
        )}
        <div className="mode-buttons">
          {liveAvailable ? (
            <button type="button" aria-pressed={mode === "live"} onClick={() => onSelectMode("live")}>
              Live
            </button>
          ) : null}
          <button type="button" aria-pressed={mode === "replay"} onClick={() => onSelectMode("replay")}>
            Replay
          </button>
        </div>
      </div>

      <div className="selector-row">
        <label>
          Incident trace{" "}
          <select value={selectedIncident} onChange={onIncidentChange}>
            <option value="">choose a trace</option>
            {INCIDENT_TRACES.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Local file{" "}
          <input type="file" accept=".jsonl,.txt,application/x-ndjson" onChange={onFileChange} />
        </label>
        {sourceName !== null ? <span className="source-name">{sourceName}</span> : null}
        {provenance === "synthesized" ? (
          <span className="badge badge-synth" title="This trace was synthesized, not recorded from hardware.">
            SYNTHESIZED
          </span>
        ) : null}
        {provenance === "recorded" ? <span className="badge badge-ok">RECORDED</span> : null}
      </div>

      {loadError !== null ? (
        <p className="error-line" role="alert">
          {loadError}
        </p>
      ) : null}
    </header>
  );
}
