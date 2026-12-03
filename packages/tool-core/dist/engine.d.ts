import type { Anchor, EventEnvelope, GpuMetricsEnvelope, GpuProcessesEnvelope, HardwareEnvelope, KernelLogEnvelope, MemoryEnvelope, PcieLinkEnvelope, ProcessesEnvelope, SessionStartEnvelope, SystemLoadEnvelope, WarningEnvelope } from "./schemas.js";
export declare function isHardware(e: EventEnvelope): e is HardwareEnvelope;
/** Orders by timestamp, then source, then sequence (Req 28.4). */
export declare function compareEnvelopes(a: EventEnvelope, b: EventEnvelope): number;
export declare class EventStore {
    /** Session used for selection, or null when the input holds no daemon session. */
    readonly sessionId: string | null;
    readonly sessionStart: SessionStartEnvelope | null;
    /** Every kept event, sorted by (timestamp, source, sequence). */
    readonly ordered: readonly EventEnvelope[];
    /** Daemon hardware events of the session, sorted by sequence. */
    readonly hardware: readonly HardwareEnvelope[];
    /** Session-scoped daemon warnings, sorted by sequence. */
    readonly warnings: readonly WarningEnvelope[];
    /** Daemon events dropped because they belong to another session. */
    readonly droppedForeignSession: number;
    private constructor();
    /**
     * Builds a store. The session is the session_id of the first session_start in input order,
     * or of the first daemon event when there is no session_start. Daemon events of other
     * sessions are dropped. Duplicates by (source, sequence, kind, scope) keep the first copy.
     */
    static fromEvents(events: readonly EventEnvelope[]): EventStore;
    /**
     * Returns the latest daemon hardware event whose sequence is at most atSequence,
     * or the latest event when atSequence is undefined. Returns null when none exists.
     */
    resolveAnchor(atSequence?: number): Anchor | null;
    view(anchor: Anchor): AnchoredView;
}
export declare class AnchoredView {
    readonly anchor: Anchor;
    readonly sessionStart: SessionStartEnvelope | null;
    private readonly hw;
    private readonly warn;
    constructor(store: EventStore, anchor: Anchor);
    private latestOf;
    /** Latest envelope per key, unordered. Scans from the newest event backwards. */
    private latestPerKey;
    latestSystemLoad(): SystemLoadEnvelope | null;
    latestMemory(): MemoryEnvelope | null;
    latestProcesses(): ProcessesEnvelope | null;
    latestKernelLog(): KernelLogEnvelope | null;
    /** Latest pcie_link per card, sorted by card name. */
    latestPcieLinks(): PcieLinkEnvelope[];
    /** Latest gpu_metrics per GPU, sorted by gpu_index. */
    latestGpuMetrics(): GpuMetricsEnvelope[];
    /** Latest gpu_processes per GPU, sorted by gpu_index. */
    latestGpuProcesses(): GpuProcessesEnvelope[];
    /** The last n gpu_processes envelopes of one GPU, oldest first. */
    gpuProcessHistory(gpuIndex: number, n: number): GpuProcessesEnvelope[];
    /** Session-scoped daemon warnings at or before the anchor, optionally for one source. */
    warnings(source?: WarningEnvelope["payload"]["source"]): WarningEnvelope[];
    /** Message of the newest warning from one source, or null. */
    lastWarning(source: WarningEnvelope["payload"]["source"]): WarningEnvelope | null;
}
