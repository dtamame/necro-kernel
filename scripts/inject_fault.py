#!/usr/bin/env python3
"""Inject bounded VRAM or CPU pressure for demonstrations, optionally recording an incident trace.

Run from the repository root, for example:

    uv run --project daemon python scripts/inject_fault.py --mode vram --mib 2048 \
        --ramp-steps 20 --ramp-interval 0.5 --duration 30 --record-traces

Exit codes: 0 success; 2 invalid or refused request; 3 no VRAM backend available;
4 allocation, recording, or publish failure; 130 SIGINT; 143 SIGTERM.

Safety rules followed here:
- No shell, no subprocess, and no command string built from input.
- Only the standard library is imported at module level. torch, cupy, and pynvml are
  imported inside the functions that use them.
- NVML is used only to read free VRAM, inside try/finally with a guarded shutdown.
- Device memory is released in a finally block, within about 0.1 s of a signal.
- Recording writes to a temporary ".partial" file and replaces the destination only on
  success. Any other outcome deletes the partial file.
"""

from __future__ import annotations

import argparse
import ctypes
import http.client
import ipaddress
import json
import math
import multiprocessing
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import FrameType
from typing import IO, Any, Final, Protocol

REPO_ROOT: Final = Path(__file__).resolve().parents[1]
TRACE_DIR: Final = REPO_ROOT / "stitch-lab" / "public" / "traces"
DEST_NAME: Final = "vram-spike.jsonl"
PARTIAL_NAME: Final = ".vram-spike.jsonl.partial"
DEFAULT_URL: Final = "http://127.0.0.1:8765/events"

MIB: Final = 1024 * 1024
MIB_MIN: Final = 16
MIB_MAX: Final = 4096
DEFAULT_MIB: Final = 512
DEFAULT_RAMP_STEPS: Final = 5
DEFAULT_RAMP_INTERVAL: Final = 1.5
DEFAULT_DURATION: Final = 30
DEFAULT_WORKERS: Final = 1
FILL_BYTE: Final = 0xA5

BASELINE_S: Final = 3.0  # recorded before the first allocation
TAIL_S: Final = 1.5  # recorded after release
READY_TIMEOUT_S: Final = 5.0  # session_start must arrive within this time
RECORDER_SOCKET_TIMEOUT_S: Final = 1.0  # bounds each read so the stop flag is checked
SSE_IDLE_LIMIT_S: Final = 30.0  # the daemon sends a ping every 15 s
MAX_SSE_LINE_BYTES: Final = 1_048_576
GRACE_KILL_S: Final = 2.0
POLL_S: Final = 0.1
MAX_SAFE_INT: Final = 2**53 - 1

EXIT_OK: Final = 0
EXIT_REFUSED: Final = 2
EXIT_NO_BACKEND: Final = 3
EXIT_FAILED: Final = 4

KNOWN_KINDS: Final = frozenset(
    {
        "session_start", "system_load", "memory", "pcie_link", "gpu_metrics",
        "gpu_processes", "processes", "kernel_log", "warning", "agent_reasoning",
    }
)
SOURCES: Final = frozenset({"daemon", "mcp-server", "stitch-lab"})
SCHEMA_VERSION_RE: Final = re.compile(r"1\.(0|[1-9][0-9]{0,3})")
UUID_RE: Final = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TIMESTAMP_RE: Final = re.compile(
    r"(19[7-9][0-9]|2[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
    r"T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z"
)


class UsageError(Exception):
    """A request refused before any side effect. Maps to exit code 2."""


class StopFlag:
    """Records the first SIGINT or SIGTERM.

    The signal handler only stores an int. It takes no lock, so it cannot deadlock
    with a thread that is inside threading primitives when the signal arrives.
    """

    def __init__(self) -> None:
        self.signo: int | None = None

    def handle(self, signo: int, _frame: FrameType | None) -> None:
        if self.signo is None:
            self.signo = int(signo)

    def is_set(self) -> bool:
        return self.signo is not None

    def wait(self, seconds: float) -> bool:
        """Sleep up to `seconds`. Return True as soon as a signal arrives."""
        deadline = time.monotonic() + max(0.0, seconds)
        while self.signo is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(POLL_S, remaining))
        return True

    def exit_code(self) -> int:
        """Return 128 + signal number, so SIGINT gives 130 and SIGTERM gives 143."""
        return 128 + (self.signo or 0)


