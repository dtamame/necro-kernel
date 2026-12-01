#!/usr/bin/env python3
"""Write the synthesized Incident_Traces and anchors.json. This script is the source of truth.

Run from the repository root:

    uv run --project daemon python scripts/synthesize_traces.py

Status: this file was written without being executed, so its output is not verified until
someone runs it in a checked environment. The checked-in files under
stitch-lab/public/traces/ were written by hand to match this script's output. After the
first real run, `git diff` must show no changes. If it does, either the script or the data
files need a fix.

Design notes:
- There is no randomness. Every value comes from a fixed table, so the output is
  byte-identical on every run. A fixed seed is not needed for that.
- Each envelope is validated by the canonical Pydantic models in
  daemon/src/necro_daemon/models.py before any file is written. If one fails, the script
  writes nothing and exits 1.
- Output uses json.dumps(sort_keys=True, separators=(",", ":")). The Daemon's Event_Codec
  writes declaration order instead. JSON key order carries no meaning, and both forms
  validate the same way.
- models.py is loaded by file path, so this script does not run the package __init__.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import ModuleType
from typing import Any, Final

REPO_ROOT: Final = Path(__file__).resolve().parents[1]
MODELS_PATH: Final = REPO_ROOT / "daemon" / "src" / "necro_daemon" / "models.py"
TRACE_DIR: Final = REPO_ROOT / "stitch-lab" / "public" / "traces"

SESSION_ID: Final = "7c2b8e1a-4f3d-4a6b-9c8e-1d2f3a4b5c6d"
BASE_TIME: Final = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
TICKS: Final = 12
TICK_MS: Final = 1000
KERNEL_OFFSET_MS: Final = 400

GPU_UUID: Final = "GPU-5e1a7c20-3b9d-4f61-8a2e-6c0d9b4f1a37"
GPU_NAME: Final = "NVIDIA GeForce RTX 4060"
PCI_ADDRESS: Final = "0000:01:00.0"
MIB: Final = 1024 * 1024
VRAM_TOTAL: Final = 8 * 1024**3
MEM_TOTAL: Final = 32 * 1024**3
MEM_AVAILABLE: Final = 20 * 1024**3
MEM_FREE: Final = 8 * 1024**3
SWAP_TOTAL: Final = 8 * 1024**3
SWAP_FREE: Final = 8 * 1024**3

STRESS_PID: Final = 31337
STRESS_CREATE_TIME: Final = 1767323000.5
STRESS_BASE_BYTES: Final = 512 * MIB  # process usage at tick 0
STRESS_STEP_BYTES: Final = 256 * MIB  # growth per tick
GPU_OVERHEAD_BYTES: Final = 256 * MIB  # device usage not attributed to the process

THERMAL_KERNEL_TICK: Final = 5
THERMAL_START_TICK: Final = 4  # first tick with the HW_THERMAL_SLOWDOWN mask
THERMAL_MASK: Final = 0x40
THERMAL_TEMPS: Final = (66, 70, 75, 81)  # ticks 0..3; later ticks are THERMAL_HOT_C
THERMAL_HOT_C: Final = 92

PCIE_DROP_TICK: Final = 3  # first tick with current_width 8

ANCHOR_VRAM_TICK: Final = 8
ANCHOR_PCIE_TICK: Final = 6
ANCHOR_THERMAL_TICK: Final = 6

KERNEL_ENTRIES: Final[tuple[tuple[str, int, str], ...]] = (
    ("2026-01-02T03:04:11.150Z", 4, f"NVRM: GPU at PCI:0000:01:00: {GPU_UUID} thermal throttling active"),
    ("2026-01-02T03:04:11.200Z", 4, "thermal thermal_zone0: critical temperature reached, throttling"),
)


def _const(value: int) -> Callable[[int], int]:
    return lambda _tick: value


@dataclass(frozen=True)
class Scenario:
    file_name: str
    link_width: Callable[[int], int]
    utilization: int
    power_mw: int
    temperature: Callable[[int], int]
    throttle_mask: Callable[[int], int]
    vram_used: Callable[[int], int]
    stress_process: bool
    kernel_tick: int | None


SCENARIOS: Final[tuple[Scenario, ...]] = (
    Scenario(
        file_name="vram-spike.jsonl",
        link_width=_const(16),
        utilization=95,
        power_mw=140_000,
        temperature=_const(78),
        throttle_mask=_const(0),
        vram_used=lambda tick: STRESS_BASE_BYTES + GPU_OVERHEAD_BYTES + tick * STRESS_STEP_BYTES,
        stress_process=True,
        kernel_tick=None,
    ),
    Scenario(
        file_name="pcie-downgrade.jsonl",
        link_width=lambda tick: 16 if tick < PCIE_DROP_TICK else 8,
        utilization=60,
        power_mw=150_000,
        temperature=_const(70),
        throttle_mask=_const(0),
        vram_used=_const(1024 * MIB),
        stress_process=False,
        kernel_tick=None,
    ),
    Scenario(
        file_name="thermal-throttle.jsonl",
        link_width=_const(16),
        utilization=98,
        power_mw=112_450,
        temperature=lambda tick: THERMAL_TEMPS[tick] if tick < THERMAL_START_TICK else THERMAL_HOT_C,
        throttle_mask=lambda tick: 0 if tick < THERMAL_START_TICK else THERMAL_MASK,
        vram_used=_const(1024 * MIB),
        stress_process=False,
        kernel_tick=THERMAL_KERNEL_TICK,
    ),
)


def load_models() -> ModuleType:
    spec = importlib.util.spec_from_file_location("necro_daemon_models", MODELS_PATH)
    if spec is None or spec.loader is None:
        raise SystemExit(f"cannot load {MODELS_PATH}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def stamp(moment: datetime) -> str:
    return f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"


def tick_time(tick: int) -> datetime:
    return BASE_TIME + timedelta(milliseconds=(tick + 1) * TICK_MS)


def envelope(kind: str, sequence: int, timestamp: str, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "kind": kind,
        "payload": payload,
        "schema_version": "1.0",
        "sequence": sequence,
        "session_id": SESSION_ID,
        "source": "daemon",
        "timestamp": timestamp,
    }


@dataclass(frozen=True)
class Built:
    envelopes: list[dict[str, Any]]
    gpu_processes_sequence: dict[int, int]  # tick -> sequence of that tick's gpu_processes


def build_scenario(scenario: Scenario) -> Built:
    events: list[dict[str, Any]] = [
        envelope(
            "session_start", 0, stamp(BASE_TIME),
            {
                "cpu_count": 16,
                "daemon_pid": 4242,
                "daemon_version": "0.1.0",
                "provenance": "synthesized",
                "sampling_interval_ms": 1000,
            },
        )
    ]
    gpu_process_sequence: dict[int, int] = {}
    sequence = 1
    for tick in range(TICKS):
        now = stamp(tick_time(tick))
        events.append(envelope("system_load", sequence, now, {
            "cpu_count": 16,
            "last_pid": 40100 + tick,
            "load1": 1.25,
            "load15": 0.95,
            "load5": 1.1,
            "running": 2,
            "total": 812,
        }))
        sequence += 1
        events.append(envelope("memory", sequence, now, {
            "mem_available_bytes": MEM_AVAILABLE,
            "mem_free_bytes": MEM_FREE,
            "mem_total_bytes": MEM_TOTAL,
            "swap_free_bytes": SWAP_FREE,
            "swap_total_bytes": SWAP_TOTAL,
        }))
        sequence += 1
        events.append(envelope("pcie_link", sequence, now, {
            "card": "card0",
            "current_speed_gts": 16.0,
            "current_width": scenario.link_width(tick),
            "max_speed_gts": 16.0,
            "max_width": 16,
            "pci_address": PCI_ADDRESS,
        }))
        sequence += 1
        mask = scenario.throttle_mask(tick)
        flags: tuple[dict[str, Any], ...] = ()
        if mask == THERMAL_MASK:
            flags = ({"bit": str(THERMAL_MASK), "name": "HW_THERMAL_SLOWDOWN"},)
        events.append(envelope("gpu_metrics", sequence, now, {
            "gpu_index": 0,
            "name": GPU_NAME,
            "pci_bus_id": PCI_ADDRESS,
            "power_draw_mw": scenario.power_mw,
            "temperature_c": scenario.temperature(tick),
            "throttle_flags": flags,
            "throttle_reasons_mask": str(mask),
            "utilization_percent": scenario.utilization,
            "uuid": GPU_UUID,
            "vram_total_bytes": VRAM_TOTAL,
            "vram_used_bytes": scenario.vram_used(tick),
        }))
        sequence += 1
        processes: tuple[dict[str, Any], ...] = ()
        if scenario.stress_process:
            processes = ({
                "create_time": STRESS_CREATE_TIME,
                "name": "stress-vram",
                "pid": STRESS_PID,
                "process_type": "compute",
                "state": "running",
                "vram_used_bytes": STRESS_BASE_BYTES + tick * STRESS_STEP_BYTES,
            },)
        gpu_process_sequence[tick] = sequence
        events.append(envelope("gpu_processes", sequence, now, {
            "gpu_index": 0,
            "gpu_uuid": GPU_UUID,
            "processes": processes,
            "truncated": False,
        }))
        sequence += 1
        if scenario.kernel_tick == tick:
            entries = tuple(
                {"message": message, "priority": priority, "timestamp": when}
                for when, priority, message in KERNEL_ENTRIES
            )
            kernel_time = stamp(tick_time(tick) + timedelta(milliseconds=KERNEL_OFFSET_MS))
            events.append(envelope("kernel_log", sequence, kernel_time, {"entries": entries}))
            sequence += 1
    return Built(envelopes=events, gpu_processes_sequence=gpu_process_sequence)


def render_lines(models: ModuleType, raw_events: list[dict[str, Any]]) -> str:
    """Validate every envelope with the Pydantic models, then serialize it. Raises on failure."""
    lines: list[str] = []
    for raw in raw_events:
        validated = models.ENVELOPE_ADAPTER.validate_python(raw)
        dumped = validated.model_dump(mode="json")
        lines.append(json.dumps(dumped, sort_keys=True, separators=(",", ":")))
    return "\n".join(lines) + "\n"


def build_anchors(sequences: dict[str, int]) -> str:
    anchors: dict[str, Any] = {
        "pcie-downgrade.jsonl": {
            "expect": {"card": "card0", "classification": "degraded"},
            "input": {"at_sequence": sequences["pcie-downgrade.jsonl"]},
            "tool": "inspect_pcie_bus",
        },
        "thermal-throttle.jsonl": {
            "expect": {"finding": "thermal_throttle", "gpu_index": 0},
            "input": {"at_sequence": sequences["thermal-throttle.jsonl"]},
            "tool": "audit_kernel_throttling",
        },
        "vram-spike.jsonl": {
            "expect": {"flag": "runaway", "pid": STRESS_PID},
            "input": {"at_sequence": sequences["vram-spike.jsonl"]},
            "tool": "trace_vram_hogs",
        },
    }
    return json.dumps(anchors, sort_keys=True, separators=(",", ":")) + "\n"


def write_atomic(target: Path, text: str) -> None:
    """Write to a temporary file beside the target, then replace. Never leave a partial file."""
    temp = target.with_name(f".{target.name}.tmp")
    try:
        with temp.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
    except BaseException:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass
        raise


def main() -> int:
    models = load_models()
    anchor_ticks = {
        "vram-spike.jsonl": ANCHOR_VRAM_TICK,
        "pcie-downgrade.jsonl": ANCHOR_PCIE_TICK,
        "thermal-throttle.jsonl": ANCHOR_THERMAL_TICK,
    }
    outputs: dict[str, str] = {}
    sequences: dict[str, int] = {}
    try:
        for scenario in SCENARIOS:
            built = build_scenario(scenario)
            outputs[scenario.file_name] = render_lines(models, built.envelopes)
            sequences[scenario.file_name] = built.gpu_processes_sequence[anchor_ticks[scenario.file_name]]
    except Exception as exc:  # validation failure: write nothing, report, exit 1
        print(f"synthesize_traces: validation failed, no files written: {exc}", file=sys.stderr)
        return 1

    TRACE_DIR.mkdir(parents=True, exist_ok=True)
    for file_name, text in outputs.items():
        write_atomic(TRACE_DIR / file_name, text)
    write_atomic(TRACE_DIR / "anchors.json", build_anchors(sequences))
    print(f"wrote {len(outputs)} traces and anchors.json to {TRACE_DIR}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
