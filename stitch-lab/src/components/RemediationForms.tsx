import { useState, type FormEvent } from "react";

export interface ReniceDraft {
  readonly pid: string;
  readonly nice: string;
}

export const DEFAULT_RENICE_DRAFT: ReniceDraft = { pid: "", nice: "10" };

const INTEGER_TEXT = /^-?[0-9]+$/;

/**
 * Integer text becomes a number. Any other text passes through as a string, so the Zod input
 * schema in tool-core rejects it with a validation error.
 */
export function parseNumericField(raw: string): unknown {
  const trimmed = raw.trim();
  if (INTEGER_TEXT.test(trimmed)) return Number(trimmed);
  return raw;
}

interface RemediationFormsProps {
  readonly reniceDraft: ReniceDraft;
  readonly onReniceDraft: (draft: ReniceDraft) => void;
  readonly onPreviewOverride: (args: Record<string, unknown>) => void;
  readonly onPreviewRenice: (args: Record<string, unknown>) => void;
}

export function RemediationForms(props: RemediationFormsProps) {
  const { reniceDraft, onReniceDraft, onPreviewOverride, onPreviewRenice } = props;
  const [unit, setUnit] = useState("");
  const [memoryMax, setMemoryMax] = useState("");
  const [cpuQuota, setCpuQuota] = useState("");
  const [useNice, setUseNice] = useState(false);
  const [niceValue, setNiceValue] = useState("10");

  const submitOverride = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const directives: Record<string, unknown>[] = [];
    if (memoryMax.trim() !== "") directives.push({ name: "MemoryMax", value: memoryMax.trim() });
    if (cpuQuota.trim() !== "") directives.push({ name: "CPUQuota", value: cpuQuota.trim() });
    if (useNice) directives.push({ name: "Nice", value: parseNumericField(niceValue) });
    onPreviewOverride({ unit: unit.trim(), directives });
  };

  const submitRenice = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onPreviewRenice({
      pid: parseNumericField(reniceDraft.pid),
      nice: parseNumericField(reniceDraft.nice),
    });
  };

  return (
    <div className="forms">
      <form className="form-card" onSubmit={submitOverride}>
        <h3>generate_systemd_override</h3>
        <label>
          Unit{" "}
          <input value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="example.service" />
        </label>
        <label>
          MemoryMax{" "}
          <input value={memoryMax} onChange={(e) => setMemoryMax(e.target.value)} placeholder="2G" />
        </label>
        <label>
          CPUQuota{" "}
          <input value={cpuQuota} onChange={(e) => setCpuQuota(e.target.value)} placeholder="50%" />
        </label>
        <label className="inline">
          <input type="checkbox" checked={useNice} onChange={(e) => setUseNice(e.target.checked)} /> Nice
        </label>
        {useNice ? (
          <label>
            Nice value{" "}
            <input value={niceValue} onChange={(e) => setNiceValue(e.target.value)} inputMode="numeric" />
          </label>
        ) : null}
        <button type="submit">Preview override</button>
      </form>

      <form className="form-card" onSubmit={submitRenice}>
        <h3>renice_rogue_process</h3>
        <label>
          PID{" "}
          <input
            value={reniceDraft.pid}
            inputMode="numeric"
            onChange={(e) => onReniceDraft({ ...reniceDraft, pid: e.target.value })}
          />
        </label>
        <label>
          Nice (0 to 19){" "}
          <input
            value={reniceDraft.nice}
            inputMode="numeric"
            onChange={(e) => onReniceDraft({ ...reniceDraft, nice: e.target.value })}
          />
        </label>
        <button type="submit">Preview renice</button>
      </form>
    </div>
  );
}