def err(message: str) -> None:
    print(f"inject_fault: {message}", file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Argument parsing and validation
# ---------------------------------------------------------------------------


def _bounded_int(low: int, high: int, label: str) -> Callable[[str], int]:
    def parse(raw: str) -> int:
        try:
            value = int(raw, 10)
        except ValueError as exc:
            raise argparse.ArgumentTypeError(f"{label} must be an integer") from exc
        if not low <= value <= high:
            raise argparse.ArgumentTypeError(f"{label} must be between {low} and {high}, got {value}")
        return value

    return parse


def _bounded_float(low: float, high: float, label: str) -> Callable[[str], float]:
    def parse(raw: str) -> float:
        try:
            value = float(raw)
        except ValueError as exc:
            raise argparse.ArgumentTypeError(f"{label} must be a number") from exc
        if not math.isfinite(value) or not low <= value <= high:
            raise argparse.ArgumentTypeError(f"{label} must be between {low} and {high}, got {raw}")
        return value

    return parse


def validate_loopback_url(raw: str) -> str:
    """Accept only http URLs whose host is localhost or a loopback IP address."""
    parts = urllib.parse.urlsplit(raw)
    if parts.scheme != "http":
        raise UsageError("--daemon-url must use the http scheme")
    if parts.username is not None or parts.password is not None:
        raise UsageError("--daemon-url must not contain credentials")
    host = parts.hostname
    if not host:
        raise UsageError("--daemon-url has no host")
    if host != "localhost":
        try:
            is_loopback = ipaddress.ip_address(host).is_loopback
        except ValueError as exc:
            raise UsageError(f"--daemon-url host {host!r} is not localhost or a loopback address") from exc
        if not is_loopback:
            raise UsageError(f"--daemon-url host {host!r} is not a loopback address")
    try:
        _port = parts.port
    except ValueError as exc:
        raise UsageError("--daemon-url has an invalid port") from exc
    del _port
    return raw


@dataclass(frozen=True)
class FaultRequest:
    mode: str
    mib: int
    ramp_steps: int
    ramp_interval: float
    duration: int
    workers: int
    gpu: int
    record: bool
    daemon_url: str


def build_parser() -> argparse.ArgumentParser:
    cpu_count = os.cpu_count() or 1
    parser = argparse.ArgumentParser(
        prog="inject_fault.py",
        description=(
            "Inject bounded VRAM pressure (ramped allocation) or CPU load. "
            "With --record-traces, the Daemon SSE stream is recorded to "
            f"stitch-lab/public/traces/{DEST_NAME} while the VRAM fault runs."
        ),
    )
    parser.add_argument("--mode", choices=("vram", "cpu"), default=None, help="fault to inject (required)")
    parser.add_argument(
        "--mib", type=_bounded_int(MIB_MIN, MIB_MAX, "--mib"), default=None,
        help=f"VRAM in MiB, total across all ramp steps (vram only, default {DEFAULT_MIB})",
    )
    parser.add_argument(
        "--ramp-steps", type=_bounded_int(1, 20, "--ramp-steps"), default=None,
        help=f"number of allocation steps (vram only, default {DEFAULT_RAMP_STEPS})",
    )
    parser.add_argument(
        "--ramp-interval", type=_bounded_float(0.5, 10.0, "--ramp-interval"), default=None,
        help=(
            f"seconds between steps (vram only, default {DEFAULT_RAMP_INTERVAL}). "
            "Recording needs a value below the Daemon sampling interval, for example 0.5."
        ),
    )
    parser.add_argument(
        "--duration", type=_bounded_int(1, 600, "--duration"), default=None,
        help=f"fault length in seconds (default {DEFAULT_DURATION})",
    )
    parser.add_argument(
        "--workers", type=_bounded_int(1, cpu_count, "--workers"), default=None,
        help=f"CPU worker processes (cpu only, default {DEFAULT_WORKERS}, max {cpu_count})",
    )
    parser.add_argument(
        "--gpu", type=_bounded_int(0, 15, "--gpu"), default=None,
        help="NVML index of the GPU (vram only, default 0)",
    )
    parser.add_argument(
        "--record-traces", action="store_true",
        help="record the Daemon SSE stream to the Incident_Trace file (vram only)",
    )
    parser.add_argument(
        "--daemon-url", default=None,
        help=f"Daemon SSE URL, loopback only (default {DEFAULT_URL}; only with --record-traces)",
    )
    return parser


def build_request(ns: argparse.Namespace) -> FaultRequest:
    if ns.mode is None:
        raise UsageError("--mode is required (vram or cpu)")

    if ns.mode == "cpu":
        rejected = {
            "--mib": ns.mib, "--ramp-steps": ns.ramp_steps, "--ramp-interval": ns.ramp_interval,
            "--gpu": ns.gpu, "--daemon-url": ns.daemon_url,
        }
        for flag, value in rejected.items():
            if value is not None:
                raise UsageError(f"{flag} does not apply to --mode cpu")
        if ns.record_traces:
            raise UsageError("--record-traces applies only to --mode vram")
        duration = DEFAULT_DURATION if ns.duration is None else ns.duration
        workers = DEFAULT_WORKERS if ns.workers is None else ns.workers
        return FaultRequest(
            mode="cpu", mib=0, ramp_steps=0, ramp_interval=0.0, duration=duration,
            workers=workers, gpu=0, record=False, daemon_url=DEFAULT_URL,
        )

    if ns.workers is not None:
        raise UsageError("--workers does not apply to --mode vram")
    mib = DEFAULT_MIB if ns.mib is None else ns.mib
    steps = DEFAULT_RAMP_STEPS if ns.ramp_steps is None else ns.ramp_steps
    interval = DEFAULT_RAMP_INTERVAL if ns.ramp_interval is None else ns.ramp_interval
    duration = DEFAULT_DURATION if ns.duration is None else ns.duration
    gpu = 0 if ns.gpu is None else ns.gpu
    if steps * interval >= duration:
        raise UsageError(
            f"ramp takes {steps * interval:g} s, which must be shorter than --duration {duration}"
        )
    url = DEFAULT_URL if ns.daemon_url is None else validate_loopback_url(ns.daemon_url)
    if ns.record_traces:
        if url != DEFAULT_URL:
            raise UsageError(f"--record-traces requires --daemon-url {DEFAULT_URL}")
    elif ns.daemon_url is not None:
        raise UsageError("--daemon-url applies only with --record-traces")
    return FaultRequest(
        mode="vram", mib=mib, ramp_steps=steps, ramp_interval=interval, duration=duration,
        workers=1, gpu=gpu, record=ns.record_traces, daemon_url=url,
    )


# ---------------------------------------------------------------------------
# Signal handling
# ---------------------------------------------------------------------------


def install_handlers(stop: StopFlag) -> dict[int, Any]:
    previous: dict[int, Any] = {}
    for signo in (signal.SIGINT, signal.SIGTERM):
        previous[int(signo)] = signal.signal(signo, stop.handle)
    return previous


def restore_handlers(previous: dict[int, Any]) -> None:
    for signo, handler in previous.items():
        if handler is not None:
            signal.signal(signo, handler)


# ---------------------------------------------------------------------------
# VRAM: free-memory bound (NVML read only)
# ---------------------------------------------------------------------------


def query_free_vram_bytes(gpu: int) -> int:
    try:
        import pynvml
    except ImportError as exc:
        raise UsageError(
            "pynvml is not importable, so the 90 percent VRAM bound cannot be checked; "
            "install nvidia-ml-py in the daemon project"
        ) from exc
    try:
        pynvml.nvmlInit()
    except pynvml.NVMLError as exc:
        raise UsageError(f"nvmlInit failed: {exc}") from exc
    try:
        handle = pynvml.nvmlDeviceGetHandleByIndex(gpu)
        info = pynvml.nvmlDeviceGetMemoryInfo(handle)
        return int(info.free)
    except pynvml.NVMLError as exc:
        raise UsageError(f"NVML query for GPU {gpu} failed: {exc}") from exc
    finally:
        try:
            pynvml.nvmlShutdown()
        except pynvml.NVMLError as exc:
            err(f"warning: nvmlShutdown failed: {exc}")


# ---------------------------------------------------------------------------
# VRAM: allocation backends (torch, cupy, ctypes cudart)
# ---------------------------------------------------------------------------


class BackendUnavailable(Exception):
    """A backend cannot be used on this machine. The message is the reason."""


class NoBackend(Exception):
    def __init__(self, reasons: list[tuple[str, str]]) -> None:
        super().__init__("no VRAM backend available")
        self.reasons = reasons


class Allocator(Protocol):
    name: str

    def allocate(self, nbytes: int) -> None: ...

    def release(self) -> None: ...


class TorchAllocator:
    name = "torch"

    def __init__(self, torch_module: Any, gpu: int) -> None:
        self._torch = torch_module
        self._device = f"cuda:{gpu}"
        self._buffers: list[Any] = []

    @classmethod
    def probe(cls, gpu: int) -> TorchAllocator:
        try:
            import torch
        except ImportError as exc:
            raise BackendUnavailable(f"torch is not importable: {exc}") from exc
        if not torch.cuda.is_available():
            raise BackendUnavailable("torch reports that CUDA is not available")
        if gpu >= torch.cuda.device_count():
            raise BackendUnavailable(f"torch sees {torch.cuda.device_count()} CUDA devices, need index {gpu}")
        return cls(torch, gpu)

    def allocate(self, nbytes: int) -> None:
        buf = self._torch.empty(nbytes, dtype=self._torch.uint8, device=self._device)
        buf.fill_(FILL_BYTE)
        self._buffers.append(buf)  # keep a reference so usage grows monotonically
        self._torch.cuda.synchronize(self._device)

    def release(self) -> None:
        self._buffers.clear()
        self._torch.cuda.synchronize(self._device)
        self._torch.cuda.empty_cache()


class CupyAllocator:
    name = "cupy"

    def __init__(self, cupy_module: Any, gpu: int) -> None:
        self._cp = cupy_module
        self._gpu = gpu
        self._buffers: list[Any] = []

    @classmethod
    def probe(cls, gpu: int) -> CupyAllocator:
        try:
            import cupy
        except ImportError as exc:
            raise BackendUnavailable(f"cupy is not importable: {exc}") from exc
        count = cupy.cuda.runtime.getDeviceCount()
        if gpu >= count:
            raise BackendUnavailable(f"cupy sees {count} CUDA devices, need index {gpu}")
        return cls(cupy, gpu)

    def allocate(self, nbytes: int) -> None:
        with self._cp.cuda.Device(self._gpu):
            arr = self._cp.empty(nbytes, dtype=self._cp.uint8)
            arr.fill(FILL_BYTE)
            self._buffers.append(arr)

    def release(self) -> None:
        with self._cp.cuda.Device(self._gpu):
            self._buffers.clear()
            self._cp.get_default_memory_pool().free_all_blocks()


CUDART_NAMES: Final = ("libcudart.so", "libcudart.so.12", "libcudart.so.11.0")


def _declare_cudart(lib: ctypes.CDLL) -> None:
    c_int = ctypes.c_int
    c_size_t = ctypes.c_size_t
    c_void_p = ctypes.c_void_p
    lib.cudaSetDevice.argtypes = [c_int]
    lib.cudaSetDevice.restype = c_int
    lib.cudaMalloc.argtypes = [ctypes.POINTER(c_void_p), c_size_t]
    lib.cudaMalloc.restype = c_int
    lib.cudaMemset.argtypes = [c_void_p, c_int, c_size_t]
    lib.cudaMemset.restype = c_int
    lib.cudaFree.argtypes = [c_void_p]
    lib.cudaFree.restype = c_int
    lib.cudaDeviceSynchronize.argtypes = []
    lib.cudaDeviceSynchronize.restype = c_int


class CudartAllocator:
    name = "ctypes-cudart"

    def __init__(self, lib: ctypes.CDLL, gpu: int) -> None:
        self._lib = lib
        self._gpu = gpu
        self._ptrs: list[ctypes.c_void_p] = []

    @staticmethod
    def _check(code: int, call: str) -> None:
        if code != 0:
            raise RuntimeError(f"{call} returned cudaError_t {code}")

    @classmethod
    def probe(cls, gpu: int) -> CudartAllocator:
        errors: list[str] = []
        for name in CUDART_NAMES:
            try:
                lib = ctypes.CDLL(name)
            except OSError as exc:
                errors.append(f"{name}: {exc}")
                continue
            try:
                _declare_cudart(lib)
            except AttributeError as exc:
                raise BackendUnavailable(f"{name} lacks a required symbol: {exc}") from exc
            if lib.cudaSetDevice(gpu) != 0:
                raise BackendUnavailable(f"cudaSetDevice({gpu}) failed in {name}")
            return cls(lib, gpu)
        raise BackendUnavailable("; ".join(errors) or "no libcudart found")

    def allocate(self, nbytes: int) -> None:
        self._check(self._lib.cudaSetDevice(self._gpu), "cudaSetDevice")
        ptr = ctypes.c_void_p()
        self._check(self._lib.cudaMalloc(ctypes.byref(ptr), ctypes.c_size_t(nbytes)), "cudaMalloc")
        self._ptrs.append(ptr)  # recorded before memset so release frees it on any later failure
        if not ptr.value:
            raise RuntimeError("cudaMalloc returned a null pointer")
        self._check(self._lib.cudaMemset(ptr, FILL_BYTE, ctypes.c_size_t(nbytes)), "cudaMemset")
        self._check(self._lib.cudaDeviceSynchronize(), "cudaDeviceSynchronize")

    def release(self) -> None:
        self._check(self._lib.cudaSetDevice(self._gpu), "cudaSetDevice")
        failures: list[str] = []
        for ptr in reversed(self._ptrs):
            code = self._lib.cudaFree(ptr)
            if code != 0:
                failures.append(f"cudaFree returned {code}")
        self._ptrs.clear()
        self._check(self._lib.cudaDeviceSynchronize(), "cudaDeviceSynchronize")
        if failures:
            raise RuntimeError("; ".join(failures))


DRIVER_NAMES: Final = ("libcuda.so.1", "libcuda.so")
CUDA_SUCCESS: Final = 0
CUDA_ERROR_INVALID_DEVICE: Final = 101


def _declare_driver(lib: ctypes.CDLL) -> None:
    """Declare argument and return types for each CUDA Driver API call used here.

    Declaring them up front means ctypes converts arguments correctly on 64-bit
    platforms, where an undeclared pointer would be truncated to a C int.
    """
    c_int = ctypes.c_int
    c_uint = ctypes.c_uint
    c_size_t = ctypes.c_size_t
    c_ulonglong = ctypes.c_ulonglong
    c_ubyte = ctypes.c_ubyte
    c_void_p = ctypes.c_void_p
    lib.cuInit.argtypes = [c_uint]
    lib.cuInit.restype = c_int
    lib.cuDeviceGet.argtypes = [ctypes.POINTER(c_int), c_int]
    lib.cuDeviceGet.restype = c_int
    lib.cuCtxCreate_v2.argtypes = [ctypes.POINTER(c_void_p), c_uint, c_int]
    lib.cuCtxCreate_v2.restype = c_int
    lib.cuCtxDestroy_v2.argtypes = [c_void_p]
    lib.cuCtxDestroy_v2.restype = c_int
    lib.cuCtxSynchronize.argtypes = []
    lib.cuCtxSynchronize.restype = c_int
    lib.cuMemAlloc_v2.argtypes = [ctypes.POINTER(c_ulonglong), c_size_t]
    lib.cuMemAlloc_v2.restype = c_int
    lib.cuMemsetD8_v2.argtypes = [c_ulonglong, c_ubyte, c_size_t]
    lib.cuMemsetD8_v2.restype = c_int
    lib.cuMemFree_v2.argtypes = [c_ulonglong]
    lib.cuMemFree_v2.restype = c_int


class DriverApiAllocator:
    """Allocates device memory through the CUDA Driver API in libcuda, using ctypes only.

    Creates one context for the process on the chosen device, allocates each ramp step
    with cuMemAlloc_v2, fills it with cuMemsetD8_v2 so the pages are touched, and keeps
    every pointer until release(). release() frees the pointers and then destroys the
    context. It is idempotent, so a second call after a successful release does nothing.
    """

    name = "ctypes-driver"

    def __init__(self, lib: ctypes.CDLL, gpu: int, ctx: ctypes.c_void_p) -> None:
        self._lib = lib
        self._gpu = gpu
        self._ctx: ctypes.c_void_p | None = ctx
        self._ptrs: list[int] = []

    @staticmethod
    def _check(code: int, call: str) -> None:
        if code != CUDA_SUCCESS:
            raise RuntimeError(f"{call} returned CUresult {code}")

    @classmethod
    def probe(cls, gpu: int) -> DriverApiAllocator:
        lib: ctypes.CDLL | None = None
        errors: list[str] = []
        for name in DRIVER_NAMES:
            try:
                lib = ctypes.CDLL(name)
            except OSError as exc:
                errors.append(f"{name}: {exc}")
                continue
            break
        if lib is None:
            raise BackendUnavailable("; ".join(errors) or "libcuda not found")
        try:
            _declare_driver(lib)
        except AttributeError as exc:
            raise BackendUnavailable(f"libcuda lacks a required symbol: {exc}") from exc
        code = lib.cuInit(0)
        if code != CUDA_SUCCESS:
            raise BackendUnavailable(f"cuInit(0) returned CUresult {code}")
        device = ctypes.c_int(0)
        code = lib.cuDeviceGet(ctypes.byref(device), gpu)
        if code == CUDA_ERROR_INVALID_DEVICE:
            raise BackendUnavailable(f"the driver reports no device at index {gpu}")
        if code != CUDA_SUCCESS:
            raise BackendUnavailable(f"cuDeviceGet({gpu}) returned CUresult {code}")
        ctx = ctypes.c_void_p()
        code = lib.cuCtxCreate_v2(ctypes.byref(ctx), 0, device)
        if code != CUDA_SUCCESS:
            raise BackendUnavailable(f"cuCtxCreate_v2 returned CUresult {code}")
        return cls(lib, gpu, ctx)

    def allocate(self, nbytes: int) -> None:
        if self._ctx is None:
            raise RuntimeError("the driver context has already been released")
        ptr = ctypes.c_ulonglong(0)
        self._check(self._lib.cuMemAlloc_v2(ctypes.byref(ptr), ctypes.c_size_t(nbytes)), "cuMemAlloc_v2")
        if ptr.value == 0:
            raise RuntimeError("cuMemAlloc_v2 returned a null device pointer")
        self._ptrs.append(ptr.value)  # recorded before the fill, so release frees it on any later failure
        self._check(
            self._lib.cuMemsetD8_v2(ptr.value, FILL_BYTE, ctypes.c_size_t(nbytes)), "cuMemsetD8_v2"
        )
        self._check(self._lib.cuCtxSynchronize(), "cuCtxSynchronize")

    def release(self) -> None:
        failures: list[str] = []
        for ptr in reversed(self._ptrs):
            code = self._lib.cuMemFree_v2(ptr)
            if code != CUDA_SUCCESS:
                failures.append(f"cuMemFree_v2 returned CUresult {code}")
        self._ptrs.clear()
        if self._ctx is not None:
            ctx, self._ctx = self._ctx, None
            code = self._lib.cuCtxDestroy_v2(ctx)
            if code != CUDA_SUCCESS:
                failures.append(f"cuCtxDestroy_v2 returned CUresult {code}")
        if failures:
            raise RuntimeError("; ".join(failures))


def release_allocator(allocator: Allocator) -> None:
    """Release an allocator that may or may not have been released already, reporting any failure."""
    try:
        allocator.release()
    except (RuntimeError, OSError) as exc:
        err(f"error: releasing {allocator.name} memory failed: {type(exc).__name__}: {exc}")


def select_backend(gpu: int) -> Allocator:
    """Try the CUDA Driver API, then libcudart, then torch, then cupy.

    The first two use only ctypes, so they need no Python package. Probing may create a
    CUDA context, but it allocates no device memory. The allocator that wins owns that
    context and must be released.
    """
    reasons: list[tuple[str, str]] = []
    probes: tuple[tuple[str, Callable[[int], Allocator]], ...] = (
        ("ctypes-driver", DriverApiAllocator.probe),
        ("ctypes-cudart", CudartAllocator.probe),
        ("torch", TorchAllocator.probe),
        ("cupy", CupyAllocator.probe),
    )
    for name, probe in probes:
        try:
            return probe(gpu)
        except BackendUnavailable as exc:
            reasons.append((name, str(exc)))
        except (RuntimeError, OSError) as exc:
            reasons.append((name, f"{type(exc).__name__}: {exc}"))
    raise NoBackend(reasons)


class AllocationSession:
    """Context manager that always calls release(). A release failure is recorded, not hidden."""

    def __init__(self, allocator: Allocator) -> None:
        self._allocator = allocator
        self.release_error: str | None = None

    def __enter__(self) -> AllocationSession:
        return self

    def allocate(self, nbytes: int) -> None:
        self._allocator.allocate(nbytes)

    def __exit__(self, _exc_type: object, _exc: object, _tb: object) -> bool:
        try:
            self._allocator.release()
        except (RuntimeError, OSError) as exc:
            self.release_error = f"{type(exc).__name__}: {exc}"
            err(f"error: releasing {self._allocator.name} memory failed: {self.release_error}")
        return False


def split_chunks(total: int, steps: int) -> list[int]:
    """Split `total` bytes into `steps` chunks. The last chunk takes the remainder."""
    base = total // steps
    chunks = [base] * steps
    chunks[-1] += total - base * steps
    return chunks


def allocate_and_hold(
    allocator: Allocator, chunks: list[int], ramp_interval: float, duration: int, stop: StopFlag
) -> int:
    """Ramp allocations, hold until the deadline, and release. Returns an exit code."""
    code = EXIT_OK
    allocated = 0
    session = AllocationSession(allocator)
    with session:
        deadline = time.monotonic() + duration
        for index, nbytes in enumerate(chunks):
            if stop.is_set():
                code = stop.exit_code()
                break
            try:
                session.allocate(nbytes)
            except (RuntimeError, OSError, MemoryError) as exc:
                err(f"error: allocation step {index + 1} failed: {type(exc).__name__}: {exc}")
                code = EXIT_FAILED
                break
            allocated += nbytes
            err(f"step {index + 1}/{len(chunks)}: {allocated // MIB} MiB allocated via {allocator.name}")
            if stop.wait(ramp_interval):
                code = stop.exit_code()
                break
        else:
            remaining = deadline - time.monotonic()
            if remaining > 0 and stop.wait(remaining):
                code = stop.exit_code()
    if session.release_error is not None and code == EXIT_OK:
        code = EXIT_FAILED
    return code


# ---------------------------------------------------------------------------
# Trace recording: SSE client and structural validation
# ---------------------------------------------------------------------------


def _reject_constant(name: str) -> None:
    raise ValueError(f"non-finite JSON constant {name}")


def validate_structure(text: str) -> tuple[dict[str, Any] | None, str]:
    """Check the envelope fields a trace line needs. Pydantic models stay the authority.

    This is a stdlib check only, so the script runs without importing the Daemon package.
    Lines that pass are written verbatim.
    """
    try:
        obj = json.loads(text, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return None, "not valid JSON"
    if not isinstance(obj, dict):
        return None, "not a JSON object"
    version = obj.get("schema_version")
    if not isinstance(version, str) or SCHEMA_VERSION_RE.fullmatch(version) is None:
        return None, "schema_version is not 1.x"
    if obj.get("kind") not in KNOWN_KINDS:
        return None, "unknown kind"
    if obj.get("source") not in SOURCES:
        return None, "unknown source"
    session_id = obj.get("session_id")
    if not isinstance(session_id, str) or UUID_RE.fullmatch(session_id) is None:
        return None, "session_id is not a UUID"
    sequence = obj.get("sequence")
    if type(sequence) is not int or not 0 <= sequence <= MAX_SAFE_INT:
        return None, "sequence is not a safe non-negative integer"
    timestamp = obj.get("timestamp")
    if not isinstance(timestamp, str) or TIMESTAMP_RE.fullmatch(timestamp) is None:
        return None, "timestamp is not YYYY-MM-DDTHH:MM:SS.mmmZ"
    if not isinstance(obj.get("payload"), dict):
        return None, "payload is not an object"
    return obj, ""


class RecorderError(Exception):
    pass


class Recorder:
    """Reads the Daemon SSE stream in a thread and writes accepted lines to `sink`."""

    def __init__(self, url: str, sink: IO[bytes]) -> None:
        self._url = url
        self._sink = sink
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, name="sse-recorder", daemon=True)
        self._have_start = False
        self._session_id: str | None = None
        self.error: str | None = None
        self.sampling_interval_ms: int | None = None
        self.lines_written = 0

    def start(self) -> None:
        self._thread.start()

    def wait_ready(self, timeout: float) -> bool:
        """True when the first session_start was written or the recorder failed."""
        return self._ready.wait(timeout)

    def stop(self, timeout: float = 5.0) -> bool:
        """Ask the thread to stop. Return False if it is still running after `timeout`."""
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout)
        return not self._thread.is_alive()

    def _run(self) -> None:
        try:
            self._consume()
        except RecorderError as exc:
            self.error = str(exc)
        except (OSError, http.client.HTTPException) as exc:
            self.error = f"SSE stream failed: {type(exc).__name__}: {exc}"
        except Exception as exc:  # thread boundary: report the failure, never die silently
            self.error = f"unexpected recorder failure: {type(exc).__name__}: {exc}"
        finally:
            self._ready.set()

    def _consume(self) -> None:
        # ProxyHandler({}) stops an environment proxy from routing loopback traffic.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(self._url, headers={"Accept": "text/event-stream"}, method="GET")
        try:
            response = opener.open(request, timeout=RECORDER_SOCKET_TIMEOUT_S)
        except urllib.error.URLError as exc:
            raise RecorderError(f"daemon unreachable at {self._url}: {exc.reason}") from exc
        with response:
            if response.status != 200:
                raise RecorderError(f"daemon returned HTTP {response.status}")
            data_lines: list[str] = []
            sse_id: str | None = None
            invalid_message = False
            last_activity = time.monotonic()
            while not self._stop.is_set():
                try:
                    raw = response.readline(MAX_SSE_LINE_BYTES + 1)
                except TimeoutError:
                    if time.monotonic() - last_activity > SSE_IDLE_LIMIT_S:
                        raise RecorderError(f"no SSE data for {SSE_IDLE_LIMIT_S:g} s") from None
                    continue
                if raw == b"":
                    if self._stop.is_set():
                        break
                    raise RecorderError("daemon closed the SSE stream")
                if len(raw) > MAX_SSE_LINE_BYTES:
                    raise RecorderError("SSE line exceeds 1 MiB")
                last_activity = time.monotonic()
                try:
                    text = raw.rstrip(b"\r\n").decode("utf-8")
                except UnicodeDecodeError:
                    invalid_message = True
                    continue
                if text == "":
                    if invalid_message:
                        err(f"warning: skipped SSE message id={sse_id}: not valid UTF-8")
                    elif data_lines:
                        self._handle_message("\n".join(data_lines), sse_id)
                    data_lines = []
                    sse_id = None
                    invalid_message = False
                    continue
                if text.startswith(":"):
                    continue
                field, sep, value = text.partition(":")
                if sep and value.startswith(" "):
                    value = value[1:]
                if field == "data":
                    data_lines.append(value)
                elif field == "id":
                    sse_id = value

    def _handle_message(self, payload: str, sse_id: str | None) -> None:
        if "\n" in payload or "\r" in payload:
            err(f"warning: skipped SSE message id={sse_id}: payload spans lines")
            return
        event, reason = validate_structure(payload)
        if event is None:
            err(f"warning: skipped SSE message id={sse_id}: {reason}")
            return
        kind = event["kind"]
        if not self._have_start:
            body = event["payload"]
            if kind != "session_start" or body.get("provenance") != "recorded" or event["sequence"] != 0:
                raise RecorderError("first event must be session_start with provenance recorded")
            interval = body.get("sampling_interval_ms")
            if type(interval) is not int:
                raise RecorderError("session_start has no integer sampling_interval_ms")
            self.sampling_interval_ms = interval
            self._have_start = True
            self._session_id = event["session_id"]
            self._write(payload)
            self._ready.set()
            return
        if kind == "session_start":
            err(f"warning: skipped a second session_start (id={sse_id})")
            return
        if event["session_id"] != self._session_id:
            err(f"warning: skipped event from another session (id={sse_id})")
            return
        if kind == "warning" and event["payload"].get("scope") == "client":
            return  # client-scoped notices are not session events
        self._write(payload)

    def _write(self, payload: str) -> None:
        self._sink.write(payload.encode("utf-8") + b"\n")
        self._sink.flush()
        self.lines_written += 1


