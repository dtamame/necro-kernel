"""Telemetry_Source_Readers (I/O only) and the Collector thread.

Readers return raw bytes or raw NVML/psutil values. Parsers in `parsers.py`
turn them into validated models. Every reader failure becomes a
WarningPayload, and the cycle continues with the next source.
"""

import logging
import math
import re
import shutil
import subprocess
import threading
import time
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Final, Literal, Protocol, cast

import psutil
from pydantic import ValidationError

from .models import (
    EPOCH_TIMESTAMP,
    ErrorKind,
    GpuMetricsPayload,
    GpuProcessesPayload,
    KernelLogEntry,
    KernelLogPayload,
    MemoryPayload,
    PcieLinkPayload,
    ProcessEntry,
    ProcessesPayload,
    ProcessState,
    SystemLoadPayload,
    WarningPayload,
    WarningSource,
    truncate_code_points,
    utc_timestamp,
)
from .parsers import (
    NVML_ERROR_GPU_IS_LOST,
    PF_KTHREAD,
    ProcInfo,
    RawGpu,
    RawGpuProcess,
    gpu_is_lost,
    is_card_dir,
    map_process_status,
    normalize_gpu_metrics,
    normalize_gpu_processes,
    normalize_pci_address,
    parse_journal_json,
    parse_link_speed,
    parse_link_width,
    parse_loadavg,
    parse_meminfo,
    parse_proc_stat_flags,
    warning,
)

PROC_ROOT: Final = Path("/proc")
DRM_ROOT: Final = Path("/sys/class/drm")
MAX_GPUS: Final = 16
NVML_RETRY_S: Final = 30.0
JOURNAL_POLL_S: Final = 10.0
JOURNAL_TIMEOUT_S: Final = 2.0
JOURNAL_ARGS: Final = ("-k", "-p", "warning", "-n", "20", "-o", "json", "--no-pager", "-q")
MAX_JOURNAL_OUTPUT: Final = 1_048_576
NVML_TEMPERATURE_GPU: Final = 0
TOP_PROCESS_COUNT: Final = 64
PROCESS_NAME_LIMIT: Final = 256
PROCESS_EXE_LIMIT: Final = 4096
_PERMISSION_HINT: Final = re.compile(r"permission|insufficient|not permitted|access denied", re.IGNORECASE)

type SamplePayload = (
    SystemLoadPayload
    | MemoryPayload
    | PcieLinkPayload
    | GpuMetricsPayload
    | GpuProcessesPayload
    | ProcessesPayload
    | KernelLogPayload
    | WarningPayload
)


@dataclass(frozen=True, slots=True)
class Emission:
    """One payload to publish. All payloads from one cycle share one timestamp."""

    payload: SamplePayload
    timestamp: str


@dataclass(frozen=True, slots=True)
class SourceOk:
    """A source produced a successful payload. Clears its warning rate-limit state."""

    source: WarningSource


type SinkItem = Emission | SourceOk
type RunProcess = Callable[..., subprocess.CompletedProcess[bytes]]


