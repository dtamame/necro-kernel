"""Canonical Pydantic v2 event models for necro-kernel.

These models are the source of truth for every SSE message and every JSONL
trace line. The Tool_Core Zod mirror must accept and reject the same input.
Wire rules follow design.md, "Data Models".
"""

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, ClassVar, Final, Literal, Self, Union, get_args

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    PlainSerializer,
    TypeAdapter,
    ValidationError,
    ValidationInfo,
    WithJsonSchema,
    model_validator,
)

SCHEMA_MAJOR: Final = 1
SCHEMA_MINOR: Final = 0
SCHEMA_VERSION: Final = f"{SCHEMA_MAJOR}.{SCHEMA_MINOR}"
MAX_SAFE_INT: Final = 2**53 - 1
U64_MAX: Final = 2**64 - 1
MAX_PID: Final = 4_194_304
NIL_UUID: Final = "00000000-0000-0000-0000-000000000000"
EPOCH_TIMESTAMP: Final = "1970-01-01T00:00:00.000Z"
MAX_LINE_BYTES: Final = 1_048_576

SCHEMA_VERSION_PATTERN: Final = r"^1\.(0|[1-9][0-9]{0,3})$"
UUID_PATTERN: Final = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
TIMESTAMP_PATTERN: Final = (
    r"^(19[7-9][0-9]|2[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
    r"T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$"
)
U64_PATTERN: Final = r"^(0|[1-9][0-9]{0,19})$"
PCI_ADDRESS_PATTERN: Final = r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$"
GPU_UUID_PATTERN: Final = r"^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
CARD_PATTERN: Final = r"^card[0-9]{1,4}$"

_U64_RE: Final = re.compile(r"0|[1-9][0-9]{0,19}")


class StrictModel(BaseModel):
    """Base for every wire model: no unknown fields, no coercion, no NaN or infinity."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True, allow_inf_nan=False)


def _integral_float_to_int(v: object) -> object:
    """Accept 3.0 or 1e3 for integer fields, as JSON.parse does in JavaScript."""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


INTEGRAL: Final = BeforeValidator(_integral_float_to_int)

SafeUInt = Annotated[int, INTEGRAL, Field(ge=0, le=MAX_SAFE_INT)]
Pid = Annotated[int, INTEGRAL, Field(ge=0, le=MAX_PID)]
PositivePid = Annotated[int, INTEGRAL, Field(ge=1, le=MAX_PID)]
CpuCount = Annotated[int, INTEGRAL, Field(ge=1, le=4096)]
GpuIndex = Annotated[int, INTEGRAL, Field(ge=0, le=15)]
NiceValue = Annotated[int, INTEGRAL, Field(ge=-20, le=19)]
NonNegFloat = Annotated[float, Field(ge=0.0)]
SessionId = Annotated[str, Field(pattern=UUID_PATTERN)]
PciAddress = Annotated[str, Field(pattern=PCI_ADDRESS_PATTERN)]
GpuUuid = Annotated[str, Field(pattern=GPU_UUID_PATTERN)]


def _days_in_month(year: int, month: int) -> int:
    if month == 2:
        leap = (year % 4 == 0 and year % 100 != 0) or year % 400 == 0
        return 29 if leap else 28
    return 30 if month in (4, 6, 9, 11) else 31


def _check_calendar(v: str) -> str:
    if int(v[8:10]) > _days_in_month(int(v[0:4]), int(v[5:7])):
        raise ValueError("day does not exist in month")
    return v


Timestamp = Annotated[str, Field(pattern=TIMESTAMP_PATTERN), AfterValidator(_check_calendar)]


def _u64_before(v: object, info: ValidationInfo) -> object:
    """Accept a canonical decimal string on the wire, or an int from Python code."""
    if isinstance(v, str):
        if _U64_RE.fullmatch(v) is None:
            raise ValueError("expected an unsigned decimal string without leading zeros")
        return int(v)
    if info.mode == "python" and isinstance(v, int) and not isinstance(v, bool):
        return v
    raise ValueError("expected an unsigned decimal string")


U64 = Annotated[
    int,
    BeforeValidator(_u64_before),
    Field(ge=0, le=U64_MAX),
    PlainSerializer(str, return_type=str),
    WithJsonSchema({"type": "string", "pattern": U64_PATTERN}),
]

Source = Literal["daemon", "mcp-server", "stitch-lab"]
Provenance = Literal["recorded", "synthesized"]
Mode = Literal["live", "replay"]

ErrorKind = Literal[
    "not_found", "permission_denied", "os_error", "decode_error", "empty", "malformed",
    "out_of_range", "not_supported", "source_unavailable", "timeout", "overrun",
    "backpressure", "unsupported_version", "trace_limit",
]

WarningSource = Literal[
    "loadavg", "meminfo", "drm", "nvml", "psutil", "journal",
    "collector", "sse", "trace_writer", "config",
    "trace_reader", "sse_client", "event_pipeline",
]

ProcessState = Literal[
    "running", "sleeping", "disk_sleep", "stopped", "tracing_stop", "zombie", "dead",
    "wake_kill", "waking", "idle", "locked", "waiting", "suspended", "parked",
    "absent", "unknown",
]
PROCESS_STATES: Final = frozenset(get_args(ProcessState))

ThrottleName = Literal[
    "GPU_IDLE", "APPLICATIONS_CLOCKS_SETTING", "SW_POWER_CAP", "HW_SLOWDOWN", "SYNC_BOOST",
    "SW_THERMAL_SLOWDOWN", "HW_THERMAL_SLOWDOWN", "HW_POWER_BRAKE_SLOWDOWN",
    "DISPLAY_CLOCK_SETTING", "UNKNOWN_BIT",
]


def truncate_code_points(s: str, limit: int) -> str:
    """Truncate by Unicode code points, matching the Zod mirror's [...s].length."""
    return s if len(s) <= limit else s[:limit]


