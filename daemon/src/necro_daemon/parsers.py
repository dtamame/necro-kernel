"""Pure parsers for telemetry sources. No I/O, and no parser raises for any input.

Each parser returns a validated model or a WarningPayload. Wire rules and
error kinds follow design.md, "Daemon Parsers (pure)".
"""

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final, Literal, cast

from pydantic import ValidationError

from .models import (
    PCIE_WIDTHS,
    PCI_ADDRESS_PATTERN,
    PROCESS_STATES,
    U64_MAX,
    ErrorKind,
    GpuMetricsPayload,
    GpuProcessEntry,
    GpuProcessesPayload,
    KernelLogEntry,
    MemoryPayload,
    PcieLinkPayload,
    ProcessState,
    SystemLoadPayload,
    ThrottleFlag,
    WarningPayload,
    WarningSource,
    decode_throttle_mask,
    gpu_process_sort_key,
    truncate_code_points,
    utc_timestamp,
)

NVML_ERROR_NOT_SUPPORTED: Final = 3
NVML_ERROR_GPU_IS_LOST: Final = 15
MAX_GPU_PROCESS_ENTRIES: Final = 256
MAX_KERNEL_LOG_ENTRIES: Final = 20
KERNEL_LOG_MESSAGE_LIMIT: Final = 1024


def warning(
    source: WarningSource,
    source_path: str,
    error_kind: ErrorKind,
    message: str,
    *,
    line_no: int | None = None,
) -> WarningPayload:
    """Build a session-scoped warning with the message clipped to 512 code points."""
    text = message.strip() or error_kind
    return WarningPayload(
        source=source,
        source_path=truncate_code_points(source_path, 4096) or "unknown",
        error_kind=error_kind,
        message=truncate_code_points(text, 512),
        line_no=line_no,
    )


def _first_error(exc: ValidationError) -> str:
    first = exc.errors()[0]
    return truncate_code_points(str(first["msg"]), 512)


def _decode(raw: bytes, source: WarningSource, source_path: str) -> str | WarningPayload:
    """Strict UTF-8 decode. Empty or whitespace-only content is reported as `empty`."""
    if not raw.strip():
        return warning(source, source_path, "empty", "content is empty")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return warning(source, source_path, "decode_error", "content is not valid UTF-8")


# ---------------------------------------------------------------------------
# /proc/loadavg
# ---------------------------------------------------------------------------

_LOADAVG_RE: Final = re.compile(
    r"([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+) ([0-9]+)/([0-9]+) ([0-9]+)"
)


def parse_loadavg(
    raw: bytes, *, cpu_count: int, source_path: str = "/proc/loadavg"
) -> SystemLoadPayload | WarningPayload:
    text = _decode(raw, "loadavg", source_path)
    if isinstance(text, WarningPayload):
        return text
    body = text[:-1] if text.endswith("\n") else text
    match = _LOADAVG_RE.fullmatch(body)
    if match is None:
        return warning("loadavg", source_path, "malformed", "content does not match /proc/loadavg format")
    try:
        return SystemLoadPayload(
            load1=float(match.group(1)),
            load5=float(match.group(2)),
            load15=float(match.group(3)),
            running=int(match.group(4)),
            total=int(match.group(5)),
            last_pid=int(match.group(6)),
            cpu_count=cpu_count,
        )
    except ValidationError as exc:
        return warning("loadavg", source_path, "out_of_range", _first_error(exc))


# ---------------------------------------------------------------------------
# /proc/meminfo
# ---------------------------------------------------------------------------

REQUIRED_MEMINFO_KEYS: Final = ("MemTotal", "MemFree", "MemAvailable", "SwapTotal", "SwapFree")
_MEMINFO_LINE_RE: Final = re.compile(r"([A-Za-z0-9_()]+):\s+([0-9]+)(?:\s+(kB))?")
_MEMINFO_FIELD: Final[dict[str, str]] = {
    "MemTotal": "mem_total_bytes",
    "MemFree": "mem_free_bytes",
    "MemAvailable": "mem_available_bytes",
    "SwapTotal": "swap_total_bytes",
    "SwapFree": "swap_free_bytes",
}


