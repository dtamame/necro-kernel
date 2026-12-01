import { SPEEDS, type Speed } from "../replay";

interface ControlsProps {
  readonly enabled: boolean;
  readonly index: number;
  readonly total: number;
  readonly playing: boolean;
  readonly speed: Speed;
  readonly positionLabel: string;
  readonly onSeek: (index: number) => void;
  readonly onStep: () => void;
  readonly onTogglePlay: () => void;
  readonly onSpeed: (speed: Speed) => void;
}

/** Replay transport: scrubber, play/pause, single step, and speed. Disabled outside replay. */
export function Controls(props: ControlsProps) {
  const { enabled, index, total, playing, speed, positionLabel, onSeek, onStep, onTogglePlay, onSpeed } = props;
  const canPlay = enabled && total > 0;

  return (
    <section className="controls" aria-label="replay controls">
      <button type="button" onClick={onTogglePlay} disabled={!canPlay}>
        {playing ? "Pause" : "Play"}
      </button>
      <button type="button" onClick={onStep} disabled={!canPlay || index >= total}>
        Step
      </button>
      <div className="speed-group" role="group" aria-label="playback speed">
        {SPEEDS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === speed}
            onClick={() => onSpeed(value)}
            disabled={!enabled}
          >
            {value}x
          </button>
        ))}
      </div>
      <input
        className="scrubber"
        type="range"
        min={0}
        max={total}
        step={1}
        value={Math.min(index, total)}
        disabled={!canPlay}
        aria-label="timeline position"
        onChange={(event) => onSeek(Number(event.target.value))}
      />
      <span className="position muted">{positionLabel}</span>
    </section>
  );
}
