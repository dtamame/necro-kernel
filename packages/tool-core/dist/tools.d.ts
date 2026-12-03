import { type ToolContext } from "./context.js";
import type { EventStore } from "./engine.js";
import { type ToolResult } from "./result.js";
import { type AuditKernelThrottlingInput, type AuditKernelThrottlingOutput, type GenerateSystemdOverrideInput, type GenerateSystemdOverrideOutput, type InspectPcieBusInput, type InspectPcieBusOutput, type ReniceRogueProcessInput, type ReniceRogueProcessOutput, type TraceVramHogsInput, type TraceVramHogsOutput } from "./schemas.js";
export declare function inspectPcieBus(input: InspectPcieBusInput, store: EventStore, _ctx: ToolContext): ToolResult<InspectPcieBusOutput>;
/** Defaults for trace_vram_hogs inputs. Exported so the dispatcher can record them. */
export declare const TRACE_VRAM_DEFAULTS: {
    readonly limit: 10;
    readonly window_samples: 5;
    readonly growth_threshold_mib: 512;
};
export declare function traceVramHogs(input: TraceVramHogsInput, store: EventStore, _ctx: ToolContext): ToolResult<TraceVramHogsOutput>;
export declare function auditKernelThrottling(input: AuditKernelThrottlingInput, store: EventStore, _ctx: ToolContext): ToolResult<AuditKernelThrottlingOutput>;
export declare function generateSystemdOverride(input: GenerateSystemdOverrideInput, _store: EventStore, ctx: ToolContext): ToolResult<GenerateSystemdOverrideOutput>;
export declare function reniceRogueProcess(input: ReniceRogueProcessInput, store: EventStore, ctx: ToolContext): ToolResult<ReniceRogueProcessOutput>;