def parse_meminfo(raw: bytes, *, source_path: str = "/proc/meminfo") -> MemoryPayload | WarningPayload:
    text = _decode(raw, "meminfo", source_path)
    if isinstance(text, WarningPayload):
        return text
    values: dict[str, int] = {}
    for line in text.splitlines():
        key = line.split(":", 1)[0]
        if key not in REQUIRED_MEMINFO_KEYS:
            continue
        match = _MEMINFO_LINE_RE.fullmatch(line)
        # A value without the kB unit is treated as malformed: every required key uses kB.
        if match is None or match.group(3) != "kB":
            return warning("meminfo", source_path, "malformed", f"{key} line is malformed")
        if key in values:
            return warning("meminfo", source_path, "malformed", f"duplicate {key}")
        values[key] = int(match.group(2)) * 1024
    for key in REQUIRED_MEMINFO_KEYS:
        if key not in values:
            return warning("meminfo", source_path, "malformed", f"missing {key}")
    try:
        return MemoryPayload(**{_MEMINFO_FIELD[key]: value for key, value in values.items()})
    except ValidationError as exc:
        return warning("meminfo", source_path, "out_of_range", _first_error(exc))


# ---------------------------------------------------------------------------
# DRM sysfs
# ---------------------------------------------------------------------------

_CARD_DIR_RE: Final = re.compile(r"card[0-9]+")
_SPEED_RE: Final = re.compile(r"([0-9]{1,3}(?:\.[0-9]{1,3})?) GT/s(?: PCIe)?")
_WIDTH_RE: Final = re.compile(r"[0-9]{1,2}")
_PCI_RE: Final = re.compile(r"([0-9a-fA-F]{4,8}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})\.([0-7])")
_PCI_CHECK_RE: Final = re.compile(PCI_ADDRESS_PATTERN)


def is_card_dir(name: str) -> bool:
    """True for `card<N>` and false for connector entries such as `card0-DP-1`."""
    return _CARD_DIR_RE.fullmatch(name) is not None


def parse_link_speed(raw: bytes, *, source_path: str) -> float | None | WarningPayload:
    """Return GT/s, None for an unknown speed (no warning), or a warning."""
    text = _decode(raw, "drm", source_path)
    if isinstance(text, WarningPayload):
        return text
    value = text.strip()
    if value in ("Unknown", "Unknown speed"):
        return None
    match = _SPEED_RE.fullmatch(value)
    if match is None:
        return warning("drm", source_path, "malformed", "link speed format not recognized")
    speed = float(match.group(1))
    if not 0.0 < speed <= 256.0:
        return warning("drm", source_path, "out_of_range", "link speed outside (0, 256] GT/s")
    return speed


def parse_link_width(raw: bytes, *, source_path: str) -> int | WarningPayload:
    text = _decode(raw, "drm", source_path)
    if isinstance(text, WarningPayload):
        return text
    value = text.strip()
    if _WIDTH_RE.fullmatch(value) is None:
        return warning("drm", source_path, "malformed", "link width is not a decimal integer")
    width = int(value)
    if width not in PCIE_WIDTHS:
        return warning("drm", source_path, "out_of_range", "link width not in {1,2,4,8,12,16,32}")
    return width


def normalize_pci_address(raw: str) -> str | None:
    """Convert DDDD:BB:DD.F or NVML's DDDDDDDD:BB:DD.F to DDDD:bb:dd.f, or None."""
    match = _PCI_RE.fullmatch(raw.strip())
    if match is None:
        return None
    candidate = (
        f"{match.group(1)[-4:].lower()}:{match.group(2).lower()}:"
        f"{match.group(3).lower()}.{match.group(4)}"
    )
    return candidate if _PCI_CHECK_RE.fullmatch(candidate) else None


# ---------------------------------------------------------------------------
# /proc/<pid>/stat and process status
# ---------------------------------------------------------------------------

PF_KTHREAD: Final = 0x00200000
_UINT_TOKEN_RE: Final = re.compile(r"[0-9]{1,10}")