def utc_timestamp(moment: datetime) -> str:
    """Format an aware datetime as YYYY-MM-DDTHH:MM:SS.mmmZ (UTC, millisecond precision)."""
    if moment.tzinfo is None:
        raise ValueError("timestamp requires a timezone-aware datetime")
    utc = moment.astimezone(UTC)
    millis = utc.microsecond // 1000
    return f"{utc:%Y-%m-%dT%H:%M:%S}.{millis:03d}Z"


# ---------------------------------------------------------------------------
# Hardware payloads
# ---------------------------------------------------------------------------

THROTTLE_NAMES: Final[dict[int, ThrottleName]] = {
    0x1: "GPU_IDLE",
    0x2: "APPLICATIONS_CLOCKS_SETTING",
    0x4: "SW_POWER_CAP",
    0x8: "HW_SLOWDOWN",
    0x10: "SYNC_BOOST",
    0x20: "SW_THERMAL_SLOWDOWN",
    0x40: "HW_THERMAL_SLOWDOWN",
    0x80: "HW_POWER_BRAKE_SLOWDOWN",
    0x100: "DISPLAY_CLOCK_SETTING",
}
THROTTLE_BITS: Final[dict[ThrottleName, int]] = {name: bit for bit, name in THROTTLE_NAMES.items()}
PCIE_WIDTHS: Final = frozenset({1, 2, 4, 8, 12, 16, 32})


class SessionStartPayload(StrictModel):
    daemon_version: Annotated[str, Field(pattern=r"^[0-9A-Za-z.+_-]{1,64}$")]
    sampling_interval_ms: Annotated[int, INTEGRAL, Field(ge=100, le=60_000)]
    daemon_pid: PositivePid
    cpu_count: CpuCount
    provenance: Provenance


class SystemLoadPayload(StrictModel):
    load1: NonNegFloat
    load5: NonNegFloat
    load15: NonNegFloat
    running: SafeUInt
    total: SafeUInt
    last_pid: Pid
    cpu_count: CpuCount

    @model_validator(mode="after")
    def _running_le_total(self) -> Self:
        if self.running > self.total:
            raise ValueError("running task count exceeds total task count")
        return self


class MemoryPayload(StrictModel):
    mem_total_bytes: SafeUInt
    mem_available_bytes: SafeUInt
    mem_free_bytes: SafeUInt
    swap_total_bytes: SafeUInt
    swap_free_bytes: SafeUInt

    @model_validator(mode="after")
    def _bounds(self) -> Self:
        if self.mem_available_bytes > self.mem_total_bytes:
            raise ValueError("MemAvailable exceeds MemTotal")
        if self.mem_free_bytes > self.mem_total_bytes:
            raise ValueError("MemFree exceeds MemTotal")
        if self.swap_free_bytes > self.swap_total_bytes:
            raise ValueError("SwapFree exceeds SwapTotal")
        return self


