import { useRef, useState } from "react";
import type { AgentReasoningEnvelope, EventEnvelope, Invocation } from "@necro-kernel/tool-core";
import { runTool } from "../tools";
import { ResultView } from "./ResultView";
import { PreviewCard, type Preview } from "./PreviewCard";
import { DEFAULT_RENICE_DRAFT, RemediationForms, type ReniceDraft } from "./RemediationForms";

const DIAGNOSTICS = ["inspect_pcie_bus", "trace_vram_hogs", "audit_kernel_throttling"] as const;
const MAX_RESULTS = 12;

interface ResultEntry {
  readonly id: number;
  readonly invocation: Invocation;
}

interface ReasoningEntry {
  readonly id: number;
  readonly kind: "reasoning";
  readonly envelope: AgentReasoningEnvelope;
}

interface RejectionEntry {
  readonly id: number;
  readonly kind: "rejection";
  readonly tool: string;
  readonly subject: string;
  readonly timestamp: string | null;
}

type TimelineEntry = ReasoningEntry | RejectionEntry;

interface ConsolePaneProps {
  /** Events visible at the current position. Read on each run, so the tools see the latest state. */
  readonly getEvents: () => readonly EventEnvelope[];
  readonly positionLabel: string;
}

export function ConsolePane({ getEvents, positionLabel }: ConsolePaneProps) {
  const [results, setResults] = useState<ResultEntry[]>([]);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [reniceDraft, setReniceDraft] = useState<ReniceDraft>(DEFAULT_RENICE_DRAFT);
  const nextId = useRef(0);
  const reasoningSequence = useRef(0);

  /** Runs one tool and records its result and reasoning event. */
  const execute = (name: string, rawInput: unknown): Invocation => {
    const resultId = nextId.current;
    nextId.current += 1;
    const run = runTool(name, rawInput, getEvents(), reasoningSequence.current);
    if (run.reasoning !== null) {
      reasoningSequence.current += 1;
      const entry: ReasoningEntry = { id: nextId.current, kind: "reasoning", envelope: run.reasoning };
      nextId.current += 1;
      setTimeline((prev) => [...prev, entry]);
    }
    const resultEntry: ResultEntry = { id: resultId, invocation: run.invocation };
    setResults((prev) => [resultEntry, ...prev].slice(0, MAX_RESULTS));
    return run.invocation;
  };

  /** Runs a remediation tool with confirm false and opens a preview when it is a valid dry run. */
  const requestPreview = (tool: "generate_systemd_override" | "renice_rogue_process", args: Record<string, unknown>): void => {
    const invocation = execute(tool, { ...args, confirm: false });
    const result = invocation.result;
    if (!result.ok) return;
    const value = result.value;
    if (value.tool === "generate_systemd_override" && value.status === "dry_run") {
      setPreview({
        tool,
        subject: `unit ${value.artifact.unit}`,
        body: value.artifact.diff,
        confirmRequest: value.confirm_request,
        timestamp: invocation.anchor?.timestamp ?? null,
      });
    } else if (value.tool === "renice_rogue_process" && value.status === "dry_run") {
      setPreview({
        tool,
        subject: `pid ${value.pid} (${value.process_name ?? "unknown"})`,
        body: `current nice ${value.current_nice}, requested nice ${value.requested_nice}`,
        confirmRequest: value.confirm_request,
        timestamp: invocation.anchor?.timestamp ?? null,
      });
    }
  };

  const approve = (): void => {
    if (preview === null) return;
    const pending = preview;
    setPreview(null);
    execute(pending.tool, pending.confirmRequest);
  };

  const reject = (): void => {
    if (preview === null) return;
    const entry: RejectionEntry = {
      id: nextId.current,
      kind: "rejection",
      tool: preview.tool,
      subject: preview.subject,
      timestamp: preview.timestamp,
    };
    nextId.current += 1;
    setTimeline((prev) => [...prev, entry]);
    setPreview(null);
  };

  return (
    <section className="pane console-pane" aria-label="MCP Diagnostic & Patch Approval Console">
      <h2>MCP Diagnostic &amp; Patch Approval Console</h2>
      <p className="muted">Tools run at {positionLabel}. The Stitch Lab never changes host state.</p>

      <div className="button-row">
        {DIAGNOSTICS.map((name) => (
          <button key={name} type="button" onClick={() => execute(name, {})}>
            {name}
          </button>
        ))}
      </div>

      {preview !== null ? <PreviewCard preview={preview} onApprove={approve} onReject={reject} /> : null}

      <RemediationForms
        reniceDraft={reniceDraft}
        onReniceDraft={setReniceDraft}
        onPreviewOverride={(args) => requestPreview("generate_systemd_override", args)}
        onPreviewRenice={(args) => requestPreview("renice_rogue_process", args)}
      />

      <h3>Results</h3>
      {results.length === 0 ? <p className="muted">No tool has run yet.</p> : null}
      {results.map((entry) => (
        <ResultView
          key={entry.id}
          invocation={entry.invocation}
          onPrefillRenice={(pid) => setReniceDraft({ pid: String(pid), nice: "10" })}
        />
      ))}

      <h3>Timeline</h3>
      <ol className="timeline">
        {timeline.map((entry) =>
          entry.kind === "reasoning" ? (
            <li key={entry.id} className="timeline-entry reasoning">
              <span className="muted">{entry.envelope.timestamp}</span>{" "}
              <span className="badge badge-kind">agent_reasoning</span> {entry.envelope.payload.tool}{" "}
              <strong>{entry.envelope.payload.status}</strong> {entry.envelope.payload.summary}
            </li>
          ) : (
            <li key={entry.id} className="timeline-entry rejection">
              <span className="muted">{entry.timestamp ?? "no anchor"}</span>{" "}
              <span className="badge badge-danger">rejected</span> {entry.tool}: {entry.subject}
            </li>
          ),
        )}
      </ol>
    </section>
  );
}