def parse_proc_stat_flags(raw: bytes, *, source_path: str) -> int | WarningPayload:
    """Return the flags field (field 9) of /proc/<pid>/stat."""
    text = _decode(raw, "psutil", source_path)
    if isinstance(text, WarningPayload):
        return text
    close = text.rfind(")")
    if close < 0:
        return warning("psutil", source_path, "malformed", "missing comm terminator")
    fields = text[close + 1 :].split()
    # fields[0] is field 3 (state), so field 9 (flags) is at index 6.
    if len(fields) < 7 or _UINT_TOKEN_RE.fullmatch(fields[6]) is None:
        return warning("psutil", source_path, "malformed", "flags field missing or not numeric")
    flags = int(fields[6])
    if flags > 0xFFFFFFFF:
        return warning("psutil", source_path, "out_of_range", "flags field exceeds 32 bits")
    return flags


def map_process_status(raw: str) -> ProcessState:
    """Map a psutil status string to ProcessState. Unknown strings map to `unknown`."""
    candidate = raw.replace("-", "_")
    if candidate in PROCESS_STATES:
        return cast(ProcessState, candidate)
    return "unknown"


# ---------------------------------------------------------------------------
# Throttle reasons
# ---------------------------------------------------------------------------


def encode_throttle_flags(flags: Sequence[ThrottleFlag]) -> int:
    mask = 0
    for flag in flags:
        mask |= flag.bit
    return mask


def decode_throttle_reasons(raw: object, *, source_path: str) -> tuple[ThrottleFlag, ...] | WarningPayload:
    if isinstance(raw, bool) or not isinstance(raw, int):
        return warning("nvml", source_path, "out_of_range", "throttle reasons must be an unsigned integer")
    if raw < 0 or raw > U64_MAX:
        return warning("nvml", source_path, "out_of_range", "throttle reasons outside 0..2^64-1")
    return decode_throttle_mask(raw)


# ---------------------------------------------------------------------------
# NVML normalization
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RawGpuProcess:
    pid: int
    process_type: Literal["compute", "graphics"]
    used_gpu_memory: int | None


@dataclass(frozen=True, slots=True)
class RawGpu:
    """Raw NVML values for one GPU. None means the query failed or the value was absent."""

    index: int
    uuid: str | None
    name: str | None
    pci_bus_id: str | None
    vram_used: int | None
    vram_total: int | None
    utilization: int | None
    temperature: int | None
    power_mw: int | None
    throttle_mask: int | None
    processes: tuple[RawGpuProcess, ...]
    query_errors: tuple[tuple[str, int], ...]


@dataclass(frozen=True, slots=True)
class ProcInfo:
    name: str | None
    create_time: float | None
    state: ProcessState


UNKNOWN_PROC: Final = ProcInfo(name=None, create_time=None, state="unknown")


def gpu_is_lost(raw: RawGpu) -> bool:
    return any(code == NVML_ERROR_GPU_IS_LOST for _, code in raw.query_errors)


def normalize_gpu_metrics(
    raw: RawGpu, *, source_path: str = "nvml"
) -> tuple[GpuMetricsPayload | None, tuple[WarningPayload, ...]]:
    warnings: list[WarningPayload] = []
    for metric, code in raw.query_errors:
        if code == NVML_ERROR_NOT_SUPPORTED:
            warnings.append(warning("nvml", source_path, "not_supported", f"{metric} not supported"))
        else:
            warnings.append(
                warning("nvml", source_path, "source_unavailable", f"NVML {metric} query failed ({code})")
            )
    if raw.uuid is None:
        warnings.append(warning("nvml", source_path, "malformed", "GPU UUID unavailable"))
        return None, tuple(warnings)
    try:
        payload = GpuMetricsPayload(
            gpu_index=raw.index,
            uuid=raw.uuid,
            name=truncate_code_points(raw.name or "unknown", 96),
            pci_bus_id=normalize_pci_address(raw.pci_bus_id) if raw.pci_bus_id else None,
            vram_used_bytes=raw.vram_used,
            vram_total_bytes=raw.vram_total,
            utilization_percent=raw.utilization,
            temperature_c=raw.temperature,
            power_draw_mw=raw.power_mw,
            throttle_reasons_mask=raw.throttle_mask,
            throttle_flags=(
                decode_throttle_mask(raw.throttle_mask) if raw.throttle_mask is not None else ()
            ),
        )
    except (ValidationError, ValueError) as exc:
        message = _first_error(exc) if isinstance(exc, ValidationError) else str(exc)
        warnings.append(warning("nvml", source_path, "out_of_range", message))
        return None, tuple(warnings)
    return payload, tuple(warnings)