def _check_width(v: int) -> int:
    if v not in PCIE_WIDTHS:
        raise ValueError("PCIe link width must be one of 1, 2, 4, 8, 12, 16, 32")
    return v


PcieWidth = Annotated[int, INTEGRAL, AfterValidator(_check_width)]
LinkSpeedGts = Annotated[float, Field(gt=0.0, le=256.0)]


class PcieLinkPayload(StrictModel):
    card: Annotated[str, Field(pattern=CARD_PATTERN)]
    pci_address: PciAddress | None
    current_speed_gts: LinkSpeedGts | None
    current_width: PcieWidth | None
    max_speed_gts: LinkSpeedGts | None
    max_width: PcieWidth | None


class ThrottleFlag(StrictModel):
    name: ThrottleName
    bit: U64

    @model_validator(mode="after")
    def _bit_matches_name(self) -> Self:
        if self.bit == 0 or self.bit & (self.bit - 1) != 0:
            raise ValueError("bit must be a single power of two")
        if self.name == "UNKNOWN_BIT":
            if self.bit in THROTTLE_NAMES:
                raise ValueError("bit has a known name and must not be UNKNOWN_BIT")
        elif THROTTLE_BITS[self.name] != self.bit:
            raise ValueError("bit does not match flag name")
        return self


def decode_throttle_mask(mask: int) -> tuple[ThrottleFlag, ...]:
    """Return one flag per set bit in ascending bit order. Raises ValueError when out of range."""
    if not 0 <= mask <= U64_MAX:
        raise ValueError("throttle mask out of range")
    flags: list[ThrottleFlag] = []
    for i in range(64):
        bit = 1 << i
        if mask & bit:
            flags.append(ThrottleFlag(name=THROTTLE_NAMES.get(bit, "UNKNOWN_BIT"), bit=bit))
    return tuple(flags)


class GpuMetricsPayload(StrictModel):
    gpu_index: GpuIndex
    uuid: GpuUuid
    name: Annotated[str, Field(min_length=1, max_length=96)]
    pci_bus_id: PciAddress | None
    vram_used_bytes: SafeUInt | None
    vram_total_bytes: SafeUInt | None
    utilization_percent: Annotated[int, INTEGRAL, Field(ge=0, le=100)] | None
    temperature_c: Annotated[int, INTEGRAL, Field(ge=-50, le=150)] | None
    power_draw_mw: SafeUInt | None
    throttle_reasons_mask: U64 | None
    throttle_flags: tuple[ThrottleFlag, ...]

    @model_validator(mode="after")
    def _invariants(self) -> Self:
        if (
            self.vram_used_bytes is not None
            and self.vram_total_bytes is not None
            and self.vram_used_bytes > self.vram_total_bytes
        ):
            raise ValueError("VRAM used exceeds VRAM total")
        expected = () if self.throttle_reasons_mask is None else decode_throttle_mask(
            self.throttle_reasons_mask
        )
        if self.throttle_flags != expected:
            raise ValueError("throttle_flags must equal the decoded throttle_reasons_mask")
        return self


GpuProcessType = Literal["compute", "graphics"]


class GpuProcessEntry(StrictModel):
    pid: PositivePid
    process_type: GpuProcessType
    vram_used_bytes: SafeUInt | None
    name: Annotated[str, Field(max_length=256)] | None
    create_time: NonNegFloat | None
    state: ProcessState


def gpu_process_sort_key(p: GpuProcessEntry) -> tuple[bool, int, int, str]:
    """Order by descending VRAM with unknown values last, then pid, then process type."""
    return (p.vram_used_bytes is None, -(p.vram_used_bytes or 0), p.pid, p.process_type)


