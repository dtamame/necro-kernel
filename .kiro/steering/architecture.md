# necro-kernel Architecture

`necro-kernel` is an observability chimera. It bridges low-level Linux kernel and NVIDIA GPU telemetry with an MCP (Model Context Protocol) agentic control room. All code generation and agent orchestration in this repository must respect the component boundaries below.

## Repository Layout

```
necro-kernel/
├── daemon/       # Component 1: Python hardware collector + SSE + JSONL traces
├── mcp-server/   # Component 2: TypeScript MCP server (stdio + SSE)
├── stitch-lab/   # Component 3: Web dashboard ("The Stitch Lab")
├── scripts/      # Dev and ops helper scripts
└── traces/       # JSONL session traces (traces/latest.jsonl)
```

## Data Flow

```
/proc, /sys/class/drm, NVML ──► daemon ──► SSE  http://127.0.0.1:8765/events ──► stitch-lab (live)
                                   │                                     └──► mcp-server (diagnostics)
                                   └──► traces/latest.jsonl ──► stitch-lab (replay mode)
```

- The daemon is the only component that touches hardware. The MCP server and dashboard consume daemon output and must not read `/proc`, `/sys`, or NVML directly for telemetry.
- Components communicate only through the SSE stream, the JSONL trace format, and MCP JSON-RPC. No shared in-process state across components.

## Component 1: `daemon/` (Python 3.12+)

A lightweight hardware collector.

- **Language/runtime:** Python 3.12 or newer.
- **Data sources:**
  - `nvidia-ml-py` (imported as `pynvml`) for GPU telemetry.
  - `psutil` for process and system metrics.
  - Direct reads from `/proc` and `/sys/class/drm`.
- **Live output:** Server-Sent Events on localhost only: `http://127.0.0.1:8765/events`. Bind to `127.0.0.1`, never `0.0.0.0`.
- **Recorded output:** structured JSONL session traces at `traces/latest.jsonl`. One JSON object per line. The format must be stable and versioned, because cloud replay mode depends on it being deterministic.
- **Event model:** every SSE event and every JSONL line uses the same Pydantic v2 event schema. A trace line must be replayable as if it were a live SSE event.
- **Design rules:**
  - Keep the collector lightweight: no heavy frameworks, minimal dependencies, bounded memory, and a fixed sampling interval.
  - Parsers (for `/proc`, `/sys/class/drm`, NVML output) are pure functions that take raw text or bytes and return validated models. I/O is kept separate from parsing so parsers can be property-tested.
  - Timestamps are explicit fields in each event, never implicit. Replay must not depend on wall-clock time.

## Component 2: `mcp-server/` (TypeScript)

A Model Context Protocol server built on `@modelcontextprotocol/sdk`.

- **Transports:** stdio and SSE.
- **Read-only diagnostic tools** (deterministic: the same input and trace give the same output, with no side effects):
  - `inspect_pcie_bus`
  - `trace_vram_hogs`
  - `audit_kernel_throttling`
- **Human-in-the-loop remediation tools** (change system state only after explicit human confirmation, see `safety-and-testing.md`):
  - `generate_systemd_override`
  - `renice_rogue_process`
- **Design rules:**
  - Each tool is defined by a Zod input schema and a Zod output schema, and the MCP tool metadata is derived from them.
  - Diagnostic tools must work against both live daemon data and a JSONL trace, so they behave the same in cloud replay.
  - Tool results are structured data. Errors are returned as structured MCP tool errors, never as thrown exceptions that tear down the transport.
  - Agent reasoning traces emitted by the server use a schema the Stitch Lab can display next to the hardware events.

## Component 3: `stitch-lab/` (Web dashboard)

"The Stitch Lab" is a web dashboard that shows raw hardware telemetry side by side with agent reasoning traces.

- **Two data modes, selectable at runtime:**
  - **Live:** subscribes to the local SSE stream at `http://127.0.0.1:8765/events`.
  - **Replay:** loads a static JSONL trace (such as `traces/latest.jsonl`) and plays it back deterministically.
- **Cloud requirement:** replay mode must work with no local GPU, no daemon, and no network access to localhost. A cloud deployment ships a static trace and runs entirely in replay mode.
- **Layout:** raw telemetry and agent reasoning are shown in parallel panes aligned on the same timeline.
- **Design rules:**
  - Live and replay modes feed one shared event pipeline, so the UI cannot tell them apart.
  - All incoming events (SSE or JSONL) are validated with Zod before rendering. Invalid lines are shown as warnings and skipped. They must not break the UI.

## Cross-Cutting Conventions

- **Single source of truth for event schemas:** the Pydantic v2 models in `daemon/` are canonical. The Zod schemas in `mcp-server/` and `stitch-lab/` must mirror them, and a change to one requires a matching change to the others in the same change set.
- **Determinism:** anything used in replay or in diagnostic tools must be reproducible from a trace alone.
- **Local-first:** nothing in the live path requires a cloud service. Network binding stays on loopback unless a task explicitly says otherwise.
- **Dependencies:** add a dependency only when the standard library or an existing dependency can't do the job. Pin versions in lockfiles.
- **Safety and testing rules** in `safety-and-testing.md` apply to every component and take priority over convenience.