def open_partial_file(traces_dir: Path) -> tuple[Path, IO[bytes]]:
    """Create the partial file with O_EXCL. A leftover file is refused, not deleted."""
    if not traces_dir.is_dir():
        raise UsageError(f"trace directory does not exist: {traces_dir}")
    path = traces_dir / PARTIAL_NAME
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError as exc:
        raise UsageError(f"{path} already exists; check it is stale and remove it yourself") from exc
    return path, os.fdopen(fd, "wb")


def publish(partial: Path, sink: IO[bytes], dest: Path) -> None:
    sink.flush()
    os.fsync(sink.fileno())
    sink.close()
    os.replace(partial, dest)


def discard_partial(partial: Path | None, sink: IO[bytes] | None) -> None:
    if sink is not None:
        sink.close()
    if partial is not None:
        try:
            os.unlink(partial)
        except FileNotFoundError:
            pass


# ---------------------------------------------------------------------------
# VRAM fault run
# ---------------------------------------------------------------------------


def run_vram(req: FaultRequest, stop: StopFlag) -> int:
    # Set before any CUDA library is imported, so CUDA indices match NVML indices.
    os.environ["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"
    try:
        free_bytes = query_free_vram_bytes(req.gpu)
    except UsageError as exc:
        err(f"refused: {exc}")
        return EXIT_REFUSED
    max_mib = (free_bytes * 9 // 10) // MIB
    if req.mib > max_mib:
        err(f"refused: --mib {req.mib} exceeds 90 percent of free VRAM; permitted maximum is {max_mib} MiB")
        return EXIT_REFUSED
    try:
        allocator = select_backend(req.gpu)
    except NoBackend as exc:
        err("no VRAM backend available:")
        for name, reason in exc.reasons:
            err(f"  {name}: {reason}")
        return EXIT_NO_BACKEND
    chunks = split_chunks(req.mib * MIB, req.ramp_steps)

    recorder: Recorder | None = None
    partial: Path | None = None
    sink: IO[bytes] | None = None
    published = False
    try:
        if req.record:
            try:
                partial, sink = open_partial_file(TRACE_DIR)
            except UsageError as exc:
                err(f"refused: {exc}")
                return EXIT_REFUSED
            recorder = Recorder(req.daemon_url, sink)
            recorder.start()
            if not recorder.wait_ready(READY_TIMEOUT_S):
                err(f"refused: no session_start from {req.daemon_url} within {READY_TIMEOUT_S:g} s")
                return EXIT_REFUSED
            if recorder.error is not None:
                err(f"refused: {recorder.error}")
                return EXIT_REFUSED
            interval_ms = recorder.sampling_interval_ms or 0
            step_ms = round(req.ramp_interval * 1000)
            if step_ms >= interval_ms:
                err(
                    f"refused: --ramp-interval {req.ramp_interval:g} s must be below the Daemon "
                    f"sampling interval of {interval_ms} ms when recording; try --ramp-interval 0.5"
                )
                return EXIT_REFUSED
            err(f"recording session_start received; baseline {BASELINE_S:g} s")

        if stop.wait(BASELINE_S):
            return stop.exit_code()

        code = allocate_and_hold(allocator, chunks, req.ramp_interval, req.duration, stop)
        if code != EXIT_OK or recorder is None:
            return code

        # The fault is released here. Record a short tail, then publish.
        if stop.wait(TAIL_S):
            return stop.exit_code()
        if not recorder.stop():
            err("error: recorder thread did not stop; destination left unchanged")
            return EXIT_FAILED
        if recorder.error is not None:
            err(f"error: recording failed: {recorder.error}; destination left unchanged")
            return EXIT_FAILED
        if partial is None or sink is None:
            return EXIT_FAILED
        publish(partial, sink, TRACE_DIR / DEST_NAME)
        published = True
        err(f"recorded {recorder.lines_written} lines to {TRACE_DIR / DEST_NAME}")
        return EXIT_OK
    finally:
        if recorder is not None:
            recorder.stop()
        if not published:
            discard_partial(partial, sink)
        # Runs on every path, including refusals before any allocation, so the
        # driver context created by the probe is always destroyed. Releasing twice is safe.
        release_allocator(allocator)


# ---------------------------------------------------------------------------
# CPU fault run
# ---------------------------------------------------------------------------


def cpu_worker(duration_s: float) -> None:
    """Child entry point. Busy-loops until its own deadline, so it exits even if the parent dies."""
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    deadline = time.monotonic() + duration_s + 1.0
    spin = 0
    while time.monotonic() < deadline:
        for _ in range(10_000):
            spin = (spin + 1) & 0xFFFF


def stop_workers(procs: list[multiprocessing.process.BaseProcess]) -> None:
    for proc in procs:
        if proc.is_alive():
            proc.terminate()
    grace_end = time.monotonic() + GRACE_KILL_S
    for proc in procs:
        proc.join(max(0.0, grace_end - time.monotonic()))
    for proc in procs:
        if proc.is_alive():
            proc.kill()
            proc.join(1.0)


def run_cpu(req: FaultRequest, stop: StopFlag) -> int:
    ctx = multiprocessing.get_context("spawn")
    procs: list[multiprocessing.process.BaseProcess] = []
    # Marker for the workers. It is inherited through the environment of the spawned children.
    os.environ["NECRO_FAULT_WORKER"] = "1"
    interrupted = False
    try:
        for index in range(req.workers):
            proc = ctx.Process(target=cpu_worker, args=(float(req.duration),), name=f"necro-fault-cpu-{index}")
            proc.start()
            procs.append(proc)
            print(f"cpu worker pid {proc.pid}", flush=True)
        interrupted = stop.wait(float(req.duration))
    except OSError as exc:
        err(f"error: starting CPU workers failed: {exc}")
        return EXIT_FAILED
    finally:
        stop_workers(procs)
        os.environ.pop("NECRO_FAULT_WORKER", None)
    return stop.exit_code() if interrupted else EXIT_OK


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    try:
        req = build_request(ns)
    except UsageError as exc:
        err(f"error: {exc}")
        return EXIT_REFUSED
    stop = StopFlag()
    previous = install_handlers(stop)
    try:
        if req.mode == "cpu":
            return run_cpu(req, stop)
        return run_vram(req, stop)
    finally:
        restore_handlers(previous)


if __name__ == "__main__":
    sys.exit(main())