class GpuProcessesPayload(StrictModel):
    gpu_index: GpuIndex
    gpu_uuid: GpuUuid
    processes: Annotated[tuple[GpuProcessEntry, ...], Field(max_length=256)]
    truncated: bool

    @model_validator(mode="after")
    def _ordered_unique(self) -> Self:
        keys = [(p.pid, p.process_type) for p in self.processes]
        if len(set(keys)) != len(keys):
            raise ValueError("duplicate (pid, process_type) entry")
        if list(self.processes) != sorted(self.processes, key=gpu_process_sort_key):
            raise ValueError("processes must be ordered by descending VRAM, nulls last")
        return self


class ProcessEntry(StrictModel):
    pid: Pid
    ppid: Pid | None
    name: Annotated[str, Field(max_length=256)] | None
    exe: Annotated[str, Field(max_length=4096)] | None
    state: ProcessState
    nice: NiceValue | None
    cpu_percent: NonNegFloat | None
    create_time: NonNegFloat | None
    is_kernel_thread: bool | None


class ProcessesPayload(StrictModel):
    """Top 64 processes by CPU percent plus every GPU process PID (at most 16 GPUs x 256)."""

    processes: Annotated[tuple[ProcessEntry, ...], Field(max_length=64 + 16 * 256)]

    @model_validator(mode="after")
    def _sorted_unique(self) -> Self:
        pids = [p.pid for p in self.processes]
        if pids != sorted(set(pids)):
            raise ValueError("processes must be unique and sorted by pid")
        return self


class KernelLogEntry(StrictModel):
    timestamp: Timestamp
    priority: Annotated[int, INTEGRAL, Field(ge=0, le=4)]
    message: Annotated[str, Field(max_length=1024)]


class KernelLogPayload(StrictModel):
    entries: Annotated[tuple[KernelLogEntry, ...], Field(max_length=20)]


class WarningPayload(StrictModel):
    source: WarningSource
    source_path: Annotated[str, Field(min_length=1, max_length=4096)]
    error_kind: ErrorKind
    message: Annotated[str, Field(min_length=1, max_length=512)]
    line_no: Annotated[int, INTEGRAL, Field(ge=1, le=MAX_SAFE_INT)] | None = None
    sse_id: Annotated[str, Field(max_length=256)] | None = None
    scope: Literal["session", "client", "local"] = "session"


# ---------------------------------------------------------------------------
# Agent reasoning payloads (agent_reasoning events, from mcp-server or stitch-lab)
# ---------------------------------------------------------------------------

UNIT_NAME_PATTERN: Final = r"^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$"
UNIT_SECTIONS: Final[dict[str, str | None]] = {
    "service": "Service", "socket": "Socket", "mount": "Mount", "slice": "Slice", "scope": "Scope",
    "timer": None, "target": None, "path": None,
}
NICE_UNIT_TYPES: Final = frozenset({"service", "socket", "mount"})

_MEM_BYTES_RE: Final = re.compile(r"([1-9][0-9]{0,19})([KMGT]?)")
_PERCENT_RE: Final = re.compile(r"([1-9][0-9]{0,4})%")
_SUFFIX: Final[dict[str, int]] = {"": 1, "K": 1024, "M": 1024**2, "G": 1024**3, "T": 1024**4}
MEMORY_MAX_MIN: Final = 16 * 1024**2
MEMORY_MAX_MAX: Final = 16 * 1024**4

ToolErrorCode = Literal[
    "validation_error", "telemetry_unavailable", "process_not_found", "critical_process",
    "priority_raise_not_allowed", "current_nice_unknown", "permission_denied",
    "readback_mismatch", "unknown_tool", "internal_error",
]
ReasoningStatus = Literal[
    "ok", "unavailable", "dry_run", "approved", "applied", "simulated_approved", "error"
]


def is_valid_memory_max(v: str) -> bool:
    if v == "infinity":
        return True
    if (percent := _PERCENT_RE.fullmatch(v)) is not None:
        return 1 <= int(percent.group(1)) <= 100
    if (size := _MEM_BYTES_RE.fullmatch(v)) is not None:
        return MEMORY_MAX_MIN <= int(size.group(1)) * _SUFFIX[size.group(2)] <= MEMORY_MAX_MAX
    return False


def is_valid_cpu_quota(v: str) -> bool:
    match = _PERCENT_RE.fullmatch(v)
    return match is not None and 1 <= int(match.group(1)) <= 25_600


