import { z } from "zod";
/*
 * Zod mirror of daemon/src/necro_daemon/models.py (canonical Pydantic source).
 * Every object is strict. Wire rules: 64-bit masks are decimal strings parsed to
 * bigint, timestamps are YYYY-MM-DDTHH:MM:SS.mmmZ, integers stay within 2^53 - 1,
 * and string lengths count Unicode code points.
 */
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
export const SCHEMA_VERSION = "1.0";
export const MAX_SAFE = Number.MAX_SAFE_INTEGER;
export const U64_MAX = (1n << 64n) - 1n;
export const MAX_PID = 4_194_304;
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";
export const EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";
const SCHEMA_VERSION_RE = /^1\.(0|[1-9][0-9]{0,3})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP_RE = /^(19[7-9][0-9]|2[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const PCI_ADDRESS_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;
const GPU_UUID_RE = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CARD_RE = /^card[0-9]{1,4}$/;
const PCIE_WIDTHS = new Set([1, 2, 4, 8, 12, 16, 32]);
export const UNIT_NAME_PATTERN = /^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$/;
// ---------------------------------------------------------------------------
// Scalar schemas
// ---------------------------------------------------------------------------
const codePoints = (s) => [...s].length;
/** String whose length, counted in Unicode code points, is within [min, max]. */
const cpString = (min, max) => z.string().refine((s) => {
    const n = codePoints(s);
    return n >= min && n <= max;
}, { message: `length must be between ${min} and ${max} code points` });
const intRange = (min, max) => z.number().int().min(min).max(max);
const SafeUIntSchema = intRange(0, MAX_SAFE);
const PidSchema = intRange(0, MAX_PID);
const PositivePidSchema = intRange(1, MAX_PID);
const CpuCountSchema = intRange(1, 4096);
const GpuIndexSchema = intRange(0, 15);
const NiceSchema = intRange(-20, 19);
const NonNegFloatSchema = z.number().min(0);
function daysInMonth(year, month) {
    if (month === 2) {
        const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
        return leap ? 29 : 28;
    }
    return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}
export const TimestampSchema = z
    .string()
    .regex(TIMESTAMP_RE)
    .refine((s) => Number(s.slice(8, 10)) <= daysInMonth(Number(s.slice(0, 4)), Number(s.slice(5, 7))), {
    message: "day does not exist in month",
});
/** Decimal string of an unsigned 64-bit value, parsed to bigint. */
export const U64Schema = z
    .string()
    .refine((s) => U64_RE.test(s) && BigInt(s) <= U64_MAX, {
    message: "expected an unsigned 64-bit decimal string without leading zeros",
})
    .transform((s) => (U64_RE.test(s) ? BigInt(s) : 0n));
const SessionIdSchema = z.string().regex(UUID_RE);
const PciAddressSchema = z.string().regex(PCI_ADDRESS_RE);
const GpuUuidSchema = z.string().regex(GPU_UUID_RE);
export const SourceSchema = z.enum(["daemon", "mcp-server", "stitch-lab"]);
export const ProvenanceSchema = z.enum(["recorded", "synthesized"]);
export const ModeSchema = z.enum(["live", "replay"]);
export const ErrorKindSchema = z.enum([
    "not_found",
    "permission_denied",
    "os_error",
    "decode_error",
    "empty",
    "malformed",
    "out_of_range",
    "not_supported",
    "source_unavailable",
    "timeout",
    "overrun",
    "backpressure",
    "unsupported_version",
    "trace_limit",
]);
export const WarningSourceSchema = z.enum([
    "loadavg",
    "meminfo",
    "drm",
    "nvml",
    "psutil",
    "journal",
    "collector",
    "sse",
    "trace_writer",
    "config",
    "trace_reader",
    "sse_client",
    "event_pipeline",
]);
export const ProcessStateSchema = z.enum([
    "running",
    "sleeping",
    "disk_sleep",
    "stopped",
    "tracing_stop",
    "zombie",
    "dead",
    "wake_kill",
    "waking",
    "idle",
    "locked",
    "waiting",
    "suspended",
    "parked",
    "absent",
    "unknown",
]);
export const ThrottleNameSchema = z.enum([
    "GPU_IDLE",
    "APPLICATIONS_CLOCKS_SETTING",
    "SW_POWER_CAP",
    "HW_SLOWDOWN",
    "SYNC_BOOST",
    "SW_THERMAL_SLOWDOWN",
    "HW_THERMAL_SLOWDOWN",
    "HW_POWER_BRAKE_SLOWDOWN",
    "DISPLAY_CLOCK_SETTING",
    "UNKNOWN_BIT",
]);
export const KNOWN_THROTTLE_BITS = new Map([
    [0x1n, "GPU_IDLE"],
    [0x2n, "APPLICATIONS_CLOCKS_SETTING"],
    [0x4n, "SW_POWER_CAP"],
    [0x8n, "HW_SLOWDOWN"],
    [0x10n, "SYNC_BOOST"],
    [0x20n, "SW_THERMAL_SLOWDOWN"],
    [0x40n, "HW_THERMAL_SLOWDOWN"],
    [0x80n, "HW_POWER_BRAKE_SLOWDOWN"],
    [0x100n, "DISPLAY_CLOCK_SETTING"],
]);
const KNOWN_THROTTLE_NAMES = new Map([...KNOWN_THROTTLE_BITS].map(([bit, name]) => [name, bit]));
/** Returns one flag per set bit in ascending bit order. Pure; never throws. */
export function decodeThrottleMask(mask) {
    const flags = [];
    for (let i = 0n; i < 64n; i += 1n) {
        const bit = 1n << i;
        if ((mask & bit) !== 0n) {
            flags.push({ name: KNOWN_THROTTLE_BITS.get(bit) ?? "UNKNOWN_BIT", bit });
        }
    }
    return flags;
}
export const ToolErrorCodeSchema = z.enum([
    "validation_error",
    "telemetry_unavailable",
    "process_not_found",
    "critical_process",
    "priority_raise_not_allowed",
    "current_nice_unknown",
    "permission_denied",
    "readback_mismatch",
    "unknown_tool",
    "internal_error",
]);
export const CriticalRuleSchema = z.enum([
    "reserved_pid",
    "kernel_thread",
    "kernel_thread_unknown",
    "mcp_server_self",
    "mcp_server_parent",
    "daemon",
    "identity_unknown",
    "denylist_name",
    "denylist_prefix",
    "denylist_exe",
]);
export const ReasoningStatusSchema = z.enum([
    "ok",
    "unavailable",
    "dry_run",
    "approved",
    "applied",
    "simulated_approved",
    "error",
]);
// ---------------------------------------------------------------------------
// Hardware payloads
// ---------------------------------------------------------------------------
export const SessionStartPayloadSchema = z
    .object({
    daemon_version: z.string().regex(/^[0-9A-Za-z.+_-]{1,64}$/),
    sampling_interval_ms: intRange(100, 60_000),
    daemon_pid: PositivePidSchema,
    cpu_count: CpuCountSchema,
    provenance: ProvenanceSchema,
})
    .strict();
export const SystemLoadPayloadSchema = z
    .object({
    load1: NonNegFloatSchema,
    load5: NonNegFloatSchema,
    load15: NonNegFloatSchema,
    running: SafeUIntSchema,
    total: SafeUIntSchema,
    last_pid: PidSchema,
    cpu_count: CpuCountSchema,
})
    .strict()
    .refine((p) => p.running <= p.total, { message: "running task count exceeds total task count" });
export const MemoryPayloadSchema = z
    .object({
    mem_total_bytes: SafeUIntSchema,
    mem_available_bytes: SafeUIntSchema,
    mem_free_bytes: SafeUIntSchema,
    swap_total_bytes: SafeUIntSchema,
    swap_free_bytes: SafeUIntSchema,
})
    .strict()
    .refine((p) => p.mem_available_bytes <= p.mem_total_bytes, { message: "MemAvailable exceeds MemTotal" })
    .refine((p) => p.mem_free_bytes <= p.mem_total_bytes, { message: "MemFree exceeds MemTotal" })
    .refine((p) => p.swap_free_bytes <= p.swap_total_bytes, { message: "SwapFree exceeds SwapTotal" });
const PcieWidthSchema = z
    .number()
    .int()
    .refine((w) => PCIE_WIDTHS.has(w), { message: "PCIe link width must be one of 1, 2, 4, 8, 12, 16, 32" });
const LinkSpeedSchema = z.number().gt(0).max(256);
export const PcieLinkPayloadSchema = z
    .object({
    card: z.string().regex(CARD_RE),
    pci_address: PciAddressSchema.nullable(),
    current_speed_gts: LinkSpeedSchema.nullable(),
    current_width: PcieWidthSchema.nullable(),
    max_speed_gts: LinkSpeedSchema.nullable(),
    max_width: PcieWidthSchema.nullable(),
})
    .strict();
export const ThrottleFlagSchema = z
    .object({ name: ThrottleNameSchema, bit: U64Schema })
    .strict()
    .refine((f) => typeof f.bit === "bigint" && f.bit !== 0n && (f.bit & (f.bit - 1n)) === 0n, { message: "bit must be a single power of two" })
    .refine((f) => (f.name === "UNKNOWN_BIT" ? !KNOWN_THROTTLE_BITS.has(f.bit) : KNOWN_THROTTLE_NAMES.get(f.name) === f.bit), {
    message: "bit does not match flag name",
});
export const GpuMetricsPayloadSchema = z
    .object({
    gpu_index: GpuIndexSchema,
    uuid: GpuUuidSchema,
    name: cpString(1, 96),
    pci_bus_id: PciAddressSchema.nullable(),
    vram_used_bytes: SafeUIntSchema.nullable(),
    vram_total_bytes: SafeUIntSchema.nullable(),
    utilization_percent: intRange(0, 100).nullable(),
    temperature_c: intRange(-50, 150).nullable(),
    power_draw_mw: SafeUIntSchema.nullable(),
    throttle_reasons_mask: U64Schema.nullable(),
    throttle_flags: z.array(ThrottleFlagSchema),
})
    .strict()
    .refine((p) => p.vram_used_bytes === null || p.vram_total_bytes === null || p.vram_used_bytes <= p.vram_total_bytes, { message: "VRAM used exceeds VRAM total" })
    .refine((p) => flagsMatchMask(p.throttle_reasons_mask, p.throttle_flags), {
    message: "throttle_flags must equal the decoded throttle_reasons_mask",
});
/** True when the flags list equals the flags decoded from the mask (name and bit). */
function flagsMatchMask(mask, flags) {
    const expected = mask === null ? [] : decodeThrottleMask(mask);
    const actual = flags ?? [];
    if (expected.length !== actual.length)
        return false;
    return expected.every((e, i) => {
        const a = actual[i];
        return a !== undefined && a.name === e.name && a.bit === e.bit;
    });
}
export const GpuProcessEntrySchema = z
    .object({
    pid: PositivePidSchema,
    process_type: z.enum(["compute", "graphics"]),
    vram_used_bytes: SafeUIntSchema.nullable(),
    name: cpString(0, 256).nullable(),
    create_time: NonNegFloatSchema.nullable(),
    state: ProcessStateSchema,
})
    .strict();
/** Order: known VRAM descending, unknown last, then pid, then process type. */
export function compareGpuProcess(a, b) {
    const aNull = a.vram_used_bytes === null;
    const bNull = b.vram_used_bytes === null;
    if (aNull !== bNull)
        return aNull ? 1 : -1;
    if (a.vram_used_bytes !== null && b.vram_used_bytes !== null && a.vram_used_bytes !== b.vram_used_bytes) {
        return b.vram_used_bytes - a.vram_used_bytes;
    }
    if (a.pid !== b.pid)
        return a.pid - b.pid;
    if (a.process_type === b.process_type)
        return 0;
    return a.process_type < b.process_type ? -1 : 1;
}
export const GpuProcessesPayloadSchema = z
    .object({
    gpu_index: GpuIndexSchema,
    gpu_uuid: GpuUuidSchema,
    processes: z.array(GpuProcessEntrySchema).max(256),
    truncated: z.boolean(),
})
    .strict()
    .refine((p) => {
    const keys = new Set(p.processes.map((e) => `${e.pid}:${e.process_type}`));
    return keys.size === p.processes.length;
}, { message: "duplicate (pid, process_type) entry" })
    .refine((p) => p.processes.every((e, i) => i === 0 || compareGpuProcess(p.processes[i - 1] ?? e, e) <= 0), { message: "processes must be ordered by descending VRAM, nulls last, then pid, then type" });
export const ProcessEntrySchema = z
    .object({
    pid: PidSchema,
    ppid: PidSchema.nullable(),
    name: cpString(0, 256).nullable(),
    exe: cpString(0, 4096).nullable(),
    state: ProcessStateSchema,
    nice: NiceSchema.nullable(),
    cpu_percent: NonNegFloatSchema.nullable(),
    create_time: NonNegFloatSchema.nullable(),
    is_kernel_thread: z.boolean().nullable(),
})
    .strict();
export const ProcessesPayloadSchema = z
    .object({
    processes: z.array(ProcessEntrySchema).max(64 + 16 * 256),
})
    .strict()
    .refine((p) => p.processes.every((e, i) => i === 0 || (p.processes[i - 1]?.pid ?? -1) < e.pid), { message: "processes must be unique and sorted by pid" });
export const KernelLogEntrySchema = z
    .object({
    timestamp: TimestampSchema,
    priority: intRange(0, 4),
    message: cpString(0, 1024),
})
    .strict();
export const KernelLogPayloadSchema = z
    .object({ entries: z.array(KernelLogEntrySchema).max(20) })
    .strict();
export const WarningPayloadSchema = z
    .object({
    source: WarningSourceSchema,
    source_path: cpString(1, 4096),
    error_kind: ErrorKindSchema,
    message: cpString(1, 512),
    line_no: intRange(1, MAX_SAFE).nullable().default(null),
    sse_id: cpString(0, 256).nullable().default(null),
    scope: z.enum(["session", "client", "local"]).default("session"),
})
    .strict();
// ---------------------------------------------------------------------------
// Tool inputs (validated at the MCP and invocation boundary)
// ---------------------------------------------------------------------------
const AtSequenceSchema = SafeUIntSchema;
export const InspectPcieBusInputSchema = z
    .object({ at_sequence: AtSequenceSchema.optional() })
    .strict();
export const TraceVramHogsInputSchema = z
    .object({
    at_sequence: AtSequenceSchema.optional(),
    limit: intRange(1, 256).optional(),
    window_samples: intRange(2, 120).optional(),
    growth_threshold_mib: intRange(1, 1_048_576).optional(),
})
    .strict();
export const AuditKernelThrottlingInputSchema = z
    .object({ at_sequence: AtSequenceSchema.optional() })
    .strict();
const SECTION_NAMES = ["Service", "Socket", "Mount", "Slice", "Scope"];
/** Unit types that accept at least one directive. */
const DIRECTIVE_UNIT_TYPES = new Set(["service", "socket", "mount", "slice", "scope"]);
/** Unit types that accept Nice. */
const NICE_UNIT_TYPES = new Set(["service", "socket", "mount"]);
export function unitTypeOf(unit) {
    return unit.slice(unit.lastIndexOf(".") + 1);
}
const MEM_BYTES_RE = /^([1-9][0-9]{0,19})([KMGT]?)$/;
const PERCENT_RE = /^([1-9][0-9]{0,4})%$/;
const SUFFIX_BYTES = {
    "": 1n,
    K: 1024n,
    M: 1024n ** 2n,
    G: 1024n ** 3n,
    T: 1024n ** 4n,
};
const MEMORY_MAX_MIN = 16n * 1024n ** 2n;
const MEMORY_MAX_MAX = 16n * 1024n ** 4n;
/** MemoryMax: 16 MiB..16 TiB with optional K/M/G/T suffix, 1%..100%, or infinity. */
export function isValidMemoryMax(v) {
    if (v === "infinity")
        return true;
    const pct = PERCENT_RE.exec(v);
    if (pct !== null) {
        const n = Number(pct[1]);
        return n >= 1 && n <= 100;
    }
    const size = MEM_BYTES_RE.exec(v);
    if (size !== null) {
        const bytes = BigInt(size[1] ?? "0") * (SUFFIX_BYTES[size[2] ?? ""] ?? 0n);
        return bytes >= MEMORY_MAX_MIN && bytes <= MEMORY_MAX_MAX;
    }
    return false;
}
/** CPUQuota: integer percentage from 1% to 25600%. */
export function isValidCpuQuota(v) {
    const pct = PERCENT_RE.exec(v);
    if (pct === null)
        return false;
    const n = Number(pct[1]);
    return n >= 1 && n <= 25_600;
}
export const UnitNameSchema = z
    .string()
    .max(256)
    .regex(UNIT_NAME_PATTERN, { message: "unit name contains characters outside the allowlist" })
    .refine((u) => !u.includes(".."), { message: "unit name must not contain '..'" })
    .refine((u) => !u.startsWith("-"), { message: "unit name must not start with '-'" });
export const MemoryMaxDirectiveSchema = z
    .object({
    name: z.literal("MemoryMax"),
    value: z
        .string()
        .max(24)
        .refine(isValidMemoryMax, { message: "invalid MemoryMax value" }),
})
    .strict();
export const CpuQuotaDirectiveSchema = z
    .object({
    name: z.literal("CPUQuota"),
    value: z
        .string()
        .max(8)
        .refine(isValidCpuQuota, { message: "invalid CPUQuota value" }),
})
    .strict();
export const NiceDirectiveSchema = z
    .object({ name: z.literal("Nice"), value: intRange(0, 19) })
    .strict();
export const DirectiveSchema = z.discriminatedUnion("name", [
    MemoryMaxDirectiveSchema,
    CpuQuotaDirectiveSchema,
    NiceDirectiveSchema,
]);
/** Returns the reason a unit and its directive names cannot be combined, or null when they can. */
function overrideRuleError(unit, names) {
    if (new Set(names).size !== names.length)
        return "each directive may appear at most once";
    if (typeof unit !== "string" || !UNIT_NAME_PATTERN.test(unit))
        return null;
    const unitType = unitTypeOf(unit);
    if (!DIRECTIVE_UNIT_TYPES.has(unitType))
        return `no directive applies to .${unitType} units`;
    if (names.includes("Nice") && !NICE_UNIT_TYPES.has(unitType)) {
        return `Nice does not apply to .${unitType} units`;
    }
    return null;
}
const OverrideFields = {
    unit: UnitNameSchema,
    directives: z.array(DirectiveSchema).min(1).max(3),
};
export const GenerateSystemdOverrideInputSchema = z
    .object({ ...OverrideFields, confirm: z.boolean().optional() })
    .strict()
    .superRefine((v, ctx) => {
    const message = overrideRuleError(v.unit, (v.directives ?? []).map((d) => d.name));
    if (message !== null)
        ctx.addIssue({ code: "custom", message });
});
export const GenerateSystemdOverrideApplySchema = z
    .object({ ...OverrideFields, confirm: z.literal(true) })
    .strict();
export const ReniceRogueProcessInputSchema = z
    .object({
    pid: intRange(2, MAX_PID),
    nice: intRange(0, 19),
    confirm: z.boolean().optional(),
})
    .strict();
export const ReniceRogueProcessApplySchema = z
    .object({
    pid: intRange(2, MAX_PID),
    nice: intRange(0, 19),
    confirm: z.literal(true),
})
    .strict();
// ---------------------------------------------------------------------------
// Tool outputs
// ---------------------------------------------------------------------------
export const AnchorSchema = z
    .object({
    sequence: SafeUIntSchema,
    timestamp: TimestampSchema,
    session_id: SessionIdSchema,
})
    .strict();
export const LinkFieldSchema = z.enum(["current_speed_gts", "max_speed_gts", "current_width", "max_width"]);
export const InspectPcieBusOutputSchema = z
    .object({
    tool: z.literal("inspect_pcie_bus"),
    status: z.enum(["ok", "unavailable"]),
    anchor: AnchorSchema,
    cards: z.array(z
        .object({
        card: z.string(),
        pci_address: z.string().nullable(),
        current_speed_gts: z.number().nullable(),
        max_speed_gts: z.number().nullable(),
        current_width: z.number().int().nullable(),
        max_width: z.number().int().nullable(),
        current_generation: intRange(1, 6).nullable(),
        max_generation: intRange(1, 6).nullable(),
        bandwidth_ratio: z.number().min(0).nullable(),
        gpu_utilization_percent: intRange(0, 100).nullable(),
        classification: z.enum(["nominal", "degraded", "power_saving_downshift", "unknown"]),
        unknown_fields: z.array(LinkFieldSchema),
        notes: z.array(z.string()),
    })
        .strict()),
    warning: z
        .object({ error_kind: ErrorKindSchema, message: z.string() })
        .strict()
        .nullable(),
})
    .strict();
export const TraceVramHogsOutputSchema = z
    .object({
    tool: z.literal("trace_vram_hogs"),
    status: z.literal("ok"),
    anchor: AnchorSchema,
    parameters: z
        .object({
        limit: intRange(1, 256),
        window_samples: intRange(2, 120),
        growth_threshold_mib: intRange(1, 1_048_576),
    })
        .strict(),
    processes: z
        .array(z
        .object({
        rank: intRange(1, 256),
        gpu_index: GpuIndexSchema,
        pid: PositivePidSchema,
        process_name: z.string().nullable(),
        process_types: z.array(z.enum(["compute", "graphics"])).min(1).max(2),
        vram_used_bytes: SafeUIntSchema.nullable(),
        vram_share_percent: z.number().min(0).max(100).nullable(),
        state: ProcessStateSchema,
        flags: z.array(z.enum(["zombie", "runaway"])),
        growth_bytes: SafeUIntSchema.nullable(),
    })
        .strict())
        .max(256),
    total_candidates: SafeUIntSchema,
})
    .strict();
export const KernelLogCategorySchema = z.enum([
    "nvrm",
    "xid",
    "thermal",
    "throttle",
    "aer",
    "pcie_bus_error",
    "oom",
]);
export const AuditKernelThrottlingOutputSchema = z
    .object({
    tool: z.literal("audit_kernel_throttling"),
    status: z.literal("ok"),
    anchor: AnchorSchema,
    gpus: z.array(z
        .object({
        gpu_index: GpuIndexSchema,
        uuid: z.string(),
        name: z.string(),
        throttle_reasons_mask: z.string().nullable(),
        throttle_flags: z.array(ThrottleNameSchema),
        temperature_c: z.number().int().nullable(),
        power_draw_mw: SafeUIntSchema.nullable(),
    })
        .strict()),
    system: z
        .object({
        status: z.enum(["ok", "unavailable"]),
        load1: z.number().nullable(),
        cpu_count: z.number().int().nullable(),
        mem_available_bytes: SafeUIntSchema.nullable(),
        mem_total_bytes: SafeUIntSchema.nullable(),
    })
        .strict(),
    findings: z.array(z
        .object({
        kind: z.enum(["thermal_throttle", "power_throttle", "cpu_load_pressure", "memory_pressure"]),
        gpu_index: GpuIndexSchema.nullable(),
        evidence: z.string(),
    })
        .strict()),
    kernel_log: z
        .object({
        status: z.enum(["ok", "unavailable"]),
        entries: z.array(z
            .object({
            timestamp: TimestampSchema,
            priority: intRange(0, 4),
            message: z.string(),
            categories: z.array(KernelLogCategorySchema),
        })
            .strict()).max(20),
        warning_message: z.string().nullable(),
    })
        .strict(),
})
    .strict();
const OverrideArtifactSchema = z
    .object({
    unit: z.string(),
    unit_type: z.enum(["service", "socket", "mount", "slice", "scope"]),
    section: z.enum(SECTION_NAMES),
    drop_in_path: z.string(),
    content: z.string(),
    diff: z.string(),
    instructions: z.array(z.string()).min(1),
})
    .strict();
export const GenerateSystemdOverrideOutputSchema = z.discriminatedUnion("status", [
    z
        .object({
        tool: z.literal("generate_systemd_override"),
        mode: ModeSchema,
        status: z.literal("dry_run"),
        applied: z.literal(false),
        artifact: OverrideArtifactSchema,
        confirm_request: z
            .object({
            unit: z.string(),
            directives: z.array(DirectiveSchema),
            confirm: z.literal(true),
        })
            .strict(),
    })
        .strict(),
    z
        .object({
        tool: z.literal("generate_systemd_override"),
        mode: z.literal("live"),
        status: z.literal("approved"),
        applied: z.literal(false),
        artifact: OverrideArtifactSchema,
    })
        .strict(),
    z
        .object({
        tool: z.literal("generate_systemd_override"),
        mode: z.literal("replay"),
        status: z.literal("simulated_approved"),
        applied: z.literal(false),
        artifact: OverrideArtifactSchema,
    })
        .strict(),
]);
export const ReniceRogueProcessOutputSchema = z.discriminatedUnion("status", [
    z
        .object({
        tool: z.literal("renice_rogue_process"),
        mode: ModeSchema,
        status: z.literal("dry_run"),
        applied: z.literal(false),
        pid: intRange(2, MAX_PID),
        process_name: z.string().nullable(),
        current_nice: NiceSchema,
        requested_nice: intRange(0, 19),
        confirm_request: z
            .object({
            pid: intRange(2, MAX_PID),
            nice: intRange(0, 19),
            confirm: z.literal(true),
        })
            .strict(),
    })
        .strict(),
    z
        .object({
        tool: z.literal("renice_rogue_process"),
        mode: z.literal("live"),
        status: z.literal("applied"),
        applied: z.literal(true),
        pid: intRange(2, MAX_PID),
        process_name: z.string().nullable(),
        previous_nice: NiceSchema,
        new_nice: intRange(0, 19),
    })
        .strict(),
    z
        .object({
        tool: z.literal("renice_rogue_process"),
        mode: ModeSchema,
        status: z.literal("simulated_approved"),
        applied: z.literal(false),
        pid: intRange(2, MAX_PID),
        process_name: z.string().nullable(),
        current_nice: NiceSchema,
        requested_nice: intRange(0, 19),
    })
        .strict(),
]);
// ---------------------------------------------------------------------------
// agent_reasoning payloads (mirror of models.py reasoning section)
// ---------------------------------------------------------------------------
const ReasoningCommonShape = {
    status: ReasoningStatusSchema,
    summary: cpString(1, 2048),
    error_code: ToolErrorCodeSchema.nullable(),
    anchor_sequence: SafeUIntSchema.nullable(),
    mode: ModeSchema,
};
/** Status must be "error" exactly when error_code is set. */
const errorCodeMatchesStatus = (p) => (p.status === "error") === (p.error_code !== null);
export const InspectPcieBusArgsSchema = z.object({ at_sequence: SafeUIntSchema.nullable() }).strict();
export const TraceVramHogsArgsSchema = z
    .object({
    at_sequence: SafeUIntSchema.nullable(),
    limit: intRange(1, 256),
    window_samples: intRange(2, 120),
    growth_threshold_mib: intRange(1, 1_048_576),
})
    .strict();
export const AuditKernelThrottlingArgsSchema = z.object({ at_sequence: SafeUIntSchema.nullable() }).strict();
export const GenerateSystemdOverrideArgsSchema = z
    .object({
    unit: UnitNameSchema,
    directives: z.array(DirectiveSchema).min(1).max(3),
    confirm: z.boolean(),
})
    .strict()
    .superRefine((v, ctx) => {
    const message = overrideRuleError(v.unit, (v.directives ?? []).map((d) => d.name));
    if (message !== null)
        ctx.addIssue({ code: "custom", message });
});
export const ReniceRogueProcessArgsSchema = z
    .object({
    pid: intRange(2, MAX_PID),
    nice: intRange(0, 19),
    confirm: z.boolean(),
})
    .strict();
export const AgentReasoningPayloadSchema = z.discriminatedUnion("tool", [
    z
        .object({ ...ReasoningCommonShape, tool: z.literal("inspect_pcie_bus"), input: InspectPcieBusArgsSchema.nullable() })
        .strict()
        .refine(errorCodeMatchesStatus, { message: "error_code must be set exactly when status is 'error'" }),
    z
        .object({ ...ReasoningCommonShape, tool: z.literal("trace_vram_hogs"), input: TraceVramHogsArgsSchema.nullable() })
        .strict()
        .refine(errorCodeMatchesStatus, { message: "error_code must be set exactly when status is 'error'" }),
    z
        .object({
        ...ReasoningCommonShape,
        tool: z.literal("audit_kernel_throttling"),
        input: AuditKernelThrottlingArgsSchema.nullable(),
    })
        .strict()
        .refine(errorCodeMatchesStatus, { message: "error_code must be set exactly when status is 'error'" }),
    z
        .object({
        ...ReasoningCommonShape,
        tool: z.literal("generate_systemd_override"),
        input: GenerateSystemdOverrideArgsSchema.nullable(),
    })
        .strict()
        .refine(errorCodeMatchesStatus, { message: "error_code must be set exactly when status is 'error'" }),
    z
        .object({
        ...ReasoningCommonShape,
        tool: z.literal("renice_rogue_process"),
        input: ReniceRogueProcessArgsSchema.nullable(),
    })
        .strict()
        .refine(errorCodeMatchesStatus, { message: "error_code must be set exactly when status is 'error'" }),
]);
// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------
const envelopeBase = {
    schema_version: z.string().regex(SCHEMA_VERSION_RE),
    session_id: SessionIdSchema,
    sequence: SafeUIntSchema,
    timestamp: TimestampSchema,
};
export const SessionStartEnvelopeSchema = z
    .object({
    ...envelopeBase,
    sequence: z.literal(0),
    source: z.literal("daemon"),
    kind: z.literal("session_start"),
    payload: SessionStartPayloadSchema,
})
    .strict();
export const SystemLoadEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("system_load"),
    payload: SystemLoadPayloadSchema,
})
    .strict();
