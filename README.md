# necro-kernel

**An observability chimera.** `necro-kernel` stitches raw Linux kernel telemetry (`/proc`, `/sys/class/drm`) and NVIDIA GPU telemetry (NVML) into one versioned event stream. Three components consume that stream: an MCP server that gives AI agents five diagnostic and remediation tools, and a browser dashboard, The Stitch Lab, that shows the same telemetry next to the agent's reasoning.

The safety rule runs through every component: diagnostics are read-only and deterministic. Remediation never changes a host without an explicit `confirm: true`, and in replay mode it never changes anything at all.

> License: MIT (see `LICENSE`).

---

## Contents

1. [Architecture](#architecture)
2. [Repository layout](#repository-layout)
3. [Quickstart](#quickstart)
4. [The MCP tools](#the-mcp-tools)
5. [Kiro engineering artifacts (`.kiro/`)](#kiro-engineering-artifacts-kiro)
6. [Property-based testing](#property-based-testing)
7. [Multi-agent Kiro Crew](#multi-agent-kiro-crew)
8. [Status and known limitations](#status-and-known-limitations)

---

## Architecture

Telemetry flows in one direction. Only the daemon touches the hardware. Everything downstream reads the same serialized event envelope, whether it arrives over SSE, from a JSONL trace, or from a browser file.

```
 Linux host (loopback only)                                  Agent / human
 ┌──────────────────────────────────────────────────────┐   ┌────────────────────┐
 │ /proc/loadavg  /proc/meminfo  /proc/<pid>/stat       │   │  MCP client        │
 │ /sys/class/drm/card*/device/*_link_*                 │   │  (Kiro, Claude, …) │
 │ NVIDIA NVML (pynvml)   psutil   journalctl -k        │   └─────────▲──────────┘
 └───────────────┬──────────────────────────────────────┘             │ stdio
                 │ read-only                                          │ or Streamable HTTP
                 ▼                                                    │ 127.0.0.1:8766/mcp
 ┌──────────────────────────────────────────────────────┐   ┌─────────┴──────────────────┐
 │ daemon/  (Python 3.12, FastAPI, Pydantic v2)         │   │ mcp-server/  (TypeScript)  │
 │  Collector thread → Emitter → Event_Ring_Buffer      │   │  Telemetry_Source          │
 │  Pydantic envelope = canonical schema                │──►│   live: SSE /events        │
 │  GET /events (SSE)   GET /snapshot   JSONL trace     │   │   replay: JSONL trace file │
 │  127.0.0.1:8765 only                                 │   │  Tool_Core handlers        │
 └───────────────┬──────────────────────────────────────┘   │  5 MCP tools, Zod schemas  │
                 │                                          └─────────┬──────────────────┘
                 │ traces/latest.jsonl                                │ shared pure TS
                 ▼                                                    ▼
 ┌──────────────────────────────────────────────────────┐   ┌────────────────────────────┐
 │ scripts/inject_fault.py   scripts/synthesize_traces  │   │ packages/tool-core         │
 │  controlled VRAM/CPU load  deterministic incidents   │   │  Zod mirror of the schema  │
 └──────────────────────────────────────────────────────┘   │  replay engine, 5 tools    │
                                                            └─────────┬──────────────────┘
                                                                      │ same functions, in the browser
                                                                      ▼
                                                            ┌────────────────────────────┐
                                                            │ stitch-lab/  (React + Vite)│
                                                            │  Telemetry pane  |  MCP    │
                                                            │  (left)          |  console │
                                                            │                  (right)   │
                                                            │  Incident Replay Selector  │
                                                            └────────────────────────────┘
```

The same flow as a Mermaid diagram (GitHub renders it):

```mermaid
flowchart LR
  subgraph HOST["Linux host"]
    PROC["/proc, /sys/class/drm"]
    NVML["NVIDIA NVML"]
    JRN["journalctl -k"]
  end
  subgraph DAEMON["daemon/ — 127.0.0.1:8765"]
    COL["Collector (readers + pure parsers)"] --> EM["Emitter: Pydantic envelope"]
    EM --> SSE["GET /events (SSE)"]
    EM --> SNAP["GET /snapshot"]
    EM --> TRACE["traces/latest.jsonl"]
  end
  subgraph MCP["mcp-server/ — stdio | 127.0.0.1:8766/mcp"]
    LIVE["Telemetry_Source (live or replay)"] --> TOOLS["5 MCP tools"]
    TOOLS --> REASON["agent_reasoning events"]
  end
  subgraph CORE["packages/tool-core — pure, browser-safe"]
    ZOD["Zod mirror + replay engine + tool handlers"]
  end
  subgraph LAB["stitch-lab/ — The Stitch Lab"]
    VIEW["Telemetry pane | MCP console"]
  end
  PROC --> COL
  NVML --> COL
  JRN --> COL
  SSE --> LIVE
  TRACE -->|"REPLAY_MODE=true"| LIVE
  TOOLS --> ZOD
  ZOD --> VIEW
  TRACE -->|"static replay"| VIEW
```

### Why the design looks like this

| Decision | Reason |
|---|---|
| One Pydantic v2 envelope for SSE and JSONL | A trace line replays exactly like a live event. |
| Zod mirror of the same envelope in TypeScript | Each consumer validates input at its boundary. |
| Tool logic in one pure package (`tool-core`) | The MCP server and the browser run the same code, so a trace gives the same answer everywhere. |
| Daemon is the only process that reads hardware | The MCP server and the dashboard cannot drift from the kernel view. |
| Loopback binding only | Telemetry about processes is not exposed to the network. |
| Remediation returns a preview, applies only with `confirm: true` | A human decides every host change. |

---

## Repository layout

```
necro-kernel/
├── daemon/                 Python 3.12 collector: NVML, psutil, /proc, /sys/class/drm, SSE, snapshot, JSONL
│   ├── src/necro_daemon/   models.py (canonical schema), parsers.py, collectors.py, server.py, config.py
│   └── tests/              pytest + hypothesis property tests
├── packages/tool-core/     pure browser-safe TypeScript: Zod mirror, replay engine, five tool handlers
├── mcp-server/             MCP server over @modelcontextprotocol/sdk (stdio and Streamable HTTP)
├── stitch-lab/             The Stitch Lab dashboard (Vite + React + TypeScript)
│   └── public/traces/      incident traces and anchors.json
├── scripts/
│   ├── inject_fault.py     controlled VRAM and CPU pressure; records live incident traces
│   └── synthesize_traces.py  deterministic generator for synthesized incident traces
├── shared/                 event-envelope.schema.json (drift-check export of the Pydantic schema)
├── crew/                   Kiro Crew configuration: three-agent workflow over the MCP server
├── .kiro/                  steering, specs, and hooks (see below)
├── package.json            npm workspace root: packages/*, mcp-server, stitch-lab
└── LICENSE
```

---

## Quickstart

### Prerequisites

- Python 3.12 or newer, with [`uv`](https://docs.astral.sh/uv/).
- Node.js 20 LTS or newer, with npm.
- Linux. The daemon reads `/proc` and `/sys/class/drm`, and journal collection needs `journalctl`.
- An NVIDIA GPU and driver for live GPU metrics. Without them the daemon still runs and reports the GPU sources as unavailable.

### 1. Install

```bash
git clone https://github.com/dtamame/necro-kernel.git
cd necro-kernel
npm install                     # installs every TypeScript workspace
cd daemon && uv sync && cd ..   # installs the Python daemon and dev tools
```

Build the shared TypeScript package before anything that imports it:

```bash
npm run build -w @necro-kernel/tool-core
```

### 2. Run the local daemon (`127.0.0.1:8765`)

```bash
cd daemon
uv run necro-daemon
```

The daemon binds only to `127.0.0.1:8765`. Check it in another terminal:

```bash
curl -s http://127.0.0.1:8765/snapshot | head -c 400
curl -N http://127.0.0.1:8765/events     # Server-Sent Events stream, Ctrl-C to stop
```

Configuration uses environment variables with the `NECRO_DAEMON_` prefix. Unknown variables with that prefix are rejected at startup.

| Variable | Default | Meaning |
|---|---|---|
| `NECRO_DAEMON_SAMPLING_INTERVAL_MS` | `1000` | Sampling tick, 100 to 60000 ms |
| `NECRO_DAEMON_TRACE_ENABLED` | `false` | Record the session to a JSONL trace |
| `NECRO_DAEMON_TRACE_PATH` | `traces/latest.jsonl` | Trace file (not under `/proc`, `/sys`, `/dev`) |
| `NECRO_DAEMON_TRACE_MAX_BYTES` | 100 MiB | Recording stops at this size |
| `NECRO_DAEMON_CORS_ORIGINS` | `http://127.0.0.1:5173` | Comma-separated origin allowlist |

To record while you work:

```bash
NECRO_DAEMON_TRACE_ENABLED=true uv run necro-daemon
```

### 3. Run the MCP server

The server is a TypeScript program. Build it once, then choose a transport.

```bash
cd mcp-server
npm run build
```

**stdio (for MCP clients that spawn the server):**

```bash
cd mcp-server
REPLAY_MODE=false DAEMON_URL=http://127.0.0.1:8765 node dist/main.js
```

**Streamable HTTP on loopback, port 8766:**

```bash
cd mcp-server
MCP_TRANSPORT=http REPLAY_MODE=false DAEMON_URL=http://127.0.0.1:8765 node dist/main.js
# endpoint: http://127.0.0.1:8766/mcp
```

The HTTP transport checks the `Host` and `Origin` headers against loopback and the configured port. It refuses any other host with `403`, and it refuses bodies over 1 MiB with `413`.

Useful server variables:

| Variable | Default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `MCP_HTTP_PORT` | `8766` | HTTP port; the host is fixed at `127.0.0.1` |
| `REPLAY_MODE` | `false` | `true` reads a trace file instead of the daemon |
| `TRACE_ROOT` | current directory | Trace files must resolve inside this directory |
| `TRACE_PATH` | none | Required with `REPLAY_MODE=true`; relative to `TRACE_ROOT` |
| `DAEMON_URL` | `http://127.0.0.1:8765` | Must be a loopback `http` URL |
| `NECRO_CRITICAL_PROCESSES` | none | Extra process names that renice refuses to touch |

Replay an incident with no daemon and no GPU:

```bash
cd mcp-server
REPLAY_MODE=true TRACE_ROOT=../stitch-lab/public/traces TRACE_PATH=vram-spike.jsonl node dist/main.js
```

### 4. Inject faults on demand (`scripts/inject_fault.py`)

Run this while the daemon is up, so the anomaly shows in the live stream. Every run has a duration limit and releases its memory and worker processes on exit, `Ctrl-C`, or a signal.

```bash
# Growing VRAM pressure: the runaway detector should flag the process.
uv run --project daemon python scripts/inject_fault.py --mode vram \
  --mib 2048 --ramp-steps 20 --ramp-interval 0.5 --duration 60

# Record that same run into the bundled trace directory.
uv run --project daemon python scripts/inject_fault.py --mode vram \
  --record-traces --mib 2048 --ramp-steps 20 --ramp-interval 0.5 --duration 60

# CPU worker: a renice candidate you can target with renice_rogue_process.
uv run --project daemon python scripts/inject_fault.py --mode cpu --workers 2 --duration 60
```

Notes:

- The VRAM backend order is the CUDA Driver API through `ctypes` (`libcuda`), then the CUDA runtime through `ctypes` (`libcudart`), then PyTorch, then CuPy. The first two need no Python packages. If none is available, the script prints why each one failed and exits non-zero.
- `--record-traces` writes to a temporary file and renames it only after a clean finish. A `Ctrl-C` leaves no partial trace.
- Recording needs the daemon on `127.0.0.1:8765`, and a ramp interval shorter than the daemon's 1000 ms tick.

Regenerate the synthesized incident traces (deterministic, byte-stable):

```bash
uv run --project daemon python scripts/synthesize_traces.py
```

### 5. The Stitch Lab

**Local development, live or replay:**

```bash
npm run dev -w @necro-kernel/stitch-lab    # http://127.0.0.1:5173
```

Live mode needs the daemon on `127.0.0.1:8765`. The replay selector works without it.

**Static cloud replay build (no daemon, no GPU, no loopback requests):**

```bash
VITE_DEPLOY_TARGET=cloud npm run build -w @necro-kernel/stitch-lab
# serve stitch-lab/dist with any static host, for example:
npm run preview -w @necro-kernel/stitch-lab
```

The cloud build starts in replay mode, hides live mode, and includes no daemon URL. Each incident trace loads from `traces/` in the same origin. Remediation in this build always returns `simulated_approved` with `applied: false`.

### 6. Run the checks

```bash
cd daemon && uv run pytest -v
cd .. && npm test --workspaces --if-present
npm run build -w @necro-kernel/stitch-lab
```

---

## The MCP tools

Five tools are registered with the MCP server. Each has a Zod input schema and a Zod output schema, and the same handler runs in the server and in the browser.

| Tool | Kind | What it does |
|---|---|---|
| `inspect_pcie_bus` | read-only | Compares current and maximum PCIe link speed and width for each card. Flags `degraded` when the width drops, or the speed drops under load. A speed drop on an idle GPU is reported as `power_saving_downshift`. |
| `trace_vram_hogs` | read-only | Ranks GPU processes by VRAM. Flags `zombie` processes (their PID is gone) and `runaway` processes (VRAM grew over the last K samples by at least T MiB). |
| `audit_kernel_throttling` | read-only | Decodes the NVML throttle bitmask into named flags and correlates them with load, memory, and recent kernel log warnings. |
| `generate_systemd_override` | remediation | Builds a `MemoryMax`, `CPUQuota`, or `Nice` drop-in and a unified diff. It never runs `systemctl` and never writes the file. |
| `renice_rogue_process` | remediation | Lowers a process's priority (nice 0 to 19 only). It refuses PIDs 0, 1, and 2, the server and its parent, and a denylist of system processes. |

Every tool takes an optional `at_sequence`, so the same evaluation point gives the same answer. Remediation tools return a dry-run preview unless `confirm` is the boolean `true`. A string `"true"`, the number `1`, or any other value is a validation error.

Safety rules the tools enforce:

- No shell. The renice path calls Node's `os.setPriority`; it starts no subprocess. Unit names pass a strict allowlist, and directive values reject newlines, brackets, and `=`.
- Renice never raises priority. A requested nice below the process's current nice is refused.
- In replay mode, a confirmed remediation returns `simulated_approved` and changes nothing.

---

## Kiro engineering artifacts (`.kiro/`)

The project was built spec-first with Kiro. Everything below lives in `.kiro/` and is committed.

### Steering: `.kiro/steering/`

Steering files apply to every interaction and are the rules the generated code must follow.

| File | Purpose |
|---|---|
| `architecture.md` | Component boundaries, data flow, the rule that only the daemon reads hardware, loopback-only networking, and the canonical schema owner (Pydantic). |
| `safety-and-testing.md` | Strict schema validation at every boundary; `nvmlShutdown` in `try…finally`; remediation gates (`confirm: true`, nice bounds, unit-name allowlist, no shell); resilient parsing that degrades to warning events; the property-based testing mandate. |

### Specs: `.kiro/specs/necro-kernel/`

| File | Purpose |
|---|---|
| `requirements.md` | 36 requirements in EARS form, with a glossary and resolved decisions. Covers the envelope, parsers, NVML lifecycle, tools, replay mode, the Stitch Lab, and the test mandates. |
| `design.md` | Architecture, component interfaces, exact Pydantic and Zod models, 82 numbered correctness properties, error handling, and the test strategy with a property-to-file map. |
| `.config.kiro` | Spec metadata. |

`tasks.md` breaks the work into checked and unchecked tasks, each tied to the requirements and design properties it covers.

Spec decisions worth knowing before you read the code:

- The MCP server uses the Streamable HTTP transport, not the older SSE transport, and binds only to `127.0.0.1`.
- Replay-mode remediation is simulated. Nothing about the host changes, so the public demo is safe to click through.
- Incident traces carry a provenance tag. `vram-spike.jsonl` is meant to be a real recording; the other two are synthesized, and the UI labels them.

### Hooks: `.kiro/hooks/`

| File | Trigger | Action |
|---|---|---|
| `pbt-daemon-on-save.json` | save of `daemon/**/*.py` | runs the daemon's pytest suite, once, in single-run mode |
| `pbt-mcp-server-on-save.json` | save of `mcp-server/**/*.ts` | runs the MCP server's `npm test`, once |

Both hooks run the property-based suites on every save, so a regression in a parser or a tool surfaces during editing.

---

## Property-based testing

The low-level parsers, the frame guard, and the remediation input rules are tested with generated inputs, not only examples. Each suite runs with a fixed seed so failures are reproducible in CI.

### `hypothesis` — Python daemon (`daemon/tests/test_properties.py`)

| Invariant | Applies to |
|---|---|
| **Totality:** arbitrary bytes, arbitrary text, and truncated valid input never raise. The result is a validated model or a structured warning. | `/proc/loadavg`, `/proc/meminfo`, DRM link speed and width, PCI address, `/proc/<pid>/stat`, throttle bitmask, journal JSON, trace line reader |
| **Round-trip:** a valid envelope encodes and decodes to an equal envelope, and encoding is deterministic. | every event kind the tests build, including `processes` and `agent_reasoning` |
| **Bounds:** returned models satisfy their invariants (used ≤ total, running ≤ total, widths in {1, 2, 4, 8, 12, 16, 32}, speed in (0, 256] GT/s). | all parsers |
| **Throttle round-trip:** decoding then encoding returns the original mask for every 64-bit value, in ascending bit order. | throttle decoder |
| **Corrupted files:** a collection cycle over corrupted or missing `/proc` files still emits events and warnings and never raises. | collector |
| **Selection:** the process payload contains every GPU PID, is sorted and unique, and never exceeds the top-64-plus-GPU bound. | process selection |
| **Remediation bounds:** every integer outside 0 to 19 is rejected for `nice`, and every integer inside is accepted. | renice arguments |

### `fast-check` — TypeScript (`packages/tool-core/tests`, `mcp-server/tests`)

| Invariant | Applies to |
|---|---|
| **Verdict invariants:** every frame classification is `forward`, `error`, or `drop`. Forwarded messages carry `jsonrpc: "2.0"`. Error codes are -32700, -32600, or -32601. | JSON-RPC frame guard |
| **Invalid UTF-8 is a parse error:** any frame that is not valid UTF-8 gets -32700. | frame guard |
| **Truncation:** a complete request is forwarded; every strict prefix is a -32700 error, never a forward. | frame guard |
| **Oversized frames:** any frame over 1 MiB gets -32600. | frame guard |
| **One verdict per line:** however the byte stream is split into chunks, each line yields exactly one valid verdict. | line buffer plus frame guard |
| **Unit-name injection:** any name with a character outside the allowlist, with `..`, or with a leading `-` is rejected. Shell payloads such as `x.service; rm -rf /` are rejected. | `generate_systemd_override` |
| **Directive injection:** values containing a newline, carriage return, `[`, `]`, or `=` are rejected. | `generate_systemd_override` |
| **Nice bounds:** exactly the integers 0 to 19 pass the input schema. | `renice_rogue_process` |
| **No effect without approval:** the priority effect is called zero times unless `confirm` is the boolean `true`. | `renice_rogue_process` |
| **Path containment:** a trace path is accepted only when it has no `..` segment and stays inside `TRACE_ROOT`. | path guard |
| **Determinism:** equal inputs and equal event sequences give equal tool results. | every diagnostic tool |
| **Purity:** the shared package imports no Node built-ins and calls no clock or random source (checked by reading its source). | `tool-core` |

### Run them

```bash
cd daemon && uv run pytest -v                         # hypothesis suite
cd packages/tool-core && npm test                     # fast-check and purity suite
cd mcp-server && npm test                             # fast-check frame, tool, and path suite
cd stitch-lab && npm test                             # replay engine and theme contrast suite
```

The property tests need no GPU, no network, and no running daemon. NVML is replaced by a fake module, and `/proc` and `/sys` content comes from generated bytes or temporary directories.

---

## Multi-agent Kiro Crew

`crew/` holds a three-agent configuration that drives the MCP server as a team: one agent watches, one diagnoses, and one proposes fixes. The Patch Surgeon never applies a change without a human `confirm: true`. The folder is written so it can be mirrored unchanged to a separate `necro-kernel-crew` repository.

| Agent | Role | Tools |
|---|---|---|
| Kernel Watcher | Polls the host and reports drift | `inspect_pcie_bus`, `audit_kernel_throttling` (read-only) |
| NVML Analyst | Finds the process behind a VRAM spike | `trace_vram_hogs` (read-only) |
| Patch Surgeon | Proposes bounded fixes for a human to approve | `generate_systemd_override`, `renice_rogue_process` (dry-run until a human approves) |

See [`crew/README.md`](crew/README.md) for the workflow and [`crew/mcp.json`](crew/mcp.json) for the server wiring.

---

## Status and known limitations

**Test results (last recorded runs):**

| Suite | Command | Result |
|---|---|---|
| Daemon, Python (hypothesis, pytest) | `cd daemon && uv run pytest -v` | 57 tests collected. The last run had one failure, which is fixed; a clean run is still needed. |
| Tool_Core, TypeScript (fast-check, vitest) | `cd packages/tool-core && npm test` | 22 passed |
| MCP server, TypeScript (fast-check, vitest) | `cd mcp-server && npm test` | 13 passed |
| Stitch Lab, TypeScript (vitest) | `cd stitch-lab && npm test` | 8 passed |
| Builds | `npm run build -w @necro-kernel/tool-core`, `-w @necro-kernel/mcp-server`, `-w @necro-kernel/stitch-lab` | All three completed |

Run every suite once from a clean install before you rely on these numbers. The task list in `.kiro/specs/necro-kernel/tasks.md` tracks the open verification steps.

**Not yet done, or done with a caveat:**

- **`vram-spike.jsonl` is a synthesized placeholder.** It is labeled as synthesized in the UI. Replace it with a real recording by running `inject_fault.py --mode vram --record-traces` on the RTX 4060. Until then, a recorded-provenance check on this file should fail; the design asks for that check, and it should be confirmed in the test code.
- **`shared/event-envelope.schema.json` is generated from the Pydantic models.** Regenerate it after any change to `models.py` with `uv run --project daemon python -c "from necro_daemon.models import export_json_schema; export_json_schema()"`. A CI step that fails on drift is still to be added.
- **The three incident traces were hand-written and then cross-checked against the generator's intent, not produced by running it.** Run `scripts/synthesize_traces.py` and confirm the output matches.
- **Renice uses `os.setPriority`, which changes one thread.** On Linux the nice value applies to a single thread, so a multi-threaded target can keep its other threads at the old priority. The tool reports this limit.
- **The cloud bundle check is not automated.** The design calls for a test that scans the cloud build for loopback URLs. That test is still to be written, so check the bundle by hand until it exists.
- **Live GPU behavior is tested with fakes only.** The NVML adapter, the sysfs parsers, and the collector are exercised with a fake module and fixture bytes. Run the daemon on real hardware before trusting the numbers.
- **Some agent-reasoning events are produced by the server only.** The Stitch Lab adds its own reasoning events in replay mode.
- **Open tasks.** Recording the RTX 4060 `vram-spike.jsonl`, confirming the synthesized traces match the generator, the cloud bundle scan test, and the cloud deployment are unchecked in `.kiro/specs/necro-kernel/tasks.md`.