def _check_memory_max(v: str) -> str:
    if not is_valid_memory_max(v):
        raise ValueError("MemoryMax must be 16M..16T bytes with optional K/M/G/T, 1%..100%, or infinity")
    return v


def _check_cpu_quota(v: str) -> str:
    if not is_valid_cpu_quota(v):
        raise ValueError("CPUQuota must be an integer percentage from 1% to 25600%")
    return v


def _check_unit_name(v: str) -> str:
    if ".." in v:
        raise ValueError("unit name must not contain '..'")
    if v.startswith("-"):
        raise ValueError("unit name must not start with '-'")
    return v


UnitName = Annotated[
    str, Field(max_length=256, pattern=UNIT_NAME_PATTERN), AfterValidator(_check_unit_name)
]
AtSequence = Annotated[int, INTEGRAL, Field(ge=0, le=MAX_SAFE_INT)] | None


class MemoryMaxDirective(StrictModel):
    name: Literal["MemoryMax"]
    value: Annotated[str, Field(max_length=24), AfterValidator(_check_memory_max)]


class CpuQuotaDirective(StrictModel):
    name: Literal["CPUQuota"]
    value: Annotated[str, Field(max_length=8), AfterValidator(_check_cpu_quota)]


class NiceDirective(StrictModel):
    name: Literal["Nice"]
    value: Annotated[int, INTEGRAL, Field(ge=0, le=19)]


Directive = Annotated[
    Union[MemoryMaxDirective, CpuQuotaDirective, NiceDirective], Field(discriminator="name")
]


class InspectPcieBusArgs(StrictModel):
    at_sequence: AtSequence


class TraceVramHogsArgs(StrictModel):
    at_sequence: AtSequence
    limit: Annotated[int, INTEGRAL, Field(ge=1, le=256)]
    window_samples: Annotated[int, INTEGRAL, Field(ge=2, le=120)]
    growth_threshold_mib: Annotated[int, INTEGRAL, Field(ge=1, le=1_048_576)]


class AuditKernelThrottlingArgs(StrictModel):
    at_sequence: AtSequence


class GenerateSystemdOverrideArgs(StrictModel):
    unit: UnitName
    directives: Annotated[tuple[Directive, ...], Field(min_length=1, max_length=3)]
    confirm: bool

    @model_validator(mode="after")
    def _directives_apply(self) -> Self:
        names = [d.name for d in self.directives]
        if len(set(names)) != len(names):
            raise ValueError("each directive may appear at most once")
        unit_type = self.unit.rsplit(".", 1)[1]
        if UNIT_SECTIONS[unit_type] is None:
            raise ValueError(f"no directive applies to .{unit_type} units")
        if "Nice" in names and unit_type not in NICE_UNIT_TYPES:
            raise ValueError(f"Nice does not apply to .{unit_type} units")
        return self


class ReniceRogueProcessArgs(StrictModel):
    pid: Annotated[int, INTEGRAL, Field(ge=2, le=MAX_PID)]
    nice: Annotated[int, INTEGRAL, Field(ge=0, le=19)]
    confirm: bool


class _ReasoningCommon(StrictModel):
    status: ReasoningStatus
    summary: Annotated[str, Field(min_length=1, max_length=2048)]
    error_code: ToolErrorCode | None
    anchor_sequence: AtSequence
    mode: Mode

    @model_validator(mode="after")
    def _error_code_iff_error(self) -> Self:
        if (self.status == "error") != (self.error_code is not None):
            raise ValueError("error_code must be set exactly when status is 'error'")
        return self


class InspectPcieBusReasoning(_ReasoningCommon):
    tool: Literal["inspect_pcie_bus"]
    input: InspectPcieBusArgs | None


class TraceVramHogsReasoning(_ReasoningCommon):
    tool: Literal["trace_vram_hogs"]
    input: TraceVramHogsArgs | None


class AuditKernelThrottlingReasoning(_ReasoningCommon):
    tool: Literal["audit_kernel_throttling"]
    input: AuditKernelThrottlingArgs | None


class GenerateSystemdOverrideReasoning(_ReasoningCommon):
    tool: Literal["generate_systemd_override"]
    input: GenerateSystemdOverrideArgs | None


class ReniceRogueProcessReasoning(_ReasoningCommon):
    tool: Literal["renice_rogue_process"]
    input: ReniceRogueProcessArgs | None


