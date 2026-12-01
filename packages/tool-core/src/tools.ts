import { isCriticalProcess, type PriorityEffect, type ToolContext } from "./context.js";
import type { EventStore } from "./engine.js";
import { type ToolError, type ToolResult, fail } from "./result.js";
import {
  type Anchor,
  type AuditKernelThrottlingInput,
  type AuditKernelThrottlingOutput,
  type CriticalRule,
  type Directive,
  type GenerateSystemdOverrideInput,
  type GenerateSystemdOverrideOutput,
  type GpuMetricsEnvelope,
  type GpuProcessesEnvelope,
  type InspectPcieBusInput,
  type InspectPcieBusOutput,
  type LinkField,
  type OverrideArtifact,
  type PcieLinkPayload,
  type ProcessEntry,
  type ProcessState,
  type ReniceRogueProcessInput,
  type ReniceRogueProcessOutput,
  type SectionName,
  type TraceVramHogsInput,
  type TraceVramHogsOutput,
  GenerateSystemdOverrideApplySchema,
  ReniceRogueProcessApplySchema,
  unitTypeOf,
} from "./schemas.js";

/**
 * The five Tool_Core handlers. Each takes validated input, an EventStore, and a
 * ToolContext, and returns a ToolResult. No handler performs I/O, reads a clock,
 * or uses a random source. The only host-facing call is the injected PriorityEffect.
 */

const NO_TELEMETRY = "no hardware telemetry is available at or before the evaluation anchor";
const MIB = 1_048_576;

// ---------------------------------------------------------------------------
// inspect_pcie_bus
// ---------------------------------------------------------------------------

type CardOut = InspectPcieBusOutput["cards"][number];

const LINK_EFFICIENCY_LEGACY = 0.8; // 8b/10b, used below 8 GT/s
const LINK_EFFICIENCY_MODERN = 128 / 130; // 128b/130b, used at 8 GT/s and above
const GENERATIONS: ReadonlyArray<readonly [number, number]> = [
  [2.5, 1],
  [5, 2],
  [8, 3],
  [16, 4],
  [32, 5],
  [64, 6],
];

function generationOf(speed: number): number | null {
  for (const [standard, generation] of GENERATIONS) {
    if (Math.abs(speed - standard) <= 0.05) return generation;
  }
  return null;
}