export const MemoryEnvelopeSchema = z
    .object({ ...envelopeBase, source: z.literal("daemon"), kind: z.literal("memory"), payload: MemoryPayloadSchema })
    .strict();
export const PcieLinkEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("pcie_link"),
    payload: PcieLinkPayloadSchema,
})
    .strict();
export const GpuMetricsEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("gpu_metrics"),
    payload: GpuMetricsPayloadSchema,
})
    .strict();
export const GpuProcessesEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("gpu_processes"),
    payload: GpuProcessesPayloadSchema,
})
    .strict();
export const ProcessesEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("processes"),
    payload: ProcessesPayloadSchema,
})
    .strict();
export const KernelLogEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.literal("daemon"),
    kind: z.literal("kernel_log"),
    payload: KernelLogPayloadSchema,
})
    .strict();
export const WarningEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.enum(["daemon", "mcp-server", "stitch-lab"]),
    kind: z.literal("warning"),
    payload: WarningPayloadSchema,
})
    .strict();
export const AgentReasoningEnvelopeSchema = z
    .object({
    ...envelopeBase,
    source: z.enum(["mcp-server", "stitch-lab"]),
    kind: z.literal("agent_reasoning"),
    payload: AgentReasoningPayloadSchema,
})
    .strict();
export const EventEnvelopeSchema = z.discriminatedUnion("kind", [
    SessionStartEnvelopeSchema,
    SystemLoadEnvelopeSchema,
    MemoryEnvelopeSchema,
    PcieLinkEnvelopeSchema,
    GpuMetricsEnvelopeSchema,
    GpuProcessesEnvelopeSchema,
    ProcessesEnvelopeSchema,
    KernelLogEnvelopeSchema,
    WarningEnvelopeSchema,
    AgentReasoningEnvelopeSchema,
]);