AgentReasoningPayload = Annotated[
    Union[
        InspectPcieBusReasoning,
        TraceVramHogsReasoning,
        AuditKernelThrottlingReasoning,
        GenerateSystemdOverrideReasoning,
        ReniceRogueProcessReasoning,
    ],
    Field(discriminator="tool"),
]


# ---------------------------------------------------------------------------
# Envelopes
# ---------------------------------------------------------------------------


class _EnvelopeBase(StrictModel):
    ALLOWED_SOURCES: ClassVar[frozenset[str]] = frozenset({"daemon"})

    schema_version: Annotated[str, Field(pattern=SCHEMA_VERSION_PATTERN)]
    session_id: SessionId
    source: Source
    sequence: SafeUInt
    timestamp: Timestamp

    @model_validator(mode="after")
    def _source_allowed(self) -> Self:
        if self.source not in type(self).ALLOWED_SOURCES:
            raise ValueError(f"source {self.source!r} may not emit this event kind")
        return self


class SessionStartEnvelope(_EnvelopeBase):
    kind: Literal["session_start"]
    payload: SessionStartPayload

    @model_validator(mode="after")
    def _sequence_zero(self) -> Self:
        if self.sequence != 0:
            raise ValueError("session_start must have sequence 0")
        return self


class SystemLoadEnvelope(_EnvelopeBase):
    kind: Literal["system_load"]
    payload: SystemLoadPayload


class MemoryEnvelope(_EnvelopeBase):
    kind: Literal["memory"]
    payload: MemoryPayload


class PcieLinkEnvelope(_EnvelopeBase):
    kind: Literal["pcie_link"]
    payload: PcieLinkPayload


class GpuMetricsEnvelope(_EnvelopeBase):
    kind: Literal["gpu_metrics"]
    payload: GpuMetricsPayload


class GpuProcessesEnvelope(_EnvelopeBase):
    kind: Literal["gpu_processes"]
    payload: GpuProcessesPayload


class ProcessesEnvelope(_EnvelopeBase):
    kind: Literal["processes"]
    payload: ProcessesPayload


class KernelLogEnvelope(_EnvelopeBase):
    kind: Literal["kernel_log"]
    payload: KernelLogPayload


class WarningEnvelope(_EnvelopeBase):
    ALLOWED_SOURCES: ClassVar[frozenset[str]] = frozenset({"daemon", "mcp-server", "stitch-lab"})
    kind: Literal["warning"]
    payload: WarningPayload


class AgentReasoningEnvelope(_EnvelopeBase):
    ALLOWED_SOURCES: ClassVar[frozenset[str]] = frozenset({"mcp-server", "stitch-lab"})
    kind: Literal["agent_reasoning"]
    payload: AgentReasoningPayload


EventEnvelope = Annotated[
    Union[
        SessionStartEnvelope,
        SystemLoadEnvelope,
        MemoryEnvelope,
        PcieLinkEnvelope,
        GpuMetricsEnvelope,
        GpuProcessesEnvelope,
        ProcessesEnvelope,
        KernelLogEnvelope,
        WarningEnvelope,
        AgentReasoningEnvelope,
    ],
    Field(discriminator="kind"),
]

ENVELOPE_ADAPTER: Final[TypeAdapter[EventEnvelope]] = TypeAdapter(EventEnvelope)

ENVELOPE_BY_KIND: Final[dict[str, type[_EnvelopeBase]]] = {
    "session_start": SessionStartEnvelope,
    "system_load": SystemLoadEnvelope,
    "memory": MemoryEnvelope,
    "pcie_link": PcieLinkEnvelope,
    "gpu_metrics": GpuMetricsEnvelope,
    "gpu_processes": GpuProcessesEnvelope,
    "processes": ProcessesEnvelope,
    "kernel_log": KernelLogEnvelope,
    "warning": WarningEnvelope,
    "agent_reasoning": AgentReasoningEnvelope,
}


# ---------------------------------------------------------------------------
# Codec
# ---------------------------------------------------------------------------


def encode_event(env: BaseModel) -> str:
    """Serialize one envelope as compact UTF-8 JSON on a single line (no newline)."""
    return ENVELOPE_ADAPTER.dump_json(env).decode("utf-8")