function laneBandwidth(speed: number, width: number): number {
  const efficiency = speed < 8 ? LINK_EFFICIENCY_LEGACY : LINK_EFFICIENCY_MODERN;
  return ((speed * efficiency) / 8) * width;
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

function classifyCard(p: PcieLinkPayload, gpus: readonly GpuMetricsEnvelope[]): CardOut {
  const pciAddress = p.pci_address;
  const util =
    pciAddress === null
      ? null
      : (gpus.find((g) => g.payload.pci_bus_id === pciAddress)?.payload.utilization_percent ?? null);

  const unknownFields: LinkField[] = [];
  if (p.current_speed_gts === null) unknownFields.push("current_speed_gts");
  if (p.max_speed_gts === null) unknownFields.push("max_speed_gts");
  if (p.current_width === null) unknownFields.push("current_width");
  if (p.max_width === null) unknownFields.push("max_width");

  const cs = p.current_speed_gts;
  const ms = p.max_speed_gts;
  const cw = p.current_width;
  const mw = p.max_width;
  const base = {
    card: p.card,
    pci_address: p.pci_address,
    current_speed_gts: cs,
    max_speed_gts: ms,
    current_width: cw,
    max_width: mw,
    current_generation: cs === null ? null : generationOf(cs),
    max_generation: ms === null ? null : generationOf(ms),
    gpu_utilization_percent: util,
  };

  if (cs === null || ms === null || cw === null || mw === null) {
    return {
      ...base,
      bandwidth_ratio: null,
      classification: "unknown",
      unknown_fields: unknownFields,
      notes: [],
    };
  }

  const ratio = round6(laneBandwidth(cs, cw) / laneBandwidth(ms, mw));
  if (cs > ms || cw > mw) {
    return {
      ...base,
      bandwidth_ratio: ratio,
      classification: "unknown",
      unknown_fields: [],
      notes: ["current_exceeds_max"],
    };
  }
  if (cw < mw) {
    return { ...base, bandwidth_ratio: ratio, classification: "degraded", unknown_fields: [], notes: [] };
  }
  if (cs < ms) {
    const classification = util !== null && util < 10 ? "power_saving_downshift" : "degraded";
    return { ...base, bandwidth_ratio: ratio, classification, unknown_fields: [], notes: [] };
  }
  return { ...base, bandwidth_ratio: ratio, classification: "nominal", unknown_fields: [], notes: [] };
}

export function inspectPcieBus(
  input: InspectPcieBusInput,
  store: EventStore,
  _ctx: ToolContext,
): ToolResult<InspectPcieBusOutput> {
  const anchor = store.resolveAnchor(input.at_sequence);
  if (anchor === null) return fail("telemetry_unavailable", NO_TELEMETRY);
  const view = store.view(anchor);
  const links = view.latestPcieLinks();

  if (links.length === 0) {
    const drm = view.lastWarning("drm");
    if (drm !== null && drm.payload.error_kind === "source_unavailable") {
      return {
        ok: true,
        value: {
          tool: "inspect_pcie_bus",
          status: "unavailable",
          anchor,
          cards: [],
          warning: { error_kind: drm.payload.error_kind, message: drm.payload.message },
        },
      };
    }
    return fail("telemetry_unavailable", "no pcie_link event at or before the anchor", { anchor });
  }

  const gpus = view.latestGpuMetrics();
  return {
    ok: true,
    value: {
      tool: "inspect_pcie_bus",
      status: "ok",
      anchor,
      cards: links.map((link) => classifyCard(link.payload, gpus)),
      warning: null,
    },
  };
}

// ---------------------------------------------------------------------------
// trace_vram_hogs
// ---------------------------------------------------------------------------

interface Candidate {
  readonly gpu_index: number;
  readonly pid: number;
  readonly name: string | null;
  readonly types: Set<"compute" | "graphics">;
  readonly vram: number | null;
  readonly state: ProcessState;
  readonly create_time: number | null;
}

interface Row {
  readonly candidate: Candidate;
  readonly share: number | null;
  readonly flags: ("zombie" | "runaway")[];
  readonly growth: number | null;
}

function maxKnown(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** One candidate per (gpu, pid). A PID listed as both compute and graphics is merged. */
function collectCandidates(envs: readonly GpuProcessesEnvelope[]): Candidate[] {
  const byKey = new Map<string, { -readonly [K in keyof Candidate]: Candidate[K] }>();
  for (const env of envs) {
    for (const e of env.payload.processes) {
      const key = `${env.payload.gpu_index}:${e.pid}`;
      const found = byKey.get(key);
      if (found === undefined) {
        byKey.set(key, {
          gpu_index: env.payload.gpu_index,
          pid: e.pid,
          name: e.name,
          types: new Set([e.process_type]),
          vram: e.vram_used_bytes,
          state: e.state,
          create_time: e.create_time,
        });
      } else {
        found.types.add(e.process_type);
        found.vram = maxKnown(found.vram, e.vram_used_bytes);
        found.name = found.name ?? e.name;
      }
    }
  }
  return [...byKey.values()];
}

function vramShare(vram: number | null, total: number | null): number | null {
  if (vram === null || total === null || total <= 0) return null;
  const share = (100 * vram) / total;
  if (share > 100) return null;
  return Math.round(share * 100) / 100;
}

/**
 * Runaway: the identity (pid and create_time) has known VRAM in all K samples, VRAM
 * strictly rises between consecutive samples, and the total rise is at least the threshold.
 */
function runawayCheck(
  c: Candidate,
  history: readonly GpuProcessesEnvelope[],
  windowSamples: number,
  thresholdBytes: number,
): { readonly runaway: boolean; readonly growth: number | null } {
  if (history.length < windowSamples || c.create_time === null) {
    return { runaway: false, growth: null };
  }
  const series: number[] = [];
  for (const env of history) {
    const known = env.payload.processes
      .filter((e) => e.pid === c.pid && e.create_time === c.create_time)
      .map((e) => e.vram_used_bytes)
      .filter((v): v is number => v !== null);
    if (known.length === 0) return { runaway: false, growth: null };
    series.push(Math.max(...known));
  }
  let increasing = true;
  for (let i = 1; i < series.length; i += 1) {
    if (series[i] === undefined || series[i - 1] === undefined) return { runaway: false, growth: null };
    if ((series[i] ?? 0) <= (series[i - 1] ?? 0)) increasing = false;
  }
  const first = series[0] ?? 0;
  const last = series[series.length - 1] ?? 0;
  const growth = last - first;
  return { runaway: increasing && growth >= thresholdBytes, growth: growth >= 0 ? growth : null };
}

function buildRow(
  c: Candidate,
  total: number | null,
  history: readonly GpuProcessesEnvelope[],
  windowSamples: number,
  thresholdBytes: number,
): Row {
  const flags: ("zombie" | "runaway")[] = [];
  if (c.state === "zombie" || c.state === "absent") flags.push("zombie");
  const run = runawayCheck(c, history, windowSamples, thresholdBytes);
  if (run.runaway) flags.push("runaway");
  return { candidate: c, share: vramShare(c.vram, total), flags, growth: run.growth };
}

/** VRAM descending, unknown last, then pid ascending, then GPU index ascending. */
function compareRows(a: Row, b: Row): number {
  const av = a.candidate.vram;
  const bv = b.candidate.vram;
  if (av === null && bv !== null) return 1;
  if (av !== null && bv === null) return -1;
  if (av !== null && bv !== null && av !== bv) return bv - av;
  if (a.candidate.pid !== b.candidate.pid) return a.candidate.pid - b.candidate.pid;
  return a.candidate.gpu_index - b.candidate.gpu_index;
}

/** Defaults for trace_vram_hogs inputs. Exported so the dispatcher can record them. */
export const TRACE_VRAM_DEFAULTS = {
  limit: 10,
  window_samples: 5,
  growth_threshold_mib: 512,
} as const;

const TRACE_DEFAULT_LIMIT = TRACE_VRAM_DEFAULTS.limit;
const TRACE_DEFAULT_WINDOW = TRACE_VRAM_DEFAULTS.window_samples;
const TRACE_DEFAULT_THRESHOLD_MIB = TRACE_VRAM_DEFAULTS.growth_threshold_mib;

export function traceVramHogs(
  input: TraceVramHogsInput,
  store: EventStore,
  _ctx: ToolContext,
): ToolResult<TraceVramHogsOutput> {
  const anchor = store.resolveAnchor(input.at_sequence);
  if (anchor === null) return fail("telemetry_unavailable", NO_TELEMETRY);
  const view = store.view(anchor);
  const procs = view.latestGpuProcesses();
  if (procs.length === 0) return fail("telemetry_unavailable", "no gpu_processes event at or before the anchor", { anchor });

  const limit = input.limit ?? TRACE_DEFAULT_LIMIT;
  const windowSamples = input.window_samples ?? TRACE_DEFAULT_WINDOW;
  const thresholdMib = input.growth_threshold_mib ?? TRACE_DEFAULT_THRESHOLD_MIB;
  const thresholdBytes = thresholdMib * MIB;

  const totals = new Map<number, number | null>();
  for (const g of view.latestGpuMetrics()) totals.set(g.payload.gpu_index, g.payload.vram_total_bytes);

  const histories = new Map<number, GpuProcessesEnvelope[]>();
  const historyOf = (gpu: number): GpuProcessesEnvelope[] => {
    const cached = histories.get(gpu);
    if (cached !== undefined) return cached;
    const fresh = view.gpuProcessHistory(gpu, windowSamples);
    histories.set(gpu, fresh);
    return fresh;
  };

  const rows = collectCandidates(procs)
    .map((c) => buildRow(c, totals.get(c.gpu_index) ?? null, historyOf(c.gpu_index), windowSamples, thresholdBytes))
    .sort(compareRows);

  return {
    ok: true,
    value: {
      tool: "trace_vram_hogs",
      status: "ok",
      anchor,
      parameters: {
        limit,
        window_samples: windowSamples,
        growth_threshold_mib: thresholdMib,
      },
      processes: rows.slice(0, limit).map((row, index) => ({
        rank: index + 1,
        gpu_index: row.candidate.gpu_index,
        pid: row.candidate.pid,
        process_name: row.candidate.name,
        process_types: [...row.candidate.types].sort(),
        vram_used_bytes: row.candidate.vram,
        vram_share_percent: row.share,
        state: row.candidate.state,
        flags: row.flags,
        growth_bytes: row.growth,
      })),
      total_candidates: rows.length,
    },
  };
}

// ---------------------------------------------------------------------------
// audit_kernel_throttling
// ---------------------------------------------------------------------------

type Finding = AuditKernelThrottlingOutput["findings"][number];
type KernelCategory = AuditKernelThrottlingOutput["kernel_log"]["entries"][number]["categories"][number];

const THERMAL_FLAGS: ReadonlySet<string> = new Set(["HW_THERMAL_SLOWDOWN", "SW_THERMAL_SLOWDOWN"]);
const POWER_FLAGS: ReadonlySet<string> = new Set(["SW_POWER_CAP", "HW_POWER_BRAKE_SLOWDOWN"]);

const KERNEL_PATTERNS: ReadonlyArray<readonly [KernelCategory, RegExp]> = [
  ["nvrm", /\bNVRM\b/i],
  ["xid", /\bXid\b/i],
  ["thermal", /thermal/i],
  ["throttle", /throttl/i],
  ["aer", /\bAER\b/i],
  ["pcie_bus_error", /PCIe Bus Error/i],
  ["oom", /Out of memory/i],
];

function categorize(message: string): KernelCategory[] {
  return KERNEL_PATTERNS.filter(([, pattern]) => pattern.test(message)).map(([category]) => category);
}

export function auditKernelThrottling(
  input: AuditKernelThrottlingInput,
  store: EventStore,
  _ctx: ToolContext,
): ToolResult<AuditKernelThrottlingOutput> {
  const anchor = store.resolveAnchor(input.at_sequence);
  if (anchor === null) return fail("telemetry_unavailable", NO_TELEMETRY);
  const view = store.view(anchor);
  const gpus = view.latestGpuMetrics();
  const load = view.latestSystemLoad();
  const memory = view.latestMemory();
  if (gpus.length === 0 && load === null && memory === null) {
    return fail("telemetry_unavailable", NO_TELEMETRY, { anchor });
  }

  const findings: Finding[] = [];
  for (const g of gpus) {
    const names = g.payload.throttle_flags.map((f) => f.name);
    if (names.some((n) => THERMAL_FLAGS.has(n))) {
      findings.push({
        kind: "thermal_throttle",
        gpu_index: g.payload.gpu_index,
        evidence: `throttle flags: ${names.join(", ")}`,
      });
    }
  }
  for (const g of gpus) {
    const names = g.payload.throttle_flags.map((f) => f.name);
    if (names.some((n) => POWER_FLAGS.has(n))) {
      findings.push({
        kind: "power_throttle",
        gpu_index: g.payload.gpu_index,
        evidence: `throttle flags: ${names.join(", ")}`,
      });
    }
  }
  if (load !== null && load.payload.load1 > load.payload.cpu_count) {
    findings.push({
      kind: "cpu_load_pressure",
      gpu_index: null,
      evidence: `load1 ${load.payload.load1} exceeds cpu_count ${load.payload.cpu_count}`,
    });
  }
  if (memory !== null && BigInt(memory.payload.mem_available_bytes) * 10n < BigInt(memory.payload.mem_total_bytes)) {
    findings.push({
      kind: "memory_pressure",
      gpu_index: null,
      evidence: `MemAvailable ${memory.payload.mem_available_bytes} is below 10% of MemTotal ${memory.payload.mem_total_bytes}`,
    });
  }

  const klog = view.latestKernelLog();
  const kernelLog =
    klog !== null
      ? {
          status: "ok" as const,
          entries: klog.payload.entries.map((e) => ({
            timestamp: e.timestamp,
            priority: e.priority,
            message: e.message,
            categories: categorize(e.message),
          })),
          warning_message: null,
        }
      : {
          status: "unavailable" as const,
          entries: [],
          warning_message: view.lastWarning("journal")?.payload.message ?? null,
        };

  return {
    ok: true,
    value: {
      tool: "audit_kernel_throttling",
      status: "ok",
      anchor,
      gpus: gpus.map((g) => ({
        gpu_index: g.payload.gpu_index,
        uuid: g.payload.uuid,
        name: g.payload.name,
        throttle_reasons_mask:
          g.payload.throttle_reasons_mask === null ? null : g.payload.throttle_reasons_mask.toString(),
        throttle_flags: g.payload.throttle_flags.map((f) => f.name),
        temperature_c: g.payload.temperature_c,
        power_draw_mw: g.payload.power_draw_mw,
      })),
      system: {
        status: load !== null && memory !== null ? "ok" : "unavailable",
        load1: load === null ? null : load.payload.load1,
        cpu_count: load === null ? null : load.payload.cpu_count,
        mem_available_bytes: memory === null ? null : memory.payload.mem_available_bytes,
        mem_total_bytes: memory === null ? null : memory.payload.mem_total_bytes,
      },
      findings,
      kernel_log: kernelLog,
    },
  };
}

// ---------------------------------------------------------------------------
// generate_systemd_override
// ---------------------------------------------------------------------------

const DIRECTIVE_ORDER: readonly Directive["name"][] = ["MemoryMax", "CPUQuota", "Nice"];

type ArtifactUnitType = OverrideArtifact["unit_type"];

function sectionFor(unitType: string): { readonly unit_type: ArtifactUnitType; readonly section: SectionName } | null {
  switch (unitType) {
    case "service":
      return { unit_type: "service", section: "Service" };
    case "socket":
      return { unit_type: "socket", section: "Socket" };
    case "mount":
      return { unit_type: "mount", section: "Mount" };
    case "slice":
      return { unit_type: "slice", section: "Slice" };
    case "scope":
      return { unit_type: "scope", section: "Scope" };
    default:
      return null;
  }
}

function restartInstruction(unit: string, unitType: string): string {
  if (unitType === "slice") {
    return "4. Slice limits apply to the units inside the slice after the daemon reload.";
  }
  if (unitType === "scope") {
    return "4. Scope drop-ins apply the next time the scope is created. A running scope needs systemctl set-property.";
  }
  return `4. Restart the unit to apply the limits: sudo systemctl restart -- ${unit}`;
}

/** Builds the drop-in artifact. Deterministic: no timestamps and no I/O. Nothing is executed. */
function buildArtifact(unit: string, directives: readonly Directive[]): OverrideArtifact | null {
  const unitType = unitTypeOf(unit);
  const info = sectionFor(unitType);
  if (info === null) return null;

  const path = `/etc/systemd/system/${unit}.d/50-necro-kernel.conf`;
  const ordered = [...directives].sort(
    (a, b) => DIRECTIVE_ORDER.indexOf(a.name) - DIRECTIVE_ORDER.indexOf(b.name),
  );
  const lines = [
    "# Generated by necro-kernel generate_systemd_override.",
    `# Unit: ${unit}`,
    "# Review before applying. necro-kernel did not write this file.",
    `[${info.section}]`,
    ...ordered.map((d) => `${d.name}=${String(d.value)}`),
  ];
  const content = `${lines.join("\n")}\n`;
  const diff = [
    "--- /dev/null",
    `+++ ${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");

  return {
    unit,
    unit_type: info.unit_type,
    section: info.section,
    drop_in_path: path,
    content,
    diff,
    instructions: [
      `1. Create the drop-in directory: sudo mkdir -p /etc/systemd/system/${unit}.d`,
      `2. Create ${path} with the content above, for example with: sudoedit ${path}`,
      "3. Reload unit definitions: sudo systemctl daemon-reload",
      restartInstruction(unit, unitType),
    ],
  };
}

export function generateSystemdOverride(
  input: GenerateSystemdOverrideInput,
  _store: EventStore,
  ctx: ToolContext,
): ToolResult<GenerateSystemdOverrideOutput> {
  const artifact = buildArtifact(input.unit, input.directives);
  if (artifact === null) {
    return fail("validation_error", "unit type has no drop-in section", {
      issues: [{ path: "unit", message: "unit type has no drop-in section" }],
    });
  }

  if (input.confirm !== true) {
    return {
      ok: true,
      value: {
        tool: "generate_systemd_override",
        mode: ctx.mode,
        status: "dry_run",
        applied: false,
        artifact,
        confirm_request: { unit: input.unit, directives: input.directives, confirm: true },
      },
    };
  }

  // The literal-true check is repeated at the apply boundary. It writes nothing either way.
  const applied = GenerateSystemdOverrideApplySchema.safeParse({
    unit: input.unit,
    directives: input.directives,
    confirm: input.confirm,
  });
  if (!applied.success) {
    return fail("validation_error", "confirm must be the boolean true", {
      issues: [{ path: "confirm", message: "confirm must be the boolean true" }],
    });
  }

  if (ctx.mode === "live") {
    return { ok: true, value: { tool: "generate_systemd_override", mode: "live", status: "approved", applied: false, artifact } };
  }
  return {
    ok: true,
    value: { tool: "generate_systemd_override", mode: "replay", status: "simulated_approved", applied: false, artifact },
  };
}

// ---------------------------------------------------------------------------
// renice_rogue_process
// ---------------------------------------------------------------------------

type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ToolError };

function errnoOf(err: unknown): string | null {
  if (typeof err !== "object" || err === null || !("code" in err)) return null;
  return typeof err.code === "string" ? err.code : null;
}

/** Maps an error thrown by the injected PriorityEffect to a structured error. */
function osErrorToToolError(err: unknown, anchor: Anchor): ToolError {
  const code = errnoOf(err);
  if (code === "ESRCH") return { code: "process_not_found", message: "process no longer exists", anchor };
  if (code === "EPERM" || code === "EACCES") {
    return { code: "permission_denied", message: "permission denied when setting priority", anchor };
  }
  const message = err instanceof Error ? err.message : "priority call failed";
  return { code: "internal_error", message, anchor };
}

function attempt<T>(fn: () => T, anchor: Anchor): Attempt<T> {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, error: osErrorToToolError(err, anchor) };
  }
}

function applyNice(
  effect: PriorityEffect,
  pid: number,
  nice: number,
  processName: string | null,
  anchor: Anchor,
): ToolResult<ReniceRogueProcessOutput> {
  const before = attempt(() => effect.getNice(pid), anchor);
  if (!before.ok) return { ok: false, error: before.error };
  const previous = before.value;
  if (previous === null) {
    return fail("current_nice_unknown", `nice value of pid ${pid} cannot be read`, { anchor });
  }
  if (nice < previous) {
    return fail("priority_raise_not_allowed", `requested nice ${nice} is below current nice ${previous}`, { anchor });
  }

  const set = attempt(() => effect.setNice(pid, nice), anchor);
  if (!set.ok) return { ok: false, error: set.error };

  const readback = attempt(() => effect.getNice(pid), anchor);
  if (!readback.ok) return { ok: false, error: readback.error };
  if (readback.value !== nice) {
    return fail("readback_mismatch", `requested nice ${nice} but read back ${String(readback.value)}`, { anchor });
  }

  return {
    ok: true,
    value: {
      tool: "renice_rogue_process",
      mode: "live",
      status: "applied",
      applied: true,
      pid,
      process_name: processName,
      previous_nice: previous,
      new_nice: nice,
    },
  };
}

/** Returns the rule that protects this process, or null. Kernel-thread status is checked as well. */
function protectionRule(entry: ProcessEntry, store: EventStore, ctx: ToolContext): CriticalRule | null {
  const denylistRule = isCriticalProcess(entry.name, entry.exe, entry.pid, ctx.selfPids, ctx.denylist);
  if (denylistRule !== null) return denylistRule;
  if (entry.is_kernel_thread === true) return "kernel_thread";
  if (entry.is_kernel_thread === null) return "kernel_thread_unknown";
  if (store.sessionStart !== null && store.sessionStart.payload.daemon_pid === entry.pid) return "daemon";
  if (entry.name === null && entry.exe === null) return "identity_unknown";
  return null;
}

export function reniceRogueProcess(
  input: ReniceRogueProcessInput,
  store: EventStore,
  ctx: ToolContext,
): ToolResult<ReniceRogueProcessOutput> {
  const anchor = store.resolveAnchor();
  if (anchor === null) return fail("telemetry_unavailable", NO_TELEMETRY);
  const procs = store.view(anchor).latestProcesses();
  if (procs === null) {
    return fail("telemetry_unavailable", "no processes event at or before the anchor", { anchor });
  }

  const entry = procs.payload.processes.find((p) => p.pid === input.pid);
  if (entry === undefined) {
    return fail("process_not_found", `pid ${input.pid} is not in the process table`, { anchor });
  }

  const rule = protectionRule(entry, store, ctx);
  if (rule !== null) {
    return fail("critical_process", `pid ${input.pid} is protected (${rule})`, { anchor, matched_rule: rule });
  }

  const processName = entry.name;
  const currentNice = entry.nice;
  if (currentNice === null) {
    return fail("current_nice_unknown", `current nice of pid ${input.pid} is unknown`, { anchor });
  }
  if (input.nice < currentNice) {
    return fail("priority_raise_not_allowed", `requested nice ${input.nice} is below current nice ${currentNice}`, {
      anchor,
    });
  }

  if (input.confirm !== true) {
    return {
      ok: true,
      value: {
        tool: "renice_rogue_process",
        mode: ctx.mode,
        status: "dry_run",
        applied: false,
        pid: input.pid,
        process_name: processName,
        current_nice: currentNice,
        requested_nice: input.nice,
        confirm_request: { pid: input.pid, nice: input.nice, confirm: true },
      },
    };
  }

  const applied = ReniceRogueProcessApplySchema.safeParse({ pid: input.pid, nice: input.nice, confirm: input.confirm });
  if (!applied.success) {
    return fail("validation_error", "confirm must be the boolean true", {
      issues: [{ path: "confirm", message: "confirm must be the boolean true" }],
    });
  }

  // Only a live context with a PriorityEffect changes priority. Replay never does.
  if (ctx.mode === "live" && ctx.priorityEffect !== undefined) {
    return applyNice(ctx.priorityEffect, input.pid, input.nice, processName, anchor);
  }
  return {
    ok: true,
    value: {
      tool: "renice_rogue_process",
      mode: ctx.mode,
      status: "simulated_approved",
      applied: false,
      pid: input.pid,
      process_name: processName,
      current_nice: currentNice,
      requested_nice: input.nice,
    },
  };
}
