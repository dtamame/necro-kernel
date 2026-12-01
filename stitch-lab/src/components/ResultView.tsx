import { useState } from "react";
import type {
  AuditKernelThrottlingOutput,
  GenerateSystemdOverrideOutput,
  Invocation,
  InspectPcieBusOutput,
  ReniceRogueProcessOutput,
  ToolError,
  ToolOutput,
  TraceVramHogsOutput,
} from "@necro-kernel/tool-core";
import { describeError } from "../format";

interface ResultViewProps {
  readonly invocation: Invocation;
  readonly onPrefillRenice?: (pid: number) => void;
}

export function ResultView({ invocation, onPrefillRenice }: ResultViewProps) {
  const name = invocation.tool ?? "unknown tool";
  const result = invocation.result;
  if (!result.ok) return <ErrorView name={name} error={result.error} />;
  return <OutputView value={result.value} onPrefillRenice={onPrefillRenice} />;
}

function ErrorView({ name, error }: { readonly name: string; readonly error: ToolError }) {
  return (
    <article className="result result-error">
      <h4>{name}</h4>
      <p>
        <span className="badge badge-danger">error</span> <code>{error.code}</code> {error.message}
      </p>
      {error.matched_rule !== undefined ? (
        <p>
          matched rule: <code>{error.matched_rule}</code>
        </p>
      ) : null}
      {error.issues !== undefined && error.issues.length > 0 ? (
        <ul>
          {error.issues.map((issue, i) => (
            <li key={`${issue.path}-${i}`}>
              <code>{issue.path === "" ? "(root)" : issue.path}</code>: {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function OutputView({
  value,
  onPrefillRenice,
}: {
  readonly value: ToolOutput;
  readonly onPrefillRenice?: (pid: number) => void;
}) {
  switch (value.tool) {
    case "inspect_pcie_bus":
      return <PcieView value={value} />;
    case "trace_vram_hogs":
      return <VramView value={value} onPrefillRenice={onPrefillRenice} />;
    case "audit_kernel_throttling":
      return <AuditView value={value} />;
    case "generate_systemd_override":
      return <OverrideView value={value} />;
    case "renice_rogue_process":
      return <ReniceView value={value} />;
  }
}

function linkText(speed: number | null, width: number | null): string {
  return `${speed ?? "?"} GT/s x${width ?? "?"}`;
}

function PcieView({ value }: { readonly value: InspectPcieBusOutput }) {
  return (
    <article className="result">
      <h4>inspect_pcie_bus</h4>
      <p className="meta">
        status {value.status} · anchor sequence {value.anchor.sequence} at {value.anchor.timestamp}
      </p>
      {value.warning !== null ? (
        <p className="warn-text">
          {value.warning.error_kind}: {value.warning.message}
        </p>
      ) : null}
      {value.cards.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>card</th>
              <th>class</th>
              <th>current</th>
              <th>max</th>
              <th>bandwidth ratio</th>
              <th>GPU util %</th>
            </tr>
          </thead>
          <tbody>
            {value.cards.map((card) => (
              <tr key={card.card}>
                <td>{card.card}</td>
                <td>{card.classification}</td>
                <td>{linkText(card.current_speed_gts, card.current_width)}</td>
                <td>{linkText(card.max_speed_gts, card.max_width)}</td>
                <td>{card.bandwidth_ratio ?? "n/a"}</td>
                <td>{card.gpu_utilization_percent ?? "n/a"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </article>
  );
}

function VramView({
  value,
  onPrefillRenice,
}: {
  readonly value: TraceVramHogsOutput;
  readonly onPrefillRenice?: (pid: number) => void;
}) {
  return (
    <article className="result">
      <h4>trace_vram_hogs</h4>
      <p className="meta">
        status {value.status} · anchor sequence {value.anchor.sequence} · {value.total_candidates} candidate(s)
      </p>
      {value.processes.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>gpu</th>
              <th>pid</th>
              <th>name</th>
              <th>VRAM bytes</th>
              <th>share %</th>
              <th>state</th>
              <th>flags</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {value.processes.map((row) => {
              const prefillable = row.flags.includes("zombie") || row.flags.includes("runaway");
              return (
                <tr key={`${row.gpu_index}:${row.pid}`}>
                  <td>{row.rank}</td>
                  <td>{row.gpu_index}</td>
                  <td>{row.pid}</td>
                  <td>{row.process_name ?? "unknown"}</td>
                  <td>{row.vram_used_bytes ?? "unknown"}</td>
                  <td>{row.vram_share_percent ?? "n/a"}</td>
                  <td>{row.state}</td>
                  <td>
                    {row.flags.length > 0 ? (
                      <span className="badge badge-warn">{row.flags.join(", ")}</span>
                    ) : (
                      "none"
                    )}
                  </td>
                  <td>
                    {prefillable && onPrefillRenice !== undefined ? (
                      <button type="button" onClick={() => onPrefillRenice(row.pid)}>
                        Prefill renice
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="muted">No GPU processes at this position.</p>
      )}
    </article>
  );
}

function AuditView({ value }: { readonly value: AuditKernelThrottlingOutput }) {
  return (
    <article className="result">
      <h4>audit_kernel_throttling</h4>
      <p className="meta">
        status {value.status} · anchor sequence {value.anchor.sequence} at {value.anchor.timestamp}
      </p>
      <p>
        load1 {value.system.load1 ?? "n/a"} · cpus {value.system.cpu_count ?? "n/a"} · MemAvailable{" "}
        {value.system.mem_available_bytes ?? "n/a"} of {value.system.mem_total_bytes ?? "n/a"} bytes
      </p>
      {value.gpus.map((gpu) => (
        <p key={gpu.gpu_index}>
          GPU {gpu.gpu_index} ({gpu.name}): mask {gpu.throttle_reasons_mask ?? "n/a"}, flags{" "}
          {gpu.throttle_flags.length > 0 ? gpu.throttle_flags.join(", ") : "none"}, {gpu.temperature_c ?? "?"} °C,{" "}
          {gpu.power_draw_mw ?? "?"} mW
        </p>
      ))}
      <h5>Findings</h5>
      {value.findings.length > 0 ? (
        <ul>
          {value.findings.map((finding, i) => (
            <li key={`${finding.kind}-${i}`}>
              <span className="badge badge-warn">{finding.kind}</span>
              {finding.gpu_index !== null ? ` GPU ${finding.gpu_index}` : ""}: {finding.evidence}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No findings.</p>
      )}
      <h5>Kernel log</h5>
      {value.kernel_log.status === "unavailable" ? (
        <p className="warn-text">unavailable: {value.kernel_log.warning_message ?? "no kernel log"}</p>
      ) : (
        <ul>
          {value.kernel_log.entries.map((entry, i) => (
            <li key={`${entry.timestamp}-${i}`}>
              {entry.timestamp} p{entry.priority} {entry.message}
              {entry.categories.length > 0 ? ` [${entry.categories.join(", ")}]` : ""}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function OverrideView({ value }: { readonly value: GenerateSystemdOverrideOutput }) {
  const meta = (
    <p className="meta">
      mode {value.mode} · status {value.status} · applied {String(value.applied)}
    </p>
  );

  if (value.status === "dry_run") {
    return (
      <article className="result">
        <h4>generate_systemd_override (dry run)</h4>
        {meta}
        <p>
          Drop-in path: <code>{value.artifact.drop_in_path}</code>
        </p>
        <pre className="code-block">{value.artifact.diff}</pre>
      </article>
    );
  }

  return (
    <article className="result">
      <h4>generate_systemd_override (approved)</h4>
      {meta}
      <p>
        Drop-in path: <code>{value.artifact.drop_in_path}</code>. Nothing was written to the host.
      </p>
      <textarea className="code-block" readOnly value={value.artifact.content} rows={6} />
      <CopyButton text={value.artifact.content} />
      <ol>
        {value.artifact.instructions.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
    </article>
  );
}

function CopyButton({ text }: { readonly text: string }) {
  const [message, setMessage] = useState<string | null>(null);

  const copy = (): void => {
    const clipboard = navigator.clipboard;
    if (typeof clipboard?.writeText !== "function") {
      setMessage("clipboard is not available in this browser");
      return;
    }
    clipboard.writeText(text).then(
      () => setMessage("copied"),
      (err: unknown) => setMessage(`copy failed: ${describeError(err)}`),
    );
  };

  return (
    <div className="copy-row">
      <button type="button" onClick={copy}>
        Copy drop-in
      </button>
      {message !== null ? <span className="muted">{message}</span> : null}
    </div>
  );
}

function ReniceView({ value }: { readonly value: ReniceRogueProcessOutput }) {
  const meta = (
    <p className="meta">
      mode {value.mode} · status {value.status} · applied {String(value.applied)}
    </p>
  );
  const subject = `pid ${value.pid} (${value.process_name ?? "unknown"})`;

  if (value.status === "applied") {
    return (
      <article className="result">
        <h4>renice_rogue_process</h4>
        {meta}
        <p>
          {subject}: nice {value.previous_nice} to {value.new_nice}
        </p>
      </article>
    );
  }

  return (
    <article className="result">
      <h4>renice_rogue_process</h4>
      {meta}
      <p>
        {subject}: nice {value.current_nice} to {value.requested_nice}
      </p>
      <p className="muted">
        {value.status === "dry_run"
          ? "Dry run. Approve to send the same request with confirm true."
          : "Simulated approval in replay. No priority changed."}
      </p>
    </article>
  );
}