class NvmlUnavailable(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class NvmlQueryError(Exception):
    def __init__(self, metric: str, code: int) -> None:
        super().__init__(f"{metric} failed with NVML code {code}")
        self.metric = metric
        self.code = code


class _PciInfo(Protocol):
    busId: bytes | str


class _MemoryInfo(Protocol):
    used: int
    total: int


class _Utilization(Protocol):
    gpu: int


class _NvmlProcess(Protocol):
    pid: int
    usedGpuMemory: int | None


class NvmlModule(Protocol):
    """The subset of the pynvml module that the daemon uses. Tests supply a fake."""

    NVMLError: type[Exception]

    def nvmlInit(self) -> None: ...
    def nvmlShutdown(self) -> None: ...
    def nvmlDeviceGetCount(self) -> int: ...
    def nvmlDeviceGetHandleByIndex(self, index: int) -> object: ...
    def nvmlDeviceGetUUID(self, handle: object) -> bytes | str: ...
    def nvmlDeviceGetName(self, handle: object) -> bytes | str: ...
    def nvmlDeviceGetPciInfo(self, handle: object) -> _PciInfo: ...
    def nvmlDeviceGetMemoryInfo(self, handle: object) -> _MemoryInfo: ...
    def nvmlDeviceGetUtilizationRates(self, handle: object) -> _Utilization: ...
    def nvmlDeviceGetTemperature(self, handle: object, sensor: int) -> int: ...
    def nvmlDeviceGetPowerUsage(self, handle: object) -> int: ...
    def nvmlDeviceGetCurrentClocksEventReasons(self, handle: object) -> int: ...
    def nvmlDeviceGetCurrentClocksThrottleReasons(self, handle: object) -> int: ...
    def nvmlDeviceGetComputeRunningProcesses(self, handle: object) -> list[_NvmlProcess]: ...
    def nvmlDeviceGetGraphicsRunningProcesses(self, handle: object) -> list[_NvmlProcess]: ...


def load_nvml() -> NvmlModule | NvmlUnavailable:
    """Import pynvml. An import failure is reported, never raised."""
    try:
        import pynvml
    except ImportError as exc:
        return NvmlUnavailable(f"pynvml cannot be imported: {exc}")
    return cast(NvmlModule, pynvml)


def _error_code(exc: Exception) -> int:
    value = getattr(exc, "value", -1)
    return value if isinstance(value, int) else -1


def _as_text(value: bytes | str | None) -> str | None:
    if isinstance(value, bytes):
        try:
            value = value.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(value, str):
        return value.rstrip("\x00")
    return None


def _optional_int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


class NvmlSession:
    """Queries inside one initialized NVML lifetime. Created only by NvmlAdapter.session()."""

    def __init__(self, nvml: NvmlModule) -> None:
        self._nvml = nvml

    def gpu_count(self) -> int:
        try:
            return int(self._nvml.nvmlDeviceGetCount())
        except self._nvml.NVMLError as exc:
            raise NvmlQueryError("device_count", _error_code(exc)) from exc

    def _try[T](self, metric: str, errors: list[tuple[str, int]], query: Callable[[], T]) -> T | None:
        try:
            return query()
        except self._nvml.NVMLError as exc:
            errors.append((metric, _error_code(exc)))
            return None

    def _throttle_mask(self, handle: object, errors: list[tuple[str, int]]) -> int | None:
        def read() -> int:
            try:
                query = self._nvml.nvmlDeviceGetCurrentClocksEventReasons
            except AttributeError:
                query = self._nvml.nvmlDeviceGetCurrentClocksThrottleReasons
            return int(query(handle))

        return self._try("throttle_reasons", errors, read)

    def read_gpu(self, index: int) -> RawGpu:
        errors: list[tuple[str, int]] = []
        handle = self._try("handle", errors, lambda: self._nvml.nvmlDeviceGetHandleByIndex(index))
        if handle is None:
            return RawGpu(
                index=index, uuid=None, name=None, pci_bus_id=None, vram_used=None, vram_total=None,
                utilization=None, temperature=None, power_mw=None, throttle_mask=None,
                processes=(), query_errors=tuple(errors),
            )
        uuid = _as_text(self._try("uuid", errors, lambda: self._nvml.nvmlDeviceGetUUID(handle)))
        name = _as_text(self._try("name", errors, lambda: self._nvml.nvmlDeviceGetName(handle)))
        pci = self._try("pci", errors, lambda: self._nvml.nvmlDeviceGetPciInfo(handle))
        pci_bus = _as_text(pci.busId) if pci is not None else None
        memory = self._try("memory", errors, lambda: self._nvml.nvmlDeviceGetMemoryInfo(handle))
        util = self._try("utilization", errors, lambda: self._nvml.nvmlDeviceGetUtilizationRates(handle))
        temperature = self._try(
            "temperature", errors, lambda: self._nvml.nvmlDeviceGetTemperature(handle, NVML_TEMPERATURE_GPU)
        )
        power = self._try("power", errors, lambda: self._nvml.nvmlDeviceGetPowerUsage(handle))
        throttle = self._throttle_mask(handle, errors)
        compute = self._try(
            "compute_processes", errors, lambda: self._nvml.nvmlDeviceGetComputeRunningProcesses(handle)
        ) or []
        graphics = self._try(
            "graphics_processes", errors, lambda: self._nvml.nvmlDeviceGetGraphicsRunningProcesses(handle)
        ) or []
        processes = tuple(
            [RawGpuProcess(p.pid, "compute", _optional_int(p.usedGpuMemory)) for p in compute]
            + [RawGpuProcess(p.pid, "graphics", _optional_int(p.usedGpuMemory)) for p in graphics]
        )
        return RawGpu(
            index=index,
            uuid=uuid,
            name=name,
            pci_bus_id=pci_bus,
            vram_used=memory.used if memory is not None else None,
            vram_total=memory.total if memory is not None else None,
            utilization=util.gpu if util is not None else None,
            temperature=temperature,
            power_mw=power,
            throttle_mask=throttle,
            processes=processes,
            query_errors=tuple(errors),
        )


class NvmlAdapter:
    """Owns the NVML lifetime. Every successful nvmlInit is paired with nvmlShutdown in `finally`."""

    def __init__(self, nvml: NvmlModule, log: logging.Logger) -> None:
        self._nvml = nvml
        self._log = log

    @contextmanager
    def session(self) -> Iterator[NvmlSession]:
        try:
            self._nvml.nvmlInit()
        except self._nvml.NVMLError as exc:
            raise NvmlUnavailable(f"nvmlInit failed: {exc}") from exc
        try:
            yield NvmlSession(self._nvml)
        finally:
            self._guarded_shutdown()

    def _guarded_shutdown(self) -> None:
        try:
            self._nvml.nvmlShutdown()
        except Exception as exc:  # noqa: BLE001 - shutdown must never mask an in-flight exception
            self._log.warning("nvmlShutdown failed: %r", exc)


@dataclass(frozen=True, slots=True)
class TickDecision:
    next_at: float
    skipped: int


class TickScheduler:
    """Fixed-tick schedule over a monotonic clock. Tick n is at origin + n * interval."""

    def __init__(self, origin: float, interval_s: float) -> None:
        if interval_s <= 0:
            raise ValueError("interval must be positive")
        self._origin = origin
        self._interval = interval_s
        self._index = 0

    def after_cycle(self, now: float) -> TickDecision:
        last_passed = math.floor((now - self._origin) / self._interval)
        skipped = max(0, last_passed - self._index)
        next_index = max(last_passed, self._index) + 1
        self._index = next_index
        return TickDecision(next_at=self._origin + next_index * self._interval, skipped=skipped)


def lookup_process(pid: int) -> ProcInfo:
    """Read name, creation time, and state from psutil. Missing or denied processes are reported as states."""
    try:
        proc = psutil.Process(pid)
        name = proc.name()
        create_time = float(proc.create_time())
        state = map_process_status(proc.status())
    except psutil.ZombieProcess:
        return ProcInfo(name=None, create_time=None, state="zombie")
    except psutil.NoSuchProcess:
        return ProcInfo(name=None, create_time=None, state="absent")
    except psutil.AccessDenied:
        return ProcInfo(name=None, create_time=None, state="unknown")
    return ProcInfo(name=truncate_code_points(name, 256), create_time=create_time, state=state)


def read_raw(path: Path, source: WarningSource, *, missing_kind: ErrorKind = "not_found") -> bytes | WarningPayload:
    """Read a file's bytes. Each OS failure is converted into a warning."""
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return warning(source, str(path), missing_kind, "file does not exist")
    except PermissionError:
        return warning(source, str(path), "permission_denied", "permission denied")
    except OSError as exc:
        return warning(source, str(path), "os_error", f"read failed: {exc.strerror or type(exc).__name__}")


def poll_kernel_log(
    executable: str, run: RunProcess
) -> tuple[tuple[KernelLogEntry, ...] | None, tuple[WarningPayload, ...]]:
    """Run journalctl with a fixed argument array and no shell.

    Returns (entries, warnings). `entries` is None when the poll failed and the
    previous kernel_log state should be kept.
    """
    argv = [executable, *JOURNAL_ARGS]
    try:
        done = run(
            argv,
            capture_output=True,
            timeout=JOURNAL_TIMEOUT_S,
            check=False,
            shell=False,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        return None, (warning("journal", executable, "timeout", "journalctl did not finish within 2 seconds"),)
    except FileNotFoundError:
        return None, (warning("journal", executable, "source_unavailable", "journalctl not found"),)
    except PermissionError:
        return None, (warning("journal", executable, "permission_denied", "permission denied"),)
    except OSError as exc:
        return None, (warning("journal", executable, "os_error", f"cannot run journalctl: {exc.strerror}"),)
    if len(done.stdout) > MAX_JOURNAL_OUTPUT:
        return None, (warning("journal", executable, "malformed", "journalctl output exceeds 1 MiB"),)
    stderr = truncate_code_points(done.stderr.decode("utf-8", errors="replace"), 512)
    if done.returncode != 0:
        kind: ErrorKind = "permission_denied" if _PERMISSION_HINT.search(stderr) else "os_error"
        message = stderr.strip() or f"journalctl exited with status {done.returncode}"
        return None, (warning("journal", executable, kind, message),)
    extra: list[WarningPayload] = []
    if _PERMISSION_HINT.search(stderr):
        extra.append(warning("journal", executable, "permission_denied", stderr))
    entries, parse_warnings = parse_journal_json(done.stdout, source_path=executable)
    return entries, (*extra, *parse_warnings)


def _validation_message(exc: ValidationError) -> str:
    return truncate_code_points(str(exc.errors()[0]["msg"]), 512)


@dataclass(frozen=True, slots=True)
class ProcessSample:
    """One process read from psutil. A field that could not be read is None."""

    pid: int
    ppid: int | None
    name: str | None
    exe: str | None
    state: ProcessState
    nice: int | None
    cpu_percent: float | None
    create_time: float | None
    is_kernel_thread: bool | None


def _cpu_rank(sample: ProcessSample) -> tuple[bool, float, int]:
    """Sort key: highest CPU first, unknown CPU last, then lower PID first."""
    if sample.cpu_percent is None:
        return (True, 0.0, sample.pid)
    return (False, -sample.cpu_percent, sample.pid)


def build_process_entries(
    samples: Sequence[ProcessSample],
    gpu_pids: Collection[int],
    *,
    top_n: int = TOP_PROCESS_COUNT,
) -> ProcessesPayload:
    """Select the processes for one `processes` event. Pure: no I/O and no psutil.

    The selection is the `top_n` processes by CPU percent, plus every sampled
    process whose PID is in `gpu_pids`, so each GPU PID can be a renice target.
    A duplicate PID keeps its first sample. The result is sorted by PID.
    Raises pydantic.ValidationError when a sample is out of range.
    """
    unique: dict[int, ProcessSample] = {}
    for sample in samples:
        unique.setdefault(sample.pid, sample)
    chosen = {sample.pid for sample in sorted(unique.values(), key=_cpu_rank)[:top_n]}
    chosen.update(pid for pid in gpu_pids if pid in unique)
    entries: list[ProcessEntry] = []
    for pid in sorted(chosen):
        sample = unique[pid]
        entries.append(
            ProcessEntry(
                pid=sample.pid,
                ppid=sample.ppid,
                name=sample.name,
                exe=sample.exe,
                state=sample.state,
                nice=sample.nice,
                cpu_percent=sample.cpu_percent,
                create_time=sample.create_time,
                is_kernel_thread=sample.is_kernel_thread,
            )
        )
    return ProcessesPayload(processes=tuple(entries))


def _denied_to_none[T](read: Callable[[], T]) -> T | None:
    """Call a psutil accessor. AccessDenied means the field is unreadable, so the result is None."""
    try:
        return read()
    except psutil.AccessDenied:
        return None


def _finite_cpu(value: float | None) -> float | None:
    if value is None or not math.isfinite(value):
        return None
    return max(0.0, value)


class Collector:
    """Samples every source once per tick and sends the results to `sink`.

    `sink` receives Emission and SourceOk items. It runs on the Collector thread,
    so the caller must hand items to the event loop thread.
    """

    def __init__(
        self,
        *,
        sink: Callable[[SinkItem], None],
        interval_s: float,
        cpu_count: int,
        journal_executable: str | None,
        proc_root: Path = PROC_ROOT,
        drm_root: Path = DRM_ROOT,
        nvml_loader: Callable[[], NvmlModule | NvmlUnavailable] = load_nvml,
        run_process: RunProcess = subprocess.run,
        monotonic: Callable[[], float] = time.monotonic,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
        log: logging.Logger | None = None,
    ) -> None:
        self._sink = sink
        self._interval_s = interval_s
        self._cpu_count = cpu_count
        self._journal_executable = journal_executable
        self._proc_root = proc_root
        self._drm_root = drm_root
        self._nvml_loader = nvml_loader
        self._run_process = run_process
        self._monotonic = monotonic
        self._now = now
        self._log = log or logging.getLogger("necro_daemon.collector")
        self._ts = EPOCH_TIMESTAMP
        self._last_journal: tuple[KernelLogEntry, ...] | None = None
        self._next_journal_at = float("-inf")
        self._gpu_pids: set[int] = set()
        self._process_cache: dict[tuple[int, float], psutil.Process] = {}

    # -- emission helpers -------------------------------------------------

    def _emit(self, payload: SamplePayload) -> None:
        self._sink(Emission(payload=payload, timestamp=self._ts))

    def _ok(self, source: WarningSource) -> None:
        self._sink(SourceOk(source=source))

    def _warn(self, source: WarningSource, path: str, kind: ErrorKind, message: str) -> None:
        self._emit(warning(source, path, kind, message))

    def _deliver(self, source: WarningSource, result: SamplePayload) -> None:
        self._emit(result)
        if not isinstance(result, WarningPayload):
            self._ok(source)

    def _safely[T](self, source: WarningSource, path: str, fn: Callable[[], T], default: T) -> T:
        """Run one source. Expected I/O and parse errors become warnings; the cycle continues."""
        try:
            return fn()
        except (OSError, ValueError, psutil.Error, NvmlQueryError) as exc:
            self._warn(source, path, "source_unavailable", f"{type(exc).__name__}: {exc}")
            return default

    # -- sources ------------------------------------------------------------

    def _sample_loadavg(self) -> None:
        path = self._proc_root / "loadavg"
        raw = read_raw(path, "loadavg")
        result = (
            raw
            if isinstance(raw, WarningPayload)
            else parse_loadavg(raw, cpu_count=self._cpu_count, source_path=str(path))
        )
        self._deliver("loadavg", result)

    def _sample_meminfo(self) -> None:
        path = self._proc_root / "meminfo"
        raw = read_raw(path, "meminfo")
        result = raw if isinstance(raw, WarningPayload) else parse_meminfo(raw, source_path=str(path))
        self._deliver("meminfo", result)

    def _read_field[T](self, path: Path, parse: Callable[[bytes], T | WarningPayload]) -> T | WarningPayload:
        raw = read_raw(path, "drm", missing_kind="source_unavailable")
        return raw if isinstance(raw, WarningPayload) else parse(raw)

    def _sample_card(self, card: str) -> bool:
        device = self._drm_root / card / "device"
        try:
            pci_name = device.resolve(strict=True).name
        except OSError:
            pci_name = ""
        pci_address = normalize_pci_address(pci_name) if pci_name else None
        speed_cur = device / "current_link_speed"
        width_cur = device / "current_link_width"
        speed_max = device / "max_link_speed"
        width_max = device / "max_link_width"
        results = (
            self._read_field(speed_cur, lambda b: parse_link_speed(b, source_path=str(speed_cur))),
            self._read_field(width_cur, lambda b: parse_link_width(b, source_path=str(width_cur))),
            self._read_field(speed_max, lambda b: parse_link_speed(b, source_path=str(speed_max))),
            self._read_field(width_max, lambda b: parse_link_width(b, source_path=str(width_max))),
        )
        for result in results:
            if isinstance(result, WarningPayload):
                self._emit(result)
        if all(isinstance(result, WarningPayload) for result in results):
            return False
        cur_speed, cur_width, max_speed, max_width = (
            None if isinstance(result, WarningPayload) else result for result in results
        )
        try:
            payload = PcieLinkPayload(
                card=card,
                pci_address=pci_address,
                current_speed_gts=cur_speed,
                current_width=cur_width,
                max_speed_gts=max_speed,
                max_width=max_width,
            )
        except ValidationError as exc:
            self._warn("drm", str(device), "out_of_range", _validation_message(exc))
            return False
        self._emit(payload)
        return True

    def _sample_drm(self) -> None:
        root = self._drm_root
        try:
            names = [entry.name for entry in root.iterdir()]
        except FileNotFoundError:
            self._warn("drm", str(root), "source_unavailable", "DRM sysfs directory does not exist")
            return
        except PermissionError:
            self._warn("drm", str(root), "permission_denied", "permission denied listing DRM sysfs")
            return
        except OSError as exc:
            self._warn("drm", str(root), "os_error", f"cannot list DRM sysfs: {exc.strerror}")
            return
        cards = sorted(name for name in names if is_card_dir(name))
        if not cards:
            self._warn("drm", str(root), "source_unavailable", "no card<N> entries under DRM sysfs")
            return
        delivered = [self._sample_card(card) for card in cards]
        if any(delivered):
            self._ok("drm")

    def _sample_nvml(self, session: NvmlSession) -> bool:
        """Sample every GPU. Returns True when the GPU was lost and NVML must be re-initialized."""
        try:
            count = session.gpu_count()
        except NvmlQueryError as exc:
            self._warn("nvml", "nvml", "source_unavailable", f"device count query failed (NVML {exc.code})")
            return exc.code == NVML_ERROR_GPU_IS_LOST
        if count == 0:
            self._warn("nvml", "nvml", "source_unavailable", "NVML reports no GPUs")
            return False
        if count > MAX_GPUS:
            self._warn("nvml", "nvml", "out_of_range", f"{count} GPUs found; sampling the first {MAX_GPUS}")
        any_metrics = False
        for index in range(min(count, MAX_GPUS)):
            raw: RawGpu = session.read_gpu(index)
            self._gpu_pids.update(p.pid for p in raw.processes)
            path = f"nvml:gpu{index}"
            metrics, warnings = normalize_gpu_metrics(raw, source_path=path)
            for item in warnings:
                self._emit(item)
            if metrics is not None:
                self._emit(metrics)
                any_metrics = True
            if raw.uuid is not None:
                infos: Mapping[int, ProcInfo] = {p.pid: lookup_process(p.pid) for p in raw.processes}
                procs, proc_warnings = normalize_gpu_processes(
                    gpu_index=index,
                    gpu_uuid=raw.uuid,
                    processes=raw.processes,
                    infos=infos,
                    source_path=path,
                )
                for item in proc_warnings:
                    self._emit(item)
                if procs is not None:
                    self._emit(procs)
            if gpu_is_lost(raw):
                return True
        if any_metrics:
            self._ok("nvml")
        return False

    def _sample_journal(self) -> None:
        self._next_journal_at = self._monotonic() + JOURNAL_POLL_S
        if self._journal_executable is None:
            self._warn("journal", "journalctl", "source_unavailable", "journalctl executable not found")
            return
        entries, warnings = poll_kernel_log(self._journal_executable, self._run_process)
        for item in warnings:
            self._emit(item)
        if entries is None:
            return
        self._ok("journal")
        if entries != self._last_journal:
            self._last_journal = entries
            self._emit(KernelLogPayload(entries=entries))

    # -- processes ----------------------------------------------------------

    def _read_is_kernel_thread(self, pid: int) -> bool | None:
        """Read PF_KTHREAD from /proc/<pid>/stat. A failure gives None and no warning, because it is per process."""
        path = self._proc_root / str(pid) / "stat"
        raw = read_raw(path, "psutil")
        if isinstance(raw, WarningPayload):
            return None
        flags = parse_proc_stat_flags(raw, source_path=str(path))
        if isinstance(flags, WarningPayload):
            return None
        return bool(flags & PF_KTHREAD)

    def _zombie_sample(self, pid: int) -> ProcessSample:
        return ProcessSample(
            pid=pid,
            ppid=None,
            name=None,
            exe=None,
            state="zombie",
            nice=None,
            cpu_percent=None,
            create_time=None,
            is_kernel_thread=self._read_is_kernel_thread(pid),
        )

    def _describe_process(self, pid: int, proc: psutil.Process, create_time: float) -> ProcessSample:
        name = _denied_to_none(proc.name)
        exe = _denied_to_none(proc.exe)
        status = _denied_to_none(proc.status)
        return ProcessSample(
            pid=pid,
            ppid=_denied_to_none(proc.ppid),
            name=None if name is None else truncate_code_points(name, PROCESS_NAME_LIMIT),
            exe=None if exe is None else truncate_code_points(exe, PROCESS_EXE_LIMIT),
            state=map_process_status(status) if status is not None else "unknown",
            nice=_denied_to_none(proc.nice),
            cpu_percent=_finite_cpu(_denied_to_none(lambda: proc.cpu_percent(interval=None))),
            create_time=create_time,
            is_kernel_thread=self._read_is_kernel_thread(pid),
        )

    def _sample_one_process(
        self, pid: int, next_cache: dict[tuple[int, float], psutil.Process]
    ) -> ProcessSample | None:
        """Read one process. Returns None when it has exited.

        The psutil.Process is reused across ticks through (pid, create_time), so cpu_percent
        returns a delta. Only processes read successfully this tick are added to next_cache.
        """
        try:
            proc = psutil.Process(pid)
            create_time = float(proc.create_time())
        except psutil.ZombieProcess:
            return self._zombie_sample(pid)
        except psutil.NoSuchProcess:
            return None
        except psutil.AccessDenied:
            return ProcessSample(
                pid=pid,
                ppid=None,
                name=None,
                exe=None,
                state="unknown",
                nice=None,
                cpu_percent=None,
                create_time=None,
                is_kernel_thread=self._read_is_kernel_thread(pid),
            )
        key = (pid, create_time)
        cached = self._process_cache.get(key, proc)
        try:
            sample = self._describe_process(pid, cached, create_time)
        except psutil.ZombieProcess:
            return self._zombie_sample(pid)
        except psutil.NoSuchProcess:
            return None
        next_cache[key] = cached
        return sample

    def _sample_processes(self) -> None:
        """Sample every process once per tick. Runs after NVML so this tick's GPU PIDs are known."""
        next_cache: dict[tuple[int, float], psutil.Process] = {}
        samples: list[ProcessSample] = []
        for pid in psutil.pids():
            sample = self._sample_one_process(pid, next_cache)
            if sample is not None:
                samples.append(sample)
        self._process_cache = next_cache
        try:
            payload = build_process_entries(samples, frozenset(self._gpu_pids))
        except ValidationError as exc:
            self._warn("psutil", "psutil", "out_of_range", _validation_message(exc))
            return
        self._deliver("psutil", payload)

    # -- cycle and loop -----------------------------------------------------

    def run_cycle(self, session: NvmlSession | None, timestamp: str) -> bool:
        """Sample every source once. Returns True when the GPU was lost during this cycle."""
        self._ts = timestamp
        self._safely("loadavg", str(self._proc_root / "loadavg"), self._sample_loadavg, None)
        self._safely("meminfo", str(self._proc_root / "meminfo"), self._sample_meminfo, None)
        self._safely("drm", str(self._drm_root), self._sample_drm, None)
        self._gpu_pids.clear()
        lost = False
        if session is not None:
            lost = self._safely("nvml", "nvml", lambda: self._sample_nvml(session), False)
        self._safely("psutil", "psutil", self._sample_processes, None)
        if self._monotonic() >= self._next_journal_at:
            self._safely("journal", "journalctl", self._sample_journal, None)
        return lost

    def _run_ticks(self, stop: threading.Event, session: NvmlSession | None, deadline: float | None) -> bool:
        """Run cycles until stop, the deadline, or GPU loss. Returns True when the GPU was lost."""
        scheduler = TickScheduler(origin=self._monotonic(), interval_s=self._interval_s)
        while not stop.is_set():
            if deadline is not None and self._monotonic() >= deadline:
                return False
            if self.run_cycle(session, utc_timestamp(self._now())):
                return True
            decision = scheduler.after_cycle(self._monotonic())
            if decision.skipped:
                self._ts = utc_timestamp(self._now())
                self._warn("collector", "collector", "overrun", f"{decision.skipped} sampling tick(s) skipped")
            if stop.wait(max(0.0, decision.next_at - self._monotonic())):
                break
        return False

    def _warn_nvml(self, message: str) -> None:
        self._ts = utc_timestamp(self._now())
        self._warn("nvml", "nvml", "source_unavailable", message)

    def run_forever(self, stop: threading.Event) -> None:
        """Thread entry point. Owns the NVML lifetime and retries initialization every 30 s."""
        while not stop.is_set():
            loaded = self._nvml_loader()
            if isinstance(loaded, NvmlUnavailable):
                self._warn_nvml(loaded.reason)
                self._run_ticks(stop, None, self._monotonic() + NVML_RETRY_S)
                continue
            adapter = NvmlAdapter(loaded, self._log)
            try:
                with adapter.session() as session:
                    lost = self._run_ticks(stop, session, None)
            except NvmlUnavailable as exc:
                self._warn_nvml(exc.reason)
                self._run_ticks(stop, None, self._monotonic() + NVML_RETRY_S)
                continue
            if lost:
                self._warn_nvml("GPU lost; NVML shut down, retrying initialization")
                self._run_ticks(stop, None, self._monotonic() + NVML_RETRY_S)


def resolve_journal_executable() -> str | None:
    return shutil.which("journalctl")


def utc_now() -> datetime:
    return datetime.now(UTC)


__all__ = [
    "Collector",
    "Emission",
    "GpuProcessesPayload",
    "NvmlAdapter",
    "NvmlModule",
    "NvmlQueryError",
    "NvmlSession",
    "NvmlUnavailable",
    "ProcessSample",
    "ProcessState",
    "RawGpu",
    "RawGpuProcess",
    "SinkItem",
    "SourceOk",
    "TickDecision",
    "TickScheduler",
    "build_process_entries",
    "load_nvml",
    "lookup_process",
    "poll_kernel_log",
    "read_raw",
    "resolve_journal_executable",
    "Literal",
    "Sequence",
]