_VERSION_RE: Final = re.compile(r"([0-9]+)\.([0-9]+)")


def _codec_warning(line_no: int, kind: ErrorKind, message: str) -> WarningPayload:
    return WarningPayload(
        source="trace_reader",
        source_path="line",
        error_kind=kind,
        message=truncate_code_points(message, 512),
        line_no=line_no,
        scope="local",
    )


def decode_event_line(line: bytes, line_no: int) -> BaseModel | WarningPayload:
    """Decode one JSONL line into an envelope. Never raises for any input (totality)."""
    if len(line) > MAX_LINE_BYTES:
        return _codec_warning(line_no, "malformed", "line exceeds 1 MiB")
    if not line.strip():
        return _codec_warning(line_no, "empty", "line is empty")
    try:
        text = line.decode("utf-8")
    except UnicodeDecodeError:
        return _codec_warning(line_no, "decode_error", "line is not valid UTF-8")
    try:
        probe = json.loads(text)
    except (ValueError, RecursionError):
        return _codec_warning(line_no, "malformed", "line is not valid JSON")
    if isinstance(probe, dict):
        version = probe.get("schema_version")
        if isinstance(version, str):
            match = _VERSION_RE.fullmatch(version)
            if match is not None and match.group(1) != str(SCHEMA_MAJOR):
                return _codec_warning(line_no, "unsupported_version", f"schema major {match.group(1)}")
    try:
        return ENVELOPE_ADAPTER.validate_json(text)
    except ValidationError as exc:
        first = exc.errors()[0]
        loc = ".".join(str(part) for part in first["loc"])
        return _codec_warning(line_no, "malformed", f"{loc}: {first['msg']}")


# ---------------------------------------------------------------------------
# Snapshot (GET /snapshot)
# ---------------------------------------------------------------------------

HEALTH_SOURCES: Final[tuple[str, ...]] = ("loadavg", "meminfo", "drm", "nvml", "psutil", "journal")


class SourceHealth(StrictModel):
    source: Literal["loadavg", "meminfo", "drm", "nvml", "psutil", "journal"]
    status: Literal["ok", "unavailable"]
    last_warning: WarningEnvelope | None


class Health(StrictModel):
    status: Literal["ok", "degraded"]
    sources: tuple[SourceHealth, ...]

    @model_validator(mode="after")
    def _consistent(self) -> Self:
        if tuple(s.source for s in self.sources) != HEALTH_SOURCES:
            raise ValueError("sources must list every reader once, in fixed order")
        degraded = any(s.status == "unavailable" for s in self.sources)
        if (self.status == "degraded") != degraded:
            raise ValueError("status must be 'degraded' exactly when a source is unavailable")
        return self


class LatestEvents(StrictModel):
    system_load: SystemLoadEnvelope | None
    memory: MemoryEnvelope | None
    pcie_link: tuple[PcieLinkEnvelope, ...]
    gpu_metrics: tuple[GpuMetricsEnvelope, ...]
    gpu_processes: tuple[GpuProcessesEnvelope, ...]
    processes: ProcessesEnvelope | None
    kernel_log: KernelLogEnvelope | None


class Snapshot(StrictModel):
    schema_version: Annotated[str, Field(pattern=SCHEMA_VERSION_PATTERN)]
    session_id: SessionId
    latest_sequence: SafeUInt
    session_start: SessionStartEnvelope
    latest: LatestEvents
    health: Health


# ---------------------------------------------------------------------------
# Schema export (drift check)
# ---------------------------------------------------------------------------

REPO_ROOT: Final = Path(__file__).resolve().parents[3]
SCHEMA_EXPORT_PATH: Final = REPO_ROOT / "shared" / "event-envelope.schema.json"


def export_json_schema(path: Path | None = None) -> Path:
    """Write the Event_Envelope JSON Schema to shared/event-envelope.schema.json.

    Keys are sorted, so the file only changes when the models change. It is used
    as a drift check only, and nothing is generated from it.
    """
    target = path if path is not None else SCHEMA_EXPORT_PATH
    schema = ENVELOPE_ADAPTER.json_schema(mode="serialization")
    text = json.dumps(schema, indent=2, sort_keys=True) + "\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    return target
