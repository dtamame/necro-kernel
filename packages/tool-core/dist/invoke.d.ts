import type { ToolContext } from "./context.js";
import type { EventStore } from "./engine.js";
import { type ToolResult } from "./result.js";
import { type AgentReasoningPayload, type Anchor, type AuditKernelThrottlingOutput, type InspectPcieBusOutput, type GenerateSystemdOverrideOutput, type Mode, type ReniceRogueProcessOutput, type TraceVramHogsOutput } from "./schemas.js";
/** The dispatcher and reasoning builder. Both are pure and never throw. */
export declare const TOOL_NAMES: readonly ["inspect_pcie_bus", "trace_vram_hogs", "audit_kernel_throttling", "generate_systemd_override", "renice_rogue_process"];
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolOutput = InspectPcieBusOutput | TraceVramHogsOutput | AuditKernelThrottlingOutput | GenerateSystemdOverrideOutput | ReniceRogueProcessOutput;
/** Normalized tool input as recorded in an agent_reasoning event. */
export type NormalizedInput = NonNullable<AgentReasoningPayload["input"]>;
export interface Invocation {
    /** Tool name, or null for an unregistered name. */
    readonly tool: ToolName | null;
    readonly mode: Mode;
    /** Evaluation anchor the handler used, or null when the tool has none. */
    readonly anchor: Anchor | null;
    /** Input with defaults filled in, or null when input validation failed. */
    readonly normalizedInput: NormalizedInput | null;
    readonly result: ToolResult<ToolOutput>;
}
/**
 * Validates the raw input with the tool's Zod schema, runs the handler, and validates
 * the output. Unknown names return unknown_tool. Invalid input returns validation_error.
 * Handler exceptions return internal_error. This function never throws.
 */
export declare function invokeTool(name: string, rawInput: unknown, store: EventStore, ctx: ToolContext): Invocation;
export interface ReasoningEventArgs {
    readonly source: "mcp-server" | "stitch-lab";
    /** Sequence number assigned by the caller (Req 26.3). */
    readonly sequence: number;
    readonly invocation: Invocation;
    /** Used when the invocation has no anchor. Defaults to the nil session and epoch timestamp. */
    readonly fallback?: {
        readonly session_id: string;
        readonly timestamp: string;
    };
}
/**
 * Builds an agent_reasoning envelope from an invocation. The timestamp and session come
 * from the anchor. Returns null for unregistered tool names, which record no event.
 * The result is validated with the envelope schema before it is returned.
 */
export declare function buildReasoningEvent(args: ReasoningEventArgs): {
    source: "mcp-server" | "stitch-lab";
    kind: "agent_reasoning";
    payload: {
        tool: "inspect_pcie_bus";
        input: {
            at_sequence: number | null;
        } | null;
        status: "error" | "ok" | "unavailable" | "dry_run" | "approved" | "applied" | "simulated_approved";
        summary: string;
        error_code: "permission_denied" | "validation_error" | "telemetry_unavailable" | "process_not_found" | "critical_process" | "priority_raise_not_allowed" | "current_nice_unknown" | "readback_mismatch" | "unknown_tool" | "internal_error" | null;
        anchor_sequence: number | null;
        mode: "live" | "replay";
    } | {
        tool: "trace_vram_hogs";
        input: {
            at_sequence: number | null;
            limit: number;
            window_samples: number;
            growth_threshold_mib: number;
        } | null;
        status: "error" | "ok" | "unavailable" | "dry_run" | "approved" | "applied" | "simulated_approved";
        summary: string;
        error_code: "permission_denied" | "validation_error" | "telemetry_unavailable" | "process_not_found" | "critical_process" | "priority_raise_not_allowed" | "current_nice_unknown" | "readback_mismatch" | "unknown_tool" | "internal_error" | null;
        anchor_sequence: number | null;
        mode: "live" | "replay";
    } | {
        tool: "audit_kernel_throttling";
        input: {
            at_sequence: number | null;
        } | null;
        status: "error" | "ok" | "unavailable" | "dry_run" | "approved" | "applied" | "simulated_approved";
        summary: string;
        error_code: "permission_denied" | "validation_error" | "telemetry_unavailable" | "process_not_found" | "critical_process" | "priority_raise_not_allowed" | "current_nice_unknown" | "readback_mismatch" | "unknown_tool" | "internal_error" | null;
        anchor_sequence: number | null;
        mode: "live" | "replay";
    } | {
        tool: "generate_systemd_override";
        input: {
            unit: string;
            directives: ({
                name: "MemoryMax";
                value: string;
            } | {
                name: "CPUQuota";
                value: string;
            } | {
                name: "Nice";
                value: number;
            })[];
            confirm: boolean;
        } | null;
        status: "error" | "ok" | "unavailable" | "dry_run" | "approved" | "applied" | "simulated_approved";
        summary: string;
        error_code: "permission_denied" | "validation_error" | "telemetry_unavailable" | "process_not_found" | "critical_process" | "priority_raise_not_allowed" | "current_nice_unknown" | "readback_mismatch" | "unknown_tool" | "internal_error" | null;
        anchor_sequence: number | null;
        mode: "live" | "replay";
    } | {
        tool: "renice_rogue_process";
        input: {
            pid: number;
            nice: number;
            confirm: boolean;
        } | null;
        status: "error" | "ok" | "unavailable" | "dry_run" | "approved" | "applied" | "simulated_approved";
        summary: string;
        error_code: "permission_denied" | "validation_error" | "telemetry_unavailable" | "process_not_found" | "critical_process" | "priority_raise_not_allowed" | "current_nice_unknown" | "readback_mismatch" | "unknown_tool" | "internal_error" | null;
        anchor_sequence: number | null;
        mode: "live" | "replay";
    };
    schema_version: string;
    session_id: string;
    sequence: number;
    timestamp: string;
} | null;
