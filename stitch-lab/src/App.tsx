import { useEffect, useMemo, useRef, useState } from "react";
import type { EventEnvelope, Mode, SessionStartEnvelope } from "@necro-kernel/tool-core";
import { DAEMON_URL, IS_CLOUD, LIVE_AVAILABLE } from "./config";
import { EMPTY_PIPELINE, pipelineReduce, type PipelineState } from "./pipeline";
import {
  displayWindow,
  indexAtTime,
  loadTrace,
  clampIndex,
  nextVirtualTime,
  timeAtIndex,
  visibleEvents,
  type LoadedTrace,
  type Speed,
} from "./replay";
import { fetchIncident, readLocalTrace, type IncidentName, type SourceResult } from "./trace-source";
import type { LiveStatus, LiveWarning } from "./live";
import { describeError } from "./format";
import { Header } from "./components/Header";
import { Controls } from "./components/Controls";
import { TelemetryPane, type PaneWarning } from "./components/TelemetryPane";
import { ConsolePane } from "./components/ConsolePane";

const LIVE_WARNING_CAP = 200;
const EMPTY_EVENTS: readonly EventEnvelope[] = [];

interface LoadedSource {
  /** Changes on every load so the console resets when a new trace or mode is opened. */
  readonly id: number;
  readonly name: string;
  readonly loaded: LoadedTrace;
}

function isSessionStart(event: EventEnvelope): event is SessionStartEnvelope {
  return event.kind === "session_start";
}

function provenanceOf(events: readonly EventEnvelope[]): "recorded" | "synthesized" | null {
  const start = events.find(isSessionStart);
  return start === undefined ? null : start.payload.provenance;
}

export function App() {
  const [mode, setMode] = useState<Mode>(IS_CLOUD ? "replay" : "live");
  const [source, setSource] = useState<LoadedSource | null>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(1);
  const [pipeline, setPipeline] = useState<PipelineState>(EMPTY_PIPELINE);
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("disconnected");
  const [liveWarnings, setLiveWarnings] = useState<readonly LiveWarning[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const virtualRef = useRef(0);

  const replayEvents = source?.loaded.events ?? EMPTY_EVENTS;
  const total = mode === "replay" ? replayEvents.length : pipeline.events.length;

  const displayed = useMemo(
    () => (mode === "live" ? pipeline.events : displayWindow(visibleEvents(replayEvents, index))),
    [mode, pipeline.events, replayEvents, index],
  );

  const provenance = useMemo(
    () => provenanceOf(mode === "live" ? pipeline.events : replayEvents),
    [mode, pipeline.events, replayEvents],
  );

  /** Events the console tools read. Replay uses the prefix up to the current index. */
  const toolEvents = (): readonly EventEnvelope[] =>
    mode === "live" ? pipeline.events : visibleEvents(replayEvents, index);

  // Local builds only: the live adapter is loaded on demand and never reached in cloud builds.
  useEffect(() => {
    const url = DAEMON_URL;
    if (IS_CLOUD || mode !== "live" || url === null) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    import("./live")
      .then((live) => {
        if (cancelled) return;
        stop = live.startLiveAdapter(url, {
          onEnvelope: (envelope) => setPipeline((prev) => pipelineReduce(prev, [envelope])),
          onWarning: (warning) => setLiveWarnings((prev) => [...prev, warning].slice(-LIVE_WARNING_CAP)),
          onStatus: (status) => setLiveStatus(status),
        });
      })
      .catch((err: unknown) => {
        setLiveStatus("disconnected");
        setLoadError(`live adapter failed to load: ${describeError(err)}`);
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [mode]);

  // Replay playback. Virtual time advances by real elapsed time times the speed, and the index
  // follows the recorded timestamps (Req 29.5). Only the replay trace drives this loop.
  useEffect(() => {
    if (!playing || mode !== "replay" || source === null) return;
    const events = source.loaded.events;
    const first = events[0];
    if (first === undefined) {
      setPlaying(false);
      return;
    }
    const t0 = Date.parse(first.timestamp);
    virtualRef.current = timeAtIndex(events, t0, index);
    let frame = 0;
    let last: number | null = null;
    const tick = (now: number): void => {
      const elapsed = last === null ? 0 : now - last;
      last = now;
      virtualRef.current = nextVirtualTime(virtualRef.current, elapsed, speed);
      const next = indexAtTime(events, t0, virtualRef.current);
      if (next >= events.length) {
        setIndex(events.length);
        setPlaying(false);
        return;
      }
      setIndex(next);
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    // index is read once, when playback starts. Later index changes come from this loop.
    return () => window.cancelAnimationFrame(frame);
  }, [playing, speed, mode, source]);

  const applySource = (result: SourceResult): void => {
    if (!result.ok) {
      setLoadError(result.message);
      return;
    }
    const loaded = loadTrace(result.text);
    setLoadError(null);
    setPlaying(false);
    setPipeline(EMPTY_PIPELINE);
    setIndex(0);
    setMode("replay");
    setSource((previous) => ({ id: (previous?.id ?? 0) + 1, name: result.name, loaded }));
  };

  const openIncident = (name: IncidentName): void => {
    void fetchIncident(name).then(applySource);
  };

  const openLocal = (file: File): void => {
    void readLocalTrace(file).then(applySource);
  };

  const selectMode = (next: Mode): void => {
    if (next === "live" && (IS_CLOUD || !LIVE_AVAILABLE)) return;
    if (next === mode) return;
    setPlaying(false);
    setPipeline(EMPTY_PIPELINE);
    setLiveWarnings([]);
    setMode(next);
  };

  const seek = (target: number): void => {
    setPlaying(false);
    setIndex(clampIndex(target, total));
  };

  const step = (): void => {
    setPlaying(false);
    setIndex((current) => clampIndex(current + 1, total));
  };

  const togglePlay = (): void => {
    if (mode !== "replay" || total === 0) return;
    if (!playing && index >= total) setIndex(0);
    setPlaying(!playing);
  };

  const paneWarnings: PaneWarning[] = [
    ...(source?.loaded.warnings ?? []).map((w) => ({
      key: `trace-${w.line_no}`,
      text: `trace line ${w.line_no}: ${w.error_kind}: ${w.message}`,
    })),
    ...liveWarnings.map((w) => ({ key: w.key, text: w.message })),
  ];

  const positionLabel =
    mode === "replay"
      ? `event ${index} of ${total}`
      : `live, ${pipeline.events.length} events in view`;

  return (
    <div className="app">
      <Header
        mode={mode}
        liveAvailable={LIVE_AVAILABLE}
        liveStatus={liveStatus}
        sourceName={source?.name ?? null}
        provenance={provenance}
        loadError={loadError}
        onSelectMode={selectMode}
        onOpenIncident={openIncident}
        onOpenLocal={openLocal}
      />
      <Controls
        enabled={mode === "replay"}
        index={index}
        total={total}
        playing={playing}
        speed={speed}
        positionLabel={positionLabel}
        onSeek={seek}
        onStep={step}
        onTogglePlay={togglePlay}
        onSpeed={setSpeed}
      />
      <main className="panes">
        <TelemetryPane rows={displayed} warnings={paneWarnings} />
        <ConsolePane
          key={`${mode}:${source?.id ?? 0}`}
          getEvents={toolEvents}
          positionLabel={positionLabel}
        />
      </main>
    </div>
  );
}
