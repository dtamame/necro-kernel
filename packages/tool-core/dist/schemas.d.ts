import { z } from "zod";
export declare const SCHEMA_VERSION = "1.0";
export declare const MAX_SAFE: number;
export declare const U64_MAX: bigint;
export declare const MAX_PID = 4194304;
export declare const NIL_UUID = "00000000-0000-0000-0000-000000000000";
export declare const EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";
export declare const UNIT_NAME_PATTERN: RegExp;
export declare const TimestampSchema: z.ZodString;
/** Decimal string of an unsigned 64-bit value, parsed to bigint. */
export declare const U64Schema: z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>;
export declare const SourceSchema: z.ZodEnum<{
    daemon: "daemon";
    "mcp-server": "mcp-server";
    "stitch-lab": "stitch-lab";
}>;
export declare const ProvenanceSchema: z.ZodEnum<{
    recorded: "recorded";
    synthesized: "synthesized";
}>;
export declare const ModeSchema: z.ZodEnum<{
    live: "live";
    replay: "replay";
}>;
export type Mode = z.infer<typeof ModeSchema>;
export declare const ErrorKindSchema: z.ZodEnum<{
    not_found: "not_found";
    permission_denied: "permission_denied";
    os_error: "os_error";
    decode_error: "decode_error";
    empty: "empty";
    malformed: "malformed";
    out_of_range: "out_of_range";
    not_supported: "not_supported";
    source_unavailable: "source_unavailable";
    timeout: "timeout";
    overrun: "overrun";
    backpressure: "backpressure";
    unsupported_version: "unsupported_version";
    trace_limit: "trace_limit";
}>;
export declare const WarningSourceSchema: z.ZodEnum<{
    loadavg: "loadavg";
    meminfo: "meminfo";
    drm: "drm";
    nvml: "nvml";
    psutil: "psutil";
    journal: "journal";
    collector: "collector";
    sse: "sse";
    trace_writer: "trace_writer";
    config: "config";
    trace_reader: "trace_reader";
    sse_client: "sse_client";
    event_pipeline: "event_pipeline";
}>;
export declare const ProcessStateSchema: z.ZodEnum<{
    running: "running";
    sleeping: "sleeping";
    disk_sleep: "disk_sleep";
    stopped: "stopped";
    tracing_stop: "tracing_stop";
    zombie: "zombie";
    dead: "dead";
    wake_kill: "wake_kill";
    waking: "waking";
    idle: "idle";
    locked: "locked";
    waiting: "waiting";
    suspended: "suspended";
    parked: "parked";
    absent: "absent";
    unknown: "unknown";
}>;
export type ProcessState = z.infer<typeof ProcessStateSchema>;
export declare const ThrottleNameSchema: z.ZodEnum<{
    GPU_IDLE: "GPU_IDLE";
    APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
    SW_POWER_CAP: "SW_POWER_CAP";
    HW_SLOWDOWN: "HW_SLOWDOWN";
    SYNC_BOOST: "SYNC_BOOST";
    SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
    HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
    HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
    DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
    UNKNOWN_BIT: "UNKNOWN_BIT";
}>;
export type ThrottleName = z.infer<typeof ThrottleNameSchema>;
export type KnownThrottleName = Exclude<ThrottleName, "UNKNOWN_BIT">;
export declare const KNOWN_THROTTLE_BITS: ReadonlyMap<bigint, KnownThrottleName>;
export interface ThrottleFlagValue {
    readonly name: ThrottleName;
    readonly bit: bigint;
}
/** Returns one flag per set bit in ascending bit order. Pure; never throws. */
export declare function decodeThrottleMask(mask: bigint): ThrottleFlagValue[];
export declare const ToolErrorCodeSchema: z.ZodEnum<{
    permission_denied: "permission_denied";
    validation_error: "validation_error";
    telemetry_unavailable: "telemetry_unavailable";
    process_not_found: "process_not_found";
    critical_process: "critical_process";
    priority_raise_not_allowed: "priority_raise_not_allowed";
    current_nice_unknown: "current_nice_unknown";
    readback_mismatch: "readback_mismatch";
    unknown_tool: "unknown_tool";
    internal_error: "internal_error";
}>;
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;
export declare const CriticalRuleSchema: z.ZodEnum<{
    daemon: "daemon";
    reserved_pid: "reserved_pid";
    kernel_thread: "kernel_thread";
    kernel_thread_unknown: "kernel_thread_unknown";
    mcp_server_self: "mcp_server_self";
    mcp_server_parent: "mcp_server_parent";
    identity_unknown: "identity_unknown";
    denylist_name: "denylist_name";
    denylist_prefix: "denylist_prefix";
    denylist_exe: "denylist_exe";
}>;
export type CriticalRule = z.infer<typeof CriticalRuleSchema>;
export declare const ReasoningStatusSchema: z.ZodEnum<{
    error: "error";
    ok: "ok";
    unavailable: "unavailable";
    dry_run: "dry_run";
    approved: "approved";
    applied: "applied";
    simulated_approved: "simulated_approved";
}>;
export type ReasoningStatus = z.infer<typeof ReasoningStatusSchema>;
export declare const SessionStartPayloadSchema: z.ZodObject<{
    daemon_version: z.ZodString;
    sampling_interval_ms: z.ZodNumber;
    daemon_pid: z.ZodNumber;
    cpu_count: z.ZodNumber;
    provenance: z.ZodEnum<{
        recorded: "recorded";
        synthesized: "synthesized";
    }>;
}, z.core.$strict>;
export type SessionStartPayload = z.output<typeof SessionStartPayloadSchema>;
export declare const SystemLoadPayloadSchema: z.ZodObject<{
    load1: z.ZodNumber;
    load5: z.ZodNumber;
    load15: z.ZodNumber;
    running: z.ZodNumber;
    total: z.ZodNumber;
    last_pid: z.ZodNumber;
    cpu_count: z.ZodNumber;
}, z.core.$strict>;
export type SystemLoadPayload = z.output<typeof SystemLoadPayloadSchema>;
export declare const MemoryPayloadSchema: z.ZodObject<{
    mem_total_bytes: z.ZodNumber;
    mem_available_bytes: z.ZodNumber;
    mem_free_bytes: z.ZodNumber;
    swap_total_bytes: z.ZodNumber;
    swap_free_bytes: z.ZodNumber;
}, z.core.$strict>;
export type MemoryPayload = z.output<typeof MemoryPayloadSchema>;
export declare const PcieLinkPayloadSchema: z.ZodObject<{
    card: z.ZodString;
    pci_address: z.ZodNullable<z.ZodString>;
    current_speed_gts: z.ZodNullable<z.ZodNumber>;
    current_width: z.ZodNullable<z.ZodNumber>;
    max_speed_gts: z.ZodNullable<z.ZodNumber>;
    max_width: z.ZodNullable<z.ZodNumber>;
}, z.core.$strict>;
export type PcieLinkPayload = z.output<typeof PcieLinkPayloadSchema>;
export declare const ThrottleFlagSchema: z.ZodObject<{
    name: z.ZodEnum<{
        GPU_IDLE: "GPU_IDLE";
        APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
        SW_POWER_CAP: "SW_POWER_CAP";
        HW_SLOWDOWN: "HW_SLOWDOWN";
        SYNC_BOOST: "SYNC_BOOST";
        SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
        HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
        HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
        DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
        UNKNOWN_BIT: "UNKNOWN_BIT";
    }>;
    bit: z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>;
}, z.core.$strict>;
export type ThrottleFlag = z.output<typeof ThrottleFlagSchema>;
export declare const GpuMetricsPayloadSchema: z.ZodObject<{
    gpu_index: z.ZodNumber;
    uuid: z.ZodString;
    name: z.ZodString;
    pci_bus_id: z.ZodNullable<z.ZodString>;
    vram_used_bytes: z.ZodNullable<z.ZodNumber>;
    vram_total_bytes: z.ZodNullable<z.ZodNumber>;
    utilization_percent: z.ZodNullable<z.ZodNumber>;
    temperature_c: z.ZodNullable<z.ZodNumber>;
    power_draw_mw: z.ZodNullable<z.ZodNumber>;
    throttle_reasons_mask: z.ZodNullable<z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>>;
    throttle_flags: z.ZodArray<z.ZodObject<{
        name: z.ZodEnum<{
            GPU_IDLE: "GPU_IDLE";
            APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
            SW_POWER_CAP: "SW_POWER_CAP";
            HW_SLOWDOWN: "HW_SLOWDOWN";
            SYNC_BOOST: "SYNC_BOOST";
            SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
            HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
            HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
            DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
            UNKNOWN_BIT: "UNKNOWN_BIT";
        }>;
        bit: z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type GpuMetricsPayload = z.output<typeof GpuMetricsPayloadSchema>;
export declare const GpuProcessEntrySchema: z.ZodObject<{
    pid: z.ZodNumber;
    process_type: z.ZodEnum<{
        compute: "compute";
        graphics: "graphics";
    }>;
    vram_used_bytes: z.ZodNullable<z.ZodNumber>;
    name: z.ZodNullable<z.ZodString>;
    create_time: z.ZodNullable<z.ZodNumber>;
    state: z.ZodEnum<{
        running: "running";
        sleeping: "sleeping";
        disk_sleep: "disk_sleep";
        stopped: "stopped";
        tracing_stop: "tracing_stop";
        zombie: "zombie";
        dead: "dead";
        wake_kill: "wake_kill";
        waking: "waking";
        idle: "idle";
        locked: "locked";
        waiting: "waiting";
        suspended: "suspended";
        parked: "parked";
        absent: "absent";
        unknown: "unknown";
    }>;
}, z.core.$strict>;
export type GpuProcessEntry = z.output<typeof GpuProcessEntrySchema>;
/** Order: known VRAM descending, unknown last, then pid, then process type. */
export declare function compareGpuProcess(a: GpuProcessEntry, b: GpuProcessEntry): number;
export declare const GpuProcessesPayloadSchema: z.ZodObject<{
    gpu_index: z.ZodNumber;
    gpu_uuid: z.ZodString;
    processes: z.ZodArray<z.ZodObject<{
        pid: z.ZodNumber;
        process_type: z.ZodEnum<{
            compute: "compute";
            graphics: "graphics";
        }>;
        vram_used_bytes: z.ZodNullable<z.ZodNumber>;
        name: z.ZodNullable<z.ZodString>;
        create_time: z.ZodNullable<z.ZodNumber>;
        state: z.ZodEnum<{
            running: "running";
            sleeping: "sleeping";
            disk_sleep: "disk_sleep";
            stopped: "stopped";
            tracing_stop: "tracing_stop";
            zombie: "zombie";
            dead: "dead";
            wake_kill: "wake_kill";
            waking: "waking";
            idle: "idle";
            locked: "locked";
            waiting: "waiting";
            suspended: "suspended";
            parked: "parked";
            absent: "absent";
            unknown: "unknown";
        }>;
    }, z.core.$strict>>;
    truncated: z.ZodBoolean;
}, z.core.$strict>;
export type GpuProcessesPayload = z.output<typeof GpuProcessesPayloadSchema>;
export declare const ProcessEntrySchema: z.ZodObject<{
    pid: z.ZodNumber;
    ppid: z.ZodNullable<z.ZodNumber>;
    name: z.ZodNullable<z.ZodString>;
    exe: z.ZodNullable<z.ZodString>;
    state: z.ZodEnum<{
        running: "running";
        sleeping: "sleeping";
        disk_sleep: "disk_sleep";
        stopped: "stopped";
        tracing_stop: "tracing_stop";
        zombie: "zombie";
        dead: "dead";
        wake_kill: "wake_kill";
        waking: "waking";
        idle: "idle";
        locked: "locked";
        waiting: "waiting";
        suspended: "suspended";
        parked: "parked";
        absent: "absent";
        unknown: "unknown";
    }>;
    nice: z.ZodNullable<z.ZodNumber>;
    cpu_percent: z.ZodNullable<z.ZodNumber>;
    create_time: z.ZodNullable<z.ZodNumber>;
    is_kernel_thread: z.ZodNullable<z.ZodBoolean>;
}, z.core.$strict>;
export type ProcessEntry = z.output<typeof ProcessEntrySchema>;
export declare const ProcessesPayloadSchema: z.ZodObject<{
    processes: z.ZodArray<z.ZodObject<{
        pid: z.ZodNumber;
        ppid: z.ZodNullable<z.ZodNumber>;
        name: z.ZodNullable<z.ZodString>;
        exe: z.ZodNullable<z.ZodString>;
        state: z.ZodEnum<{
            running: "running";
            sleeping: "sleeping";
            disk_sleep: "disk_sleep";
            stopped: "stopped";
            tracing_stop: "tracing_stop";
            zombie: "zombie";
            dead: "dead";
            wake_kill: "wake_kill";
            waking: "waking";
            idle: "idle";
            locked: "locked";
            waiting: "waiting";
            suspended: "suspended";
            parked: "parked";
            absent: "absent";
            unknown: "unknown";
        }>;
        nice: z.ZodNullable<z.ZodNumber>;
        cpu_percent: z.ZodNullable<z.ZodNumber>;
        create_time: z.ZodNullable<z.ZodNumber>;
        is_kernel_thread: z.ZodNullable<z.ZodBoolean>;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type ProcessesPayload = z.output<typeof ProcessesPayloadSchema>;
export declare const KernelLogEntrySchema: z.ZodObject<{
    timestamp: z.ZodString;
    priority: z.ZodNumber;
    message: z.ZodString;
}, z.core.$strict>;
export type KernelLogEntry = z.output<typeof KernelLogEntrySchema>;
export declare const KernelLogPayloadSchema: z.ZodObject<{
    entries: z.ZodArray<z.ZodObject<{
        timestamp: z.ZodString;
        priority: z.ZodNumber;
        message: z.ZodString;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type KernelLogPayload = z.output<typeof KernelLogPayloadSchema>;
export declare const WarningPayloadSchema: z.ZodObject<{
    source: z.ZodEnum<{
        loadavg: "loadavg";
        meminfo: "meminfo";
        drm: "drm";
        nvml: "nvml";
        psutil: "psutil";
        journal: "journal";
        collector: "collector";
        sse: "sse";
        trace_writer: "trace_writer";
        config: "config";
        trace_reader: "trace_reader";
        sse_client: "sse_client";
        event_pipeline: "event_pipeline";
    }>;
    source_path: z.ZodString;
    error_kind: z.ZodEnum<{
        not_found: "not_found";
        permission_denied: "permission_denied";
        os_error: "os_error";
        decode_error: "decode_error";
        empty: "empty";
        malformed: "malformed";
        out_of_range: "out_of_range";
        not_supported: "not_supported";
        source_unavailable: "source_unavailable";
        timeout: "timeout";
        overrun: "overrun";
        backpressure: "backpressure";
        unsupported_version: "unsupported_version";
        trace_limit: "trace_limit";
    }>;
    message: z.ZodString;
    line_no: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
    sse_id: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    scope: z.ZodDefault<z.ZodEnum<{
        session: "session";
        client: "client";
        local: "local";
    }>>;
}, z.core.$strict>;
export type WarningPayload = z.output<typeof WarningPayloadSchema>;
export declare const InspectPcieBusInputSchema: z.ZodObject<{
    at_sequence: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export type InspectPcieBusInput = z.output<typeof InspectPcieBusInputSchema>;
export declare const TraceVramHogsInputSchema: z.ZodObject<{
    at_sequence: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
    window_samples: z.ZodOptional<z.ZodNumber>;
    growth_threshold_mib: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export type TraceVramHogsInput = z.output<typeof TraceVramHogsInputSchema>;
export declare const AuditKernelThrottlingInputSchema: z.ZodObject<{
    at_sequence: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export type AuditKernelThrottlingInput = z.output<typeof AuditKernelThrottlingInputSchema>;
declare const SECTION_NAMES: readonly ["Service", "Socket", "Mount", "Slice", "Scope"];
export type SectionName = (typeof SECTION_NAMES)[number];
export declare function unitTypeOf(unit: string): string;
/** MemoryMax: 16 MiB..16 TiB with optional K/M/G/T suffix, 1%..100%, or infinity. */
export declare function isValidMemoryMax(v: string): boolean;
/** CPUQuota: integer percentage from 1% to 25600%. */
export declare function isValidCpuQuota(v: string): boolean;
export declare const UnitNameSchema: z.ZodString;
export declare const MemoryMaxDirectiveSchema: z.ZodObject<{
    name: z.ZodLiteral<"MemoryMax">;
    value: z.ZodString;
}, z.core.$strict>;
export declare const CpuQuotaDirectiveSchema: z.ZodObject<{
    name: z.ZodLiteral<"CPUQuota">;
    value: z.ZodString;
}, z.core.$strict>;
export declare const NiceDirectiveSchema: z.ZodObject<{
    name: z.ZodLiteral<"Nice">;
    value: z.ZodNumber;
}, z.core.$strict>;
export declare const DirectiveSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    name: z.ZodLiteral<"MemoryMax">;
    value: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"CPUQuota">;
    value: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"Nice">;
    value: z.ZodNumber;
}, z.core.$strict>], "name">;
export type Directive = z.output<typeof DirectiveSchema>;
export declare const GenerateSystemdOverrideInputSchema: z.ZodObject<{
    confirm: z.ZodOptional<z.ZodBoolean>;
    unit: z.ZodString;
    directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
        name: z.ZodLiteral<"MemoryMax">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"CPUQuota">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"Nice">;
        value: z.ZodNumber;
    }, z.core.$strict>], "name">>;
}, z.core.$strict>;
export type GenerateSystemdOverrideInput = z.output<typeof GenerateSystemdOverrideInputSchema>;
export declare const GenerateSystemdOverrideApplySchema: z.ZodObject<{
    confirm: z.ZodLiteral<true>;
    unit: z.ZodString;
    directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
        name: z.ZodLiteral<"MemoryMax">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"CPUQuota">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"Nice">;
        value: z.ZodNumber;
    }, z.core.$strict>], "name">>;
}, z.core.$strict>;
export declare const ReniceRogueProcessInputSchema: z.ZodObject<{
    pid: z.ZodNumber;
    nice: z.ZodNumber;
    confirm: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strict>;
export type ReniceRogueProcessInput = z.output<typeof ReniceRogueProcessInputSchema>;
export declare const ReniceRogueProcessApplySchema: z.ZodObject<{
    pid: z.ZodNumber;
    nice: z.ZodNumber;
    confirm: z.ZodLiteral<true>;
}, z.core.$strict>;
export declare const AnchorSchema: z.ZodObject<{
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
    session_id: z.ZodString;
}, z.core.$strict>;
export type Anchor = z.output<typeof AnchorSchema>;
export declare const LinkFieldSchema: z.ZodEnum<{
    current_speed_gts: "current_speed_gts";
    current_width: "current_width";
    max_speed_gts: "max_speed_gts";
    max_width: "max_width";
}>;
export type LinkField = z.output<typeof LinkFieldSchema>;
export declare const InspectPcieBusOutputSchema: z.ZodObject<{
    tool: z.ZodLiteral<"inspect_pcie_bus">;
    status: z.ZodEnum<{
        ok: "ok";
        unavailable: "unavailable";
    }>;
    anchor: z.ZodObject<{
        sequence: z.ZodNumber;
        timestamp: z.ZodString;
        session_id: z.ZodString;
    }, z.core.$strict>;
    cards: z.ZodArray<z.ZodObject<{
        card: z.ZodString;
        pci_address: z.ZodNullable<z.ZodString>;
        current_speed_gts: z.ZodNullable<z.ZodNumber>;
        max_speed_gts: z.ZodNullable<z.ZodNumber>;
        current_width: z.ZodNullable<z.ZodNumber>;
        max_width: z.ZodNullable<z.ZodNumber>;
        current_generation: z.ZodNullable<z.ZodNumber>;
        max_generation: z.ZodNullable<z.ZodNumber>;
        bandwidth_ratio: z.ZodNullable<z.ZodNumber>;
        gpu_utilization_percent: z.ZodNullable<z.ZodNumber>;
        classification: z.ZodEnum<{
            unknown: "unknown";
            nominal: "nominal";
            degraded: "degraded";
            power_saving_downshift: "power_saving_downshift";
        }>;
        unknown_fields: z.ZodArray<z.ZodEnum<{
            current_speed_gts: "current_speed_gts";
            current_width: "current_width";
            max_speed_gts: "max_speed_gts";
            max_width: "max_width";
        }>>;
        notes: z.ZodArray<z.ZodString>;
    }, z.core.$strict>>;
    warning: z.ZodNullable<z.ZodObject<{
        error_kind: z.ZodEnum<{
            not_found: "not_found";
            permission_denied: "permission_denied";
            os_error: "os_error";
            decode_error: "decode_error";
            empty: "empty";
            malformed: "malformed";
            out_of_range: "out_of_range";
            not_supported: "not_supported";
            source_unavailable: "source_unavailable";
            timeout: "timeout";
            overrun: "overrun";
            backpressure: "backpressure";
            unsupported_version: "unsupported_version";
            trace_limit: "trace_limit";
        }>;
        message: z.ZodString;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type InspectPcieBusOutput = z.output<typeof InspectPcieBusOutputSchema>;
export declare const TraceVramHogsOutputSchema: z.ZodObject<{
    tool: z.ZodLiteral<"trace_vram_hogs">;
    status: z.ZodLiteral<"ok">;
    anchor: z.ZodObject<{
        sequence: z.ZodNumber;
        timestamp: z.ZodString;
        session_id: z.ZodString;
    }, z.core.$strict>;
    parameters: z.ZodObject<{
        limit: z.ZodNumber;
        window_samples: z.ZodNumber;
        growth_threshold_mib: z.ZodNumber;
    }, z.core.$strict>;
    processes: z.ZodArray<z.ZodObject<{
        rank: z.ZodNumber;
        gpu_index: z.ZodNumber;
        pid: z.ZodNumber;
        process_name: z.ZodNullable<z.ZodString>;
        process_types: z.ZodArray<z.ZodEnum<{
            compute: "compute";
            graphics: "graphics";
        }>>;
        vram_used_bytes: z.ZodNullable<z.ZodNumber>;
        vram_share_percent: z.ZodNullable<z.ZodNumber>;
        state: z.ZodEnum<{
            running: "running";
            sleeping: "sleeping";
            disk_sleep: "disk_sleep";
            stopped: "stopped";
            tracing_stop: "tracing_stop";
            zombie: "zombie";
            dead: "dead";
            wake_kill: "wake_kill";
            waking: "waking";
            idle: "idle";
            locked: "locked";
            waiting: "waiting";
            suspended: "suspended";
            parked: "parked";
            absent: "absent";
            unknown: "unknown";
        }>;
        flags: z.ZodArray<z.ZodEnum<{
            zombie: "zombie";
            runaway: "runaway";
        }>>;
        growth_bytes: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>>;
    total_candidates: z.ZodNumber;
}, z.core.$strict>;
export type TraceVramHogsOutput = z.output<typeof TraceVramHogsOutputSchema>;
export declare const KernelLogCategorySchema: z.ZodEnum<{
    nvrm: "nvrm";
    xid: "xid";
    thermal: "thermal";
    throttle: "throttle";
    aer: "aer";
    pcie_bus_error: "pcie_bus_error";
    oom: "oom";
}>;
export declare const AuditKernelThrottlingOutputSchema: z.ZodObject<{
    tool: z.ZodLiteral<"audit_kernel_throttling">;
    status: z.ZodLiteral<"ok">;
    anchor: z.ZodObject<{
        sequence: z.ZodNumber;
        timestamp: z.ZodString;
        session_id: z.ZodString;
    }, z.core.$strict>;
    gpus: z.ZodArray<z.ZodObject<{
        gpu_index: z.ZodNumber;
        uuid: z.ZodString;
        name: z.ZodString;
        throttle_reasons_mask: z.ZodNullable<z.ZodString>;
        throttle_flags: z.ZodArray<z.ZodEnum<{
            GPU_IDLE: "GPU_IDLE";
            APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
            SW_POWER_CAP: "SW_POWER_CAP";
            HW_SLOWDOWN: "HW_SLOWDOWN";
            SYNC_BOOST: "SYNC_BOOST";
            SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
            HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
            HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
            DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
            UNKNOWN_BIT: "UNKNOWN_BIT";
        }>>;
        temperature_c: z.ZodNullable<z.ZodNumber>;
        power_draw_mw: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>>;
    system: z.ZodObject<{
        status: z.ZodEnum<{
            ok: "ok";
            unavailable: "unavailable";
        }>;
        load1: z.ZodNullable<z.ZodNumber>;
        cpu_count: z.ZodNullable<z.ZodNumber>;
        mem_available_bytes: z.ZodNullable<z.ZodNumber>;
        mem_total_bytes: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>;
    findings: z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<{
            thermal_throttle: "thermal_throttle";
            power_throttle: "power_throttle";
            cpu_load_pressure: "cpu_load_pressure";
            memory_pressure: "memory_pressure";
        }>;
        gpu_index: z.ZodNullable<z.ZodNumber>;
        evidence: z.ZodString;
    }, z.core.$strict>>;
    kernel_log: z.ZodObject<{
        status: z.ZodEnum<{
            ok: "ok";
            unavailable: "unavailable";
        }>;
        entries: z.ZodArray<z.ZodObject<{
            timestamp: z.ZodString;
            priority: z.ZodNumber;
            message: z.ZodString;
            categories: z.ZodArray<z.ZodEnum<{
                nvrm: "nvrm";
                xid: "xid";
                thermal: "thermal";
                throttle: "throttle";
                aer: "aer";
                pcie_bus_error: "pcie_bus_error";
                oom: "oom";
            }>>;
        }, z.core.$strict>>;
        warning_message: z.ZodNullable<z.ZodString>;
    }, z.core.$strict>;
}, z.core.$strict>;
export type AuditKernelThrottlingOutput = z.output<typeof AuditKernelThrottlingOutputSchema>;
declare const OverrideArtifactSchema: z.ZodObject<{
    unit: z.ZodString;
    unit_type: z.ZodEnum<{
        slice: "slice";
        scope: "scope";
        service: "service";
        socket: "socket";
        mount: "mount";
    }>;
    section: z.ZodEnum<{
        Service: "Service";
        Socket: "Socket";
        Mount: "Mount";
        Slice: "Slice";
        Scope: "Scope";
    }>;
    drop_in_path: z.ZodString;
    content: z.ZodString;
    diff: z.ZodString;
    instructions: z.ZodArray<z.ZodString>;
}, z.core.$strict>;
export type OverrideArtifact = z.output<typeof OverrideArtifactSchema>;
export declare const GenerateSystemdOverrideOutputSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    tool: z.ZodLiteral<"generate_systemd_override">;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
    status: z.ZodLiteral<"dry_run">;
    applied: z.ZodLiteral<false>;
    artifact: z.ZodObject<{
        unit: z.ZodString;
        unit_type: z.ZodEnum<{
            slice: "slice";
            scope: "scope";
            service: "service";
            socket: "socket";
            mount: "mount";
        }>;
        section: z.ZodEnum<{
            Service: "Service";
            Socket: "Socket";
            Mount: "Mount";
            Slice: "Slice";
            Scope: "Scope";
        }>;
        drop_in_path: z.ZodString;
        content: z.ZodString;
        diff: z.ZodString;
        instructions: z.ZodArray<z.ZodString>;
    }, z.core.$strict>;
    confirm_request: z.ZodObject<{
        unit: z.ZodString;
        directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
            name: z.ZodLiteral<"MemoryMax">;
            value: z.ZodString;
        }, z.core.$strict>, z.ZodObject<{
            name: z.ZodLiteral<"CPUQuota">;
            value: z.ZodString;
        }, z.core.$strict>, z.ZodObject<{
            name: z.ZodLiteral<"Nice">;
            value: z.ZodNumber;
        }, z.core.$strict>], "name">>;
        confirm: z.ZodLiteral<true>;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"generate_systemd_override">;
    mode: z.ZodLiteral<"live">;
    status: z.ZodLiteral<"approved">;
    applied: z.ZodLiteral<false>;
    artifact: z.ZodObject<{
        unit: z.ZodString;
        unit_type: z.ZodEnum<{
            slice: "slice";
            scope: "scope";
            service: "service";
            socket: "socket";
            mount: "mount";
        }>;
        section: z.ZodEnum<{
            Service: "Service";
            Socket: "Socket";
            Mount: "Mount";
            Slice: "Slice";
            Scope: "Scope";
        }>;
        drop_in_path: z.ZodString;
        content: z.ZodString;
        diff: z.ZodString;
        instructions: z.ZodArray<z.ZodString>;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"generate_systemd_override">;
    mode: z.ZodLiteral<"replay">;
    status: z.ZodLiteral<"simulated_approved">;
    applied: z.ZodLiteral<false>;
    artifact: z.ZodObject<{
        unit: z.ZodString;
        unit_type: z.ZodEnum<{
            slice: "slice";
            scope: "scope";
            service: "service";
            socket: "socket";
            mount: "mount";
        }>;
        section: z.ZodEnum<{
            Service: "Service";
            Socket: "Socket";
            Mount: "Mount";
            Slice: "Slice";
            Scope: "Scope";
        }>;
        drop_in_path: z.ZodString;
        content: z.ZodString;
        diff: z.ZodString;
        instructions: z.ZodArray<z.ZodString>;
    }, z.core.$strict>;
}, z.core.$strict>], "status">;
export type GenerateSystemdOverrideOutput = z.output<typeof GenerateSystemdOverrideOutputSchema>;
export declare const ReniceRogueProcessOutputSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    tool: z.ZodLiteral<"renice_rogue_process">;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
    status: z.ZodLiteral<"dry_run">;
    applied: z.ZodLiteral<false>;
    pid: z.ZodNumber;
    process_name: z.ZodNullable<z.ZodString>;
    current_nice: z.ZodNumber;
    requested_nice: z.ZodNumber;
    confirm_request: z.ZodObject<{
        pid: z.ZodNumber;
        nice: z.ZodNumber;
        confirm: z.ZodLiteral<true>;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"renice_rogue_process">;
    mode: z.ZodLiteral<"live">;
    status: z.ZodLiteral<"applied">;
    applied: z.ZodLiteral<true>;
    pid: z.ZodNumber;
    process_name: z.ZodNullable<z.ZodString>;
    previous_nice: z.ZodNumber;
    new_nice: z.ZodNumber;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"renice_rogue_process">;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
    status: z.ZodLiteral<"simulated_approved">;
    applied: z.ZodLiteral<false>;
    pid: z.ZodNumber;
    process_name: z.ZodNullable<z.ZodString>;
    current_nice: z.ZodNumber;
    requested_nice: z.ZodNumber;
}, z.core.$strict>], "status">;
export type ReniceRogueProcessOutput = z.output<typeof ReniceRogueProcessOutputSchema>;
export declare const InspectPcieBusArgsSchema: z.ZodObject<{
    at_sequence: z.ZodNullable<z.ZodNumber>;
}, z.core.$strict>;
export declare const TraceVramHogsArgsSchema: z.ZodObject<{
    at_sequence: z.ZodNullable<z.ZodNumber>;
    limit: z.ZodNumber;
    window_samples: z.ZodNumber;
    growth_threshold_mib: z.ZodNumber;
}, z.core.$strict>;
export declare const AuditKernelThrottlingArgsSchema: z.ZodObject<{
    at_sequence: z.ZodNullable<z.ZodNumber>;
}, z.core.$strict>;
export declare const GenerateSystemdOverrideArgsSchema: z.ZodObject<{
    unit: z.ZodString;
    directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
        name: z.ZodLiteral<"MemoryMax">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"CPUQuota">;
        value: z.ZodString;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"Nice">;
        value: z.ZodNumber;
    }, z.core.$strict>], "name">>;
    confirm: z.ZodBoolean;
}, z.core.$strict>;
export declare const ReniceRogueProcessArgsSchema: z.ZodObject<{
    pid: z.ZodNumber;
    nice: z.ZodNumber;
    confirm: z.ZodBoolean;
}, z.core.$strict>;
export declare const AgentReasoningPayloadSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    tool: z.ZodLiteral<"inspect_pcie_bus">;
    input: z.ZodNullable<z.ZodObject<{
        at_sequence: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>>;
    status: z.ZodEnum<{
        error: "error";
        ok: "ok";
        unavailable: "unavailable";
        dry_run: "dry_run";
        approved: "approved";
        applied: "applied";
        simulated_approved: "simulated_approved";
    }>;
    summary: z.ZodString;
    error_code: z.ZodNullable<z.ZodEnum<{
        permission_denied: "permission_denied";
        validation_error: "validation_error";
        telemetry_unavailable: "telemetry_unavailable";
        process_not_found: "process_not_found";
        critical_process: "critical_process";
        priority_raise_not_allowed: "priority_raise_not_allowed";
        current_nice_unknown: "current_nice_unknown";
        readback_mismatch: "readback_mismatch";
        unknown_tool: "unknown_tool";
        internal_error: "internal_error";
    }>>;
    anchor_sequence: z.ZodNullable<z.ZodNumber>;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"trace_vram_hogs">;
    input: z.ZodNullable<z.ZodObject<{
        at_sequence: z.ZodNullable<z.ZodNumber>;
        limit: z.ZodNumber;
        window_samples: z.ZodNumber;
        growth_threshold_mib: z.ZodNumber;
    }, z.core.$strict>>;
    status: z.ZodEnum<{
        error: "error";
        ok: "ok";
        unavailable: "unavailable";
        dry_run: "dry_run";
        approved: "approved";
        applied: "applied";
        simulated_approved: "simulated_approved";
    }>;
    summary: z.ZodString;
    error_code: z.ZodNullable<z.ZodEnum<{
        permission_denied: "permission_denied";
        validation_error: "validation_error";
        telemetry_unavailable: "telemetry_unavailable";
        process_not_found: "process_not_found";
        critical_process: "critical_process";
        priority_raise_not_allowed: "priority_raise_not_allowed";
        current_nice_unknown: "current_nice_unknown";
        readback_mismatch: "readback_mismatch";
        unknown_tool: "unknown_tool";
        internal_error: "internal_error";
    }>>;
    anchor_sequence: z.ZodNullable<z.ZodNumber>;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"audit_kernel_throttling">;
    input: z.ZodNullable<z.ZodObject<{
        at_sequence: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>>;
    status: z.ZodEnum<{
        error: "error";
        ok: "ok";
        unavailable: "unavailable";
        dry_run: "dry_run";
        approved: "approved";
        applied: "applied";
        simulated_approved: "simulated_approved";
    }>;
    summary: z.ZodString;
    error_code: z.ZodNullable<z.ZodEnum<{
        permission_denied: "permission_denied";
        validation_error: "validation_error";
        telemetry_unavailable: "telemetry_unavailable";
        process_not_found: "process_not_found";
        critical_process: "critical_process";
        priority_raise_not_allowed: "priority_raise_not_allowed";
        current_nice_unknown: "current_nice_unknown";
        readback_mismatch: "readback_mismatch";
        unknown_tool: "unknown_tool";
        internal_error: "internal_error";
    }>>;
    anchor_sequence: z.ZodNullable<z.ZodNumber>;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"generate_systemd_override">;
    input: z.ZodNullable<z.ZodObject<{
        unit: z.ZodString;
        directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
            name: z.ZodLiteral<"MemoryMax">;
            value: z.ZodString;
        }, z.core.$strict>, z.ZodObject<{
            name: z.ZodLiteral<"CPUQuota">;
            value: z.ZodString;
        }, z.core.$strict>, z.ZodObject<{
            name: z.ZodLiteral<"Nice">;
            value: z.ZodNumber;
        }, z.core.$strict>], "name">>;
        confirm: z.ZodBoolean;
    }, z.core.$strict>>;
    status: z.ZodEnum<{
        error: "error";
        ok: "ok";
        unavailable: "unavailable";
        dry_run: "dry_run";
        approved: "approved";
        applied: "applied";
        simulated_approved: "simulated_approved";
    }>;
    summary: z.ZodString;
    error_code: z.ZodNullable<z.ZodEnum<{
        permission_denied: "permission_denied";
        validation_error: "validation_error";
        telemetry_unavailable: "telemetry_unavailable";
        process_not_found: "process_not_found";
        critical_process: "critical_process";
        priority_raise_not_allowed: "priority_raise_not_allowed";
        current_nice_unknown: "current_nice_unknown";
        readback_mismatch: "readback_mismatch";
        unknown_tool: "unknown_tool";
        internal_error: "internal_error";
    }>>;
    anchor_sequence: z.ZodNullable<z.ZodNumber>;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
}, z.core.$strict>, z.ZodObject<{
    tool: z.ZodLiteral<"renice_rogue_process">;
    input: z.ZodNullable<z.ZodObject<{
        pid: z.ZodNumber;
        nice: z.ZodNumber;
        confirm: z.ZodBoolean;
    }, z.core.$strict>>;
    status: z.ZodEnum<{
        error: "error";
        ok: "ok";
        unavailable: "unavailable";
        dry_run: "dry_run";
        approved: "approved";
        applied: "applied";
        simulated_approved: "simulated_approved";
    }>;
    summary: z.ZodString;
    error_code: z.ZodNullable<z.ZodEnum<{
        permission_denied: "permission_denied";
        validation_error: "validation_error";
        telemetry_unavailable: "telemetry_unavailable";
        process_not_found: "process_not_found";
        critical_process: "critical_process";
        priority_raise_not_allowed: "priority_raise_not_allowed";
        current_nice_unknown: "current_nice_unknown";
        readback_mismatch: "readback_mismatch";
        unknown_tool: "unknown_tool";
        internal_error: "internal_error";
    }>>;
    anchor_sequence: z.ZodNullable<z.ZodNumber>;
    mode: z.ZodEnum<{
        live: "live";
        replay: "replay";
    }>;
}, z.core.$strict>], "tool">;
export type AgentReasoningPayload = z.output<typeof AgentReasoningPayloadSchema>;
export declare const SessionStartEnvelopeSchema: z.ZodObject<{
    sequence: z.ZodLiteral<0>;
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"session_start">;
    payload: z.ZodObject<{
        daemon_version: z.ZodString;
        sampling_interval_ms: z.ZodNumber;
        daemon_pid: z.ZodNumber;
        cpu_count: z.ZodNumber;
        provenance: z.ZodEnum<{
            recorded: "recorded";
            synthesized: "synthesized";
        }>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type SessionStartEnvelope = z.output<typeof SessionStartEnvelopeSchema>;
export declare const SystemLoadEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"system_load">;
    payload: z.ZodObject<{
        load1: z.ZodNumber;
        load5: z.ZodNumber;
        load15: z.ZodNumber;
        running: z.ZodNumber;
        total: z.ZodNumber;
        last_pid: z.ZodNumber;
        cpu_count: z.ZodNumber;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type SystemLoadEnvelope = z.output<typeof SystemLoadEnvelopeSchema>;
export declare const MemoryEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"memory">;
    payload: z.ZodObject<{
        mem_total_bytes: z.ZodNumber;
        mem_available_bytes: z.ZodNumber;
        mem_free_bytes: z.ZodNumber;
        swap_total_bytes: z.ZodNumber;
        swap_free_bytes: z.ZodNumber;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type MemoryEnvelope = z.output<typeof MemoryEnvelopeSchema>;
export declare const PcieLinkEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"pcie_link">;
    payload: z.ZodObject<{
        card: z.ZodString;
        pci_address: z.ZodNullable<z.ZodString>;
        current_speed_gts: z.ZodNullable<z.ZodNumber>;
        current_width: z.ZodNullable<z.ZodNumber>;
        max_speed_gts: z.ZodNullable<z.ZodNumber>;
        max_width: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type PcieLinkEnvelope = z.output<typeof PcieLinkEnvelopeSchema>;
export declare const GpuMetricsEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"gpu_metrics">;
    payload: z.ZodObject<{
        gpu_index: z.ZodNumber;
        uuid: z.ZodString;
        name: z.ZodString;
        pci_bus_id: z.ZodNullable<z.ZodString>;
        vram_used_bytes: z.ZodNullable<z.ZodNumber>;
        vram_total_bytes: z.ZodNullable<z.ZodNumber>;
        utilization_percent: z.ZodNullable<z.ZodNumber>;
        temperature_c: z.ZodNullable<z.ZodNumber>;
        power_draw_mw: z.ZodNullable<z.ZodNumber>;
        throttle_reasons_mask: z.ZodNullable<z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>>;
        throttle_flags: z.ZodArray<z.ZodObject<{
            name: z.ZodEnum<{
                GPU_IDLE: "GPU_IDLE";
                APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
                SW_POWER_CAP: "SW_POWER_CAP";
                HW_SLOWDOWN: "HW_SLOWDOWN";
                SYNC_BOOST: "SYNC_BOOST";
                SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
                HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
                HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
                DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
                UNKNOWN_BIT: "UNKNOWN_BIT";
            }>;
            bit: z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type GpuMetricsEnvelope = z.output<typeof GpuMetricsEnvelopeSchema>;
export declare const GpuProcessesEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"gpu_processes">;
    payload: z.ZodObject<{
        gpu_index: z.ZodNumber;
        gpu_uuid: z.ZodString;
        processes: z.ZodArray<z.ZodObject<{
            pid: z.ZodNumber;
            process_type: z.ZodEnum<{
                compute: "compute";
                graphics: "graphics";
            }>;
            vram_used_bytes: z.ZodNullable<z.ZodNumber>;
            name: z.ZodNullable<z.ZodString>;
            create_time: z.ZodNullable<z.ZodNumber>;
            state: z.ZodEnum<{
                running: "running";
                sleeping: "sleeping";
                disk_sleep: "disk_sleep";
                stopped: "stopped";
                tracing_stop: "tracing_stop";
                zombie: "zombie";
                dead: "dead";
                wake_kill: "wake_kill";
                waking: "waking";
                idle: "idle";
                locked: "locked";
                waiting: "waiting";
                suspended: "suspended";
                parked: "parked";
                absent: "absent";
                unknown: "unknown";
            }>;
        }, z.core.$strict>>;
        truncated: z.ZodBoolean;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type GpuProcessesEnvelope = z.output<typeof GpuProcessesEnvelopeSchema>;
export declare const ProcessesEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"processes">;
    payload: z.ZodObject<{
        processes: z.ZodArray<z.ZodObject<{
            pid: z.ZodNumber;
            ppid: z.ZodNullable<z.ZodNumber>;
            name: z.ZodNullable<z.ZodString>;
            exe: z.ZodNullable<z.ZodString>;
            state: z.ZodEnum<{
                running: "running";
                sleeping: "sleeping";
                disk_sleep: "disk_sleep";
                stopped: "stopped";
                tracing_stop: "tracing_stop";
                zombie: "zombie";
                dead: "dead";
                wake_kill: "wake_kill";
                waking: "waking";
                idle: "idle";
                locked: "locked";
                waiting: "waiting";
                suspended: "suspended";
                parked: "parked";
                absent: "absent";
                unknown: "unknown";
            }>;
            nice: z.ZodNullable<z.ZodNumber>;
            cpu_percent: z.ZodNullable<z.ZodNumber>;
            create_time: z.ZodNullable<z.ZodNumber>;
            is_kernel_thread: z.ZodNullable<z.ZodBoolean>;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type ProcessesEnvelope = z.output<typeof ProcessesEnvelopeSchema>;
export declare const KernelLogEnvelopeSchema: z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"kernel_log">;
    payload: z.ZodObject<{
        entries: z.ZodArray<z.ZodObject<{
            timestamp: z.ZodString;
            priority: z.ZodNumber;
            message: z.ZodString;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type KernelLogEnvelope = z.output<typeof KernelLogEnvelopeSchema>;
export declare const WarningEnvelopeSchema: z.ZodObject<{
    source: z.ZodEnum<{
        daemon: "daemon";
        "mcp-server": "mcp-server";
        "stitch-lab": "stitch-lab";
    }>;
    kind: z.ZodLiteral<"warning">;
    payload: z.ZodObject<{
        source: z.ZodEnum<{
            loadavg: "loadavg";
            meminfo: "meminfo";
            drm: "drm";
            nvml: "nvml";
            psutil: "psutil";
            journal: "journal";
            collector: "collector";
            sse: "sse";
            trace_writer: "trace_writer";
            config: "config";
            trace_reader: "trace_reader";
            sse_client: "sse_client";
            event_pipeline: "event_pipeline";
        }>;
        source_path: z.ZodString;
        error_kind: z.ZodEnum<{
            not_found: "not_found";
            permission_denied: "permission_denied";
            os_error: "os_error";
            decode_error: "decode_error";
            empty: "empty";
            malformed: "malformed";
            out_of_range: "out_of_range";
            not_supported: "not_supported";
            source_unavailable: "source_unavailable";
            timeout: "timeout";
            overrun: "overrun";
            backpressure: "backpressure";
            unsupported_version: "unsupported_version";
            trace_limit: "trace_limit";
        }>;
        message: z.ZodString;
        line_no: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        sse_id: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        scope: z.ZodDefault<z.ZodEnum<{
            session: "session";
            client: "client";
            local: "local";
        }>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type WarningEnvelope = z.output<typeof WarningEnvelopeSchema>;
export declare const AgentReasoningEnvelopeSchema: z.ZodObject<{
    source: z.ZodEnum<{
        "mcp-server": "mcp-server";
        "stitch-lab": "stitch-lab";
    }>;
    kind: z.ZodLiteral<"agent_reasoning">;
    payload: z.ZodDiscriminatedUnion<[z.ZodObject<{
        tool: z.ZodLiteral<"inspect_pcie_bus">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"trace_vram_hogs">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
            limit: z.ZodNumber;
            window_samples: z.ZodNumber;
            growth_threshold_mib: z.ZodNumber;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"audit_kernel_throttling">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"generate_systemd_override">;
        input: z.ZodNullable<z.ZodObject<{
            unit: z.ZodString;
            directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
                name: z.ZodLiteral<"MemoryMax">;
                value: z.ZodString;
            }, z.core.$strict>, z.ZodObject<{
                name: z.ZodLiteral<"CPUQuota">;
                value: z.ZodString;
            }, z.core.$strict>, z.ZodObject<{
                name: z.ZodLiteral<"Nice">;
                value: z.ZodNumber;
            }, z.core.$strict>], "name">>;
            confirm: z.ZodBoolean;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"renice_rogue_process">;
        input: z.ZodNullable<z.ZodObject<{
            pid: z.ZodNumber;
            nice: z.ZodNumber;
            confirm: z.ZodBoolean;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>], "tool">;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>;
export type AgentReasoningEnvelope = z.output<typeof AgentReasoningEnvelopeSchema>;
export declare const EventEnvelopeSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    sequence: z.ZodLiteral<0>;
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"session_start">;
    payload: z.ZodObject<{
        daemon_version: z.ZodString;
        sampling_interval_ms: z.ZodNumber;
        daemon_pid: z.ZodNumber;
        cpu_count: z.ZodNumber;
        provenance: z.ZodEnum<{
            recorded: "recorded";
            synthesized: "synthesized";
        }>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"system_load">;
    payload: z.ZodObject<{
        load1: z.ZodNumber;
        load5: z.ZodNumber;
        load15: z.ZodNumber;
        running: z.ZodNumber;
        total: z.ZodNumber;
        last_pid: z.ZodNumber;
        cpu_count: z.ZodNumber;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"memory">;
    payload: z.ZodObject<{
        mem_total_bytes: z.ZodNumber;
        mem_available_bytes: z.ZodNumber;
        mem_free_bytes: z.ZodNumber;
        swap_total_bytes: z.ZodNumber;
        swap_free_bytes: z.ZodNumber;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"pcie_link">;
    payload: z.ZodObject<{
        card: z.ZodString;
        pci_address: z.ZodNullable<z.ZodString>;
        current_speed_gts: z.ZodNullable<z.ZodNumber>;
        current_width: z.ZodNullable<z.ZodNumber>;
        max_speed_gts: z.ZodNullable<z.ZodNumber>;
        max_width: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"gpu_metrics">;
    payload: z.ZodObject<{
        gpu_index: z.ZodNumber;
        uuid: z.ZodString;
        name: z.ZodString;
        pci_bus_id: z.ZodNullable<z.ZodString>;
        vram_used_bytes: z.ZodNullable<z.ZodNumber>;
        vram_total_bytes: z.ZodNullable<z.ZodNumber>;
        utilization_percent: z.ZodNullable<z.ZodNumber>;
        temperature_c: z.ZodNullable<z.ZodNumber>;
        power_draw_mw: z.ZodNullable<z.ZodNumber>;
        throttle_reasons_mask: z.ZodNullable<z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>>;
        throttle_flags: z.ZodArray<z.ZodObject<{
            name: z.ZodEnum<{
                GPU_IDLE: "GPU_IDLE";
                APPLICATIONS_CLOCKS_SETTING: "APPLICATIONS_CLOCKS_SETTING";
                SW_POWER_CAP: "SW_POWER_CAP";
                HW_SLOWDOWN: "HW_SLOWDOWN";
                SYNC_BOOST: "SYNC_BOOST";
                SW_THERMAL_SLOWDOWN: "SW_THERMAL_SLOWDOWN";
                HW_THERMAL_SLOWDOWN: "HW_THERMAL_SLOWDOWN";
                HW_POWER_BRAKE_SLOWDOWN: "HW_POWER_BRAKE_SLOWDOWN";
                DISPLAY_CLOCK_SETTING: "DISPLAY_CLOCK_SETTING";
                UNKNOWN_BIT: "UNKNOWN_BIT";
            }>;
            bit: z.ZodPipe<z.ZodString, z.ZodTransform<bigint, string>>;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"gpu_processes">;
    payload: z.ZodObject<{
        gpu_index: z.ZodNumber;
        gpu_uuid: z.ZodString;
        processes: z.ZodArray<z.ZodObject<{
            pid: z.ZodNumber;
            process_type: z.ZodEnum<{
                compute: "compute";
                graphics: "graphics";
            }>;
            vram_used_bytes: z.ZodNullable<z.ZodNumber>;
            name: z.ZodNullable<z.ZodString>;
            create_time: z.ZodNullable<z.ZodNumber>;
            state: z.ZodEnum<{
                running: "running";
                sleeping: "sleeping";
                disk_sleep: "disk_sleep";
                stopped: "stopped";
                tracing_stop: "tracing_stop";
                zombie: "zombie";
                dead: "dead";
                wake_kill: "wake_kill";
                waking: "waking";
                idle: "idle";
                locked: "locked";
                waiting: "waiting";
                suspended: "suspended";
                parked: "parked";
                absent: "absent";
                unknown: "unknown";
            }>;
        }, z.core.$strict>>;
        truncated: z.ZodBoolean;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"processes">;
    payload: z.ZodObject<{
        processes: z.ZodArray<z.ZodObject<{
            pid: z.ZodNumber;
            ppid: z.ZodNullable<z.ZodNumber>;
            name: z.ZodNullable<z.ZodString>;
            exe: z.ZodNullable<z.ZodString>;
            state: z.ZodEnum<{
                running: "running";
                sleeping: "sleeping";
                disk_sleep: "disk_sleep";
                stopped: "stopped";
                tracing_stop: "tracing_stop";
                zombie: "zombie";
                dead: "dead";
                wake_kill: "wake_kill";
                waking: "waking";
                idle: "idle";
                locked: "locked";
                waiting: "waiting";
                suspended: "suspended";
                parked: "parked";
                absent: "absent";
                unknown: "unknown";
            }>;
            nice: z.ZodNullable<z.ZodNumber>;
            cpu_percent: z.ZodNullable<z.ZodNumber>;
            create_time: z.ZodNullable<z.ZodNumber>;
            is_kernel_thread: z.ZodNullable<z.ZodBoolean>;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodLiteral<"daemon">;
    kind: z.ZodLiteral<"kernel_log">;
    payload: z.ZodObject<{
        entries: z.ZodArray<z.ZodObject<{
            timestamp: z.ZodString;
            priority: z.ZodNumber;
            message: z.ZodString;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodEnum<{
        daemon: "daemon";
        "mcp-server": "mcp-server";
        "stitch-lab": "stitch-lab";
    }>;
    kind: z.ZodLiteral<"warning">;
    payload: z.ZodObject<{
        source: z.ZodEnum<{
            loadavg: "loadavg";
            meminfo: "meminfo";
            drm: "drm";
            nvml: "nvml";
            psutil: "psutil";
            journal: "journal";
            collector: "collector";
            sse: "sse";
            trace_writer: "trace_writer";
            config: "config";
            trace_reader: "trace_reader";
            sse_client: "sse_client";
            event_pipeline: "event_pipeline";
        }>;
        source_path: z.ZodString;
        error_kind: z.ZodEnum<{
            not_found: "not_found";
            permission_denied: "permission_denied";
            os_error: "os_error";
            decode_error: "decode_error";
            empty: "empty";
            malformed: "malformed";
            out_of_range: "out_of_range";
            not_supported: "not_supported";
            source_unavailable: "source_unavailable";
            timeout: "timeout";
            overrun: "overrun";
            backpressure: "backpressure";
            unsupported_version: "unsupported_version";
            trace_limit: "trace_limit";
        }>;
        message: z.ZodString;
        line_no: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        sse_id: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        scope: z.ZodDefault<z.ZodEnum<{
            session: "session";
            client: "client";
            local: "local";
        }>>;
    }, z.core.$strict>;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    source: z.ZodEnum<{
        "mcp-server": "mcp-server";
        "stitch-lab": "stitch-lab";
    }>;
    kind: z.ZodLiteral<"agent_reasoning">;
    payload: z.ZodDiscriminatedUnion<[z.ZodObject<{
        tool: z.ZodLiteral<"inspect_pcie_bus">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"trace_vram_hogs">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
            limit: z.ZodNumber;
            window_samples: z.ZodNumber;
            growth_threshold_mib: z.ZodNumber;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"audit_kernel_throttling">;
        input: z.ZodNullable<z.ZodObject<{
            at_sequence: z.ZodNullable<z.ZodNumber>;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"generate_systemd_override">;
        input: z.ZodNullable<z.ZodObject<{
            unit: z.ZodString;
            directives: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{
                name: z.ZodLiteral<"MemoryMax">;
                value: z.ZodString;
            }, z.core.$strict>, z.ZodObject<{
                name: z.ZodLiteral<"CPUQuota">;
                value: z.ZodString;
            }, z.core.$strict>, z.ZodObject<{
                name: z.ZodLiteral<"Nice">;
                value: z.ZodNumber;
            }, z.core.$strict>], "name">>;
            confirm: z.ZodBoolean;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>, z.ZodObject<{
        tool: z.ZodLiteral<"renice_rogue_process">;
        input: z.ZodNullable<z.ZodObject<{
            pid: z.ZodNumber;
            nice: z.ZodNumber;
            confirm: z.ZodBoolean;
        }, z.core.$strict>>;
        status: z.ZodEnum<{
            error: "error";
            ok: "ok";
            unavailable: "unavailable";
            dry_run: "dry_run";
            approved: "approved";
            applied: "applied";
            simulated_approved: "simulated_approved";
        }>;
        summary: z.ZodString;
        error_code: z.ZodNullable<z.ZodEnum<{
            permission_denied: "permission_denied";
            validation_error: "validation_error";
            telemetry_unavailable: "telemetry_unavailable";
            process_not_found: "process_not_found";
            critical_process: "critical_process";
            priority_raise_not_allowed: "priority_raise_not_allowed";
            current_nice_unknown: "current_nice_unknown";
            readback_mismatch: "readback_mismatch";
            unknown_tool: "unknown_tool";
            internal_error: "internal_error";
        }>>;
        anchor_sequence: z.ZodNullable<z.ZodNumber>;
        mode: z.ZodEnum<{
            live: "live";
            replay: "replay";
        }>;
    }, z.core.$strict>], "tool">;
    schema_version: z.ZodString;
    session_id: z.ZodString;
    sequence: z.ZodNumber;
    timestamp: z.ZodString;
}, z.core.$strict>], "kind">;
export type EventEnvelope = z.output<typeof EventEnvelopeSchema>;
export type HardwareEnvelope = SystemLoadEnvelope | MemoryEnvelope | PcieLinkEnvelope | GpuMetricsEnvelope | GpuProcessesEnvelope | ProcessesEnvelope | KernelLogEnvelope;
export type HardwareKind = HardwareEnvelope["kind"];
export {};
