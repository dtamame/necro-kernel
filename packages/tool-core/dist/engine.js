/**
 * Replay engine. An EventStore is an immutable, ordered view of Event_Envelopes from
 * one session. An AnchoredView exposes only the events at or before an Evaluation_Anchor.
 * Results depend only on the store and the anchor, so equal inputs give equal results.
 */
const HARDWARE_KINDS = new Set([
    "system_load",
    "memory",
    "pcie_link",
    "gpu_metrics",
    "gpu_processes",
    "processes",
    "kernel_log",
]);
export function isHardware(e) {
    return e.source === "daemon" && HARDWARE_KINDS.has(e.kind);
}
function isSessionStart(e) {
    return e.kind === "session_start" && e.source === "daemon";
}
function isSessionWarning(e) {
    return e.kind === "warning" && e.source === "daemon" && e.payload.scope === "session";
}
/** Type guard factory for one hardware kind. */
function ofKind(kind) {
    return (e) => e.kind === kind;
}
/** Orders by timestamp, then source, then sequence (Req 28.4). */
export function compareEnvelopes(a, b) {
    if (a.timestamp !== b.timestamp)
        return a.timestamp < b.timestamp ? -1 : 1;
    if (a.source !== b.source)
        return a.source < b.source ? -1 : 1;
    if (a.sequence === b.sequence)
        return 0;
    return a.sequence < b.sequence ? -1 : 1;
}
function dedupeKey(e) {
    const scope = e.kind === "warning" ? e.payload.scope : "";
    return `${e.source}\u0000${e.sequence}\u0000${e.kind}\u0000${scope}`;
}
function anchorOf(e) {
    return { sequence: e.sequence, timestamp: e.timestamp, session_id: e.session_id };
}
function cmpString(a, b) {
    if (a === b)
        return 0;
    return a < b ? -1 : 1;
}
export class EventStore {
    /** Session used for selection, or null when the input holds no daemon session. */
    sessionId;
    sessionStart;
    /** Every kept event, sorted by (timestamp, source, sequence). */
    ordered;
    /** Daemon hardware events of the session, sorted by sequence. */
    hardware;
    /** Session-scoped daemon warnings, sorted by sequence. */
    warnings;
    /** Daemon events dropped because they belong to another session. */
    droppedForeignSession;
    constructor(sessionId, ordered, dropped) {
        this.sessionId = sessionId;
        this.ordered = ordered;
        this.droppedForeignSession = dropped;
        this.sessionStart = ordered.find(isSessionStart) ?? null;
        this.hardware = ordered
            .filter(isHardware)
            .sort((a, b) => a.sequence - b.sequence);
        this.warnings = ordered
            .filter(isSessionWarning)
            .sort((a, b) => a.sequence - b.sequence);
    }
    /**
     * Builds a store. The session is the session_id of the first session_start in input order,
     * or of the first daemon event when there is no session_start. Daemon events of other
     * sessions are dropped. Duplicates by (source, sequence, kind, scope) keep the first copy.
     */
    static fromEvents(events) {
        const sessionEvent = events.find((e) => e.kind === "session_start") ?? events.find((e) => e.source === "daemon");
        const sessionId = sessionEvent === undefined ? null : sessionEvent.session_id;
        const seen = new Set();
        const kept = [];
        let dropped = 0;
        for (const e of events) {
            if (e.source === "daemon" && e.session_id !== sessionId) {
                dropped += 1;
                continue;
            }
            const key = dedupeKey(e);
            if (seen.has(key))
                continue;
            seen.add(key);
            kept.push(e);
        }
        const ordered = [...kept].sort(compareEnvelopes);
        return new EventStore(sessionId, ordered, dropped);
    }
    /**
     * Returns the latest daemon hardware event whose sequence is at most atSequence,
     * or the latest event when atSequence is undefined. Returns null when none exists.
     */
    resolveAnchor(atSequence) {
        for (let i = this.hardware.length - 1; i >= 0; i -= 1) {
            const e = this.hardware[i];
            if (e === undefined)
                continue;
            if (atSequence === undefined || e.sequence <= atSequence)
                return anchorOf(e);
        }
        return null;
    }
    view(anchor) {
        return new AnchoredView(this, anchor);
    }
}
export class AnchoredView {
    anchor;
    sessionStart;
    hw;
    warn;
    constructor(store, anchor) {
        this.anchor = anchor;
        this.sessionStart = store.sessionStart;
        this.hw = store.hardware.filter((e) => e.sequence <= anchor.sequence);
        this.warn = store.warnings.filter((e) => e.sequence <= anchor.sequence);
    }
    latestOf(guard) {
        for (let i = this.hw.length - 1; i >= 0; i -= 1) {
            const e = this.hw[i];
            if (e !== undefined && guard(e))
                return e;
        }
        return null;
    }
    /** Latest envelope per key, unordered. Scans from the newest event backwards. */
    latestPerKey(guard, keyOf) {
        const byKey = new Map();
        for (let i = this.hw.length - 1; i >= 0; i -= 1) {
            const e = this.hw[i];
            if (e === undefined || !guard(e))
                continue;
            const key = keyOf(e);
            if (!byKey.has(key))
                byKey.set(key, e);
        }
        return [...byKey.values()];
    }
    latestSystemLoad() {
        return this.latestOf(ofKind("system_load"));
    }
    latestMemory() {
        return this.latestOf(ofKind("memory"));
    }
    latestProcesses() {
        return this.latestOf(ofKind("processes"));
    }
    latestKernelLog() {
        return this.latestOf(ofKind("kernel_log"));
    }
    /** Latest pcie_link per card, sorted by card name. */
    latestPcieLinks() {
        return this.latestPerKey(ofKind("pcie_link"), (e) => e.payload.card).sort((a, b) => cmpString(a.payload.card, b.payload.card));
    }
    /** Latest gpu_metrics per GPU, sorted by gpu_index. */
    latestGpuMetrics() {
        return this.latestPerKey(ofKind("gpu_metrics"), (e) => e.payload.gpu_index).sort((a, b) => a.payload.gpu_index - b.payload.gpu_index);
    }
    /** Latest gpu_processes per GPU, sorted by gpu_index. */
    latestGpuProcesses() {
        return this.latestPerKey(ofKind("gpu_processes"), (e) => e.payload.gpu_index).sort((a, b) => a.payload.gpu_index - b.payload.gpu_index);
    }
    /** The last n gpu_processes envelopes of one GPU, oldest first. */
    gpuProcessHistory(gpuIndex, n) {
        const guard = ofKind("gpu_processes");
        const out = [];
        for (let i = this.hw.length - 1; i >= 0 && out.length < n; i -= 1) {
            const e = this.hw[i];
            if (e !== undefined && guard(e) && e.payload.gpu_index === gpuIndex)
                out.push(e);
        }
        return out.reverse();
    }
    /** Session-scoped daemon warnings at or before the anchor, optionally for one source. */
    warnings(source) {
        return this.warn.filter((w) => source === undefined || w.payload.source === source);
    }
    /** Message of the newest warning from one source, or null. */
    lastWarning(source) {
        return this.warnings(source).at(-1) ?? null;
    }
}