def normalize_gpu_processes(
    *,
    gpu_index: int,
    gpu_uuid: str,
    processes: Sequence[RawGpuProcess],
    infos: Mapping[int, ProcInfo],
    source_path: str = "nvml",
) -> tuple[GpuProcessesPayload | None, tuple[WarningPayload, ...]]:
    warnings: list[WarningPayload] = []
    seen: set[tuple[int, str]] = set()
    entries: list[GpuProcessEntry] = []
    for proc in processes:
        key = (proc.pid, proc.process_type)
        if key in seen:
            continue
        seen.add(key)
        info = infos.get(proc.pid, UNKNOWN_PROC)
        try:
            entries.append(
                GpuProcessEntry(
                    pid=proc.pid,
                    process_type=proc.process_type,
                    vram_used_bytes=proc.used_gpu_memory,
                    name=None if info.name is None else truncate_code_points(info.name, 256),
                    create_time=info.create_time,
                    state=info.state,
                )
            )
        except ValidationError as exc:
            warnings.append(warning("nvml", source_path, "out_of_range", _first_error(exc)))
    entries.sort(key=gpu_process_sort_key)
    try:
        payload = GpuProcessesPayload(
            gpu_index=gpu_index,
            gpu_uuid=gpu_uuid,
            processes=tuple(entries[:MAX_GPU_PROCESS_ENTRIES]),
            truncated=len(entries) > MAX_GPU_PROCESS_ENTRIES,
        )
    except ValidationError as exc:
        warnings.append(warning("nvml", source_path, "out_of_range", _first_error(exc)))
        return None, tuple(warnings)
    return payload, tuple(warnings)


# ---------------------------------------------------------------------------
# journalctl -o json output
# ---------------------------------------------------------------------------

_JOURNAL_TS_RE: Final = re.compile(r"[0-9]{1,18}")
_JOURNAL_PRIORITY_RE: Final = re.compile(r"[0-4]")


def _journal_entry(line: str) -> tuple[KernelLogEntry | None, str]:
    try:
        obj = json.loads(line)
    except (ValueError, RecursionError):
        return None, "not valid JSON"
    if not isinstance(obj, dict):
        return None, "not a JSON object"
    ts_raw = obj.get("__REALTIME_TIMESTAMP")
    prio_raw = obj.get("PRIORITY")
    message = obj.get("MESSAGE")
    if not isinstance(ts_raw, str) or _JOURNAL_TS_RE.fullmatch(ts_raw) is None:
        return None, "missing or invalid __REALTIME_TIMESTAMP"
    if not isinstance(prio_raw, str) or _JOURNAL_PRIORITY_RE.fullmatch(prio_raw) is None:
        return None, "missing or invalid PRIORITY"
    if not isinstance(message, str):
        return None, "MESSAGE is not text"
    try:
        moment = datetime.fromtimestamp(int(ts_raw) / 1_000_000, tz=UTC)
    except (OverflowError, OSError, ValueError):
        return None, "timestamp out of range"
    try:
        entry = KernelLogEntry(
            timestamp=utc_timestamp(moment),
            priority=int(prio_raw),
            message=truncate_code_points(message, KERNEL_LOG_MESSAGE_LIMIT),
        )
    except ValidationError as exc:
        return None, _first_error(exc)
    return entry, ""


def parse_journal_json(
    raw: bytes, *, source_path: str = "journalctl"
) -> tuple[tuple[KernelLogEntry, ...], tuple[WarningPayload, ...]]:
    """Parse one JSON object per line. Bad lines become warnings and are skipped."""
    if not raw.strip():
        return (), ()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return (), (warning("journal", source_path, "decode_error", "journal output is not valid UTF-8"),)
    entries: list[KernelLogEntry] = []
    warnings: list[WarningPayload] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        entry, problem = _journal_entry(line)
        if entry is None:
            warnings.append(
                warning("journal", source_path, "malformed", f"line skipped: {problem}", line_no=line_no)
            )
        else:
            entries.append(entry)
    if len(entries) > MAX_KERNEL_LOG_ENTRIES:
        warnings.append(warning("journal", source_path, "out_of_range", "more than 20 entries; kept the first 20"))
        entries = entries[:MAX_KERNEL_LOG_ENTRIES]
    return tuple(entries), tuple(warnings)
