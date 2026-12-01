# Design Document

## Overview

`necro-kernel` collects Linux kernel and NVIDIA GPU telemetry in a Python Daemon, publishes it as one versioned Event_Envelope stream (SSE, `/snapshot`, JSONL Trace_File), and exposes five tools over MCP. The same five tool handlers run in the MCP_Server and in the browser-based Stitch_Lab through the shared Tool_Core package, so a recorded or synthesized Trace_File produces the same diagnostic and remediation results everywhere. The public deployment is a static Stitch_Lab build that replays bundled Incident_Traces with no Daemon, no MCP_Server, no GPU, and no loopback access.

This document covers the architecture, component interfaces, and exact data models. It satisfies Requirements 1 to 36 and the steering documents `.kiro/steering/architecture.md` and `.kiro/steering/safety-and-testing.md`, which take priority.

### Key design decisions

| Decision | Rationale |
|---|---|
| FastAPI + `uvicorn` + `sse-starlette` for the Daemon HTTP layer, bound to `127.0.0.1:8765` | The user requested FastAPI; `sse-starlette` provides a tested `text/event-stream` response with `id`, `event`, `data` and periodic comment pings. |
| One canonical Event_Envelope (Pydantic v2, discriminated on `kind`) for SSE, Trace_File lines, `/snapshot`, Warning_Events and Reasoning_Trace_Events | A trace line is replayable as a live event by construction (Req 1, 2.7). |
| Tool_Core (`packages/tool-core/`): pure TypeScript with the Zod mirror, the Trace_Reader, the EventStore, and the five handlers | The MCP_Server and the static Stitch_Lab produce equal results from equal traces (Req 36.7) without hosting a server in the cloud. |
| Priority_Effect is injected through Tool_Context, and only the MCP_Server in Live_Mode supplies one | Tool_Core stays free of I/O; every other caller gets `simulated_approved` by construction (Req 36.9 to 36.11). |
| `journalctl -k` is collected by the Daemon and streamed as `kernel_log` events | `audit_kernel_throttling` stays deterministic and reproducible from a trace (Req 9, 22.9). |
| Deterministic Trace_Synthesizer built on the Daemon's Pydantic models and Event_Codec | `pcie-downgrade.jsonl` and `thermal-throttle.jsonl` are byte-identical on every run and always schema-valid (Req 29.10 to 29.14). |
| Timestamps are RFC 3339 UTC strings with exactly three fractional digits and `Z` | Byte-stable round-trip in Python and JavaScript, no timezone or precision drift (Req 1.5, 2.3, 2.4). |
| The 64-bit throttle bitmask is a decimal string on the wire | Values up to 2^64 − 1 exceed JavaScript safe integers; Python holds an `int`, Zod parses to `bigint` (Req 7.4). |
| The Stitch_Lab never supplies a Priority_Effect, in any mode | Least privilege: host changes happen only through the MCP_Server in Live_Mode, after `confirm: true`. |

### Deviations from steering

These deviations are recorded in the requirements' introduction and are restated here so reviewers can find them.

1. **Streamable HTTP instead of the legacy MCP SSE transport.** The MCP_Server uses the SDK's Streamable HTTP server transport, which can stream responses as SSE. It binds only to `127.0.0.1`, validates `Host` and `Origin`, and caps request bodies at 1 MiB (Req 18). The Daemon's own `/events` SSE endpoint is unaffected.
2. **New top-level `packages/tool-core/` directory.** It is shared, stateless code. Components still communicate only through SSE, JSONL, and MCP JSON-RPC.
3. **FastAPI despite "no heavy frameworks".** The user asked for it explicitly. The Daemon still keeps bounded memory (ring buffer 1024, per-client queues 256), a fixed Sampling_Interval, and a single collector thread.

## Architecture

### Repository layout

```
necro-kernel/
├── package.json                  # npm workspace root: "workspaces": ["packages/*", "mcp-server", "stitch-lab"]
├── package-lock.json             # pins all TypeScript dependency versions
├── daemon/                       # Component 1 (Python 3.12+, managed by uv)
│   ├── pyproject.toml            # requires-python = ">=3.12"
│   ├── uv.lock                   # pins all Python dependency versions
│   ├── src/necro_daemon/
│   │   ├── __main__.py           # entry point: config → app → uvicorn
│   │   ├── config.py             # DaemonConfig
│   │   ├── models/               # canonical Pydantic v2 models
│   │   │   ├── common.py         # scalar types, StrictModel, constants
│   │   │   ├── payloads.py       # hardware, session_start and warning payloads
│   │   │   ├── reasoning.py      # agent_reasoning payloads and tool-input mirrors
│   │   │   ├── envelope.py       # per-kind envelopes, EventEnvelope, EVENT_ADAPTER
│   │   │   └── snapshot.py       # /snapshot response model
│   │   ├── codec.py              # Event_Codec and Python Trace_Reader
│   │   ├── parsers/              # pure Parsers (no I/O)
│   │   │   ├── loadavg.py  meminfo.py  drm.py  proc_stat.py
│   │   │   ├── throttle.py  nvml_normalize.py  journal.py  sse.py
│   │   ├── readers/              # Telemetry_Source_Readers (I/O only)
│   │   │   ├── procfs.py  drm.py  psutil_reader.py  journal.py
│   │   ├── nvml_adapter.py       # NVML lifecycle and queries
│   │   ├── scheduler.py          # TickScheduler (pure)
│   │   ├── collector.py          # Collector thread
│   │   ├── kernel_log.py         # Kernel_Log_Collector (asyncio subprocess)
│   │   ├── emitter.py            # sequence numbers, warning rate limiter, fan-out
│   │   ├── hub.py                # Event_Ring_Buffer and ClientQueue
│   │   ├── trace_writer.py       # Trace_Writer
│   │   ├── http_app.py           # FastAPI app factory
│   │   ├── synth/                # Trace_Synthesizer scenarios
│   │   └── fault/                # Fault_Injector: cli, vram, backends, cpu, recorder
│   └── tests/                    # pytest + hypothesis, fixtures for /proc and /sys
├── packages/
│   └── tool-core/                # @necro-kernel/tool-core (pure, browser-compatible)
│       ├── src/
│       │   ├── schemas/          # Event_Envelope Zod mirror, tool I/O schemas
│       │   ├── trace/            # TypeScript Trace_Reader and encoder
│       │   ├── engine/           # EventStore, anchor resolution, anchored views
│       │   ├── tools/            # five handlers + invokeTool
│       │   ├── context.ts        # ToolContext, PriorityEffect, Baseline_Denylist
│       │   └── index.ts          # public API
│       └── test/                 # vitest + fast-check, static purity check
├── mcp-server/                   # Component 2 (TypeScript, @modelcontextprotocol/sdk)
│   └── src/
│       ├── main.ts  config.ts  registry.ts  reasoning-bus.ts  priority-effect.ts  log.ts
│       ├── telemetry/            # source.ts, live-source.ts, replay-source.ts, sse-parser.ts
│       └── transport/            # frame-guard.ts, line-buffer.ts, guarded-stdio.ts, http.ts
├── stitch-lab/                   # Component 3 (Vite + React + TypeScript)
│   ├── public/traces/            # Incident_Trace_Directory
│   │   ├── vram-spike.jsonl      # Provenance "recorded"
│   │   ├── pcie-downgrade.jsonl  # Provenance "synthesized"
│   │   ├── thermal-throttle.jsonl# Provenance "synthesized"
│   │   └── anchors.json          # documented Evaluation_Anchors (Req 29.7)
│   └── src/
│       ├── pipeline/             # event-pipeline.ts, live-adapter.ts, replay-player.ts
│       ├── tools/invoker.ts      # in-browser Tool_Core invocation
│       ├── components/           # React components (see Stitch Lab section)
│       └── theme/tokens.ts
├── schemas/
│   ├── event-envelope.schema.json   # Pydantic JSON Schema export (drift check only)
│   └── fixtures/
│       ├── manifest.json            # every fixture and its expected outcome
│       ├── valid/*.jsonl            # one Event_Envelope line per file
│       └── invalid/*.jsonl          # one invalid line per file
├── scripts/
│   ├── inject_fault.py           # thin CLI wrapper over necro_daemon.fault
│   └── synthesize_traces.py      # thin CLI wrapper over necro_daemon.synth
└── traces/                       # live recordings (traces/latest.jsonl), git-ignored
```

#### Dependencies

All versions are pinned at implementation in `daemon/uv.lock` and the root `package-lock.json`. No version numbers are fixed in this document.

| Project | Runtime dependencies | Dev dependencies |
|---|---|---|
| `daemon/` | `fastapi`, `uvicorn`, `sse-starlette`, `pydantic>=2`, `nvidia-ml-py`, `psutil` | `pytest`, `hypothesis` |
| `daemon/` optional extras | `fault-torch = ["torch"]`, `fault-cupy = ["cupy-cuda12x"]` (Fault_Injector backends only) | |
| `packages/tool-core/` | `zod` (v4, for built-in `z.toJSONSchema` and refinements that keep `ZodObject` types) | `vitest`, `fast-check`, `typescript` |
| `mcp-server/` | `@modelcontextprotocol/sdk`, `zod`, `@necro-kernel/tool-core` | `vitest`, `fast-check`, `typescript` |
| `stitch-lab/` | `react`, `react-dom`, `@necro-kernel/tool-core` | `vite`, `@vitejs/plugin-react`, `vitest`, `fast-check`, `typescript` |

The scripts reuse the Daemon models by running inside the Daemon project: `uv run --project daemon python scripts/synthesize_traces.py` and `uv run --project daemon python scripts/inject_fault.py --mode vram ...`. Both scripts only import `necro_daemon.synth.cli.main` or `necro_daemon.fault.cli.main`, so the logic is covered by `pytest` in `daemon/`.

Node.js 20 LTS or newer is required for global `fetch`, `TextDecoder`, and stable `ReadableStream` support.

### System context

```mermaid
flowchart LR
  subgraph HOST["Linux host (loopback only)"]
    PROC["/proc"]
    DRM["/sys/class/drm"]
    NVML["NVML via pynvml"]
    PSU["psutil"]
    JRN["journalctl -k (read-only)"]
    subgraph DAEMON["daemon/ (Python 3.12, FastAPI)"]
      RD["Telemetry_Source_Readers"] --> PA["Parsers (pure)"]
      PA --> COL["Collector thread"]
      KLC["Kernel_Log_Collector"] --> EM["Emitter"]
      COL --> EM
      EM --> RB["Event_Ring_Buffer (1024)"]
      EM --> TW["Trace_Writer"]
      RB --> EV["GET /events (SSE)"]
      EM --> SN["GET /snapshot"]
    end
    PROC --> RD
    DRM --> RD
    NVML --> RD
    PSU --> RD
    JRN --> KLC
    TW --> TL["traces/latest.jsonl"]
    subgraph MCP["mcp-server/ (TypeScript)"]
      TS["Telemetry_Source"] --> REG["Tool_Registry"]
      REG --> TC1["Tool_Core"]
      REG --> RBUS["Reasoning bus"]
    end
    EV --> TS
    TL -->|"REPLAY_MODE=true"| TS
    AGENT["MCP client (agent)"] <-->|"stdio / Streamable HTTP 127.0.0.1"| REG
  end
  subgraph BROWSER["Browser"]
    subgraph LAB["stitch-lab/"]
      PIPE["Event_Pipeline"] --> VIEWS["Telemetry_Pane / Console_Pane"]
      VIEWS --> TC2["Tool_Core (in browser)"]
    end
  end
  EV -->|"Live_Mode (local only)"| PIPE
  INC["public/traces/*.jsonl"] -->|"Replay_Mode"| PIPE
```

### Data flow

```mermaid
flowchart TB
  S1["/proc/loadavg, /proc/meminfo, /proc/PID/stat"] --> R1["procfs reader (bytes)"]
  S2["/sys/class/drm/cardN/device/*_link_*"] --> R2["drm reader (bytes)"]
  S3["NVML"] --> R3["NVML_Adapter (raw values)"]
  S4["psutil"] --> R4["psutil reader (raw values)"]
  S5["journalctl -k -o json"] --> R5["journal reader (bytes)"]
  R1 & R2 & R3 & R4 & R5 --> P["Parsers → payload | WarningPayload"]
  P --> E["Emitter: assign sequence, build Event_Envelope, rate-limit warnings"]
  E --> ENC["Event_Codec.encode (one UTF-8 JSON line)"]
  ENC --> SSE["SSE data field"]
  ENC --> JSONL["Trace_File line"]
  SSE --> L1["mcp-server LiveSource"]
  SSE --> L2["stitch-lab live adapter (EventSource)"]
  JSONL --> T1["mcp-server ReplaySource (Tool_Core Trace_Reader)"]
  JSONL --> T2["stitch-lab Replay_Player (Tool_Core Trace_Reader)"]
  L1 & T1 --> ES1["EventStore → Tool_Core handlers"]
  L2 & T2 --> ES2["Event_Pipeline → views; EventStore → Tool_Core handlers"]
```

Every arrow that crosses a component boundary carries the same serialized Event_Envelope. Every consumer validates it with the canonical schema of its language: Pydantic in the Daemon and scripts, the Tool_Core Zod mirror everywhere else.

### Daemon internals

#### Threads and tasks

The Daemon process has one asyncio event loop (owned by `uvicorn`) and one dedicated Collector thread.

| Unit | Runs on | Responsibility |
|---|---|---|
| Collector | dedicated `threading.Thread` | Fixed-tick sampling of loadavg, meminfo, DRM, NVML, psutil. Owns the NVML lifetime, so every NVML call happens on one thread. |
| Kernel_Log_Collector | asyncio task | Runs `journalctl` every 10 s as an asyncio subprocess with an argument array. |
| Emitter | event loop thread | Assigns sequence numbers, builds and validates Event_Envelopes, applies the warning rate limiter, fans out to the Event_Ring_Buffer, client queues, the Trace_Writer, and the snapshot state. |
| HTTP app | event loop thread | `GET /events`, `GET /snapshot`. |

The Collector thread hands each sampled result to the loop with `loop.call_soon_threadsafe(emitter.submit, item)`. All sequence assignment happens on the loop thread, so no lock is needed and order is preserved: items submitted earlier get lower sequence numbers.

#### Collector and fixed-tick scheduler

- The Collector samples sources in a fixed order each cycle: loadavg → meminfo → DRM (per card) → NVML (per GPU: `gpu_metrics`, then `gpu_processes`) → psutil (`processes`). Emission order inside a cycle follows the same order. Warnings are emitted at the point of failure.
- All payloads of one cycle share one timestamp, taken with `datetime.now(UTC)` at the start of the cycle and truncated to milliseconds (Req 1.5).
- `TickScheduler` is a pure class over `time.monotonic()` values. Tick `n` is scheduled at `origin + n × interval`. After a cycle ends at monotonic time `now`, the next tick is the smallest scheduled tick strictly greater than `now`. If one or more scheduled ticks were passed, the scheduler reports the number skipped, and the Collector emits a Warning_Event with error kind `overrun` and source `collector` (Req 10.4).
- The thread waits with `stop_event.wait(timeout)`, so shutdown is immediate.
- Readers do I/O and return raw `bytes` or raw NVML/psutil values. Parsers are pure (Req 10.2). A reader exception (`FileNotFoundError`, `PermissionError`, `OSError`, `UnicodeDecodeError`) is mapped to a WarningPayload with error kind `not_found`, `permission_denied`, `os_error`, or `decode_error`, and the cycle continues with the next source (Req 10.3).
- psutil `Process` objects are cached by `(pid, create_time)` across cycles so `cpu_percent()` returns deltas. The cache is pruned every cycle to the PIDs seen in that cycle, so it is bounded by the host process count.
- At most 16 GPUs are sampled (bounded payload sizes). Extra GPUs produce one `out_of_range` warning, rate-limited.

#### NVML_Adapter state machine

```mermaid
stateDiagram-v2
  [*] --> Uninitialized
  Uninitialized --> Ready: nvmlInit() succeeds
  Uninitialized --> Unavailable: ImportError / driver missing / nvmlInit() raises
  Unavailable --> Uninitialized: 30 s retry deadline reached
  Ready --> Ready: sampling cycle (per-metric errors become warnings)
  Ready --> Lost: query returns NVML_ERROR_GPU_IS_LOST
  Lost --> Unavailable: finally → guarded nvmlShutdown(), warning emitted
  Ready --> [*]: stop requested → finally → guarded nvmlShutdown()
```

The lifetime is lexical. `NvmlAdapter.session()` is a `contextlib.contextmanager` whose body is `nvmlInit()` followed by `try: yield ... finally: guarded_shutdown()`. The Collector thread runs the whole Ready period inside one `with adapter.session()` block. While NVML is Unavailable, the Collector keeps sampling non-NVML sources and retries initialization every 30 s (Req 6.7, 6.8). A GPU-lost error makes the sampling loop return, which exits the `with` block and runs `nvmlShutdown()` in `finally` (Req 6.9).

#### Kernel_Log_Collector

- Resolves the executable once with `shutil.which("journalctl")`. If it is `None`, the poll emits `source_unavailable` (Req 9.5).
- Runs `asyncio.create_subprocess_exec(path, "-k", "-p", "warning", "-n", "20", "-o", "json", "--no-pager", "-q", stdin=DEVNULL, stdout=PIPE, stderr=PIPE)`. This is a fixed argument array; nothing comes from user input; no shell is involved (Req 9.1).
- Waits with `asyncio.wait_for(proc.communicate(), timeout=2.0)`. On timeout it calls `proc.kill()`, awaits `proc.wait()`, and emits `timeout` (Req 9.4).
- Non-zero exit: emits `permission_denied` if standard error matches `/permission|insufficient|not permitted|access denied/i`, otherwise `os_error`, with the first 512 characters of standard error (Req 9.6). Exit 0 with an "insufficient permissions" hint on standard error also emits `permission_denied`, and the stdout entries are still parsed.
- Standard output is capped at 1 MiB per poll (20 entries × 1024 characters fits easily). Output beyond the cap is discarded with a `malformed` warning.
- Emits a `kernel_log` event only when the parsed entry tuple differs from the previously emitted tuple (Req 9.3). Polls every 10 s (Req 9.2).

#### Warning rate limiter

Keyed by `(source, source_path, error_kind)`. A key emits at most once per 60 s of monotonic time while it stays failing (Req 10.5). When a source produces a successful payload, the Emitter calls `mark_ok(source)`, which clears all keys of that source. The next failure is emitted immediately, and the source's telemetry resumes in that same cycle (Req 10.6). Rate limiting applies only to session-scoped source warnings; client-scoped and local warnings are not rate-limited.

#### Event_Ring_Buffer and client queues

- `Event_Ring_Buffer` is a `collections.deque(maxlen=1024)` of `(sequence, encoded_line)` pairs (Req 10.7). It also holds the current Session_Start_Event separately so it is never evicted.
- Each SSE client has a `ClientQueue`: a `deque(maxlen=256)` plus an `asyncio.Event` (Req 11.7). When a push finds the queue full, the oldest item is dropped and a `dropped` counter is incremented. The client's generator yields one client-scoped `backpressure` Warning_Event before the next queued item whenever `dropped > 0` and then resets the counter (Req 11.8). Other clients are not affected.
- Client-scoped Warning_Events (`payload.scope = "client"`) are delivery notices. They are sent without an SSE `id` line, carry the sequence number of the last session event delivered to that client, and are never placed in the ring buffer or the Trace_File. See the data model section for why this does not violate the session sequence rule.

#### Trace_Writer

- Enabled only when `DaemonConfig.trace_enabled` is true (Req 13).
- At start, if a file exists at `trace_path`, it is renamed to `<stem>.<previous_session_id>.jsonl`. The previous session id is read from the file's first line through the Python Trace_Reader. If that line is not a valid Session_Start_Event, the name is `<stem>.orphan-<mtime_ns>.jsonl`. If the target name exists, `-1`, `-2`, ... is appended (Req 13.3).
- The new file is opened with mode `"xb"` (exclusive create). The Session_Start_Event is the first line (Req 13.2).
- Each line is written as `encoded + b"\n"` followed by `flush()` (Req 13.4). `fsync` is not called per line; the file is `fsync`ed on clean shutdown.
- Before writing, if `bytes_written + len(line) + 1 > trace_max_bytes`, recording stops and the Emitter emits a session Warning_Event with error kind `trace_limit` (Req 13.5).
- Any `OSError` on write stops recording for the rest of the session and emits `os_error` (Req 13.6). SSE streaming continues in both cases.
- `trace_path` may not resolve under `/proc`, `/sys`, or `/dev` (Req 10.8).

#### HTTP app

- `create_app(config, hub, state) -> FastAPI` is a factory. `__main__` runs `uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=8765, lifespan="on"))`. Host and port are constants, not configuration (Req 11.1).
- A pure ASGI middleware `MethodGuard` runs outermost. For `/events` and `/snapshot`, any method other than `GET` (including `HEAD` and `OPTIONS`) gets `405` with `Allow: GET` and no state change (Req 12.4). Starlette's implicit `HEAD` handling is therefore never reached.
- A pure ASGI middleware `CorsAllowlist` adds `Access-Control-Allow-Origin: <origin>` and `Vary: Origin` to `GET` responses only when the request `Origin` is in `DaemonConfig.cors_origins` (Req 11.10). No preflight is supported or needed: `EventSource` and plain `fetch` GETs without custom headers are simple requests. Starlette's `CORSMiddleware` is not used because its preflight handling would answer `OPTIONS`.
- A `HostGuard` middleware rejects requests whose `Host` header is not `127.0.0.1:8765` or `localhost:8765` with `403`. This blocks DNS-rebinding reads of process telemetry. It is not demanded by a requirement and is listed as a design decision.

### MCP_Server internals

```mermaid
flowchart LR
  ENV["process.env"] --> CFG["MCP_Config (Zod)"]
  CFG -->|"REPLAY_MODE=false"| LIVE["LiveSource (fetch SSE, backoff 1–30 s)"]
  CFG -->|"REPLAY_MODE=true"| REPL["ReplaySource (fs read → Tool_Core Trace_Reader)"]
  LIVE & REPL --> TSRC["Telemetry_Source.snapshot() → EventStore"]
  TSRC --> REG["Tool_Registry"]
  REG -->|"invokeTool(name, raw, store, ctx)"| CORE["Tool_Core"]
  PE["nodePriorityEffect (os.setPriority / os.getPriority)"] -.->|"Live_Mode only"| REG
  REG --> RBUS["ReasoningBus (sequence counter, ring 256)"]
  RBUS --> RES["MCP resource necro-kernel://reasoning/recent + updated notifications"]
  RBUS --> RFILE["optional REASONING_TRACE_PATH (JSONL)"]
  STDIO["GuardedStdioTransport"] --> FG1["Frame_Guard"] --> SRV["SDK Server per session"]
  HTTP["node:http on 127.0.0.1"] --> HG["Host/Origin guard, 1 MiB body cap"] --> FG2["Frame_Guard"] --> SHT["StreamableHTTPServerTransport"] --> SRV
  SRV --> REG
```

- **MCP_Config.** Zod schema over the selected keys of `process.env` (exact schema in Data Models). On failure, writes one JSON object `{ "error": "invalid_config", "issues": [...] }` to standard error and exits with status 2 before any transport is opened (Req 17.2, 17.12, 18.8).
- **Telemetry_Source.** `LiveSource` subscribes with `fetch(DAEMON_URL, { headers: { Accept: "text/event-stream", "Last-Event-ID": last } })` and parses the body stream with the pure `SseParser`. On error or close it reconnects after `min(30, 2^attempt)` seconds, starting at 1 s, and resets `attempt` after a Session_Start_Event arrives (Req 17.4). `localhost` in `DAEMON_URL` is rewritten to `127.0.0.1` before connecting, because the Daemon binds IPv4 only. Retention: the most recent 3600 hardware Event_Envelopes (Req 17.5), the current Session_Start_Event, the last 512 session Warning_Events, and the last 512 local Warning_Events. A Session_Start_Event with a new `session_id` clears all retained events. `ReplaySource` reads `TRACE_PATH` once with `node:fs/promises.readFile` and decodes it with the Tool_Core Trace_Reader; it opens no network connection (Req 17.6). Neither source touches `/proc`, `/sys`, or NVML (Req 17.8).
- **Tool_Registry.** Uses the SDK low-level `Server` with handlers for `tools/list` and `tools/call` so that validation and error shapes are owned by necro-kernel (Req 19.4, 19.5). `tools/list` returns metadata derived from the Tool_Core Zod schemas with `z.toJSONSchema(schema, { io: "input" })` and `{ io: "output" }`; the top-level output schema is forced to include `"type": "object"`. `tools/call` takes `snapshot()` from the Telemetry_Source, calls Tool_Core `invokeTool`, validates the result against the output schema (Req 19.6), and returns `structuredContent` plus a JSON text block. Errors return `isError: true` with `structuredContent: { error }`. Unknown tool names return a structured `unknown_tool` error (Req 18.5).
- **Priority_Effect.** `nodePriorityEffect` wraps `os.getPriority(pid)` and `os.setPriority(pid, nice)` from `node:os`. No subprocess is spawned (Req 24.9, 24.11). It is placed in the Tool_Context only when `REPLAY_MODE=false` (Req 36.11). Linux applies `setpriority(PRIO_PROCESS, pid)` to the thread whose TID equals `pid`; other threads of a multi-threaded process keep their nice value. The Fault_Injector CPU_Workers are single-threaded, so the demo flow is unaffected. This limitation is documented in tool output instructions.
- **ReasoningBus.** Owns a counter starting at 0 per MCP_Server process (Req 26.3). For each completed invocation it builds an `agent_reasoning` Event_Envelope with `source: "mcp-server"`, the anchor's `session_id`, and the anchor's timestamp (Req 26.2), validates it with the Tool_Core schema (Req 26.6), appends it to a ring of 256, notifies every connected session with a resource-updated notification for `necro-kernel://reasoning/recent` (Req 26.4), and appends it to `REASONING_TRACE_PATH` when configured (Req 26.5). The reasoning Trace_File starts with a verbatim copy of the observed daemon Session_Start_Event (and a new copy whenever the daemon session changes), so it is a self-contained Trace_File.
- **Transports.** stdio uses `GuardedStdioTransport`, a class implementing the SDK `Transport` interface (`start`, `send`, `close`, `onmessage`, `onerror`, `onclose`). It reads `process.stdin` through a bounded `LineBuffer`, passes each line through `Frame_Guard`, and writes responses to `process.stdout`. All logging goes to `process.stderr` through `log.ts` (Req 18.7). Streamable HTTP uses `node:http.createServer` listening on `127.0.0.1` only (Req 18.2). Each request passes the Host guard and Origin guard (403 on failure, Req 18.9, 18.10). For `POST`, the body is read up to 1 MiB; a larger body is drained and discarded, and the server responds `413` with a JSON-RPC error (Req 18.6). The parsed body passes `Frame_Guard` and then goes to `transport.handleRequest(req, res, parsedBody)`. One SDK `Server` and one transport exist per MCP session, capped at 16 concurrent sessions; all share the Telemetry_Source, Tool_Registry, and ReasoningBus. The SDK's own DNS-rebinding options (`enableDnsRebindingProtection`, `allowedHosts`, `allowedOrigins`) are also enabled as defense in depth.
- **Frame_Guard.** A pure function `classifyFrame(raw)` that decides, before the SDK sees a frame, whether to forward it, reply with an error, or drop it. Invalid JSON → `-32700`; valid JSON that is not a JSON-RPC 2.0 message (including batch arrays, which the MCP protocol no longer supports) → `-32600`; a request whose method is not in the registered method set → `-32601`; oversized frame → `-32600` with message `frame exceeds 1048576 bytes`. Invalid or unknown notifications are dropped and logged to standard error, because JSON-RPC forbids responses to notifications. The transport stays open in every case (Req 18.3 to 18.6). Being pure, it is fast-check tested without the SDK.

SDK names to verify against the pinned SDK at implementation: `Server` from `@modelcontextprotocol/sdk/server/index.js`; `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js` (not used directly, but `GuardedStdioTransport` follows its framing of newline-delimited JSON); `StreamableHTTPServerTransport` from `@modelcontextprotocol/sdk/server/streamableHttp.js` and its options `sessionIdGenerator`, `enableDnsRebindingProtection`, `allowedHosts`, `allowedOrigins`; `Transport` from `@modelcontextprotocol/sdk/shared/transport.js`; `ListToolsRequestSchema`, `CallToolRequestSchema`, `ListResourcesRequestSchema`, `ReadResourceRequestSchema` from `@modelcontextprotocol/sdk/types.js`; `server.sendResourceUpdated`.

### Shared replay engine (Tool_Core)

Tool_Core is the single TypeScript implementation of everything needed to evaluate tools from a sequence of Event_Envelopes. It has no state between calls, imports no Node.js built-in, makes no network or filesystem call, and reads no clock or random source (Req 36.3, 36.4, 36.8).

#### Module layout

| Module | Contents |
|---|---|
| `src/schemas/envelope.ts` | Zod mirror of every Event_Envelope kind and payload (Req 1.6). |
| `src/schemas/tools.ts` | Zod input and output schemas of the five tools, apply-path schemas, error schema. |
| `src/schemas/scalars.ts` | Shared regexes, bounded string helper, timestamp and u64 validation, throttle decoding. |
| `src/trace/reader.ts` | `readTraceBytes`, `decodeLine` (TypeScript Trace_Reader), `decodeSseData`. |
| `src/trace/encode.ts` | `encodeEnvelope` (bigint-aware, used for reasoning trace lines). |
| `src/engine/order.ts` | `compareEnvelopes` (timestamp, then source, then sequence; Req 28.4). |
| `src/engine/store.ts` | `EventStore`, `resolveAnchor`, `AnchoredView`. |
| `src/engine/reasoning.ts` | `buildReasoningEvent` used by both the MCP_Server and the Stitch_Lab (Req 26.1, 26.2, 31.8). |
| `src/tools/*.ts` | `inspectPcieBus`, `traceVramHogs`, `auditKernelThrottling`, `generateSystemdOverride`, `reniceRogueProcess`. |
| `src/tools/invoke.ts` | `invokeTool(name, rawInput, store, ctx)`: input validation, dispatch, output validation. |
| `src/context.ts` | `ToolContext`, `PriorityEffect`, `BASELINE_DENYLIST`, `matchDenylist`. |
| `src/index.ts` | Public exports. |

The package `tsconfig.json` uses `"lib": ["ES2022", "DOM"]` and `"types": []`, so `@types/node` is not visible and any `node:*` import fails type-checking. A vitest test (`test/purity.test.ts`) walks the source AST with the TypeScript compiler API and fails on: imports of Node.js built-ins (bare or `node:` prefixed, checked against `module.builtinModules`), and references to `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `process`, `require`, `Buffer`, `Date`, `performance`, `Math.random`, `crypto`, `setTimeout`, `setInterval`, `localStorage`, `indexedDB` (Req 36.5). The test uses the existing `typescript` dev dependency, so no linter is added.

#### EventStore

`EventStore.fromEvents(events)` builds an immutable store:

1. Selects the session: the `session_id` of the first `session_start` in input order (Replay) or the only session present (Live; the LiveSource resets on a new session). Daemon events of other sessions are dropped and counted in `droppedForeignSession`.
2. Deduplicates by `(source, sequence, kind, scope)` keeping the first occurrence. Re-sent Session_Start_Events on SSE reconnect collapse to one.
3. Builds `ordered`: all kept envelopes sorted with `compareEnvelopes`.
4. Builds `daemonBySequence`: daemon envelopes sorted by `sequence`, and per-kind index arrays of hardware envelopes (`system_load`, `memory`, `pcie_link`, `gpu_metrics`, `gpu_processes`, `processes`, `kernel_log`).

**Anchor resolution** (Req 19.7, 19.8, 19.11). The Evaluation_Anchor is the hardware envelope (source `daemon`, kind in the hardware set) with the greatest `sequence` such that `sequence <= at_sequence`, or the greatest overall when `at_sequence` is omitted. Lookup is a binary search over the hardware sequence array. `null` means no hardware event exists, and the tool returns `telemetry_unavailable`.

**Anchored view.** `store.view(anchor)` exposes only daemon envelopes with `sequence <= anchor.sequence`. Sequence, not timestamp, defines "at or before the anchor", because the Kernel_Log_Collector runs concurrently with the Collector and their timestamps can interleave by a few milliseconds while sequence order is total. The view offers:

- `latest(kind)`: latest envelope of a kind.
- `latestByKey(kind, key)`: latest envelope per key, for multi-instance kinds (`pcie_link` by `card`, `gpu_metrics` and `gpu_processes` by `gpu_index`). Results are sorted by key.
- `history(kind, key, n)`: the last `n` envelopes of a kind for one key, oldest first.
- `warnings(source?)`: session-scoped daemon Warning_Events.
- `sessionStart`: the Session_Start_Event, used for `daemon_pid` in the Critical_Process check.

Because the view is a pure function of `(store, anchor)`, a handler's result depends only on `(input, events, ctx)` (Req 19.10, 36.7).

#### Tool_Context construction

| Caller | `mode` | `denylist` | `selfPids` | `priorityEffect` |
|---|---|---|---|---|
| MCP_Server, `REPLAY_MODE=false` | `"live"` | Baseline_Denylist ∪ `NECRO_CRITICAL_PROCESSES` | `{ server: process.pid, parent: process.ppid }` | `nodePriorityEffect` |
| MCP_Server, `REPLAY_MODE=true` | `"replay"` | Baseline_Denylist ∪ `NECRO_CRITICAL_PROCESSES` | `{ server, parent }` | absent |
| Stitch_Lab, replay (local or cloud) | `"replay"` | Baseline_Denylist (Req 17.13) | `null` | absent (Req 31.6) |
| Stitch_Lab, live (local build only) | `"live"` | Baseline_Denylist | `null` | absent |

The denylist is sorted and deduplicated before it is placed in the context so equal configurations produce equal contexts.

#### Stitch_Lab Event_Pipeline and Replay_Player

```mermaid
flowchart LR
  LA["LiveAdapter (EventSource)"] -->|"RawInput {origin: sse, sseId, data}"| EP
  RP["Replay_Player (virtual clock)"] -->|"RawInput {origin: trace, lineNo, envelope|warning}"| EP
  INV["ToolInvoker (Tool_Core)"] -->|"RawInput {origin: local, envelope}"| EP
  EP["Event_Pipeline: validate → dedupe → ordered insert → cap 5000"] --> STORE["display snapshot (immutable, versioned)"]
  STORE --> TP["Telemetry_Pane"]
  STORE --> CP["Console_Pane"]
```

- **One interface.** Both adapters call `pipeline.push(raw)` and `pipeline.reset()`. Views subscribe through `useSyncExternalStore(pipeline.subscribe, pipeline.getSnapshot)` and never see adapter details (Req 28.1).
- **Validation.** SSE `data` strings go through Tool_Core `decodeSseData`; trace lines are decoded by the Tool_Core Trace_Reader. Failures become local Warning_Events with the line number or SSE id and the Zod issue summary, displayed and not rendered as telemetry (Req 28.2, 28.3).
- **Ordering and cap.** Binary insertion with `compareEnvelopes`. When more than 5000 envelopes are held, the oldest in order are evicted (Req 28.5).
- **Mode switch.** Stops the current adapter, calls `reset()`, starts the new adapter (Req 28.6).
- **Replay_Player.** On load it decodes the whole file into `entries`, sorts it with `compareEnvelopes`, and records `t0` = timestamp of the first entry in milliseconds. The position `p` is the number of entries delivered. The displayed state is defined as `reset(); push(entries[0..p))`, so it is a pure function of `(trace, p)` (Req 29.5). Seek rebuilds from 0 to `p`; single-step delivers one entry; play advances a virtual time `v` by `elapsedReal × speed` (speeds 0.5, 1, 2, 4) on each `requestAnimationFrame` and delivers all entries with `ts − t0 ≤ v`. Pause freezes `v`. The real clock is read only in the player's scheduler in `stitch-lab/`, never in Tool_Core.
- **Tool store.** Tool invocations use `EventStore.fromEvents(entries[0..p) ∪ localReasoning)`, which is independent of the 5000-entry display cap. With the 50 MiB / 200000-line file limit (Req 29.3), the worst-case parsed size is a few hundred MB; this is acceptable for a desktop browser and documented.

#### Judge flow (cloud deployment)

```mermaid
sequenceDiagram
  actor Judge
  participant Sel as IncidentReplaySelector
  participant RP as Replay_Player
  participant EP as Event_Pipeline
  participant CP as ConsolePane
  participant TC as Tool_Core (browser)
  Judge->>Sel: select vram-spike.jsonl
  Sel->>RP: fetch /traces/vram-spike.jsonl (own static asset)
  RP->>TC: readTraceBytes(bytes)
  TC-->>RP: envelopes + local warnings
  RP->>EP: reset(); push entries as virtual time advances
  Judge->>CP: Run trace_vram_hogs
  CP->>TC: invokeTool("trace_vram_hogs", {}, store@p, ctx{mode: replay})
  TC-->>CP: ok: ranked processes, flags ["runaway"], anchor
  CP->>EP: push agent_reasoning (source stitch-lab, timestamp = anchor timestamp)
  Judge->>CP: Prefill renice for flagged PID
  CP->>CP: validate form with ReniceRogueProcessInput (Zod)
  CP->>TC: invokeTool("renice_rogue_process", {pid, nice})
  TC-->>CP: dry_run preview (current nice, requested nice, confirm request)
  CP->>EP: push agent_reasoning (status dry_run)
  Judge->>CP: Approve
  CP->>TC: invokeTool("renice_rogue_process", {pid, nice, confirm: true})
  TC-->>CP: mode replay, status simulated_approved, applied false
  CP->>EP: push agent_reasoning (status simulated_approved)
  EP-->>Judge: reasoning event on the shared timeline next to the anchor event
```

### Stitch_Lab

#### Component tree

```mermaid
flowchart TB
  App --> ModeBar
  App --> Layout["SplitLayout (left / right)"]
  ModeBar --> ModeSwitch["ModeSwitch (hidden in cloud build)"]
  ModeBar --> IncidentReplaySelector
  ModeBar --> ProvenanceBadge
  ModeBar --> ConnectionStatus["ConnectionStatus (live only)"]
  ModeBar --> ReplayControls["ReplayControls: play, pause, seek, step, speed"]
  Layout --> TelemetryPane["TelemetryPane: Raw Hardware & Kernel Telemetry Stream"]
  Layout --> ConsolePane["ConsolePane: MCP Diagnostic & Patch Approval Console"]
  TelemetryPane --> EventRow
  TelemetryPane --> WarningRow
  ConsolePane --> DiagnosticPanel["DiagnosticPanel (3 tools)"]
  ConsolePane --> RemediationForm["RemediationForm (override / renice)"]
  ConsolePane --> PreviewCard["PreviewCard: diff or nice change, Approve / Reject"]
  ConsolePane --> ReasoningTimeline["ReasoningTimeline (agent_reasoning + rejection entries)"]
```

- **Timeline alignment.** Telemetry rows are keyed `${source}:${session_id}:${sequence}:${kind}`. Selecting a reasoning entry scrolls the Telemetry_Pane to the row keyed `daemon:${session_id}:${anchor_sequence}` and highlights it (Req 27.5).
- **Diagnostics and remediation.** `DiagnosticPanel` runs each Diagnostic_Tool at the current position (Req 30.1). A `zombie` or `runaway` flag offers a prefilled renice form (Req 30.2). `RemediationForm` validates with the Tool_Core input schemas before invoking (Req 30.3). `PreviewCard` shows the unified diff or the nice change with Approve and Reject (Req 30.4). Approve resends the exact validated arguments object from the preview with `confirm: true` (Req 30.5). Reject sends nothing and appends a UI-local rejection entry to the reasoning timeline at the preview's anchor timestamp (Req 30.6). Approved override results show content and instructions with a copy button using `navigator.clipboard.writeText` (Req 30.7). Every remediation result shows `mode`, `status`, and `applied` (Req 30.8).
- **Tool invocation.** `ToolInvoker` calls Tool_Core in the browser in every mode, then builds the Reasoning_Trace_Event with `buildReasoningEvent(..., source: "stitch-lab")` and pushes it to the pipeline (Req 31.8, 36.2). The Stitch_Lab never applies host changes; the confirmed renice result in local live mode is `simulated_approved` with `mode: "live"` (Req 36.9). Real application happens only through an MCP client calling the MCP_Server in Live_Mode.

#### Live adapter

`new EventSource("http://127.0.0.1:8765/events")` listens to every Event_Kind name via `addEventListener(kind, ...)` and to `message`. On `error` it closes the `EventSource` (disabling the browser's built-in retry), shows `disconnected`, and reconnects after `min(30, 2^attempt)` s starting at 1 s (Req 28.7). The browser sends `Last-Event-ID` only for its own automatic retries, so after a manual reconnect the adapter relies on the Session_Start_Event and dedupe; gaps are acceptable for display.

#### Build targets

`VITE_DEPLOY_TARGET` is read at build time.

| Value | Behavior |
|---|---|
| `local` (default) | Live and Replay modes, starts in Live. The loopback URL constant is in the bundle. |
| `cloud` | Starts in Replay with the selector visible (Req 31.1), hides Live (Req 31.5). The live adapter module is excluded through a static `import.meta.env.VITE_DEPLOY_TARGET === "cloud"` branch, so no loopback URL string is compiled in. A build test greps `dist/` for `127.0.0.1`, `localhost`, `[::1]`, and `:8765` and fails on any match (Req 31.3). |

The Incident_Replay_Selector lists the three Incident_Traces from a constant array (no directory listing) and accepts a local file through `<input type="file">`; local files are read with `File.arrayBuffer()` only (Req 29.2). Files above 50 MiB are refused before reading; files above 200000 lines are refused after counting `0x0A` bytes, before decoding (Req 29.3). The dev server is configured with `server.host = "127.0.0.1"`, `server.port = 5173`, `strictPort: true`, matching the Daemon's default CORS origin.

#### Theme tokens

Contrast ratios use the WCAG 2.x relative-luminance formula. A vitest test recomputes every ratio from `theme/tokens.ts` and fails below 4.5:1 for any text token on any background token it is used on (Req 27.2).

| Token | Hex | Use | vs `bg` `#0d1117` | vs `surface` `#161b22` |
|---|---|---|---|---|
| `bg` | `#0d1117` | page background | — | — |
| `surface` | `#161b22` | pane background | — | — |
| `text` | `#e6edf3` | body text | 16.0:1 | 14.6:1 |
| `textMuted` | `#8b949e` | timestamps, labels | 6.2:1 | 5.6:1 |
| `accentAgent` | `#58a6ff` | reasoning events, links | 7.5:1 | 6.8:1 |
| `ok` | `#3fb950` | nominal, applied | 7.4:1 | 6.8:1 |
| `warn` | `#d29922` | Warning_Events, dry-run | 7.5:1 | 6.9:1 |
| `danger` | `#f85149` | degraded, errors, Reject | 5.6:1 | 5.2:1 |
| `synth` | `#d2a8ff` | "Synthesized trace" label | 9.7:1 | 8.9:1 |
| `highlightBg` | `#1c2d41` | selected anchor row | `text` on it: 11.8:1 | |
| `warnRowBg` | `#2b2111` | warning rows (Req 27.6) | `text` on it: 13.4:1; `warn` on it: 6.3:1 | |

### Fault_Injector and recorder

#### CLI

```
uv run --project daemon python scripts/inject_fault.py --mode vram --mib N [--duration S] [--gpu I]
        [--backend auto|torch|cupy|ctypes] [--ramp-steps N] [--ramp-interval S]
        [--record-traces] [--trace-out PATH] [--daemon-url URL] [--baseline S]
uv run --project daemon python scripts/inject_fault.py --mode cpu --workers N [--duration S]
```

| Flag | Mode | Rule |
|---|---|---|
| `--mode {vram,cpu}` | both | required |
| `--mib N` | vram | required integer ≥ 1; ≤ ⌊0.9 × free VRAM of the selected GPU / MiB⌋ (Req 15.2, 15.3) |
| `--duration S` | both | integer 1..600, default 30 (Req 15.2, 16.2) |
| `--gpu I` | vram | NVML index, default 0 |
| `--backend` | vram | default `auto`: PyTorch → CuPy → ctypes `libcudart` (Req 15.4) |
| `--ramp-steps N` | vram | integer 1..120, default 1; the amount is split into N equal chunks (last chunk takes the remainder) |
| `--ramp-interval S` | vram | float 0.1..10, default 0.5; must be smaller than the Daemon Sampling_Interval when recording |
| `--workers N` | cpu | required integer 1..`os.cpu_count()` (Req 16.2) |
| `--record-traces` | vram only | enables recording (Req 35); rejected with `--mode cpu` |
| `--trace-out PATH` | vram | default `stitch-lab/public/traces/vram-spike.jsonl`, resolved against the repository root (`Path(__file__).resolve().parents[1]`) |
| `--daemon-url URL` | vram | default `http://127.0.0.1:8765/events`; host must be loopback (Req 35.2, 35.3) |
| `--baseline S` | vram | float 0..60, default 3; seconds recorded before allocation |

Flags that do not apply to the selected mode are rejected. Argument parsing uses `argparse` with custom `type=` validators; the parsed namespace is validated into a Pydantic `FaultRequest` model before any side effect.

Exit codes: `0` success; `2` invalid arguments or refused request (bounds, non-loopback URL, path outside the Incident_Trace_Directory, Daemon unreachable); `3` no VRAM_Backend available; `4` allocation or recording failure; `130` interrupted by `SIGINT`; `143` terminated by `SIGTERM`.

#### VRAM injection

1. Set `os.environ["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"` before importing any backend, so CUDA device indices match NVML indices.
2. Read free VRAM with NVML: `nvmlInit()`; `try: nvmlDeviceGetMemoryInfo(nvmlDeviceGetHandleByIndex(gpu)).free` `finally:` guarded `nvmlShutdown()` (Req 15.7). If NVML is unavailable the request is refused with exit 2, because the 90 % bound cannot be checked.
3. Check bounds; on failure print the permitted maximum and exit 2 before any allocation (Req 15.3).
4. Select the backend. `auto` tries each in order and records `(name, reason)` for each failure; if none works, print the list and exit 3 (Req 15.5).
5. Install `SIGINT`/`SIGTERM` handlers that set a `threading.Event` and record the signal.
6. `try:` allocate chunk by chunk, writing each chunk (`fill_(0xA5)` for PyTorch, `fill(0xA5)` for CuPy, `cudaMemset` for ctypes) and synchronizing, then wait on the event until the deadline. `finally:` release every chunk (PyTorch: drop references, `torch.cuda.synchronize()`, `torch.cuda.empty_cache()`; CuPy: drop references, `free_all_blocks()` on the default memory pool; ctypes: `cudaFree` per pointer, then `cudaDeviceSynchronize`) (Req 15.1, 15.6). Release takes well under 2 s.
7. The ctypes backend loads the first of `libcudart.so`, `libcudart.so.12`, `libcudart.so.11.0` with `ctypes.CDLL`, and calls `cudaSetDevice`, `cudaMalloc(byref(c_void_p), c_size_t)`, `cudaMemset`, `cudaDeviceSynchronize`, `cudaFree`, checking each `cudaError_t` for 0.

No shell is started and no command string is built (Req 15.8).

#### CPU injection

CPU_Workers are started with `multiprocessing.get_context("spawn").Process(target=cpu_worker, args=(duration_s,))`. `spawn` avoids inheriting threads or a CUDA context. Each worker sets `SIGINT` to `SIG_IGN`, computes `deadline = time.monotonic() + duration_s + 1.0`, and busy-loops until the deadline, so it exits on its own even if the parent is killed (Req 16.6). The parent prints each worker PID (Req 16.4). On deadline or signal, the parent calls `terminate()` (SIGTERM) on each worker, `join(2.0)` across all, then `kill()` (SIGKILL) on any still alive (Req 16.5). Out-of-range arguments exit 2 before any worker starts (Req 16.3).

#### Incident recording (`--record-traces`)

```mermaid
sequenceDiagram
  participant FI as Fault_Injector
  participant D as Daemon /events
  participant FS as Incident_Trace_Directory
  FI->>FI: validate URL is loopback, resolve --trace-out inside directory
  FI->>D: GET /events (http.client, 127.0.0.1)
  D-->>FI: session_start (within 5 s, else exit 2)
  FI->>FS: create temp file .vram-spike.*.jsonl.tmp
  loop recorder thread
    D-->>FI: SSE message → decode with Pydantic → write line (or warn on stderr)
  end
  FI->>FI: baseline wait, then allocate chunks (Req 15 rules)
  FI->>FI: hold, then release in finally
  FI->>FI: record 1.5 s tail, stop recorder
  FI->>FS: fsync temp, os.replace(temp, destination)
```

- The URL host must satisfy `ipaddress.ip_address(host).is_loopback` or equal `localhost`; `localhost` is connected as `127.0.0.1`. Non-loopback hosts exit 2 before any allocation (Req 35.3).
- `dest.resolve()` (resolving symbolic links and `..`) must satisfy `is_relative_to(traces_dir.resolve())`; otherwise exit 2 before allocation (Req 35.9).
- The recorder uses `http.client.HTTPConnection("127.0.0.1", port, timeout=5)` and the pure Python `SseParser` (`necro_daemon.parsers.sse`). Each message's `data` goes through `decode_line`; valid envelopes are re-encoded with the Event_Codec and written in received order; invalid ones are skipped with a standard-error warning naming the SSE id (Req 35.6, 35.7). Client-scoped warnings are skipped because they are not session events.
- The first written line is the Daemon's Session_Start_Event with Provenance `recorded` (Req 35.6). If it does not arrive within 5 s, exit 2 before allocation (Req 35.4).
- The temp file is created with `tempfile.NamedTemporaryFile(dir=traces_dir, prefix=".vram-spike.", suffix=".jsonl.tmp", delete=False)` (Req 35.11). On success it is `fsync`ed and moved with `os.replace` (Req 35.12). Recording stops 1.5 s after release, within the 2 s bound (Req 35.10).
- Any SSE connection loss, write error, or exception deletes the temp file, leaves the destination untouched, and exits 4 (Req 35.13). `SIGINT` or `SIGTERM` during recording aborts: the fault is released, the temp file is deleted, no destination file is produced, and the exit code is 130 or 143.
- To produce a `runaway` flag, the recording run uses ramped allocation, for example `--mib 2048 --ramp-steps 16 --ramp-interval 0.5 --duration 30`. Because the ramp interval is shorter than the Sampling_Interval, every sampling window contains at least one new chunk, so per-process VRAM strictly increases across consecutive samples while ramping. The recorder rejects `--ramp-interval` ≥ the `sampling_interval_ms` from the Session_Start_Event.

#### Documented anchors

`stitch-lab/public/traces/anchors.json` is checked in and read by the Incident_Trace tests (Req 29.7):

```json
{
  "vram-spike.jsonl": { "tool": "trace_vram_hogs", "input": { "at_sequence": 0 }, "expect": { "flag": "runaway" } },
  "pcie-downgrade.jsonl": { "tool": "inspect_pcie_bus", "input": { "at_sequence": 247 }, "expect": { "classification": "degraded" } },
  "thermal-throttle.jsonl": { "tool": "audit_kernel_throttling", "input": { "at_sequence": 277 }, "expect": { "finding": "thermal_throttle" } }
}
```

The `vram-spike.jsonl` value `0` is a placeholder replaced at recording time. After recording, the maintainer runs `npm run -w @necro-kernel/tool-core find-anchor -- ../../stitch-lab/public/traces/vram-spike.jsonl trace_vram_hogs`, which prints the first hardware sequence at which `runaway` is flagged with default inputs, and commits that value. The test fails if the recorded trace is missing or the anchor does not produce the expected flag; it is not skipped.

#### Trace_Synthesizer

`necro_daemon.synth` builds traces only through the Pydantic constructors and writes them only through the Event_Codec (Req 29.11).

Common parameters for both scenarios:

| Parameter | Value |
|---|---|
| Seed | `random.Random(20250101)` per scenario; used only for ±small jitter of load averages and CPU percent, rounded to 2 decimals |
| Base timestamp | `2025-01-01T00:00:00.000Z` (Session_Start_Event) |
| Cycle timestamps | cycle `c` (0..59) at base + `(c + 1) × 1000` ms; all events of a cycle share it |
| Kernel log timestamp | cycle timestamp + 400 ms |
| Session ids | `00000000-0000-4000-8000-000000000001` (pcie), `00000000-0000-4000-8000-000000000002` (thermal) |
| Session_Start payload | `daemon_version "0.0.0+synthesized"`, `sampling_interval_ms 1000`, `daemon_pid 4242`, `cpu_count 16`, `provenance "synthesized"` |
| Per-cycle events, in order | `system_load`, `memory`, `pcie_link` (card1), `gpu_metrics` (GPU 0), `gpu_processes` (GPU 0), `processes` |
| GPU | index 0, `NVIDIA GeForce RTX 4060`, UUID `GPU-00000000-0000-4000-8000-0000000000aa`, PCI `0000:01:00.0`, 8 GiB |

Without kernel log events, cycle `c` occupies sequences `1 + 6c` to `6 + 6c`. Each scenario inserts exactly one `kernel_log` event after the `processes` event of one cycle, which shifts later cycles by one.

**`pcie-downgrade.jsonl`.** Card max link 16 GT/s ×8.

| Cycles | Current link | GPU utilization | Expected classification |
|---|---|---|---|
| 0–9 | 16 GT/s ×8 | 85–90 % | `nominal` |
| 10–19 | 2.5 GT/s ×8 | 2–4 % (idle) | `power_saving_downshift` |
| 20–59 | 16 GT/s ×4 | 90–95 % | `degraded` (width) |

A `kernel_log` event after cycle 21 contains `pcieport 0000:00:01.0: AER: Corrected error message received from 0000:01:00.0` and `nvidia 0000:01:00.0: PCIe Bus Error: severity=Corrected, type=Physical Layer`. Cycles ≥ 22 start at sequence `2 + 6c`. Cycle 40 occupies 242–247 (`pcie_link` = 244, `gpu_metrics` = 245, `processes` = 247). Documented anchor: `at_sequence = 247`, where card1 is `degraded` with bandwidth ratio 0.5.

**`thermal-throttle.jsonl`.** Link stays 16 GT/s ×8. GPU utilization 98 %, power 110–115 W.

| Cycles | Temperature | Throttle mask | Flags |
|---|---|---|---|
| 0–29 | 65 → 87 °C, linear | `"0"` | none |
| 30–59 | 88–91 °C | `"96"` | `SW_THERMAL_SLOWDOWN`, `HW_THERMAL_SLOWDOWN` |

A `kernel_log` event after cycle 32 contains `NVRM: GPU at PCI:0000:01:00: GPU-00000000-0000-4000-8000-0000000000aa thermal slowdown active` and `thermal thermal_zone0: critical temperature reached, throttling`. Cycles ≥ 33 start at `2 + 6c`. Cycle 45 occupies 272–277. Documented anchor: `at_sequence = 277`, where `audit_kernel_throttling` reports `thermal_throttle` for GPU 0 and tags both kernel log entries.

Determinism and safety (Req 29.12, 29.13):

- The synthesizer builds all envelopes of all scenarios in memory first. If any construction raises `ValidationError`, it writes nothing, prints the error, and exits 1.
- Each file is written to a temp file in the output directory and moved with `os.replace`.
- No wall clock, environment variable, or host value is read. Floats are produced by fixed arithmetic and rounded with `round(x, 2)`.
- `--out-dir DIR` (default `stitch-lab/public/traces/`) lets the pytest suite write to a temporary directory and compare bytes with the checked-in files (Req 29.14).

## Components and Interfaces

Model names used below (`SystemLoadPayload`, `WarningPayload`, `EventEnvelope`, ...) are defined in Data Models.

### Daemon Parsers (pure)

Every Parser takes raw bytes or raw values and returns a validated model or a `WarningPayload`. No Parser raises for any input (totality); internal `ValueError`, `ValidationError`, and `UnicodeDecodeError` are caught narrowly and converted.

```python
# daemon/src/necro_daemon/parsers/loadavg.py
def parse_loadavg(
    raw: bytes, *, cpu_count: int, source_path: str = "/proc/loadavg"
) -> SystemLoadPayload | WarningPayload: ...
```

Algorithm: strict UTF-8 decode (`decode_error`); strip one trailing `\n`; empty → `empty`; match `^([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+) ([0-9]+)/([0-9]+) ([0-9]+)$` (`malformed`, which also covers truncation); build `SystemLoadPayload` (`out_of_range` on `ValidationError`, for example `running > total`).

```python
# daemon/src/necro_daemon/parsers/meminfo.py
REQUIRED_MEMINFO_KEYS: Final = ("MemTotal", "MemFree", "MemAvailable", "SwapTotal", "SwapFree")

def parse_meminfo(raw: bytes, *, source_path: str = "/proc/meminfo") -> MemoryPayload | WarningPayload: ...
```

Algorithm: strict decode; empty → `empty`; for each line matching `^([A-Za-z0-9_()]+):\s+([0-9]+)(?: (kB))?$` keep required keys only (Req 4.3); a required key whose line does not match → `malformed`; a value with `kB` is multiplied by 1024 (Req 4.2); a missing required key → `malformed` naming the key (Req 4.5); a duplicate required key → `malformed`; model validation failure → `out_of_range` (Req 4.4).

```python
# daemon/src/necro_daemon/parsers/drm.py
CARD_DIR_PATTERN: Final = re.compile(r"^card[0-9]+$")      # excludes card0-DP-1 (Req 5.1)
PCIE_WIDTHS: Final = frozenset({1, 2, 4, 8, 12, 16, 32})

def is_card_dir(name: str) -> bool: ...
def parse_link_speed(raw: bytes, *, source_path: str) -> float | None | WarningPayload: ...
def parse_link_width(raw: bytes, *, source_path: str) -> int | WarningPayload: ...
def normalize_pci_address(raw: str) -> str | None: ...
```

- `parse_link_speed`: strict decode; strip whitespace; empty → `empty`; `Unknown` or `Unknown speed` → `None` with no warning (Req 5.4); match `^([0-9]{1,3}(?:\.[0-9]{1,3})?) GT/s(?: PCIe)?$` → float; not matched → `malformed`; value ≤ 0 or > 256 → `out_of_range` (Req 5.3, 5.6).
- `parse_link_width`: strict decode; strip; empty → `empty`; `^[0-9]{1,2}$` else `malformed`; not in `PCIE_WIDTHS` → `out_of_range` (Req 5.5).
- `normalize_pci_address`: accepts `DDDD:BB:DD.F` or NVML's `DDDDDDDD:BB:DD.F`, lowercases, keeps the last 4 domain digits, returns `None` if the result does not match `PCI_ADDRESS_PATTERN`.

```python
# daemon/src/necro_daemon/parsers/proc_stat.py
PF_KTHREAD: Final = 0x00200000

def parse_proc_stat_flags(raw: bytes, *, source_path: str) -> int | WarningPayload: ...
```

Parses `/proc/<pid>/stat`: finds the last `)` (the `comm` field may contain spaces and parentheses), splits the remainder on single spaces, and returns field 9 (`flags`) as an int in `0..2^32−1`. Used for `is_kernel_thread = bool(flags & PF_KTHREAD)`.

```python
# daemon/src/necro_daemon/parsers/throttle.py
# THROTTLE_NAMES (bit -> name, 0x1..0x100 per Req 7.1) and decode_throttle_mask are defined in
# models/payloads.py (see Data Models) and re-exported here.
from ..models.payloads import THROTTLE_NAMES, decode_throttle_mask   # decode requires 0 <= mask <= U64_MAX

def encode_throttle_flags(flags: Sequence[ThrottleFlag]) -> int: ...
def decode_throttle_reasons(raw: object, *, source_path: str) -> tuple[ThrottleFlag, ...] | WarningPayload: ...
```

`decode_throttle_mask` iterates bits 0..63 in ascending order and returns a named flag for known bits and `UNKNOWN_BIT` carrying the bit value otherwise (Req 7.1 to 7.3). `encode_throttle_flags` ORs the `bit` values. `decode_throttle_reasons` returns `out_of_range` for `bool`, non-`int`, negative, or `> U64_MAX` input (Req 7.5). Round-trip: `encode_throttle_flags(decode_throttle_mask(m)) == m` for all `m` in `0..2^64−1` (Req 7.4).

```python
# daemon/src/necro_daemon/parsers/nvml_normalize.py
@dataclass(frozen=True, slots=True)
class NvmlOk[T]:
    value: T

@dataclass(frozen=True, slots=True)
class NvmlFail:
    code: int            # NVML return code from NVMLError.value
    message: str

type NvmlResult[T] = NvmlOk[T] | NvmlFail

@dataclass(frozen=True, slots=True)
class RawGpuProc:
    pid: int
    used_gpu_memory: int | None     # None when NVML reports the value unavailable (Req 8.2)

@dataclass(frozen=True, slots=True)
class RawGpuSample:
    index: int
    uuid: NvmlResult[str]
    name: NvmlResult[str]
    pci_bus_id: NvmlResult[str]
    memory: NvmlResult[tuple[int, int]]          # (used, total) bytes
    utilization_gpu: NvmlResult[int]
    temperature_c: NvmlResult[int]
    power_mw: NvmlResult[int]
    throttle_mask: NvmlResult[int]
    compute_procs: NvmlResult[tuple[RawGpuProc, ...]]
    graphics_procs: NvmlResult[tuple[RawGpuProc, ...]]

@dataclass(frozen=True, slots=True)
class ProcInfo:
    name: str | None
    create_time: float | None
    state: ProcessState

NVML_ERROR_NOT_SUPPORTED: Final = 3
NVML_ERROR_GPU_IS_LOST: Final = 15

def normalize_gpu_metrics(
    raw: RawGpuSample,
) -> tuple[GpuMetricsPayload | None, tuple[WarningPayload, ...]]: ...

def normalize_gpu_processes(
    raw: RawGpuSample, gpu_uuid: str, proc_info: Mapping[int, ProcInfo]
) -> tuple[GpuProcessesPayload | None, tuple[WarningPayload, ...]]: ...
```

- Each `NvmlFail` with code `NVML_ERROR_NOT_SUPPORTED` sets the metric to `None` and adds a `not_supported` warning; any other code sets it to `None` and adds an `os_error` warning with `source_path = f"nvml:gpu{index}:{metric}"` (Req 6.5, 6.6).
- `uuid` or `name` failing means no `gpu_metrics` payload can be built; the result is `(None, warnings)`.
- Payload validation failure (for example `used > total`, Req 6.4) yields `(None, (out_of_range warning,))`.
- `normalize_gpu_processes` merges compute and graphics lists, enriches each PID from `proc_info` (missing PID → state `absent`, Req 8.4; access denied was already mapped to `unknown` by the reader, Req 8.5), sorts by `(vram is None, -(vram or 0), pid, process_type)`, keeps the first 256, and sets `truncated` (Req 8.6).

```python
# daemon/src/necro_daemon/parsers/journal.py
def parse_journal_json(
    raw: bytes, *, source_path: str = "journalctl"
) -> tuple[tuple[KernelLogEntry, ...], tuple[WarningPayload, ...]]: ...
```

Splits on `b"\n"`; each non-empty line is parsed with `pydantic_core.from_json`. An entry needs `__REALTIME_TIMESTAMP` (decimal microseconds string), `PRIORITY` (`"0"`..`"4"`), and `MESSAGE` (string, or list of byte values that must decode as strict UTF-8). The timestamp is converted to the Event_Envelope timestamp format by integer arithmetic (floor to milliseconds). The message is truncated to 1024 code points (Req 9.3). Malformed or undecodable entries are skipped with one `malformed` or `decode_error` warning each, and the remaining entries are kept (Req 9.7). At most the last 20 entries are returned.

```python
# daemon/src/necro_daemon/parsers/sse.py
@dataclass(frozen=True, slots=True)
class SseMessage:
    id: str | None
    event: str
    data: str

class SseParser:
    """WHATWG event-stream parser. Pure: feed bytes, get messages."""
    def __init__(self, *, max_message_bytes: int = 1_048_576) -> None: ...
    def feed(self, chunk: bytes) -> tuple[list[SseMessage], list[WarningPayload]]: ...
```

Handles `\n`, `\r`, and `\r\n` line endings, `:` comments, `data` concatenation, and `id`/`event` fields. Messages larger than the cap are discarded with a `malformed` warning.

### Daemon readers, NVML_Adapter, Collector

```python
# daemon/src/necro_daemon/readers/procfs.py
def read_bytes(path: Path, *, max_bytes: int = 1_048_576) -> bytes: ...   # raises FileNotFoundError, PermissionError, OSError

def read_or_warning(path: Path, *, source: WarningSource) -> bytes | WarningPayload: ...
```

`read_or_warning` maps `FileNotFoundError` → `not_found`, `PermissionError` → `permission_denied`, other `OSError` → `os_error` (Req 10.3). Files are opened read-only (`"rb"`). No reader writes anywhere.

```python
# daemon/src/necro_daemon/readers/drm.py
@dataclass(frozen=True, slots=True)
class DrmCardRaw:
    card: str
    pci_address: str | None
    files: Mapping[str, bytes | WarningPayload]     # keys: current_link_speed, current_link_width, max_link_speed, max_link_width

def read_drm_cards(root: Path = Path("/sys/class/drm")) -> tuple[DrmCardRaw, ...] | WarningPayload: ...
```

Returns `source_unavailable` if `root` is missing or contains no `card<N>` directory, and per-card `source_unavailable` if a card lacks the link files (Req 5.7). The PCI address is the basename of `os.path.realpath(root / card / "device")`, normalized.

```python
# daemon/src/necro_daemon/readers/psutil_reader.py
@dataclass(frozen=True, slots=True)
class RawProcess:
    pid: int
    ppid: int | None
    name: str | None
    exe: str | None            # None when psutil cannot read it (Req 8.9); " (deleted)" suffix stripped
    status: str | None         # psutil status string, mapped to ProcessState by the parser
    nice: int | None
    cpu_percent: float | None
    create_time: float | None
    stat_raw: bytes | WarningPayload    # /proc/<pid>/stat for PF_KTHREAD

class ProcessSampler:
    def sample(self, *, top_n: int = 64, include_pids: frozenset[int]) -> tuple[tuple[RawProcess, ...], tuple[WarningPayload, ...]]: ...
    def proc_info(self, pids: Iterable[int]) -> Mapping[int, ProcInfo]: ...

def build_processes_payload(raw: Sequence[RawProcess], *, top_n: int, include_pids: frozenset[int]) -> ProcessesPayload | WarningPayload: ...
```

`psutil.AccessDenied` sets the affected fields to `None`/`unknown`; `psutil.NoSuchProcess` drops the process (Req 8.8). `build_processes_payload` is the pure part: it selects the top 64 by `cpu_percent` (nulls last, ties by PID), adds every PID in `include_pids`, sorts the result by PID, and validates (Req 8.7).

```python
# daemon/src/necro_daemon/nvml_adapter.py
class NvmlModule(Protocol):
    NVMLError: type[Exception]
    def nvmlInit(self) -> None: ...
    def nvmlShutdown(self) -> None: ...
    def nvmlDeviceGetCount(self) -> int: ...
    def nvmlDeviceGetHandleByIndex(self, index: int) -> object: ...
    # plus the query functions listed below; tests supply a fake module

class NvmlUnavailable(Exception):
    def __init__(self, reason: str) -> None: ...

def load_nvml() -> NvmlModule | NvmlUnavailable: ...      # wraps `import pynvml`; ImportError → NvmlUnavailable

class NvmlAdapter:
    def __init__(self, nvml: NvmlModule, log: logging.Logger) -> None:
        self._nvml = nvml
        self._log = log

    @contextmanager
    def session(self) -> Iterator["NvmlSession"]:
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
        except Exception as exc:  # noqa: BLE001 - must never mask an in-flight exception (Req 6.2)
            self._log.warning("nvmlShutdown failed: %r", exc)

class NvmlSession:
    def sample(self, max_gpus: int = 16) -> tuple[tuple[RawGpuSample, ...], bool]: ...   # (samples, gpu_lost)
```

Because `_guarded_shutdown` catches and logs, an exception raised inside the `with` body propagates unchanged after shutdown (Req 6.1, 6.2). `NvmlSession.sample` wraps every query in its own `try/except NVMLError` and returns `NvmlFail` with the error code. Query functions: `nvmlDeviceGetUUID`, `nvmlDeviceGetName`, `nvmlDeviceGetPciInfo(h).busId` (bytes or str depending on version, decoded), `nvmlDeviceGetMemoryInfo(h).used/.total`, `nvmlDeviceGetUtilizationRates(h).gpu`, `nvmlDeviceGetTemperature(h, NVML_TEMPERATURE_GPU)`, `nvmlDeviceGetPowerUsage(h)` (milliwatts), `nvmlDeviceGetCurrentClocksEventReasons(h)` with fallback to `nvmlDeviceGetCurrentClocksThrottleReasons(h)`, `nvmlDeviceGetComputeRunningProcesses(h)`, `nvmlDeviceGetGraphicsRunningProcesses(h)` (`usedGpuMemory` is `None` when unavailable). Exact names and the `usedGpuMemory` convention are to be verified against the pinned `nvidia-ml-py`. Any `NVML_ERROR_GPU_IS_LOST` sets `gpu_lost = True`.

The Collector thread's NVML loop:

```python
def _run(self) -> None:
    while not self._stop.is_set():
        nvml = self._load_nvml()
        if isinstance(nvml, NvmlUnavailable):
            self._submit_warning("nvml", "nvml", "source_unavailable", nvml.reason)
            self._sample_until(deadline=time.monotonic() + 30.0, nvml=None)
            continue
        adapter = NvmlAdapter(nvml, self._log)
        try:
            with adapter.session() as session:
                gpu_lost = self._sample_until(deadline=None, nvml=session)
            if gpu_lost:
                self._submit_warning("nvml", "nvml", "source_unavailable", "GPU lost; NVML shut down")
                self._sample_until(deadline=time.monotonic() + 30.0, nvml=None)
        except NvmlUnavailable as exc:
            self._submit_warning("nvml", "nvml", "source_unavailable", str(exc))
            self._sample_until(deadline=time.monotonic() + 30.0, nvml=None)
```

`NvmlUnavailable` is raised only by `session()` before `yield`; the sampling body catches its own errors per source, so the `except` above never hides a sampling failure.

```python
# daemon/src/necro_daemon/scheduler.py
@dataclass(frozen=True, slots=True)
class TickDecision:
    next_at: float       # monotonic seconds
    skipped: int         # scheduled ticks passed without a cycle

class TickScheduler:
    def __init__(self, origin: float, interval_s: float) -> None: ...
    def after_cycle(self, now: float) -> TickDecision: ...
```

```python
# daemon/src/necro_daemon/emitter.py
type SubmitItem = HardwarePayloadItem | WarningItem | SourceOk

class Emitter:
    def __init__(self, *, session_id: str, monotonic: Callable[[], float], hub: Hub,
                 writer: TraceWriter | None, state: SnapshotState) -> None: ...
    def start_session(self, payload: SessionStartPayload, timestamp: str) -> SessionStartEnvelope: ...  # sequence 0 (Req 10.9)
    def submit(self, item: SubmitItem) -> None: ...      # event-loop thread only
```

`submit` assigns the next sequence number, constructs the envelope through the Pydantic constructor (which validates it; `model_construct` is never used, Req 11.9), encodes it once, and passes the same bytes to the hub, the writer, and the snapshot state.

```python
# daemon/src/necro_daemon/hub.py
class Hub:
    def __init__(self, *, ring_size: int = 1024, client_queue_size: int = 256) -> None: ...
    def publish(self, sequence: int, line: str) -> None: ...
    def register(self) -> ClientQueue: ...
    def unregister(self, q: ClientQueue) -> None: ...
    def replay_after(self, sequence: int) -> list[tuple[int, str]] | None: ...   # None if older than the oldest buffered

class ClientQueue:
    def push(self, sequence: int, line: str) -> None: ...      # drop-oldest when full
    async def next(self) -> tuple[int, str] | BackpressureNotice: ...
```

```python
# daemon/src/necro_daemon/trace_writer.py
class TraceWriter:
    @classmethod
    def open(cls, path: Path, *, max_bytes: int, session_start_line: str) -> "TraceWriter | WarningPayload": ...
    def write(self, line: str) -> WarningPayload | None: ...     # trace_limit or os_error once, then disabled
    def close(self) -> None: ...                                  # flush + fsync + close
```

### Event_Codec and Python Trace_Reader

```python
# daemon/src/necro_daemon/codec.py
MAX_LINE_BYTES: Final = 1_048_576

def encode(env: EventEnvelope) -> str:
    """One line of compact UTF-8 JSON, no trailing newline. Deterministic for equal envelopes."""
    return EVENT_ADAPTER.dump_json(env).decode("utf-8")

@dataclass(frozen=True, slots=True)
class ReaderContext:
    emitter: Source                    # "daemon" for the Python reader
    session_id: str                    # last seen session id, or NIL_UUID
    last_timestamp: str                # last valid timestamp, or EPOCH_TIMESTAMP
    warning_sequence: int              # local counter for reader warnings

def decode_line(line: bytes, line_no: int, ctx: ReaderContext) -> EventEnvelope | WarningEnvelope: ...

def read_trace(data: bytes) -> Iterator[EventEnvelope | WarningEnvelope]: ...
```

`decode_line` steps (Req 2.2, 2.5, 2.6):

1. Remove one trailing `b"\r"`. If the line is longer than `MAX_LINE_BYTES` → `malformed`. If empty → `empty`.
2. Strict UTF-8 decode → `decode_error` on failure.
3. `pydantic_core.from_json(line)` → `malformed` on `ValueError` (invalid or truncated JSON, nesting too deep).
4. Version probe: if the value is an object whose `schema_version` is a string matching `^([0-9]+)\.([0-9]+)$` and the major part is not `1` → `unsupported_version`.
5. `EVENT_ADAPTER.validate_json(line)` → `malformed` on `ValidationError`, with the first three error locations in the message.

Reader warnings are envelopes with `source = ctx.emitter`, `payload.scope = "local"`, `payload.source = "trace_reader"`, `payload.source_path = "line"`, `payload.line_no = line_no`, the last seen `session_id` (or `NIL_UUID`), the last valid timestamp (or `EPOCH_TIMESTAMP`), and a local sequence counter. They use no clock. `read_trace` splits only on `b"\n"`, never on Unicode line separators, so `U+2028` inside a JSON string does not split a line.

`encode` output equals `json.dumps`-compatible compact JSON with fields in declaration order and non-ASCII characters emitted as raw UTF-8. Pydantic escapes control characters, so the line never contains a raw `\n` (Req 2.1). The SSE `data` field is exactly `encode(env)` (Req 2.7).

### Daemon HTTP endpoints

| Method | Path | Success response | Other responses |
|---|---|---|---|
| `GET` | `/events` | `200`, `text/event-stream`. First the Session_Start_Event (Req 11.3); then, if `Last-Event-ID` is valid and buffered, every buffered event after it (Req 11.4); then live events. Each message: `id: <sequence>`, `event: <kind>`, `data: <encode(env)>` (Req 11.2). Comment `: ping` every 15 s (`sse-starlette` `ping=15`, Req 11.6). | Invalid or too-old `Last-Event-ID` → one client-scoped `backpressure` warning, then live events (Req 11.5). |
| `GET` | `/snapshot` | `200`, `application/json`, `Snapshot` model (Req 12.1 to 12.3). | — |
| any other method | `/events`, `/snapshot` | — | `405`, `Allow: GET`, no state change (Req 12.4). |
| any | other paths | — | `404`. |
| any | any, bad `Host` | — | `403`. |

### Tool_Core interfaces (TypeScript)

```ts
// packages/tool-core/src/tools/result.ts
export type ToolErrorCode =
  | "validation_error"
  | "telemetry_unavailable"
  | "process_not_found"
  | "critical_process"
  | "priority_raise_not_allowed"
  | "current_nice_unknown"
  | "permission_denied"
  | "readback_mismatch"
  | "unknown_tool"
  | "internal_error";

export interface ToolIssue {
  readonly path: string;     // dotted path, "" for the root
  readonly message: string;
}

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly issues?: readonly ToolIssue[];         // validation_error (Req 19.4)
  readonly matched_rule?: CriticalRule;           // critical_process (Req 24.6)
  readonly anchor?: Anchor;
}

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };
export type ToolResult<T> = Result<T, ToolError>;
```

```ts
// packages/tool-core/src/context.ts
export type PriorityErrorCode = "process_not_found" | "permission_denied" | "os_error";

export interface PriorityEffect {
  getNice(pid: number): Result<number, { code: PriorityErrorCode; message: string }>;
  setNice(pid: number, nice: number): Result<void, { code: PriorityErrorCode; message: string }>;
}

export interface ToolContext {
  readonly mode: "live" | "replay";
  readonly denylist: readonly string[];                       // sorted, deduplicated, ⊇ BASELINE_DENYLIST
  readonly selfPids: { readonly server: number; readonly parent: number } | null;
  readonly priorityEffect?: PriorityEffect;
}

export const BASELINE_DENYLIST = [
  "Hyprland", "Xorg", "Xwayland", "dbus-broker", "dbus-daemon", "gdm", "init", "kiro", "kthreadd",
  "nvidia-persistenced", "sddm", "sshd", "systemd", "systemd-journald", "systemd-logind",
  "systemd-udevd", "wayland",
] as const;
```

```ts
// packages/tool-core/src/tools/*.ts
export type Handler<I, O> = (input: I, store: EventStore, ctx: ToolContext) => ToolResult<O>;

export const inspectPcieBus: Handler<InspectPcieBusInput, InspectPcieBusOutput>;
export const traceVramHogs: Handler<TraceVramHogsInput, TraceVramHogsOutput>;
export const auditKernelThrottling: Handler<AuditKernelThrottlingInput, AuditKernelThrottlingOutput>;
export const generateSystemdOverride: Handler<GenerateSystemdOverrideInput, GenerateSystemdOverrideOutput>;
export const reniceRogueProcess: Handler<ReniceRogueProcessInput, ReniceRogueProcessOutput>;

export type ToolName =
  | "inspect_pcie_bus" | "trace_vram_hogs" | "audit_kernel_throttling"
  | "generate_systemd_override" | "renice_rogue_process";

export interface Invocation {
  readonly tool: ToolName | null;                  // null for unknown names
  readonly normalizedInput: ReasoningInput | null; // defaults filled; null when validation failed
  readonly anchor: Anchor | null;
  readonly result: ToolResult<ToolOutput>;
}

export function invokeTool(name: string, rawInput: unknown, store: EventStore, ctx: ToolContext): Invocation;
```

`invokeTool` is the single entry point for both callers (Req 36.1, 36.2): it looks up the tool (`unknown_tool` otherwise), runs `safeParse` on the input schema (`validation_error` with every issue path), calls the handler inside `try/catch` (`internal_error` with the message; nothing is rethrown, Req 19.5), and validates the output with the output schema (`internal_error` on mismatch, Req 19.6).

```ts
// packages/tool-core/src/engine/store.ts
export interface Anchor { readonly sequence: number; readonly timestamp: string; readonly session_id: string }

export class EventStore {
  static fromEvents(events: readonly EventEnvelope[]): EventStore;
  readonly sessionStart: SessionStartEnvelope | null;
  readonly ordered: readonly EventEnvelope[];
  resolveAnchor(atSequence?: number): Anchor | null;
  view(anchor: Anchor): AnchoredView;
}

export interface AnchoredView {
  readonly anchor: Anchor;
  readonly sessionStart: SessionStartEnvelope | null;
  latest<K extends HardwareKind>(kind: K): EnvelopeOf<K> | null;
  latestByKey<K extends "pcie_link" | "gpu_metrics" | "gpu_processes">(kind: K): readonly EnvelopeOf<K>[];
  history<K extends "gpu_processes">(kind: K, gpuIndex: number, n: number): readonly EnvelopeOf<K>[];
  warnings(source?: WarningSource): readonly WarningEnvelope[];
}
```

```ts
// packages/tool-core/src/engine/reasoning.ts
export function buildReasoningEvent(
  inv: Invocation,
  args: { source: "mcp-server" | "stitch-lab"; sequence: number; mode: "live" | "replay"; fallback: { session_id: string; timestamp: string } },
): AgentReasoningEnvelope;
```

The timestamp is `inv.anchor.timestamp` (Req 26.2). When no anchor exists, `fallback` is used: the store's Session_Start_Event, or `NIL_UUID` and `EPOCH_TIMESTAMP` when the store is empty. The summary is a deterministic string built from the result (for example `"2 cards: card1 degraded (width 4/8)"`), at most 2048 code points.

### Tool algorithms

#### `inspect_pcie_bus` (Req 20)

1. Resolve the anchor; none → `telemetry_unavailable`.
2. `cards = view.latestByKey("pcie_link")`. If empty and `view.warnings("drm")` contains a `source_unavailable` warning, return `status: "unavailable"` with that warning's message (Req 20.8). If empty otherwise → `telemetry_unavailable`.
3. For each card: `generation(speed)` maps 2.5 → 1, 5 → 2, 8 → 3, 16 → 4, 32 → 5, 64 → 6 within ±0.05 GT/s, otherwise `null`.
4. `laneGBps(speed) = speed × (speed < 8 ? 8/10 : 128/130) / 8`; `bandwidth = laneGBps × width`; `bandwidth_ratio = round6(current / max)` when all four values are known (Req 20.2).
5. Utilization: latest `gpu_metrics` whose `pci_bus_id` equals the card's `pci_address`, else `null`.
6. Classification, first match wins:
   - any of the four values unknown → `unknown`, `unknown_fields` lists them (Req 20.7);
   - current speed > max speed or current width > max width → `unknown` with note `current_exceeds_max`;
   - current width < max width → `degraded` (Req 20.3);
   - current speed < max speed and utilization known and < 10 → `power_saving_downshift` (Req 20.4);
   - current speed < max speed → `degraded` (Req 20.5);
   - otherwise → `nominal` (Req 20.6).

#### `trace_vram_hogs` (Req 21)

1. Anchor; `gpus = view.latestByKey("gpu_processes")`; empty → `telemetry_unavailable`.
2. Candidates keyed by `(gpu_index, pid)`. A PID listed as both compute and graphics on one GPU becomes one entry with `process_types: ["compute", "graphics"]` and VRAM `max` of the two known values, because NVML reports the same allocation in both lists. Each `(gpu_index, pid)` appears once (Req 21.8).
3. `vram_share_percent = round2(100 × vram / vram_total)` from the latest `gpu_metrics` of that GPU, else `null` (Req 21.3).
4. Zombie: state `zombie` or `absent` → flag `zombie`; state `unknown` → no zombie flag, state reported as `unknown` (Req 21.4, 21.6).
5. Runaway (Req 21.5): `h = view.history("gpu_processes", gpu, K)`; requires `h.length == K`. The process identity is `(pid, create_time)` with `create_time` non-null; the identity must appear with known VRAM in all K samples with values `v1..vK`; it is `runaway` iff `v(i) > v(i−1)` for every `i` in `2..K` and `vK − v1 ≥ T × 1048576`. K samples give K − 1 increases.
6. Order: known VRAM descending, then PID ascending, then GPU index ascending; null VRAM after all known (Req 21.1, 21.7). Truncate to `limit`.

#### `audit_kernel_throttling` (Req 22)

1. Anchor. If none of `gpu_metrics`, `system_load`, `memory` exists in the view → `telemetry_unavailable`. Missing sections are reported as `unavailable` rather than failing the tool.
2. Per GPU from `latestByKey("gpu_metrics")`: mask (decimal string), flag names, temperature, power (Req 22.1). Findings: `thermal_throttle` if flags include `HW_THERMAL_SLOWDOWN` or `SW_THERMAL_SLOWDOWN` (Req 22.2); `power_throttle` if `SW_POWER_CAP` or `HW_POWER_BRAKE_SLOWDOWN` (Req 22.3).
3. `cpu_load_pressure` if `load1 > cpu_count` (Req 22.4); `memory_pressure` if `mem_available_bytes × 10 < mem_total_bytes` (Req 22.5, integer arithmetic).
4. Kernel log: latest `kernel_log` in the view, up to 20 entries (Req 22.6). Categories in fixed order, case-insensitive: `nvrm` `/\bNVRM\b/i`, `xid` `/\bXid\b/i`, `thermal` `/thermal/i`, `throttle` `/throttl/i`, `aer` `/\bAER\b/i`, `pcie_bus_error` `/PCIe Bus Error/i`, `oom` `/Out of memory/i` (Req 22.7). Word boundaries on the three short tokens avoid matches inside unrelated words. None → `kernel_log.status = "unavailable"` with the message of the latest `journal` warning in the view (Req 22.8). No subprocess is started (Req 22.9).
5. Findings are sorted by `(kind order, gpu_index ?? -1)`.

#### Unit name validation and drop-in generation (Req 23)

```ts
export const UNIT_NAME_PATTERN = /^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$/;
export const UNIT_NAME_MAX = 256;

export function isValidUnitName(u: string): boolean {
  return u.length <= UNIT_NAME_MAX && UNIT_NAME_PATTERN.test(u) && !u.includes("..") && !u.startsWith("-");
}
```

The extra leading-`-` rule prevents a unit name from being read as a `systemctl` option when a human copies the instructions. It only narrows the accepted set.

| Unit type | Section | `MemoryMax`, `CPUQuota` | `Nice` |
|---|---|---|---|
| `.service` | `[Service]` | allowed | allowed |
| `.socket` | `[Socket]` | allowed | allowed |
| `.mount` | `[Mount]` | allowed | allowed |
| `.slice` | `[Slice]` | allowed | rejected |
| `.scope` | `[Scope]` | allowed | rejected |
| `.timer`, `.target`, `.path` | — | rejected | rejected |

Content is built from fixed strings and validated values only, with directives in the canonical order `MemoryMax`, `CPUQuota`, `Nice` regardless of input order, `\n` line endings, and a final newline. No timestamp is included (Req 23.10).

```ts
function dropInContent(unit: string, section: string, directives: readonly Directive[]): string {
  const ordered = [...directives].sort((a, b) => DIRECTIVE_ORDER[a.name] - DIRECTIVE_ORDER[b.name]);
  return [
    "# Generated by necro-kernel generate_systemd_override.",
    `# Unit: ${unit}`,
    "# Review before applying. necro-kernel did not write this file.",
    `[${section}]`,
    ...ordered.map((d) => `${d.name}=${String(d.value)}`),
    "",
  ].join("\n");
}

function unifiedDiffFromDevNull(path: string, content: string): string {
  const lines = content.slice(0, -1).split("\n");   // content always ends with "\n"
  return [`--- /dev/null`, `+++ ${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ""].join("\n");
}
```

Drop-in path: `/etc/systemd/system/${unit}.d/50-necro-kernel.conf`. Instructions (strings, never executed): create the directory with `sudo mkdir -p /etc/systemd/system/<unit>.d`; write the content with `sudoedit <path>`; run `sudo systemctl daemon-reload`; then `sudo systemctl restart -- <unit>` for service, socket, and mount units, or a note that slice limits apply after `daemon-reload` and that scope drop-ins apply when the scope is next created (`systemctl set-property` changes a running scope). The tool never runs a subprocess or writes a file in any mode (Req 23.11, 23.13).

#### Critical_Process matching and renice flow (Req 24, 25.2)

```ts
export type CriticalRule =
  | "reserved_pid" | "kernel_thread" | "kernel_thread_unknown" | "mcp_server_self" | "mcp_server_parent"
  | "daemon" | "identity_unknown" | "denylist_name" | "denylist_prefix" | "denylist_exe";

export function matchDenylist(
  proc: { readonly name: string | null; readonly exe: string | null },
  denylist: readonly string[],
): { rule: "denylist_name" | "denylist_prefix" | "denylist_exe"; entry: string } | null {
  for (const entry of denylist) {
    if (proc.name !== null) {
      if (proc.name === entry) return { rule: "denylist_name", entry };
      if (proc.name.startsWith(`${entry}-`) || proc.name.startsWith(`${entry}.`)) return { rule: "denylist_prefix", entry };
    }
    if (proc.exe !== null) {
      const base = proc.exe.slice(proc.exe.lastIndexOf("/") + 1);
      if (base === entry) return { rule: "denylist_exe", entry };
    }
  }
  return null;
}
```

Comparison is case-sensitive (Req 24.12). A null `exe` skips only the basename rule (Req 24.13). Critical checks run in this order, and the first match is returned with code `critical_process`: PID in `{0, 1, 2}` → `reserved_pid`; `is_kernel_thread === true` → `kernel_thread`; `is_kernel_thread === null` → `kernel_thread_unknown`; `ctx.selfPids.server` → `mcp_server_self`; `ctx.selfPids.parent` → `mcp_server_parent`; `sessionStart.payload.daemon_pid` → `daemon`; name and exe both null → `identity_unknown`; then `matchDenylist`.

Renice steps:

1. Input validated by Zod (pid 2..4194304, nice 0..19, confirm boolean or absent).
2. Anchor and `latest("processes")`; none → `telemetry_unavailable`. PID absent from it → `process_not_found` (Req 24.5).
3. Critical checks (Req 24.6).
4. `current_nice === null` → `current_nice_unknown`. `nice < current_nice` → `priority_raise_not_allowed` (Req 24.7).
5. `confirm !== true` → dry-run preview (Req 24.8).
6. `confirm === true`: the input is re-parsed with `ReniceRogueProcessApply` (`confirm: z.literal(true)`).
   - No `ctx.priorityEffect` → `simulated_approved`, `applied: false`, `mode: ctx.mode` (Req 25.3, 36.9).
   - Otherwise: `getNice(pid)` (error → `process_not_found` / `permission_denied`, Req 24.10); if `nice < live current` → `priority_raise_not_allowed`; `setNice(pid, nice)`; `getNice(pid)` again; readback ≠ requested → `readback_mismatch`; else `applied: true` with `previous_nice` and `new_nice` (Req 24.9).

#### Remediation result shapes

```ts
// generate_systemd_override
{ tool: "generate_systemd_override", mode: "live" | "replay", status: "dry_run", applied: false,
  artifact: { unit, unit_type, section, drop_in_path, content, diff, instructions },
  confirm_request: { unit, directives, confirm: true } }
{ tool: "generate_systemd_override", mode: "live",   status: "approved",           applied: false, artifact }
{ tool: "generate_systemd_override", mode: "replay", status: "simulated_approved", applied: false, artifact }

// renice_rogue_process
{ tool: "renice_rogue_process", mode, status: "dry_run", applied: false, pid, process_name, current_nice,
  requested_nice, confirm_request: { pid, nice, confirm: true } }
{ tool: "renice_rogue_process", mode: "live", status: "applied", applied: true, pid, process_name, previous_nice, new_nice }
{ tool: "renice_rogue_process", mode, status: "simulated_approved", applied: false, pid, process_name, current_nice, requested_nice }
```

### MCP_Server interfaces

```ts
// mcp-server/src/config.ts
export function loadConfig(env: Readonly<Record<string, string | undefined>>): Result<McpConfig, readonly ToolIssue[]>;

// mcp-server/src/telemetry/source.ts
export interface TelemetrySource {
  readonly mode: "live" | "replay";
  start(): Promise<void>;
  stop(): Promise<void>;
  snapshot(): EventStore;                       // immutable; built from retained events
  localWarnings(): readonly WarningEnvelope[];  // invalid SSE messages / trace lines (Req 17.7)
}
export function createLiveSource(cfg: McpConfig, deps: { fetch: typeof fetch; sleep: (ms: number) => Promise<void> }): TelemetrySource;
export function createReplaySource(cfg: McpConfig, deps: { readFile: (p: string) => Promise<Uint8Array> }): TelemetrySource;

// mcp-server/src/telemetry/sse-parser.ts
export class SseParser {
  constructor(opts?: { maxMessageBytes?: number });
  feed(chunk: Uint8Array): { messages: SseMessage[]; overflow: number };
}

// mcp-server/src/transport/frame-guard.ts
export type JsonRpcId = string | number | null;
export type FrameVerdict =
  | { readonly kind: "forward"; readonly message: JsonRpcMessage }
  | { readonly kind: "reply"; readonly response: JsonRpcErrorResponse }
  | { readonly kind: "drop"; readonly reason: string };

export interface FrameGuardOptions {
  readonly maxFrameBytes: number;                      // 1_048_576
  readonly knownRequestMethods: ReadonlySet<string>;   // methods the SDK Server has handlers for
}
export function classifyFrame(raw: Uint8Array | string, opts: FrameGuardOptions): FrameVerdict;

// mcp-server/src/transport/line-buffer.ts
export class LineBuffer {
  constructor(maxLineBytes: number);
  push(chunk: Uint8Array): Array<{ kind: "line"; bytes: Uint8Array } | { kind: "oversized" }>;
}

// mcp-server/src/priority-effect.ts
export const nodePriorityEffect: PriorityEffect;   // os.getPriority / os.setPriority; ESRCH → process_not_found, EPERM/EACCES → permission_denied

// mcp-server/src/reasoning-bus.ts
export class ReasoningBus {
  emit(inv: Invocation, mode: "live" | "replay", fallback: { session_id: string; timestamp: string }): AgentReasoningEnvelope;
  recent(): readonly AgentReasoningEnvelope[];
  onEmit(listener: (env: AgentReasoningEnvelope) => void): () => void;
}
```

`classifyFrame` rules, in order: byte length > `maxFrameBytes` → reply `-32600` id `null`; strict UTF-8 decode failure → `-32700` id `null`; `JSON.parse` failure → `-32700` id `null`; array → `-32600` id `null`; not a valid JSON-RPC 2.0 request, notification, or response per the local Zod schema → `-32600` with `id` copied when it is a string, a safe integer, or `null`; request with an unknown method → `-32601` with its id; notification with an unknown method or invalid shape → drop; otherwise forward.

## Data Models

### Wire-format rules

These rules make the Pydantic models (canonical) and the Tool_Core Zod mirror accept and reject the same JSON lines (Req 1.7).

| Concern | Rule | Reason |
|---|---|---|
| Unknown fields | Rejected everywhere: `extra="forbid"` in Pydantic, `.strict()` in Zod (Req 1.3). | |
| Type coercion | Pydantic models use `strict=True`, so `"5"` is never an int and `1` is never a bool, matching Zod. | Lax JSON mode in Pydantic would accept numeric strings that Zod rejects. |
| Integral floats | Integer fields accept JSON numbers with an integral value (`3.0`, `1e3`) through a `BeforeValidator`. | `JSON.parse` cannot distinguish `3.0` from `3`; Python must behave like JavaScript. |
| Integer range | Every integer is bounded at or below 2^53 − 1. | Larger values lose precision in JavaScript. |
| 64-bit values | `throttle_reasons_mask` and `ThrottleFlag.bit` are decimal strings matching `^(0|[1-9][0-9]{0,19})$` with value ≤ 2^64 − 1. Python holds `int` and serializes `str`; Zod parses to `bigint`. | |
| Non-finite numbers | Rejected (`allow_inf_nan=False`; Zod `z.number()` rejects `Infinity` and `NaN`). `1e400` parses to infinity on both sides and is rejected. | |
| String length | Counted in Unicode code points on both sides. Zod uses `[...s].length`, not `.length`. | Pydantic `max_length` counts code points; JavaScript `.length` counts UTF-16 units. |
| Regex | ASCII classes only (`[0-9]`, never `\d`). Pydantic keeps its default Rust regex engine, where `$` matches only at the end of input, like JavaScript without the `m` flag. | Python `re` `$` would also match before a trailing newline. |
| Timestamps | `YYYY-MM-DDTHH:MM:SS.mmmZ`, UTC, years 1970–2999, exactly three fractional digits, calendar-checked by the same leap-year arithmetic on both sides. | A string is byte-stable through any number of round-trips in both languages; `datetime` or `Date` objects would re-render with different precision or offsets. Ordering by string comparison equals chronological ordering. |
| Field order | Python serialization order is declaration order: `schema_version`, `session_id`, `source`, `sequence`, `timestamp`, `kind`, `payload`. | Deterministic bytes (Req 2.4). |
| Known divergence | JSON strings containing unpaired surrogate escapes (`"\ud800"`) are accepted by `JSON.parse` and rejected by the Python JSON parser. Such lines never come from the Daemon. The Schema_Conformance_Suite excludes them and documents the exclusion in `manifest.json`. | |

### Python: scalar types (`models/common.py`)

```python
import re
from typing import Annotated, Final, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    PlainSerializer,
    ValidationInfo,
    WithJsonSchema,
)

SCHEMA_MAJOR: Final = 1
SCHEMA_MINOR: Final = 0
SCHEMA_VERSION: Final = f"{SCHEMA_MAJOR}.{SCHEMA_MINOR}"
MAX_SAFE_INT: Final = 2**53 - 1
U64_MAX: Final = 2**64 - 1
MAX_PID: Final = 4_194_304
NIL_UUID: Final = "00000000-0000-0000-0000-000000000000"
EPOCH_TIMESTAMP: Final = "1970-01-01T00:00:00.000Z"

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
    "loadavg", "meminfo", "drm", "nvml", "psutil", "journal",          # Telemetry_Source_Readers
    "collector", "sse", "trace_writer", "config",                       # Daemon internals
    "trace_reader", "sse_client", "event_pipeline",                     # consumers
]

ProcessState = Literal[
    "running", "sleeping", "disk_sleep", "stopped", "tracing_stop", "zombie", "dead",
    "wake_kill", "waking", "idle", "locked", "waiting", "suspended", "parked",
    "absent", "unknown",
]

ThrottleName = Literal[
    "GPU_IDLE", "APPLICATIONS_CLOCKS_SETTING", "SW_POWER_CAP", "HW_SLOWDOWN", "SYNC_BOOST",
    "SW_THERMAL_SLOWDOWN", "HW_THERMAL_SLOWDOWN", "HW_POWER_BRAKE_SLOWDOWN",
    "DISPLAY_CLOCK_SETTING", "UNKNOWN_BIT",
]


def truncate_code_points(s: str, limit: int) -> str:
    return s if len(s) <= limit else s[:limit]
```

psutil status strings map to `ProcessState` by replacing `-` with `_` (`disk-sleep` → `disk_sleep`); unrecognized strings map to `unknown`.

### Python: payloads (`models/payloads.py`)

`THROTTLE_NAMES` and `decode_throttle_mask` live here because the `gpu_metrics` invariant needs them; `parsers/throttle.py` re-exports them.

```python
from typing import Annotated, Final, Literal, Self

from pydantic import AfterValidator, Field, model_validator

from .common import (
    CARD_PATTERN, INTEGRAL, MAX_SAFE_INT, U64, U64_MAX, CpuCount, ErrorKind, GpuIndex, GpuUuid,
    NiceValue, NonNegFloat, PciAddress, Pid, PositivePid, ProcessState, Provenance, SafeUInt,
    StrictModel, ThrottleName, Timestamp, WarningSource,
)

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
    current_speed_gts: LinkSpeedGts | None     # None = unknown (Req 5.4, 5.6)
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
    if not 0 <= mask <= U64_MAX:
        raise ValueError("mask out of range")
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
        expected = () if self.throttle_reasons_mask is None else decode_throttle_mask(self.throttle_reasons_mask)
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
            raise ValueError("processes must be ordered by descending VRAM, nulls last, then pid, then type")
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
    # top 64 by CPU percent plus every GPU process PID (at most 16 GPUs x 256)
    processes: Annotated[tuple[ProcessEntry, ...], Field(max_length=64 + 16 * 256)]

    @model_validator(mode="after")
    def _sorted_unique(self) -> Self:
        pids = [p.pid for p in self.processes]
        if pids != sorted(set(pids)):
            raise ValueError("processes must be unique and sorted by pid")
        return self


class KernelLogEntry(StrictModel):
    timestamp: Timestamp
    priority: Annotated[int, INTEGRAL, Field(ge=0, le=4)]     # 0 emerg .. 4 warning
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
```

`scope` semantics:

- `session`: emitted by the Daemon Emitter into the session stream. Takes the next sequence number, enters the ring buffer and the Trace_File. These are the envelopes covered by Req 1.4.
- `client`: a per-connection delivery notice (`backpressure`, Req 11.5, 11.8). Sent without an SSE `id`, never buffered or recorded, and carries the sequence of the last session event delivered to that client. It is not part of the session sequence, so Req 1.4 still holds for session events.
- `local`: created by a consumer (Trace_Reader, Event_Pipeline, LiveSource) to report invalid input. It carries the consumer's source, a local counter, and the last seen timestamp.

### Python: agent reasoning payloads (`models/reasoning.py`)

The `input` field holds the normalized, validated tool input with defaults filled in, or `null` when input validation failed (Req 26.1). Mirroring the tool inputs here keeps reasoning events fully typed in both languages.

```python
import re
from typing import Annotated, Final, Literal, Self, Union

from pydantic import AfterValidator, Field, model_validator

from .common import INTEGRAL, MAX_PID, Mode, SafeUInt, StrictModel

UNIT_NAME_PATTERN: Final = r"^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$"
UNIT_SECTIONS: Final[dict[str, str | None]] = {
    "service": "Service", "socket": "Socket", "mount": "Mount", "slice": "Slice", "scope": "Scope",
    "timer": None, "target": None, "path": None,
}
NICE_UNIT_TYPES: Final = frozenset({"service", "socket", "mount"})

_MEM_BYTES_RE: Final = re.compile(r"([1-9][0-9]{0,19})([KMGT]?)")
_PERCENT_RE: Final = re.compile(r"([1-9][0-9]{0,4})%")
_SUFFIX: Final = {"": 1, "K": 1024, "M": 1024**2, "G": 1024**3, "T": 1024**4}
MEMORY_MAX_MIN: Final = 16 * 1024**2
MEMORY_MAX_MAX: Final = 16 * 1024**4

ToolErrorCode = Literal[
    "validation_error", "telemetry_unavailable", "process_not_found", "critical_process",
    "priority_raise_not_allowed", "current_nice_unknown", "permission_denied",
    "readback_mismatch", "unknown_tool", "internal_error",
]
ReasoningStatus = Literal["ok", "unavailable", "dry_run", "approved", "applied", "simulated_approved", "error"]


def is_valid_memory_max(v: str) -> bool:
    if v == "infinity":
        return True
    if (m := _PERCENT_RE.fullmatch(v)) is not None:
        return 1 <= int(m.group(1)) <= 100
    if (m := _MEM_BYTES_RE.fullmatch(v)) is not None:
        return MEMORY_MAX_MIN <= int(m.group(1)) * _SUFFIX[m.group(2)] <= MEMORY_MAX_MAX
    return False


def is_valid_cpu_quota(v: str) -> bool:
    m = _PERCENT_RE.fullmatch(v)
    return m is not None and 1 <= int(m.group(1)) <= 25_600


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


UnitName = Annotated[str, Field(max_length=256, pattern=UNIT_NAME_PATTERN), AfterValidator(_check_unit_name)]
AtSequence = SafeUInt | None


class MemoryMaxDirective(StrictModel):
    name: Literal["MemoryMax"]
    value: Annotated[str, Field(max_length=24), AfterValidator(_check_memory_max)]


class CpuQuotaDirective(StrictModel):
    name: Literal["CPUQuota"]
    value: Annotated[str, Field(max_length=8), AfterValidator(_check_cpu_quota)]


class NiceDirective(StrictModel):
    name: Literal["Nice"]
    value: Annotated[int, INTEGRAL, Field(ge=0, le=19)]


Directive = Annotated[Union[MemoryMaxDirective, CpuQuotaDirective, NiceDirective], Field(discriminator="name")]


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
    anchor_sequence: SafeUInt | None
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
```

Calls to unregistered tool names produce no Reasoning_Trace_Event; they are logged to standard error only, because the tool name is untrusted and not a tool invocation.

### Python: envelopes (`models/envelope.py`)

```python
from typing import Annotated, ClassVar, Final, Literal, Self, Union

from pydantic import Field, TypeAdapter, model_validator

from .common import SCHEMA_VERSION_PATTERN, SafeUInt, SessionId, Source, StrictModel, Timestamp
from .payloads import (
    GpuMetricsPayload, GpuProcessesPayload, KernelLogPayload, MemoryPayload, PcieLinkPayload,
    ProcessesPayload, SessionStartPayload, SystemLoadPayload, WarningPayload,
)
from .reasoning import AgentReasoningPayload

HARDWARE_KINDS: Final = frozenset(
    {"system_load", "memory", "pcie_link", "gpu_metrics", "gpu_processes", "processes", "kernel_log"}
)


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

EVENT_ADAPTER: Final[TypeAdapter[EventEnvelope]] = TypeAdapter(EventEnvelope)
```

Rules enforced by the models beyond field types: hardware kinds and `session_start` only from `daemon`; `agent_reasoning` only from `mcp-server` or `stitch-lab`; `session_start` has sequence 0. Daemon code constructs models only with their constructors or `model_validate`; `model_construct` (which skips validation) is banned by a test that greps `daemon/src`.

### Python: snapshot (`models/snapshot.py`)

```python
from typing import Annotated, Final, Literal, Self

from pydantic import Field, model_validator

from .common import SCHEMA_VERSION_PATTERN, SafeUInt, SessionId, StrictModel
from .envelope import (
    GpuMetricsEnvelope, GpuProcessesEnvelope, KernelLogEnvelope, MemoryEnvelope, PcieLinkEnvelope,
    ProcessesEnvelope, SessionStartEnvelope, SystemLoadEnvelope, WarningEnvelope,
)

HealthSource = Literal["loadavg", "meminfo", "drm", "nvml", "psutil", "journal"]
HEALTH_SOURCES: Final[tuple[HealthSource, ...]] = ("loadavg", "meminfo", "drm", "nvml", "psutil", "journal")


class SourceHealth(StrictModel):
    source: HealthSource
    status: Literal["ok", "unavailable"]
    last_warning: WarningEnvelope | None


class Health(StrictModel):
    status: Literal["ok", "degraded"]
    sources: tuple[SourceHealth, ...]

    @model_validator(mode="after")
    def _consistent(self) -> Self:
        if tuple(s.source for s in self.sources) != HEALTH_SOURCES:
            raise ValueError("sources must list every Telemetry_Source_Reader once, in fixed order")
        degraded = any(s.status == "unavailable" for s in self.sources)
        if (self.status == "degraded") != degraded:
            raise ValueError("status must be 'degraded' exactly when a source is unavailable")
        return self


class LatestEvents(StrictModel):
    system_load: SystemLoadEnvelope | None
    memory: MemoryEnvelope | None
    pcie_link: tuple[PcieLinkEnvelope, ...]          # latest per card, sorted by card
    gpu_metrics: tuple[GpuMetricsEnvelope, ...]      # latest per GPU, sorted by gpu_index
    gpu_processes: tuple[GpuProcessesEnvelope, ...]  # latest per GPU, sorted by gpu_index
    processes: ProcessesEnvelope | None
    kernel_log: KernelLogEnvelope | None


class Snapshot(StrictModel):
    schema_version: Annotated[str, Field(pattern=SCHEMA_VERSION_PATTERN)]
    session_id: SessionId
    latest_sequence: SafeUInt
    session_start: SessionStartEnvelope
    latest: LatestEvents
    health: Health
```

A source is `unavailable` while its rate-limiter has at least one failing key (Req 12.2, 12.3).

### Python: DaemonConfig (`config.py`)

`DaemonConfig` is a plain `BaseModel` validated from `os.environ`. `pydantic-settings` is not used, to avoid an extra dependency. All Daemon variables use the prefix `NECRO_DAEMON_`; any other variable with that prefix is rejected so a typo fails clearly (Req 14.2). Lax mode is used here because every input is a string, and each field has a `mode="before"` validator that accepts only the exact string forms below.

```python
import json
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Annotated, Final
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

ENV_PREFIX: Final = "NECRO_DAEMON_"
DEFAULT_CORS_ORIGIN: Final = "http://127.0.0.1:5173"
FORBIDDEN_TRACE_ROOTS: Final = (Path("/proc"), Path("/sys"), Path("/dev"))


class DaemonConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    sampling_interval_ms: Annotated[int, Field(alias="NECRO_DAEMON_SAMPLING_INTERVAL_MS", ge=100, le=60_000)] = 1000
    trace_enabled: Annotated[bool, Field(alias="NECRO_DAEMON_TRACE_ENABLED")] = False
    trace_path: Annotated[Path, Field(alias="NECRO_DAEMON_TRACE_PATH")] = Path("traces/latest.jsonl")
    trace_max_bytes: Annotated[
        int, Field(alias="NECRO_DAEMON_TRACE_MAX_BYTES", ge=1_048_576, le=10 * 1024**3)
    ] = 100 * 1024**2
    cors_origins: Annotated[tuple[str, ...], Field(alias="NECRO_DAEMON_CORS_ORIGINS")] = (DEFAULT_CORS_ORIGIN,)

    @field_validator("sampling_interval_ms", "trace_max_bytes", mode="before")
    @classmethod
    def _parse_int(cls, v: object) -> object:
        if isinstance(v, str):
            if re.fullmatch(r"[0-9]{1,12}", v) is None:
                raise ValueError("expected a decimal integer")
            return int(v)
        return v

    @field_validator("trace_enabled", mode="before")
    @classmethod
    def _parse_bool(cls, v: object) -> object:
        if isinstance(v, str):
            if v not in ("true", "false"):
                raise ValueError("expected 'true' or 'false'")
            return v == "true"
        return v

    @field_validator("trace_path", mode="before")
    @classmethod
    def _parse_path(cls, v: object) -> object:
        if isinstance(v, str):
            if v == "" or "\x00" in v:
                raise ValueError("expected a non-empty path")
            resolved = Path(v).resolve()
            if any(resolved.is_relative_to(root) for root in FORBIDDEN_TRACE_ROOTS):
                raise ValueError("trace path must not be under /proc, /sys, or /dev")
            return Path(v)
        return v

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _parse_origins(cls, v: object) -> object:
        if isinstance(v, str):
            origins = tuple(o.strip() for o in v.split(","))
            for o in origins:
                if not is_valid_origin(o):
                    raise ValueError(f"invalid origin {o!r}")
            return origins
        return v

    @classmethod
    def from_environ(cls, env: Mapping[str, str]) -> "DaemonConfig":
        known = {f.alias for f in cls.model_fields.values() if f.alias is not None}
        unknown = sorted(k for k in env if k.startswith(ENV_PREFIX) and k not in known)
        if unknown:
            raise ConfigError([{"variable": k, "message": "unknown variable"} for k in unknown])
        try:
            return cls.model_validate({k: env[k] for k in known if k in env})
        except ValidationError as exc:
            raise ConfigError(
                [{"variable": str(e["loc"][0]), "message": e["msg"]} for e in exc.errors()]
            ) from exc


def is_valid_origin(o: str) -> bool:
    """Absolute http(s) origin: no path, query, fragment, wildcard, or credentials (Req 14.3)."""
    if "*" in o:
        return False
    parts = urlsplit(o)
    return (
        parts.scheme in ("http", "https")
        and parts.hostname is not None
        and parts.username is None
        and parts.password is None
        and parts.path == ""
        and parts.query == ""
        and parts.fragment == ""
        and o == f"{parts.scheme}://{parts.netloc}"
    )


class ConfigError(Exception):
    def __init__(self, issues: list[dict[str, str]]) -> None:
        super().__init__("invalid daemon configuration")
        self.issues = issues

    def report(self) -> None:
        sys.stderr.write(json.dumps({"error": "invalid_config", "issues": self.issues}) + "\n")
```

`__main__` calls `DaemonConfig.from_environ(os.environ)`; on `ConfigError` it calls `report()` and exits with status 2 before creating the app or binding the port (Req 14.2). Relative `trace_path` values resolve against the working directory; the documented run command starts the Daemon from the repository root.

### TypeScript: Tool_Core Zod mirror

Zod 4 is assumed: refinements on `z.object(...)` keep the `ZodObject` type, so refined objects can be members of `z.discriminatedUnion`. `.strict()` is used on every object (still supported in Zod 4). Verify these behaviors against the pinned version at implementation.

#### Scalars (`src/schemas/scalars.ts`)

```ts
import { z } from "zod";

export const MAX_SAFE = Number.MAX_SAFE_INTEGER;
export const U64_MAX = (1n << 64n) - 1n;
export const MAX_PID = 4_194_304;
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";
export const EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";
export const SUPPORTED_MAJOR = 1;

export const SCHEMA_VERSION_RE = /^1\.(0|[1-9][0-9]{0,3})$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TIMESTAMP_RE =
  /^(19[7-9][0-9]|2[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;
export const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
export const PCI_ADDRESS_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;
export const GPU_UUID_RE = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CARD_RE = /^card[0-9]{1,4}$/;
export const PCIE_WIDTHS: ReadonlySet<number> = new Set([1, 2, 4, 8, 12, 16, 32]);

export const codePoints = (s: string): number => [...s].length;

export const cpString = (min: number, max: number) =>
  z.string().refine((s) => {
    const n = codePoints(s);
    return n >= min && n <= max;
  }, { message: `length must be ${min}..${max} code points` });

export const int = (min: number, max: number) => z.number().int().min(min).max(max);
export const NonNegFloat = z.number().min(0);
export const SafeUInt = int(0, MAX_SAFE);

function daysInMonth(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

export const Timestamp = z
  .string()
  .regex(TIMESTAMP_RE)
  .refine(
    (s) => TIMESTAMP_RE.test(s) && Number(s.slice(8, 10)) <= daysInMonth(Number(s.slice(0, 4)), Number(s.slice(5, 7))),
    { message: "day does not exist in month" },
  );

export const U64 = z
  .string()
  .refine((s) => U64_RE.test(s) && BigInt(s) <= U64_MAX, { message: "expected an unsigned 64-bit decimal string" })
  .transform((s) => BigInt(s));

export const SourceSchema = z.enum(["daemon", "mcp-server", "stitch-lab"]);
export const ProvenanceSchema = z.enum(["recorded", "synthesized"]);
export const ModeSchema = z.enum(["live", "replay"]);

export const ErrorKindSchema = z.enum([
  "not_found", "permission_denied", "os_error", "decode_error", "empty", "malformed",
  "out_of_range", "not_supported", "source_unavailable", "timeout", "overrun",
  "backpressure", "unsupported_version", "trace_limit",
]);

export const WarningSourceSchema = z.enum([
  "loadavg", "meminfo", "drm", "nvml", "psutil", "journal",
  "collector", "sse", "trace_writer", "config",
  "trace_reader", "sse_client", "event_pipeline",
]);

export const ProcessStateSchema = z.enum([
  "running", "sleeping", "disk_sleep", "stopped", "tracing_stop", "zombie", "dead",
  "wake_kill", "waking", "idle", "locked", "waiting", "suspended", "parked",
  "absent", "unknown",
]);

export const ThrottleNameSchema = z.enum([
  "GPU_IDLE", "APPLICATIONS_CLOCKS_SETTING", "SW_POWER_CAP", "HW_SLOWDOWN", "SYNC_BOOST",
  "SW_THERMAL_SLOWDOWN", "HW_THERMAL_SLOWDOWN", "HW_POWER_BRAKE_SLOWDOWN",
  "DISPLAY_CLOCK_SETTING", "UNKNOWN_BIT",
]);
export type ThrottleName = z.infer<typeof ThrottleNameSchema>;

export const THROTTLE_NAMES: ReadonlyMap<bigint, Exclude<ThrottleName, "UNKNOWN_BIT">> = new Map([
  [0x1n, "GPU_IDLE"],
  [0x2n, "APPLICATIONS_CLOCKS_SETTING"],
  [0x4n, "SW_POWER_CAP"],
  [0x8n, "HW_SLOWDOWN"],
  [0x10n, "SYNC_BOOST"],
  [0x20n, "SW_THERMAL_SLOWDOWN"],
  [0x40n, "HW_THERMAL_SLOWDOWN"],
  [0x80n, "HW_POWER_BRAKE_SLOWDOWN"],
  [0x100n, "DISPLAY_CLOCK_SETTING"],
]);
export const THROTTLE_BITS: ReadonlyMap<ThrottleName, bigint> = new Map(
  [...THROTTLE_NAMES].map(([bit, name]) => [name, bit] as const),
);

export interface ThrottleFlagValue { readonly name: ThrottleName; readonly bit: bigint }

export function decodeThrottleMask(mask: bigint): ThrottleFlagValue[] {
  const flags: ThrottleFlagValue[] = [];
  for (let i = 0n; i < 64n; i += 1n) {
    const bit = 1n << i;
    if ((mask & bit) !== 0n) flags.push({ name: THROTTLE_NAMES.get(bit) ?? "UNKNOWN_BIT", bit });
  }
  return flags;
}

export function encodeThrottleFlags(flags: readonly ThrottleFlagValue[]): bigint {
  return flags.reduce((acc, f) => acc | f.bit, 0n);
}
```

Integer fields need no integral-float handling in TypeScript: `JSON.parse("3.0")` already yields the integer `3`, which `z.number().int()` accepts.

#### Payloads and envelopes (`src/schemas/envelope.ts`)

```ts
import { z } from "zod";
import {
  CARD_RE, ErrorKindSchema, GPU_UUID_RE, MAX_PID, MAX_SAFE, NonNegFloat, PCI_ADDRESS_RE, PCIE_WIDTHS,
  ProcessStateSchema, ProvenanceSchema, SafeUInt, SCHEMA_VERSION_RE, THROTTLE_BITS, THROTTLE_NAMES,
  ThrottleNameSchema, Timestamp, U64, UUID_RE, WarningSourceSchema, cpString, decodeThrottleMask, int,
} from "./scalars";
import { AgentReasoningPayload } from "./reasoning";

export const SessionStartPayload = z.object({
  daemon_version: z.string().regex(/^[0-9A-Za-z.+_-]{1,64}$/),
  sampling_interval_ms: int(100, 60_000),
  daemon_pid: int(1, MAX_PID),
  cpu_count: int(1, 4096),
  provenance: ProvenanceSchema,
}).strict();

export const SystemLoadPayload = z.object({
  load1: NonNegFloat,
  load5: NonNegFloat,
  load15: NonNegFloat,
  running: SafeUInt,
  total: SafeUInt,
  last_pid: int(0, MAX_PID),
  cpu_count: int(1, 4096),
}).strict().superRefine((p, ctx) => {
  if (p.running > p.total) ctx.addIssue({ code: "custom", message: "running task count exceeds total task count" });
});

export const MemoryPayload = z.object({
  mem_total_bytes: SafeUInt,
  mem_available_bytes: SafeUInt,
  mem_free_bytes: SafeUInt,
  swap_total_bytes: SafeUInt,
  swap_free_bytes: SafeUInt,
}).strict().superRefine((p, ctx) => {
  if (p.mem_available_bytes > p.mem_total_bytes) ctx.addIssue({ code: "custom", message: "MemAvailable exceeds MemTotal" });
  if (p.mem_free_bytes > p.mem_total_bytes) ctx.addIssue({ code: "custom", message: "MemFree exceeds MemTotal" });
  if (p.swap_free_bytes > p.swap_total_bytes) ctx.addIssue({ code: "custom", message: "SwapFree exceeds SwapTotal" });
});

const PcieWidth = z.number().int().refine((w) => PCIE_WIDTHS.has(w), { message: "invalid PCIe link width" });
const LinkSpeedGts = z.number().gt(0).max(256);
const PciAddress = z.string().regex(PCI_ADDRESS_RE);

export const PcieLinkPayload = z.object({
  card: z.string().regex(CARD_RE),
  pci_address: PciAddress.nullable(),
  current_speed_gts: LinkSpeedGts.nullable(),
  current_width: PcieWidth.nullable(),
  max_speed_gts: LinkSpeedGts.nullable(),
  max_width: PcieWidth.nullable(),
}).strict();

export const ThrottleFlag = z.object({ name: ThrottleNameSchema, bit: U64 }).strict().superRefine((f, ctx) => {
  const b = f.bit;
  if (b === 0n || (b & (b - 1n)) !== 0n) {
    ctx.addIssue({ code: "custom", message: "bit must be a single power of two" });
    return;
  }
  if (f.name === "UNKNOWN_BIT") {
    if (THROTTLE_NAMES.has(b)) ctx.addIssue({ code: "custom", message: "bit has a known name and must not be UNKNOWN_BIT" });
  } else if (THROTTLE_BITS.get(f.name) !== b) {
    ctx.addIssue({ code: "custom", message: "bit does not match flag name" });
  }
});

export const GpuMetricsPayload = z.object({
  gpu_index: int(0, 15),
  uuid: z.string().regex(GPU_UUID_RE),
  name: cpString(1, 96),
  pci_bus_id: PciAddress.nullable(),
  vram_used_bytes: SafeUInt.nullable(),
  vram_total_bytes: SafeUInt.nullable(),
  utilization_percent: int(0, 100).nullable(),
  temperature_c: int(-50, 150).nullable(),
  power_draw_mw: SafeUInt.nullable(),
  throttle_reasons_mask: U64.nullable(),
  throttle_flags: z.array(ThrottleFlag),
}).strict().superRefine((p, ctx) => {
  if (p.vram_used_bytes !== null && p.vram_total_bytes !== null && p.vram_used_bytes > p.vram_total_bytes) {
    ctx.addIssue({ code: "custom", message: "VRAM used exceeds VRAM total" });
  }
  const expected = p.throttle_reasons_mask === null ? [] : decodeThrottleMask(p.throttle_reasons_mask);
  const same = expected.length === p.throttle_flags.length &&
    expected.every((e, i) => e.name === p.throttle_flags[i].name && e.bit === p.throttle_flags[i].bit);
  if (!same) ctx.addIssue({ code: "custom", message: "throttle_flags must equal the decoded throttle_reasons_mask" });
});

export const GpuProcessEntry = z.object({
  pid: int(1, MAX_PID),
  process_type: z.enum(["compute", "graphics"]),
  vram_used_bytes: SafeUInt.nullable(),
  name: cpString(0, 256).nullable(),
  create_time: NonNegFloat.nullable(),
  state: ProcessStateSchema,
}).strict();
type GpuProcessEntryT = z.output<typeof GpuProcessEntry>;

export function compareGpuProcess(a: GpuProcessEntryT, b: GpuProcessEntryT): number {
  const an = a.vram_used_bytes === null;
  const bn = b.vram_used_bytes === null;
  if (an !== bn) return an ? 1 : -1;
  if (a.vram_used_bytes !== null && b.vram_used_bytes !== null && a.vram_used_bytes !== b.vram_used_bytes) {
    return b.vram_used_bytes - a.vram_used_bytes;
  }
  if (a.pid !== b.pid) return a.pid - b.pid;
  return a.process_type < b.process_type ? -1 : a.process_type > b.process_type ? 1 : 0;
}

export const GpuProcessesPayload = z.object({
  gpu_index: int(0, 15),
  gpu_uuid: z.string().regex(GPU_UUID_RE),
  processes: z.array(GpuProcessEntry).max(256),
  truncated: z.boolean(),
}).strict().superRefine((p, ctx) => {
  const keys = new Set(p.processes.map((e) => `${e.pid}:${e.process_type}`));
  if (keys.size !== p.processes.length) ctx.addIssue({ code: "custom", message: "duplicate (pid, process_type) entry" });
  for (let i = 1; i < p.processes.length; i += 1) {
    if (compareGpuProcess(p.processes[i - 1], p.processes[i]) > 0) {
      ctx.addIssue({ code: "custom", message: "processes must be ordered by descending VRAM, nulls last, then pid, then type" });
      break;
    }
  }
});

export const ProcessEntry = z.object({
  pid: int(0, MAX_PID),
  ppid: int(0, MAX_PID).nullable(),
  name: cpString(0, 256).nullable(),
  exe: cpString(0, 4096).nullable(),
  state: ProcessStateSchema,
  nice: int(-20, 19).nullable(),
  cpu_percent: NonNegFloat.nullable(),
  create_time: NonNegFloat.nullable(),
  is_kernel_thread: z.boolean().nullable(),
}).strict();

export const ProcessesPayload = z.object({
  processes: z.array(ProcessEntry).max(64 + 16 * 256),
}).strict().superRefine((p, ctx) => {
  for (let i = 1; i < p.processes.length; i += 1) {
    if (p.processes[i - 1].pid >= p.processes[i].pid) {
      ctx.addIssue({ code: "custom", message: "processes must be unique and sorted by pid" });
      break;
    }
  }
});

export const KernelLogEntry = z.object({
  timestamp: Timestamp,
  priority: int(0, 4),
  message: cpString(0, 1024),
}).strict();

export const KernelLogPayload = z.object({ entries: z.array(KernelLogEntry).max(20) }).strict();

export const WarningPayload = z.object({
  source: WarningSourceSchema,
  source_path: cpString(1, 4096),
  error_kind: ErrorKindSchema,
  message: cpString(1, 512),
  line_no: int(1, MAX_SAFE).nullable().default(null),
  sse_id: cpString(0, 256).nullable().default(null),
  scope: z.enum(["session", "client", "local"]).default("session"),
}).strict();

const base = {
  schema_version: z.string().regex(SCHEMA_VERSION_RE),
  session_id: z.string().regex(UUID_RE),
  sequence: SafeUInt,
  timestamp: Timestamp,
};
const DAEMON = z.literal("daemon");

export const SessionStartEnvelope = z.object({
  ...base, source: DAEMON, sequence: z.literal(0), kind: z.literal("session_start"), payload: SessionStartPayload,
}).strict();
export const SystemLoadEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("system_load"), payload: SystemLoadPayload }).strict();
export const MemoryEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("memory"), payload: MemoryPayload }).strict();
export const PcieLinkEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("pcie_link"), payload: PcieLinkPayload }).strict();
export const GpuMetricsEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("gpu_metrics"), payload: GpuMetricsPayload }).strict();
export const GpuProcessesEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("gpu_processes"), payload: GpuProcessesPayload }).strict();
export const ProcessesEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("processes"), payload: ProcessesPayload }).strict();
export const KernelLogEnvelope = z.object({ ...base, source: DAEMON, kind: z.literal("kernel_log"), payload: KernelLogPayload }).strict();
export const WarningEnvelope = z.object({
  ...base, source: z.enum(["daemon", "mcp-server", "stitch-lab"]), kind: z.literal("warning"), payload: WarningPayload,
}).strict();
export const AgentReasoningEnvelope = z.object({
  ...base, source: z.enum(["mcp-server", "stitch-lab"]), kind: z.literal("agent_reasoning"), payload: AgentReasoningPayload,
}).strict();

export const EventEnvelopeSchema = z.discriminatedUnion("kind", [
  SessionStartEnvelope, SystemLoadEnvelope, MemoryEnvelope, PcieLinkEnvelope, GpuMetricsEnvelope,
  GpuProcessesEnvelope, ProcessesEnvelope, KernelLogEnvelope, WarningEnvelope, AgentReasoningEnvelope,
]);

export type EventEnvelope = z.output<typeof EventEnvelopeSchema>;
export type EventEnvelopeWire = z.input<typeof EventEnvelopeSchema>;
export type WarningEnvelopeT = z.output<typeof WarningEnvelope>;
export type SessionStartEnvelopeT = z.output<typeof SessionStartEnvelope>;
export type AgentReasoningEnvelopeT = z.output<typeof AgentReasoningEnvelope>;

export const HARDWARE_KINDS = [
  "system_load", "memory", "pcie_link", "gpu_metrics", "gpu_processes", "processes", "kernel_log",
] as const;
export type HardwareKind = (typeof HARDWARE_KINDS)[number];
```

`encodeEnvelope` in `src/trace/encode.ts` serializes with `JSON.stringify(env, (_k, v) => (typeof v === "bigint" ? v.toString() : v))`. Key order follows the object's insertion order, which Zod output preserves from the schema shape. TypeScript-written lines (reasoning trace files) are not required to be byte-identical to Python-written lines; both decode to equal envelopes.

A `SnapshotSchema` mirroring `models/snapshot.py` lives in `src/schemas/snapshot.ts` with the same structure (`latest.pcie_link`, `latest.gpu_metrics`, `latest.gpu_processes` as arrays, `health.sources` in the fixed order) and is used by any consumer of `GET /snapshot`.

#### Tool inputs, reasoning mirror (`src/schemas/tools.ts`, `src/schemas/reasoning.ts`)

```ts
import { z } from "zod";
import { MAX_PID, MAX_SAFE, int } from "./scalars";

export const UNIT_NAME_PATTERN = /^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$/;
export const UNIT_NAME_MAX = 256;
export type UnitType = "service" | "socket" | "timer" | "mount" | "target" | "path" | "slice" | "scope";

export const UNIT_SECTIONS: Readonly<Record<UnitType, string | null>> = {
  service: "Service", socket: "Socket", mount: "Mount", slice: "Slice", scope: "Scope",
  timer: null, target: null, path: null,
};
export const NICE_UNIT_TYPES: ReadonlySet<UnitType> = new Set(["service", "socket", "mount"]);

const MEM_BYTES_RE = /^([1-9][0-9]{0,19})([KMGT]?)$/;
const PERCENT_RE = /^([1-9][0-9]{0,4})%$/;
const SUFFIX: Readonly<Record<string, bigint>> = { "": 1n, K: 1024n, M: 1024n ** 2n, G: 1024n ** 3n, T: 1024n ** 4n };
const MEMORY_MAX_MIN = 16n * 1024n ** 2n;
const MEMORY_MAX_MAX = 16n * 1024n ** 4n;

export function isValidMemoryMax(v: string): boolean {
  if (v === "infinity") return true;
  const p = PERCENT_RE.exec(v);
  if (p !== null) { const n = Number(p[1]); return n >= 1 && n <= 100; }
  const m = MEM_BYTES_RE.exec(v);
  if (m !== null) { const bytes = BigInt(m[1]) * SUFFIX[m[2]]; return bytes >= MEMORY_MAX_MIN && bytes <= MEMORY_MAX_MAX; }
  return false;
}

export function isValidCpuQuota(v: string): boolean {
  const p = PERCENT_RE.exec(v);
  return p !== null && Number(p[1]) >= 1 && Number(p[1]) <= 25_600;
}

export const UnitName = z.string()
  .max(UNIT_NAME_MAX)
  .regex(UNIT_NAME_PATTERN, { message: "unit name contains characters outside the allowlist or has an unsupported type" })
  .refine((u) => !u.includes(".."), { message: "unit name must not contain '..'" })
  .refine((u) => !u.startsWith("-"), { message: "unit name must not start with '-'" });

export const Directive = z.discriminatedUnion("name", [
  z.object({ name: z.literal("MemoryMax"), value: z.string().max(24).refine(isValidMemoryMax, { message: "invalid MemoryMax value" }) }).strict(),
  z.object({ name: z.literal("CPUQuota"), value: z.string().max(8).refine(isValidCpuQuota, { message: "invalid CPUQuota value" }) }).strict(),
  z.object({ name: z.literal("Nice"), value: int(0, 19) }).strict(),
]);
export type DirectiveT = z.output<typeof Directive>;

export const unitTypeOf = (unit: string): UnitType => unit.slice(unit.lastIndexOf(".") + 1) as UnitType;

function checkDirectives(v: { unit: string; directives: readonly DirectiveT[] }, ctx: z.RefinementCtx): void {
  const names = v.directives.map((d) => d.name);
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: "custom", path: ["directives"], message: "each directive may appear at most once" });
  }
  if (!UNIT_NAME_PATTERN.test(v.unit)) return;
  const t = unitTypeOf(v.unit);
  if (UNIT_SECTIONS[t] === null) {
    for (const n of names) ctx.addIssue({ code: "custom", path: ["directives"], message: `${n} does not apply to .${t} units` });
  } else if (names.includes("Nice") && !NICE_UNIT_TYPES.has(t)) {
    ctx.addIssue({ code: "custom", path: ["directives"], message: `Nice does not apply to .${t} units` });
  }
}

const AtSequence = int(0, MAX_SAFE).optional();

export const InspectPcieBusInput = z.object({ at_sequence: AtSequence }).strict();
export const TraceVramHogsInput = z.object({
  at_sequence: AtSequence,
  limit: int(1, 256).optional(),
  window_samples: int(2, 120).optional(),
  growth_threshold_mib: int(1, 1_048_576).optional(),
}).strict();
export const AuditKernelThrottlingInput = z.object({ at_sequence: AtSequence }).strict();

const overrideShape = { unit: UnitName, directives: z.array(Directive).min(1).max(3) };
export const GenerateSystemdOverrideInput = z.object({ ...overrideShape, confirm: z.boolean().optional() })
  .strict().superRefine(checkDirectives);
export const GenerateSystemdOverrideApply = z.object({ ...overrideShape, confirm: z.literal(true) })
  .strict().superRefine(checkDirectives);

const reniceShape = { pid: int(2, MAX_PID), nice: int(0, 19) };
export const ReniceRogueProcessInput = z.object({ ...reniceShape, confirm: z.boolean().optional() }).strict();
export const ReniceRogueProcessApply = z.object({ ...reniceShape, confirm: z.literal(true) }).strict();

export const TRACE_VRAM_DEFAULTS = { limit: 10, window_samples: 5, growth_threshold_mib: 512 } as const;
```

Defaults for `trace_vram_hogs` are applied by the handler, not by `.default()`, so the derived JSON Schema shows the parameters as optional and the normalized reasoning input is built explicitly. `z.boolean()` rejects `"true"`, `1`, and `"yes"` (Req 23.12, 24.4). `z.number()` rejects `NaN` and non-numbers; `.int()` rejects floats (Req 24.2, 24.3).

Reasoning mirror (`src/schemas/reasoning.ts`), equal to `models/reasoning.py`:

```ts
import { z } from "zod";
import { MAX_PID, ModeSchema, SafeUInt, cpString, int } from "./scalars";
import { Directive, UnitName, NICE_UNIT_TYPES, UNIT_NAME_PATTERN, UNIT_SECTIONS, unitTypeOf } from "./tools";

export const ToolErrorCodeSchema = z.enum([
  "validation_error", "telemetry_unavailable", "process_not_found", "critical_process",
  "priority_raise_not_allowed", "current_nice_unknown", "permission_denied",
  "readback_mismatch", "unknown_tool", "internal_error",
]);
export const ReasoningStatusSchema = z.enum(["ok", "unavailable", "dry_run", "approved", "applied", "simulated_approved", "error"]);

const AtSeq = SafeUInt.nullable();
const InspectArgs = z.object({ at_sequence: AtSeq }).strict();
const VramArgs = z.object({
  at_sequence: AtSeq, limit: int(1, 256), window_samples: int(2, 120), growth_threshold_mib: int(1, 1_048_576),
}).strict();
const AuditArgs = z.object({ at_sequence: AtSeq }).strict();
const OverrideArgs = z.object({ unit: UnitName, directives: z.array(Directive).min(1).max(3), confirm: z.boolean() })
  .strict().superRefine((v, ctx) => {
    const names = v.directives.map((d) => d.name);
    if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", message: "each directive may appear at most once" });
    if (!UNIT_NAME_PATTERN.test(v.unit)) return;
    const t = unitTypeOf(v.unit);
    if (UNIT_SECTIONS[t] === null) ctx.addIssue({ code: "custom", message: `no directive applies to .${t} units` });
    else if (names.includes("Nice") && !NICE_UNIT_TYPES.has(t)) ctx.addIssue({ code: "custom", message: `Nice does not apply to .${t} units` });
  });
const ReniceArgs = z.object({ pid: int(2, MAX_PID), nice: int(0, 19), confirm: z.boolean() }).strict();

const common = {
  status: ReasoningStatusSchema,
  summary: cpString(1, 2048),
  error_code: ToolErrorCodeSchema.nullable(),
  anchor_sequence: SafeUInt.nullable(),
  mode: ModeSchema,
};
const errorIffStatus = (p: { status: string; error_code: string | null }, ctx: z.RefinementCtx): void => {
  if ((p.status === "error") !== (p.error_code !== null)) {
    ctx.addIssue({ code: "custom", message: "error_code must be set exactly when status is 'error'" });
  }
};

export const AgentReasoningPayload = z.discriminatedUnion("tool", [
  z.object({ ...common, tool: z.literal("inspect_pcie_bus"), input: InspectArgs.nullable() }).strict().superRefine(errorIffStatus),
  z.object({ ...common, tool: z.literal("trace_vram_hogs"), input: VramArgs.nullable() }).strict().superRefine(errorIffStatus),
  z.object({ ...common, tool: z.literal("audit_kernel_throttling"), input: AuditArgs.nullable() }).strict().superRefine(errorIffStatus),
  z.object({ ...common, tool: z.literal("generate_systemd_override"), input: OverrideArgs.nullable() }).strict().superRefine(errorIffStatus),
  z.object({ ...common, tool: z.literal("renice_rogue_process"), input: ReniceArgs.nullable() }).strict().superRefine(errorIffStatus),
]);
export type ReasoningInput =
  | z.output<typeof InspectArgs> | z.output<typeof VramArgs> | z.output<typeof AuditArgs>
  | z.output<typeof OverrideArgs> | z.output<typeof ReniceArgs>;
```

The normalized reasoning input of `inspect_pcie_bus` and `audit_kernel_throttling` sets `at_sequence: input.at_sequence ?? null`; `trace_vram_hogs` also fills the three defaults; remediation tools set `confirm: input.confirm ?? false`.

#### Tool outputs (`src/schemas/tools.ts`, continued)

```ts
import { ErrorKindSchema, ModeSchema, ProcessStateSchema, ThrottleNameSchema, Timestamp, UUID_RE } from "./scalars";
import { ToolErrorCodeSchema } from "./reasoning";

export const AnchorSchema = z.object({
  sequence: int(0, MAX_SAFE), timestamp: Timestamp, session_id: z.string().regex(UUID_RE),
}).strict();

const LinkField = z.enum(["current_speed_gts", "max_speed_gts", "current_width", "max_width"]);

export const InspectPcieBusOutput = z.object({
  tool: z.literal("inspect_pcie_bus"),
  status: z.enum(["ok", "unavailable"]),
  anchor: AnchorSchema,
  cards: z.array(z.object({
    card: z.string(),
    pci_address: z.string().nullable(),
    current_speed_gts: z.number().nullable(),
    max_speed_gts: z.number().nullable(),
    current_width: z.number().int().nullable(),
    max_width: z.number().int().nullable(),
    current_generation: int(1, 6).nullable(),
    max_generation: int(1, 6).nullable(),
    bandwidth_ratio: z.number().min(0).nullable(),
    gpu_utilization_percent: int(0, 100).nullable(),
    classification: z.enum(["nominal", "degraded", "power_saving_downshift", "unknown"]),
    unknown_fields: z.array(LinkField),
    notes: z.array(z.string()),
  }).strict()),
  warning: z.object({ error_kind: ErrorKindSchema, message: z.string() }).strict().nullable(),
}).strict();

export const TraceVramHogsOutput = z.object({
  tool: z.literal("trace_vram_hogs"),
  status: z.literal("ok"),
  anchor: AnchorSchema,
  parameters: z.object({ limit: int(1, 256), window_samples: int(2, 120), growth_threshold_mib: int(1, 1_048_576) }).strict(),
  processes: z.array(z.object({
    rank: int(1, 256),
    gpu_index: int(0, 15),
    pid: int(1, MAX_PID),
    process_name: z.string().nullable(),
    process_types: z.array(z.enum(["compute", "graphics"])).min(1).max(2),
    vram_used_bytes: int(0, MAX_SAFE).nullable(),
    vram_share_percent: z.number().min(0).max(100).nullable(),
    state: ProcessStateSchema,
    flags: z.array(z.enum(["zombie", "runaway"])),
    growth_bytes: int(0, MAX_SAFE).nullable(),
  }).strict()).max(256),
  total_candidates: int(0, MAX_SAFE),
}).strict();

const KernelLogCategory = z.enum(["nvrm", "xid", "thermal", "throttle", "aer", "pcie_bus_error", "oom"]);

export const AuditKernelThrottlingOutput = z.object({
  tool: z.literal("audit_kernel_throttling"),
  status: z.literal("ok"),
  anchor: AnchorSchema,
  gpus: z.array(z.object({
    gpu_index: int(0, 15),
    uuid: z.string(),
    name: z.string(),
    throttle_reasons_mask: z.string().nullable(),      // decimal string, JSON-safe
    throttle_flags: z.array(ThrottleNameSchema),
    temperature_c: z.number().int().nullable(),
    power_draw_mw: int(0, MAX_SAFE).nullable(),
  }).strict()),
  system: z.object({
    status: z.enum(["ok", "unavailable"]),
    load1: z.number().nullable(),
    cpu_count: z.number().int().nullable(),
    mem_available_bytes: int(0, MAX_SAFE).nullable(),
    mem_total_bytes: int(0, MAX_SAFE).nullable(),
  }).strict(),
  findings: z.array(z.object({
    kind: z.enum(["thermal_throttle", "power_throttle", "cpu_load_pressure", "memory_pressure"]),
    gpu_index: int(0, 15).nullable(),
    evidence: z.string(),
  }).strict()),
  kernel_log: z.object({
    status: z.enum(["ok", "unavailable"]),
    entries: z.array(z.object({
      timestamp: Timestamp, priority: int(0, 4), message: z.string(), categories: z.array(KernelLogCategory),
    }).strict()).max(20),
    warning_message: z.string().nullable(),
  }).strict(),
}).strict();

const OverrideArtifact = z.object({
  unit: z.string(),
  unit_type: z.enum(["service", "socket", "mount", "slice", "scope"]),
  section: z.enum(["Service", "Socket", "Mount", "Slice", "Scope"]),
  drop_in_path: z.string(),
  content: z.string(),
  diff: z.string(),
  instructions: z.array(z.string()).min(1),
}).strict();

export const GenerateSystemdOverrideOutput = z.discriminatedUnion("status", [
  z.object({
    tool: z.literal("generate_systemd_override"), mode: ModeSchema, status: z.literal("dry_run"), applied: z.literal(false),
    artifact: OverrideArtifact,
    confirm_request: z.object({ unit: z.string(), directives: z.array(Directive), confirm: z.literal(true) }).strict(),
  }).strict(),
  z.object({
    tool: z.literal("generate_systemd_override"), mode: z.literal("live"), status: z.literal("approved"),
    applied: z.literal(false), artifact: OverrideArtifact,
  }).strict(),
  z.object({
    tool: z.literal("generate_systemd_override"), mode: z.literal("replay"), status: z.literal("simulated_approved"),
    applied: z.literal(false), artifact: OverrideArtifact,
  }).strict(),
]);

export const ReniceRogueProcessOutput = z.discriminatedUnion("status", [
  z.object({
    tool: z.literal("renice_rogue_process"), mode: ModeSchema, status: z.literal("dry_run"), applied: z.literal(false),
    pid: int(2, MAX_PID), process_name: z.string().nullable(), current_nice: int(-20, 19), requested_nice: int(0, 19),
    confirm_request: z.object({ pid: int(2, MAX_PID), nice: int(0, 19), confirm: z.literal(true) }).strict(),
  }).strict(),
  z.object({
    tool: z.literal("renice_rogue_process"), mode: z.literal("live"), status: z.literal("applied"), applied: z.literal(true),
    pid: int(2, MAX_PID), process_name: z.string().nullable(), previous_nice: int(-20, 19), new_nice: int(0, 19),
  }).strict(),
  z.object({
    tool: z.literal("renice_rogue_process"), mode: ModeSchema, status: z.literal("simulated_approved"), applied: z.literal(false),
    pid: int(2, MAX_PID), process_name: z.string().nullable(), current_nice: int(-20, 19), requested_nice: int(0, 19),
  }).strict(),
]);

export const ToolErrorSchema = z.object({
  code: ToolErrorCodeSchema,
  message: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() }).strict()).optional(),
  matched_rule: z.enum([
    "reserved_pid", "kernel_thread", "kernel_thread_unknown", "mcp_server_self", "mcp_server_parent",
    "daemon", "identity_unknown", "denylist_name", "denylist_prefix", "denylist_exe",
  ]).optional(),
  anchor: AnchorSchema.optional(),
}).strict();

export const TOOL_SCHEMAS = {
  inspect_pcie_bus: { input: InspectPcieBusInput, output: InspectPcieBusOutput },
  trace_vram_hogs: { input: TraceVramHogsInput, output: TraceVramHogsOutput },
  audit_kernel_throttling: { input: AuditKernelThrottlingInput, output: AuditKernelThrottlingOutput },
  generate_systemd_override: { input: GenerateSystemdOverrideInput, output: GenerateSystemdOverrideOutput },
  renice_rogue_process: { input: ReniceRogueProcessInput, output: ReniceRogueProcessOutput },
} as const;
```

The `mode`/`status` combinations in the output unions encode the safety rules in the type: `applied: true` exists only with `mode: "live"` and `status: "applied"`; an `approved` override is always `applied: false`; replay confirmations are always `simulated_approved` (Req 23.11, 25.3, 31.4). The Stitch_Lab's live-mode renice confirmation (`simulated_approved`, `mode: "live"`) is allowed by the third renice member.

### TypeScript: MCP_Config (`mcp-server/src/config.ts`)

```ts
import { z } from "zod";
import { BASELINE_DENYLIST } from "@necro-kernel/tool-core";

const CRITICAL_ENTRY_RE = /^[A-Za-z0-9._:+-]+$/;
const IPV4_LOOPBACK_RE = /^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/;

export function isLoopbackHttpUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const u = new URL(raw);
  if (u.protocol !== "http:" || u.username !== "" || u.password !== "") return false;
  return u.hostname === "localhost" || u.hostname === "[::1]" || IPV4_LOOPBACK_RE.test(u.hostname);
}

export function parseCriticalProcesses(raw: string | undefined): { entries: string[]; invalid: string[] } {
  if (raw === undefined || raw === "") return { entries: [], invalid: [] };
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(",")) {
    const e = part.trim();
    if (e.length >= 1 && e.length <= 64 && CRITICAL_ENTRY_RE.test(e)) entries.push(e);
    else invalid.push(part);
  }
  return { entries, invalid };
}

export const MCP_ENV_KEYS = [
  "REPLAY_MODE", "TRACE_PATH", "DAEMON_URL", "MCP_TRANSPORT", "MCP_HTTP_HOST", "MCP_HTTP_PORT",
  "REASONING_TRACE_PATH", "NECRO_CRITICAL_PROCESSES",
] as const;

export const McpEnvSchema = z.object({
  REPLAY_MODE: z.enum(["true", "false"]).optional(),
  TRACE_PATH: z.string().min(1).optional(),
  DAEMON_URL: z.string().refine(isLoopbackHttpUrl, { message: "must be an http URL whose host is a loopback address" }).optional(),
  MCP_TRANSPORT: z.enum(["stdio", "http", "both"]).optional(),
  MCP_HTTP_HOST: z.literal("127.0.0.1", { message: "the HTTP transport binds only to 127.0.0.1" }).optional(),
  MCP_HTTP_PORT: z.string().regex(/^[0-9]{1,5}$/).transform(Number).pipe(int(1024, 65_535)).optional(),
  REASONING_TRACE_PATH: z.string().min(1).optional(),
  NECRO_CRITICAL_PROCESSES: z.string().optional(),
}).strict().superRefine((env, ctx) => {
  if (env.REPLAY_MODE === "true" && env.TRACE_PATH === undefined) {
    ctx.addIssue({ code: "custom", path: ["TRACE_PATH"], message: "required when REPLAY_MODE is true" });
  }
  for (const bad of parseCriticalProcesses(env.NECRO_CRITICAL_PROCESSES).invalid) {
    ctx.addIssue({
      code: "custom", path: ["NECRO_CRITICAL_PROCESSES"],
      message: `invalid entry ${JSON.stringify(bad)}: expected 1..64 characters matching ^[A-Za-z0-9._:+-]+$`,
    });
  }
}).transform((env) => ({
  replay: env.REPLAY_MODE === "true",
  tracePath: env.TRACE_PATH ?? null,
  daemonUrl: env.DAEMON_URL ?? "http://127.0.0.1:8765/events",
  transport: env.MCP_TRANSPORT ?? "stdio",
  httpHost: "127.0.0.1" as const,
  httpPort: env.MCP_HTTP_PORT ?? 8766,
  reasoningTracePath: env.REASONING_TRACE_PATH ?? null,
  denylist: [...new Set([...BASELINE_DENYLIST, ...parseCriticalProcesses(env.NECRO_CRITICAL_PROCESSES).entries])].sort(),
}));

export type McpConfig = z.output<typeof McpEnvSchema>;

export function loadConfig(env: Readonly<Record<string, string | undefined>>) {
  const picked = Object.fromEntries(MCP_ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
  return McpEnvSchema.safeParse(picked);
}
```

The denylist is always a superset of `BASELINE_DENYLIST` because the transform unions the baseline with the additions and nothing removes entries (Req 17.10). `main.ts` writes `{ "error": "invalid_config", "issues": [{ "variable", "message" }] }` to standard error and calls `process.exit(2)` when `loadConfig` fails, before creating any transport (Req 17.2, 17.12, 18.8). `URL.canParse` requires Node.js 20 or newer.

### Example JSONL lines

One line per Event_Kind, as written by the Python Event_Codec (field order is declaration order). The session id is `3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f`.

```json
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":0,"timestamp":"2025-06-01T12:00:00.000Z","kind":"session_start","payload":{"daemon_version":"0.1.0","sampling_interval_ms":1000,"daemon_pid":4242,"cpu_count":16,"provenance":"recorded"}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":1,"timestamp":"2025-06-01T12:00:01.000Z","kind":"system_load","payload":{"load1":2.15,"load5":1.8,"load15":1.42,"running":3,"total":812,"last_pid":98123,"cpu_count":16}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":2,"timestamp":"2025-06-01T12:00:01.000Z","kind":"memory","payload":{"mem_total_bytes":33465544704,"mem_available_bytes":20132659200,"mem_free_bytes":8589934592,"swap_total_bytes":8589934592,"swap_free_bytes":8589934592}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":3,"timestamp":"2025-06-01T12:00:01.000Z","kind":"pcie_link","payload":{"card":"card1","pci_address":"0000:01:00.0","current_speed_gts":16.0,"current_width":8,"max_speed_gts":16.0,"max_width":8}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":4,"timestamp":"2025-06-01T12:00:01.000Z","kind":"gpu_metrics","payload":{"gpu_index":0,"uuid":"GPU-1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d","name":"NVIDIA GeForce RTX 4060","pci_bus_id":"0000:01:00.0","vram_used_bytes":2147483648,"vram_total_bytes":8585216000,"utilization_percent":97,"temperature_c":84,"power_draw_mw":112450,"throttle_reasons_mask":"96","throttle_flags":[{"name":"SW_THERMAL_SLOWDOWN","bit":"32"},{"name":"HW_THERMAL_SLOWDOWN","bit":"64"}]}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":5,"timestamp":"2025-06-01T12:00:01.000Z","kind":"gpu_processes","payload":{"gpu_index":0,"gpu_uuid":"GPU-1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d","processes":[{"pid":51234,"process_type":"compute","vram_used_bytes":1879048192,"name":"python3","create_time":1748779190.42,"state":"running"},{"pid":2201,"process_type":"graphics","vram_used_bytes":268435456,"name":"Hyprland","create_time":1748770000.11,"state":"sleeping"}],"truncated":false}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":6,"timestamp":"2025-06-01T12:00:01.000Z","kind":"processes","payload":{"processes":[{"pid":2201,"ppid":1890,"name":"Hyprland","exe":"/usr/bin/Hyprland","state":"sleeping","nice":0,"cpu_percent":3.1,"create_time":1748770000.11,"is_kernel_thread":false},{"pid":51234,"ppid":51200,"name":"python3","exe":"/usr/bin/python3.12","state":"running","nice":0,"cpu_percent":99.8,"create_time":1748779190.42,"is_kernel_thread":false}]}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":7,"timestamp":"2025-06-01T12:00:01.412Z","kind":"kernel_log","payload":{"entries":[{"timestamp":"2025-06-01T11:59:58.512Z","priority":4,"message":"NVRM: Xid (PCI:0000:01:00): 79, pid=51234, GPU has fallen off the bus."}]}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":8,"timestamp":"2025-06-01T12:00:02.000Z","kind":"warning","payload":{"source":"drm","source_path":"/sys/class/drm/card1/device/current_link_speed","error_kind":"permission_denied","message":"Permission denied reading current_link_speed","line_no":null,"sse_id":null,"scope":"session"}}
{"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"mcp-server","sequence":0,"timestamp":"2025-06-01T12:00:01.000Z","kind":"agent_reasoning","payload":{"status":"ok","summary":"1 GPU, 2 processes ranked; pid 51234 python3 uses 1.75 GiB (21.9%)","error_code":null,"anchor_sequence":6,"mode":"live","tool":"trace_vram_hogs","input":{"at_sequence":null,"limit":10,"window_samples":5,"growth_threshold_mib":512}}}
```

The `agent_reasoning` payload puts `tool` and `input` last because Pydantic serializes inherited fields (`_ReasoningCommon`) first. The reasoning event's timestamp equals the timestamp of its anchor (sequence 6), and its `session_id` is the anchor's session.

SSE message for the `gpu_metrics` line above (Req 11.2, 2.7):

```
id: 4
event: gpu_metrics
data: {"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":4,"timestamp":"2025-06-01T12:00:01.000Z","kind":"gpu_metrics","payload":{"gpu_index":0,"uuid":"GPU-1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d","name":"NVIDIA GeForce RTX 4060","pci_bus_id":"0000:01:00.0","vram_used_bytes":2147483648,"vram_total_bytes":8585216000,"utilization_percent":97,"temperature_c":84,"power_draw_mw":112450,"throttle_reasons_mask":"96","throttle_flags":[{"name":"SW_THERMAL_SLOWDOWN","bit":"32"},{"name":"HW_THERMAL_SLOWDOWN","bit":"64"}]}}

```

A client-scoped backpressure notice has no `id:` line:

```
event: warning
data: {"schema_version":"1.0","session_id":"3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f","source":"daemon","sequence":4,"timestamp":"2025-06-01T12:00:01.000Z","kind":"warning","payload":{"source":"sse","source_path":"/events","error_kind":"backpressure","message":"client queue full; 12 events dropped","line_no":null,"sse_id":null,"scope":"client"}}

```

### Schema conformance fixtures

```
schemas/
├── event-envelope.schema.json
└── fixtures/
    ├── manifest.json
    ├── valid/
    │   ├── session_start.basic.jsonl
    │   ├── gpu_metrics.all-null.jsonl
    │   ├── gpu_metrics.unknown-bit-63.jsonl     # mask "9223372036854775808"
    │   ├── warning.defaults-omitted.jsonl       # line_no, sse_id, scope omitted
    │   ├── system_load.integral-float.jsonl     # "running": 3.0
    │   └── ... at least one per Event_Kind and per reasoning tool
    └── invalid/
        ├── extra-field.jsonl
        ├── numeric-string-int.jsonl             # "sequence": "5"
        ├── timestamp-feb-30.jsonl
        ├── timestamp-offset.jsonl               # +00:00 instead of Z
        ├── mask-as-number.jsonl                 # "throttle_reasons_mask": 96
        ├── mask-over-u64.jsonl                  # "18446744073709551616"
        ├── flags-mismatch-mask.jsonl
        ├── vram-used-over-total.jsonl
        ├── width-3.jsonl
        ├── hardware-from-mcp-server.jsonl
        ├── reasoning-from-daemon.jsonl
        ├── session-start-nonzero-seq.jsonl
        ├── message-513-code-points.jsonl        # uses astral characters to catch UTF-16 counting
        ├── sequence-over-2^53.jsonl
        ├── nan-literal.jsonl
        ├── unit-with-slash.jsonl                # reasoning input
        └── ...
```

`manifest.json` lists every file with `{ "file", "expect": "accept" | "reject", "note" }` and an `excluded` list with the documented divergence (unpaired surrogate escapes). The pytest suite validates each line with `EVENT_ADAPTER.validate_json`; the Tool_Core vitest suite validates each line with `EventEnvelopeSchema.safeParse(JSON.parse(line))`. Both suites fail on any fixture whose outcome differs from the manifest, and a third check fails if a manifest entry is missing a file or a file is missing from the manifest (Req 1.7, 1.8).

`schemas/event-envelope.schema.json` is `EVENT_ADAPTER.json_schema(mode="serialization")` with sorted keys. It is a drift check only: a pytest regenerates it and fails if the checked-in file differs, so any change to the Pydantic models shows up in review as a schema diff next to the matching Zod change. Nothing is generated from it, and the Zod mirror is not derived from it.

## Correctness Properties

A property is a statement that must hold for every input in a stated domain. The test suite checks it against many generated inputs instead of a few hand-picked examples. Python properties use `hypothesis` and TypeScript properties use `fast-check`. Each property below maps to exactly one test function, listed in the table at the end of Testing Strategy. Property 37 is the one exception: it is a cross-language property checked by a pytest test for each corpus (fixtures and generated) and by one vitest test. Shared generators live in `daemon/tests/strategies.py` (Pydantic-model-driven strategies for every payload and envelope kind) and `packages/tool-core/test/arbitraries.ts` (fast-check arbitraries for envelopes, stores, and tool inputs; imported by relative path from the `mcp-server` and `stitch-lab` tests and not part of the published package API).

**Daemon parsers**

### Property 1: Loadavg_Parser totality
*For any* byte string, any UTF-8 encoded text, and any prefix of a well-formed `/proc/loadavg` line, `parse_loadavg(raw, cpu_count=c)` returns either a `SystemLoadPayload` or a `WarningPayload` with `source_path == "/proc/loadavg"` and an `error_kind` in `{decode_error, empty, malformed, out_of_range}`, and never raises.

**Validates: Requirements 3.3, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), valid_loadavg_bytes().flatmap(prefixes))` with `st.integers(1, 4096)` for `cpu_count`.

### Property 2: Loadavg_Parser accepts well-formed content
*For any* load averages in `[0, 10^6)` with two decimals, task counts `running ≤ total ≤ 2^53 − 1`, `last_pid` in `0..4194304`, and `cpu_count` in `1..4096`, rendering them as `"{l1:.2f} {l5:.2f} {l15:.2f} {running}/{total} {last_pid}\n"` and parsing returns a `SystemLoadPayload` equal to the model built directly from the generated values.

**Validates: Requirements 3.1, 3.4**

**Framework:** hypothesis — `st.builds` over `st.decimals(0, 999999.99, places=2)`, `st.integers` for counts with `running` drawn from `0..total`.

### Property 3: Loadavg bounds and rejection
*For any* line in the `/proc/loadavg` shape, a returned `SystemLoadPayload` always has finite non-negative load averages, `running ≤ total`, and `last_pid ≤ 4194304`; a line with `running > total` or `last_pid > 4194304` yields an `out_of_range` Warning_Event, and a line with a negative or non-finite load (`-1.00`, `inf`, `nan`) yields a Warning_Event instead of a model.

**Validates: Requirements 3.2, 32.3**

**Framework:** hypothesis — well-formed lines with independently drawn `running`/`total` (unconstrained order) and load tokens from `st.one_of(valid_decimal, st.sampled_from(["-1.00", "inf", "nan"]))`.

### Property 4: Meminfo_Parser totality
*For any* byte string, any UTF-8 text, and any prefix of well-formed `/proc/meminfo` content, `parse_meminfo(raw)` returns a `MemoryPayload` or a `WarningPayload` with `source_path == "/proc/meminfo"`, and never raises.

**Validates: Requirements 4.5, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), valid_meminfo_bytes().flatmap(prefixes))`.

### Property 5: Meminfo_Parser accepts well-formed content
*For any* values of the five required keys that satisfy the model invariants, each rendered with or without the ` kB` unit, in any line order, interleaved with any number of lines for keys outside the required set, `parse_meminfo` returns a `MemoryPayload` whose fields equal the generated values, multiplied by 1024 exactly for the lines that carried ` kB`.

**Validates: Requirements 4.1, 4.2, 4.3**

**Framework:** hypothesis — `st.permutations` of required lines plus `st.lists` of extra lines whose keys are drawn from `st.from_regex(r"[A-Za-z0-9_()]{1,20}")` filtered against `REQUIRED_MEMINFO_KEYS`.

### Property 6: Meminfo bounds and rejection
*For any* content where `parse_meminfo` returns a `MemoryPayload`, `mem_available_bytes ≤ mem_total_bytes`, `mem_free_bytes ≤ mem_total_bytes`, and `swap_free_bytes ≤ swap_total_bytes`; content that violates one of these yields `out_of_range`, content missing any required key or repeating one yields `malformed`, and a required-key line whose value is not a non-negative integer yields `malformed`.

**Validates: Requirements 4.4, 4.5, 32.3**

**Framework:** hypothesis — required-key values drawn independently from `st.integers(0, 2**53 // 1024)`, plus mutation operators (drop key, duplicate key, replace value with `st.text()`).

### Property 7: DRM link speed parser totality
*For any* byte string, any UTF-8 text, and any prefix of a well-formed speed value, `parse_link_speed(raw, source_path=p)` returns a finite float in `(0, 256]`, `None`, or a `WarningPayload` with `source_path == p` and `error_kind` in `{decode_error, empty, malformed, out_of_range}`, and never raises.

**Validates: Requirements 5.6, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), valid_speed_bytes().flatmap(prefixes))`.

### Property 8: DRM link width parser totality
*For any* byte string, any UTF-8 text, and any prefix of a well-formed width value, `parse_link_width(raw, source_path=p)` returns an integer in `{1, 2, 4, 8, 12, 16, 32}` or a `WarningPayload` with `source_path == p`, and never raises.

**Validates: Requirements 5.5, 5.6, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), st.integers(0, 99).map(lambda n: f"{n}\n".encode()).flatmap(prefixes))`.

### Property 9: DRM_Parser acceptance and bounds
*For any* speed `s` written as `^[0-9]{1,3}(\.[0-9]{1,3})?$` with optional ` GT/s PCIe` or ` GT/s` suffix and surrounding whitespace, `parse_link_speed` returns `float(s)` when `0 < s ≤ 256` and `out_of_range` otherwise; `Unknown` and `Unknown speed` return `None` with no Warning_Event; and for any integer `w` in `0..99`, `parse_link_width` returns `w` iff `w ∈ {1, 2, 4, 8, 12, 16, 32}` and `out_of_range` otherwise.

**Validates: Requirements 5.3, 5.4, 5.5, 5.6, 32.3**

**Framework:** hypothesis — `st.from_regex(r"[0-9]{1,3}(\.[0-9]{1,3})?", fullmatch=True)` combined with `st.sampled_from(["", " GT/s", " GT/s PCIe"])`; `st.integers(0, 99)` for widths.

### Property 10: DRM card discovery pattern
*For any* directory name, `is_card_dir(name)` is true iff `name` matches `^card[0-9]+$`, so connector entries such as `card0-DP-1` and `card1-HDMI-A-1` are always excluded.

**Validates: Requirements 5.1**

**Framework:** hypothesis — `st.one_of(st.text(), st.from_regex(r"card[0-9]{1,4}", fullmatch=True), st.from_regex(r"card[0-9]{1,2}-[A-Za-z]+-[0-9]", fullmatch=True))` checked against `re.fullmatch` as the oracle.

### Property 11: `/proc/<pid>/stat` parser totality
*For any* byte string, any UTF-8 text, and any prefix of a well-formed stat line, `parse_proc_stat_flags(raw, source_path=p)` returns an integer in `0..2^32 − 1` or a `WarningPayload` with `source_path == p`, and never raises.

**Validates: Requirements 8.7, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), valid_stat_bytes().flatmap(prefixes))`.

### Property 12: `/proc/<pid>/stat` parser survives hostile `comm`
*For any* `comm` text without NUL (including spaces, `(`, `)`, and `) ` sequences), any `flags` in `0..2^32 − 1`, and any other numeric fields, the line `"{pid} ({comm}) {state} {ppid} {pgrp} {session} {tty_nr} {tpgid} {flags} ..."` parses to exactly `flags`, so `is_kernel_thread == bool(flags & PF_KTHREAD)` holds for every generated process.

**Validates: Requirements 8.7**

**Framework:** hypothesis — `st.text(alphabet=st.characters(blacklist_characters="\x00\n"), max_size=64)` for `comm`, `st.integers(0, 2**32 - 1)` for `flags`.

### Property 13: NVML_Normalizer totality and error mapping
*For any* `RawGpuSample` whose fields are each `NvmlOk` with arbitrary values (including negative, oversized, and `used > total` memory) or `NvmlFail` with an arbitrary code, `normalize_gpu_metrics` and `normalize_gpu_processes` return a `(payload | None, warnings)` pair and never raise; each `NvmlFail` with code `NVML_ERROR_NOT_SUPPORTED` (3) produces a `not_supported` warning and a null metric, and each other code produces an `os_error` warning with `source_path == f"nvml:gpu{index}:{metric}"`.

**Validates: Requirements 6.5, 6.6, 32.1, 32.2**

**Framework:** hypothesis — `st.builds(RawGpuSample, ...)` where each field is `st.one_of(st.builds(NvmlOk, raw_value), st.builds(NvmlFail, st.integers(0, 999), st.text(max_size=64)))`.

### Property 14: NVML_Normalizer output bounds
*For any* raw sample for which `normalize_gpu_metrics` returns a payload, `vram_used_bytes ≤ vram_total_bytes` when both are known, `utilization_percent` is in `0..100`, `power_draw_mw ≥ 0`, and `throttle_flags == decode_throttle_mask(throttle_reasons_mask)`; when the raw values violate a bound, the result is `(None, (out_of_range warning,))`.

**Validates: Requirements 6.3, 6.4, 7.6, 32.3**

**Framework:** hypothesis — same generator as Property 13, filtered to samples whose `uuid` and `name` are `NvmlOk`.

### Property 15: GPU process normalization
*For any* compute and graphics process lists (up to 400 entries, PIDs unique within each list but repeated across the two lists, null `used_gpu_memory`, and PIDs missing from `proc_info`), `normalize_gpu_processes` returns at most 256 entries ordered by `gpu_process_sort_key` with unique `(pid, process_type)`, `truncated` is true iff entries were omitted, null VRAM stays null, and every PID missing from `proc_info` has state `absent`.

**Validates: Requirements 8.1, 8.2, 8.4, 8.6**

**Framework:** hypothesis — `st.lists(st.builds(RawGpuProc, st.integers(1, 4194304), st.none() | st.integers(0, 2**40)), max_size=400)` and `st.dictionaries` for `proc_info`.

### Property 16: `processes` payload selection
*For any* list of `RawProcess` values with unique PIDs and any `include_pids` set, `build_processes_payload(raw, top_n=64, include_pids=s)` returns a payload whose PIDs are unique and sorted, that contains the 64 highest `cpu_percent` processes (nulls last, ties by ascending PID) and every PID of `s` present in `raw`, and whose `exe` values are copied unchanged (including null).

**Validates: Requirements 8.7, 8.9**

**Framework:** hypothesis — `st.lists(st.builds(RawProcess, ...), unique_by=lambda p: p.pid, max_size=300)` and `st.frozensets` of PIDs drawn from the same list plus unrelated PIDs.

### Property 17: Throttle_Decoder round-trip and ordering
*For any* integer `m` in `0..2^64 − 1`, `encode_throttle_flags(decode_throttle_mask(m)) == m`; the decoded flags are in strictly ascending bit order, each `bit` is a single power of two, bits `0x1..0x100` carry their names from `THROTTLE_NAMES`, and every other set bit is an `UNKNOWN_BIT` flag carrying its own value.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 32.5**

**Framework:** hypothesis — `st.one_of(st.integers(0, 2**64 - 1), st.integers(0, 63).map(lambda i: 1 << i), st.just(2**64 - 1))`.

### Property 18: Throttle_Decoder rejects out-of-range input
*For any* value that is a `bool`, a float, a string, `None`, a negative integer, or an integer greater than `2^64 − 1`, `decode_throttle_reasons(value, source_path=p)` returns a `WarningPayload` with `error_kind == "out_of_range"` and never raises.

**Validates: Requirements 7.5, 32.2**

**Framework:** hypothesis — `st.one_of(st.booleans(), st.floats(allow_nan=True), st.text(), st.none(), st.integers(max_value=-1), st.integers(min_value=2**64))`.

### Property 19: Kernel_Log_Parser totality
*For any* byte string, any UTF-8 text, and any prefix of valid `journalctl -o json` output, `parse_journal_json(raw)` returns a tuple of `KernelLogEntry` models and a tuple of Warning_Events with `error_kind` in `{malformed, decode_error}`, and never raises.

**Validates: Requirements 9.7, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(), st.text().map(str.encode), valid_journal_bytes().flatmap(prefixes))`.

### Property 20: Kernel_Log_Parser keeps valid entries
*For any* list of lines mixing valid journal JSON objects (with `MESSAGE` as a string or as a list of byte values) and invalid lines (arbitrary bytes, missing fields, `PRIORITY` outside `"0"`..`"4"`, non-UTF-8 byte arrays), the parser returns exactly the last `min(20, v)` valid entries in input order, one warning per invalid non-empty line, messages truncated to 1024 code points, and timestamps equal to `__REALTIME_TIMESTAMP` floored to milliseconds in the Event_Envelope timestamp format.

**Validates: Requirements 9.3, 9.7, 32.3**

**Framework:** hypothesis — `st.lists(st.one_of(valid_entry_json(), invalid_entry_bytes()), max_size=60)` joined with `b"\n"`.

### Property 21: Python SseParser totality and chunking invariance
*For any* list of SSE messages (with optional `id`, `event`, and multi-line `data`) serialized with any mix of `\n`, `\r`, and `\r\n` line endings and interleaved `:` comments, and any partition of the resulting bytes into chunks, the messages returned across all `feed` calls equal the original messages; arbitrary bytes never raise; and a message larger than `max_message_bytes` yields a `malformed` warning instead of a message.

**Validates: Requirements 2.7, 35.6**

**Framework:** hypothesis — `st.lists(st.builds(SseMessage, ...))` rendered by a test serializer, split at `st.lists(st.integers(0, len(b)))` cut points.

### Property 22: Python Trace_Reader totality
*For any* byte string, any UTF-8 text, and any prefix of `encode(env)` for a generated valid envelope, `decode_line(line, n, ctx)` returns an `EventEnvelope` or a `WarningEnvelope` with `payload.scope == "local"`, `payload.source == "trace_reader"`, `payload.line_no == n`, and `error_kind` in `{empty, decode_error, malformed, unsupported_version}`, and never raises; `read_trace` returns one result per `b"\n"`-separated line.

**Validates: Requirements 2.5, 32.1, 32.2**

**Framework:** hypothesis — `st.one_of(st.binary(max_size=4096), st.text().map(str.encode), envelopes().map(encode).flatmap(prefixes))` and `st.integers(1, 2**53 - 1)` for `n`.

### Property 23: Unsupported schema major version
*For any* valid envelope whose `schema_version` is replaced by `"{M}.{m}"` with `M ≠ 1`, `decode_line` returns a Warning_Event with `error_kind == "unsupported_version"`, and the next line of the same trace is still decoded normally.

**Validates: Requirements 2.6**

**Framework:** hypothesis — `envelopes()` mapped through a JSON rewrite of `schema_version` with `st.integers(0, 9999).filter(lambda M: M != 1)`.

**Event_Codec and Daemon streaming**

### Property 24: Event_Codec round-trip and deterministic bytes
*For any* valid Event_Envelope of every Event_Kind, `encode(env)` contains no `\n` or `\r`, `decode_line(encode(env).encode(), 1, ctx) == env`, `encode(decode_line(encode(env).encode(), 1, ctx)) == encode(env)`, and an independently constructed equal envelope (`EVENT_ADAPTER.validate_python(env.model_dump())`) encodes to identical bytes.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4, 32.4**

**Framework:** hypothesis — `envelopes()` = `st.one_of` over one strategy per kind, each built with `st.builds` on the Pydantic models, including astral characters in strings and masks up to `2^64 − 1`.

### Property 25: SSE `data` equals the trace line
*For any* valid session envelope, the SSE message produced by the `/events` handler (sse-starlette `ServerSentEvent` with `id`, `event`, `data`), parsed back with `SseParser`, has `id == str(env.sequence)`, `event == env.kind`, and `data == encode(env)`; for a client-scoped warning the message has no `id`.

**Validates: Requirements 2.7, 11.2**

**Framework:** hypothesis — `envelopes()` plus `client_warning_envelopes()`; serialization through `ServerSentEvent(...).encode()` without an HTTP server.

### Property 26: Session sequence numbers are contiguous
*For any* interleaving of submitted hardware payload items, session warning items, and `SourceOk` items after `start_session`, the envelopes the Emitter passes to the hub have sequences `0, 1, 2, …` with no gap or repeat in submission order, the Session_Start_Event has sequence 0, the same encoded line goes to the hub, the Trace_Writer, and the snapshot state, every line decodes through `decode_line` to an envelope (never a warning), each envelope's timestamp equals the timestamp carried by its submitted item, and rate-limited warnings consume no sequence number.

**Validates: Requirements 1.2, 1.4, 1.5, 10.9, 11.9**

**Framework:** hypothesis — `st.lists(st.one_of(hardware_item(), warning_item(), source_ok()))` fed to an `Emitter` with spy hub, writer, and state, and a fake monotonic clock.

### Property 27: Ring buffer bound and reconnect replay
*For any* number `n ≤ 3000` of published events and any `Last-Event-ID` header value (arbitrary text, or integers inside and outside the buffered range), the ring holds exactly the `min(n, 1024)` most recent events and the Session_Start_Event is always available; a header matching `^[0-9]+$` with `oldest ≤ s ≤ latest` replays exactly the buffered events with sequence `> s` in order, and every other header yields one client-scoped `backpressure` warning followed by live events.

**Validates: Requirements 10.7, 11.3, 11.4, 11.5**

**Framework:** hypothesis — `st.integers(0, 3000)` publishes, header from `st.one_of(st.text(max_size=24), st.integers(-5, 3100).map(str))`.

### Property 28: Per-client queue bound and drop-oldest
*For any* interleaving of `push` and `next` operations on several `ClientQueue`s, each queue holds at most 256 pending events, a full queue drops its oldest event, a `backpressure` notice is yielded before the next delivered event iff at least one event was dropped since the previous notice, delivered events are a subsequence of pushed events in push order, and operations on one queue never change another queue's contents.

**Validates: Requirements 11.7, 11.8**

**Framework:** hypothesis — `st.lists(st.tuples(st.integers(0, 3), st.sampled_from(["push", "next"])), max_size=2000)` run on an asyncio loop.

### Property 29: Warning rate limiter with recovery reset
*For any* timeline of `(t, event)` pairs on a fake monotonic clock, where an event is a failure for a key `(source, source_path, error_kind)` or `mark_ok(source)`, a session warning for a key is emitted iff it is the key's first failure since the last `mark_ok` of its source or at least 60 s have passed since that key's last emission; after `mark_ok(source)` the next failure of that source is emitted immediately; client-scoped and local warnings are never suppressed.

**Validates: Requirements 10.5, 10.6**

**Framework:** hypothesis — `st.lists(st.tuples(st.floats(0, 300), failure_or_ok()))` sorted by time, compared against a dictionary-based reference model.

### Property 30: Snapshot health consistency
*For any* sequence of per-source warnings and successes submitted to the Emitter, the `Snapshot` built from the snapshot state validates, lists the six sources in `HEALTH_SOURCES` order, reports a source `unavailable` iff its rate-limiter has a failing key, reports overall `degraded` iff any source is `unavailable`, and sets each `last_warning` to the most recent Warning_Event of that source.

**Validates: Requirements 12.1, 12.2, 12.3**

**Framework:** hypothesis — `st.lists(st.tuples(st.sampled_from(HEALTH_SOURCES), st.booleans()))`.

### Property 31: Non-GET methods change nothing
*For any* HTTP method token other than `GET` (including `HEAD`, `OPTIONS`, and arbitrary tokens) sent to `/events` or `/snapshot`, `MethodGuard` responds `405` with `Allow: GET`, and the ring buffer, client registrations, latest sequence, and Trace_File are unchanged.

**Validates: Requirements 12.4**

**Framework:** hypothesis — `st.from_regex(r"[A-Z]{1,12}", fullmatch=True).filter(lambda m: m != "GET")`, driven through the ASGI app with a synthetic `scope`, `receive`, and `send` (no HTTP client dependency).

### Property 32: Fixed-tick scheduling and overrun count
*For any* interval in `100..60000` ms, any origin, and any non-decreasing sequence of cycle end times, `TickScheduler.after_cycle(now)` returns `next_at = origin + j × interval` for the smallest integer `j` with `next_at > now`, and `skipped` equals the number of scheduled ticks strictly between the tick at which the cycle started and `next_at`; an `overrun` warning is emitted iff `skipped > 0`.

**Validates: Requirements 10.1, 10.4**

**Framework:** hypothesis — integer-millisecond times from `st.lists(st.integers(0, 10**6))` sorted, oracle computed with `fractions.Fraction`.

### Property 33: Collector resilience to failing sources
*For any* assignment of each fixture source (`/proc/loadavg`, `/proc/meminfo`, each DRM link file of each card, each fake NVML query, the fake process sampler, and the fake journal runner) to one of `{valid, missing, permission error, empty, corrupted bytes, invalid UTF-8}`, one sampling cycle completes, emits a telemetry event for every source whose input is valid, emits a Warning_Event with the matching `error_kind` and `source_path` for every failing source, reports failed DRM fields as unknown, and the next cycle runs.

**Validates: Requirements 3.3, 4.5, 5.6, 5.7, 6.7, 10.3, 32.6**

**Framework:** hypothesis — `st.fixed_dictionaries({source: st.sampled_from(FAULTS)})` materialized into a `tmp_path` copy of `daemon/tests/fixtures/` plus a fake `NvmlModule`.

### Property 34: NVML init and shutdown pairing
*For any* fake NVML module behavior (`nvmlInit` succeeds or raises `NVMLError`; any query raises with any code including `NVML_ERROR_GPU_IS_LOST`; the `with` body raises an arbitrary exception or not; `nvmlShutdown` raises or not), `nvmlShutdown` is called exactly once per successful `nvmlInit` and never after a failed one, an exception raised in the body propagates as the same object, and a failing shutdown is logged at warning level.

**Validates: Requirements 6.1, 6.2, 6.9**

**Framework:** hypothesis — `st.fixed_dictionaries` of booleans and error codes configuring a recording fake module; `caplog` for the warning.

### Property 35: Trace_Writer order and size bound
*For any* session start line, list of encoded lines, `trace_max_bytes`, and optional write index at which the file raises `OSError`, the Trace_File begins with the session start line, contains the accepted lines in submission order each terminated by `\n`, never exceeds `trace_max_bytes`, and after the first `trace_limit` or `os_error` warning no further bytes are written and no second warning is returned.

**Validates: Requirements 13.1, 13.2, 13.5, 13.6**

**Framework:** hypothesis — `st.lists(encoded_lines(), max_size=200)`, `st.integers(len(start_line) + 1, 65536)` for the limit (constructor called directly, bypassing the `DaemonConfig` minimum), `st.none() | st.integers(0, 200)` for the failure index.

### Property 36: DaemonConfig validation
*For any* environment mapping, `DaemonConfig.from_environ(env)` succeeds iff every `NECRO_DAEMON_*` key is a known alias and every value has its accepted string form, and otherwise raises `ConfigError` whose issues name every invalid variable; every accepted origin satisfies `is_valid_origin`; and any trace path that resolves under `/proc`, `/sys`, or `/dev` is rejected.

**Validates: Requirements 10.8, 14.1, 14.2, 14.3**

**Framework:** hypothesis — `st.dictionaries(st.one_of(known_aliases, st.from_regex(r"NECRO_DAEMON_[A-Z_]{1,12}")), st.text(max_size=64))` plus targeted origin and path strategies.

**Cross-language schema parity**

### Property 37: Pydantic and Zod accept and reject identically
*For any* line in the fixture corpus (`schemas/fixtures/`) and in the generated corpus (`schemas/generated/corpus.jsonl`), `EVENT_ADAPTER.validate_json(line)` succeeds iff the line's recorded expectation is `accept`, and `EventEnvelopeSchema.safeParse(JSON.parse(line)).success` equals the same expectation. Generated envelopes cross languages through the checked-in corpus file: a hypothesis test with the `ci` profile generates valid envelopes of every kind and mutated variants, records the Pydantic outcome per line, and writes the file only when `NECRO_WRITE_CORPUS=1`; otherwise pytest re-checks every recorded outcome against Pydantic, and vitest checks every line against Zod.

**Validates: Requirements 1.3, 1.6, 1.7, 1.8**

**Framework:** hypothesis — `envelopes()` plus `st.sampled_from(MUTATIONS)` (drop field, add field, int to numeric string, mask to JSON number, mask over `2^64 − 1`, timestamp offset, Feb 30, astral-character overlength, wrong source for kind); the corpus is consumed by a vitest test in `packages/tool-core/test/conformance.test.ts`.

### Property 38: 64-bit mask wire format in TypeScript
*For any* bigint `m` in `0..2^64 − 1`, the Zod `U64` schema parses `m.toString()` to `m`, `encodeThrottleFlags(decodeThrottleMask(m)) === m`, decoded flags are in ascending bit order and equal the Python decoding recorded for the same mask in the generated corpus; the schema rejects JSON numbers, decimal strings with leading zeros, and values `≥ 2^64`.

**Validates: Requirements 7.3, 7.4**

**Framework:** fast-check — `fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })` plus `fc.bigInt({ min: 1n << 64n, max: 1n << 70n })` and leading-zero string variants.

**Tool_Core trace and engine**

### Property 39: Tool_Core Trace_Reader totality
*For any* string, any `Uint8Array`, and any prefix of `encodeEnvelope(env)` for a generated valid envelope, `decodeLine` returns an Event_Envelope or a local warning envelope carrying the line number, `readTraceBytes` returns one entry per `0x0A`-separated line, a line with a schema major other than 1 yields `unsupported_version`, and neither function throws.

**Validates: Requirements 2.5, 2.6, 17.7, 33.8**

**Framework:** fast-check — `fc.oneof(fc.string(), fc.uint8Array(), envelopeArb.map(encodeEnvelope).chain(prefixArb))`.

### Property 40: Tool_Core encode round-trip
*For any* valid envelope (including every `agent_reasoning` variant and `gpu_metrics` with bigint masks), `encodeEnvelope(env)` contains no line break and `decodeLine(encodeEnvelope(env))` deep-equals `env`, with bigint values preserved.

**Validates: Requirements 2.1, 2.3, 26.5**

**Framework:** fast-check — `envelopeArb` from `test/arbitraries.ts`, compared with `expect(...).toStrictEqual`.

### Property 41: EventStore anchor resolution and deduplication
*For any* generated single-session event sequence (all kinds, duplicates, re-sent Session_Start_Events, shuffled order) and any `at_sequence` in `0..2^53 − 1` or absent, `resolveAnchor(at)` returns the daemon hardware envelope with the greatest sequence `≤ at` (or the greatest overall when absent) and `null` iff none exists; `EventStore.fromEvents(xs.concat(xs))` and `EventStore.fromEvents(shuffle(xs))` have the same `ordered` sequence as `EventStore.fromEvents(xs)`.

**Validates: Requirements 19.7, 19.8, 19.11**

**Framework:** fast-check — `sessionEventsArb` with `fc.shuffledSubarray` and duplication, `fc.option(fc.nat())` for `at_sequence`.

### Property 42: Diagnostic determinism and input immutability
*For any* Diagnostic_Tool, valid input, generated event sequence, and Tool_Context, invoking the tool twice returns deep-equal results, and the input object, the event array, and the store's `ordered` array are deep-equal to their pre-call copies (all are passed deep-frozen, so a mutation attempt throws and fails the test).

**Validates: Requirements 19.10, 33.7, 36.7**

**Framework:** fast-check — `fc.constantFrom("inspect_pcie_bus", "trace_vram_hogs", "audit_kernel_throttling")` with `diagnosticInputArb` and `sessionEventsArb`; `structuredClone` snapshots and recursive `Object.freeze`.

### Property 43: Anchor stability under appended events
*For any* event sequence, Diagnostic_Tool, and input with `at_sequence = a` that resolves to an anchor, appending any events with sequence greater than `a` (hardware events, warnings, kernel logs) does not change the result, and the result carries the anchor's sequence and timestamp.

**Validates: Requirements 19.7, 19.9**

**Framework:** fast-check — `sessionEventsArb` split at a generated index; the suffix is renumbered above `a`.

### Property 44: `invokeTool` totality and output validity
*For any* tool name string, any JSON value as raw input, and any generated store, `invokeTool` returns an `Invocation` without throwing; an `ok` result passes the tool's output schema in `TOOL_SCHEMAS`, an error passes `ToolErrorSchema`, an unregistered name yields `unknown_tool` with `tool: null`, an input with an undeclared property yields `validation_error` with an issue whose path names that property, and a handler that throws (injected test handler) yields `internal_error`.

**Validates: Requirements 18.5, 19.3, 19.4, 19.5, 19.6, 36.6**

**Framework:** fast-check — `fc.oneof(fc.string(), fc.constantFrom(...toolNames))`, `fc.jsonValue()`, plus valid inputs with `fc.string()` extra keys.

### Property 45: Diagnostic input bounds
*For any* integer `n`, `at_sequence = n` is accepted iff `0 ≤ n ≤ 2^53 − 1`, `limit` iff `1 ≤ n ≤ 256`, `window_samples` iff `2 ≤ n ≤ 120`, and `growth_threshold_mib` iff `1 ≤ n ≤ 1048576`; any non-integer number, `NaN`, string, boolean, or `null` for these fields yields `validation_error`.

**Validates: Requirements 19.4, 21.2**

**Framework:** fast-check — `fc.integer({ min: -2 ** 31, max: 2 ** 31 })`, `fc.maxSafeInteger()`, `fc.double()`, `fc.string()`, `fc.boolean()` per field.

**Diagnostic tools**

### Property 46: `inspect_pcie_bus` classification
*For any* set of `pcie_link` payloads (each speed null, from `{2.5, 5, 8, 16, 32, 64}`, or any value in `(0, 256]`; each width null or from the allowed set) and `gpu_metrics` payloads with matching or non-matching `pci_bus_id` and utilization null or `0..100`, each card's classification equals the oracle: any unknown value → `unknown` listing exactly those fields; current above max → `unknown` with note `current_exceeds_max`; current width below max → `degraded`; otherwise current speed below max → `power_saving_downshift` iff utilization is known and `< 10`, else `degraded`; equal → `nominal`.

**Validates: Requirements 20.1, 20.3, 20.4, 20.5, 20.6, 20.7**

**Framework:** fast-check — `pcieScenarioArb` building a store from generated cards and GPUs; oracle reimplemented in the test from the rule list.

### Property 47: `inspect_pcie_bus` bandwidth ratio and generation
*For any* card with all four values known and classification in `{nominal, degraded, power_saving_downshift}`, `bandwidth_ratio` equals `round6(laneGBps(cur) × curWidth / (laneGBps(max) × maxWidth))` with 8b/10b below 8 GT/s and 128b/130b at 8 GT/s and above, lies in `[0, 1]` (and in `(0, 1]` for speeds from the generation set), equals `1` for `nominal`, and each reported generation is the mapped value for speeds within ±0.05 GT/s of a standard speed and `null` otherwise.

**Validates: Requirements 20.1, 20.2**

**Framework:** fast-check — speeds from `fc.oneof(fc.constantFrom(2.5, 5, 8, 16, 32, 64), fc.double({ min: 0.001, max: 256 }))`, widths from the allowed set.

### Property 48: `inspect_pcie_bus` unavailable telemetry
*For any* store with no `pcie_link` envelope at or before the anchor, the tool returns `status: "unavailable"` with the warning message when the view holds a `drm` `source_unavailable` Warning_Event, and `telemetry_unavailable` otherwise; with no hardware envelope at all it returns `telemetry_unavailable`.

**Validates: Requirements 19.11, 20.8**

**Framework:** fast-check — `sessionEventsArb` filtered to exclude `pcie_link`, with an optional generated `drm` warning.

### Property 49: `trace_vram_hogs` ranking
*For any* `gpu_processes` and `gpu_metrics` payloads at the anchor and any `limit` in `1..256`, the ranked list has length `≤ limit`, ranks `1..n`, each `(gpu_index, pid)` appears once, known VRAM is sorted descending with ties by ascending PID then GPU index, every null-VRAM entry follows every known-VRAM entry, and `vram_share_percent == round2(100 × vram / vram_total)` when both are known, else `null`.

**Validates: Requirements 21.1, 21.3, 21.7, 21.8**

**Framework:** fast-check — `gpuProcessesScenarioArb` with PIDs repeated across compute and graphics lists and across GPUs.

### Property 50: `trace_vram_hogs` runaway flag
*For any* history of `gpu_processes` samples, `window_samples` K in `2..120`, and `growth_threshold_mib` T, a ranked process is flagged `runaway` iff the view holds K samples for its GPU, its identity `(pid, create_time)` has non-null `create_time` and known VRAM `v1..vK` in all K samples, `v(i) > v(i−1)` for every `i` in `2..K` (K − 1 strict increases), and `vK − v1 ≥ T × 1048576`.

**Validates: Requirements 21.2, 21.5**

**Framework:** fast-check — `vramHistoryArb` generating per-process VRAM series (monotone, flat, decreasing, with gaps, with PID reuse under a new `create_time`), oracle in the test.

### Property 51: `trace_vram_hogs` zombie flag
*For any* ranked process, the `zombie` flag is present iff its state is `zombie` or `absent`; a process with state `unknown` is never flagged `zombie` and is reported with state `unknown`.

**Validates: Requirements 21.4, 21.6**

**Framework:** fast-check — `gpuProcessesScenarioArb` with states from `ProcessStateSchema.options`.

### Property 52: `audit_kernel_throttling` findings
*For any* `gpu_metrics`, `system_load`, and `memory` payloads at the anchor, each GPU is reported with its mask (decimal string), flag names, temperature, and power; a `thermal_throttle` finding exists for a GPU iff its flags contain `HW_THERMAL_SLOWDOWN` or `SW_THERMAL_SLOWDOWN`, `power_throttle` iff they contain `SW_POWER_CAP` or `HW_POWER_BRAKE_SLOWDOWN`, `cpu_load_pressure` iff `load1 > cpu_count`, `memory_pressure` iff `mem_available_bytes × 10 < mem_total_bytes`, and findings are sorted by kind order then `gpu_index ?? -1`.

**Validates: Requirements 22.1, 22.2, 22.3, 22.4, 22.5**

**Framework:** fast-check — masks from `fc.bigInt` over the full u64 range and from combinations of the named bits; load and memory values around the thresholds.

### Property 53: Kernel log section and tagging
*For any* `kernel_log` envelopes before and after the anchor and any message text, the section contains the entries of the latest `kernel_log` at or before the anchor (at most 20), each entry's categories equal the oracle set of matching patterns (`/\bNVRM\b/i`, `/\bXid\b/i`, `/thermal/i`, `/throttl/i`, `/\bAER\b/i`, `/PCIe Bus Error/i`, `/Out of memory/i`) in fixed category order, and with no `kernel_log` in the view the section is `unavailable` with the latest `journal` warning message while the GPU and system sections are still returned.

**Validates: Requirements 22.6, 22.7, 22.8**

**Framework:** fast-check — messages from `fc.oneof(fc.string(), fc.constantFrom(...patternSamples).chain(withRandomCaseAndAffixes))`.

**Remediation tools**

### Property 54: Renice `nice` bounds
*For any* integer `n` with a valid `pid`, `ReniceRogueProcessInput` accepts `nice = n` iff `0 ≤ n ≤ 19`, and `invokeTool("renice_rogue_process", …)` returns `validation_error` with an issue at path `nice` for every integer outside that range; non-integer numbers, `NaN`, `±Infinity`, strings, booleans, and `null` are always rejected.

**Validates: Requirements 24.3, 33.1, 33.2**

**Framework:** fast-check — `fc.integer()` (full 32-bit range) plus `fc.constantFrom(-1, 20, NaN, Infinity, -Infinity, 1.5, "5", true, null)`.

### Property 55: Renice `pid` bounds
*For any* integer `p` with a valid `nice`, the input schema accepts `pid = p` iff `2 ≤ p ≤ 4194304`, so PID 0, PID 1, negatives, and values above 4194304 always yield `validation_error`; non-integer and non-numeric values are always rejected.

**Validates: Requirements 24.2**

**Framework:** fast-check — `fc.integer({ min: -(2 ** 31), max: 2 ** 31 })`, `fc.constantFrom(0, 1, 4194305)`, `fc.double()`, `fc.string()`.

### Property 56: `confirm` accepts only booleans
*For any* value that is not `true`, `false`, or absent (`"true"`, `1`, `"yes"`, `null`, objects, arrays, numbers, strings), both Remediation_Tools return `validation_error` with an issue at path `confirm`, and a spy Priority_Effect receives zero calls.

**Validates: Requirements 23.12, 24.4, 33.5**

**Framework:** fast-check — `fc.anything().filter((v) => typeof v !== "boolean" && v !== undefined)` combined with valid remaining fields for each tool.

### Property 57: No change without `confirm: true`
*For any* valid remediation input with `confirm` absent or `false`, any generated store, and a live Tool_Context with a spy Priority_Effect, the result is a `dry_run` preview or a structured error, `setNice` and `getNice` receive zero calls, and the mocked `node:fs`, `node:fs/promises`, and `node:child_process` modules record zero calls during the MCP `tools/call` request.

**Validates: Requirements 23.9, 24.8, 33.4, 34.5**

**Framework:** fast-check — `fc.oneof(overrideInputArb, reniceInputArb)` with `confirm` from `fc.constantFrom(undefined, false)`, driven through the Tool_Registry with `vi.mock` on the Node modules.

### Property 58: Confirmation without a Priority_Effect is simulated
*For any* valid `confirm: true` input that passes every check, and any Tool_Context without a Priority_Effect (MCP_Server in Replay_Mode or any Stitch_Lab context), `renice_rogue_process` returns `status: "simulated_approved"`, `applied: false`, and `mode` equal to the context mode; `generate_systemd_override` returns `simulated_approved` in `replay` and `approved` with `applied: false` in `live`; replay inputs are validated by the same schemas as live inputs.

**Validates: Requirements 23.11, 25.1, 25.3, 31.4, 36.9**

**Framework:** fast-check — `fc.oneof(overrideInputArb, reniceInputArb)` with `confirm: true`, stores generated so the renice target passes all checks, `fc.constantFrom("live", "replay")`.

### Property 59: Live renice applies exactly once
*For any* valid `confirm: true` renice input that passes the snapshot checks and a spy Priority_Effect whose `getNice` returns `c`, the tool calls `setNice(pid, nice)` exactly once with the validated values and returns `applied: true` with `previous_nice: c` and `new_nice: nice` when `c ≤ nice` and the read-back equals `nice`; it returns `priority_raise_not_allowed` with zero `setNice` calls when `c > nice`, `process_not_found` or `permission_denied` when `getNice` or `setNice` reports that code, `internal_error` when either reports `os_error`, and `readback_mismatch` when the read-back differs from `nice`.

**Validates: Requirements 24.7, 24.9, 24.10**

**Framework:** fast-check — `reniceInputArb` plus `fc.record({ current: fc.integer({ min: -20, max: 19 }), readback: fc.integer({ min: -20, max: 19 }), getErr: fc.option(codeArb), setErr: fc.option(codeArb) })`.

### Property 60: Renice refusal rules
*For any* `processes` payload, Session_Start_Event, `selfPids`, denylist, and valid input, the tool returns `process_not_found` iff the PID is absent from the latest `processes` envelope at the anchor; otherwise it returns `critical_process` with `matched_rule` equal to the first matching rule in the order `reserved_pid` (PID 2), `kernel_thread`, `kernel_thread_unknown`, `mcp_server_self`, `mcp_server_parent`, `daemon`, `identity_unknown`, then the `matchDenylist` rule; otherwise `current_nice_unknown` when the snapshot nice is null and `priority_raise_not_allowed` when `nice` is below it; every refusal happens with zero Priority_Effect calls, in both modes.

**Validates: Requirements 24.5, 24.6, 24.7, 25.2**

**Framework:** fast-check — `processesPayloadArb` with `is_kernel_thread` from `fc.constantFrom(true, false, null)`, names drawn partly from the denylist, and the target PID chosen from present and absent PIDs.

### Property 61: Critical_Process denylist matching
*For any* process name (string or null), executable path (string or null), and denylist, `matchDenylist` returns a match iff some entry equals the name exactly (case-sensitive), or the name starts with the entry followed by `-` or `.`, or the executable basename equals the entry; a null `exe` disables only the basename rule; case-changed variants of an entry never match by name.

**Validates: Requirements 24.12, 24.13**

**Framework:** fast-check — names built from `fc.constantFrom(...BASELINE_DENYLIST)` with `fc.constantFrom("", "-x", ".x", "x", "X")` suffixes and case flips, `fc.option(fc.string())` paths, oracle in the test.

### Property 62: Unit name allowlist
*For any* string containing at least one character outside `[a-zA-Z0-9:_.@-]` (including `/`, whitespace, shell metacharacters, control characters, and non-ASCII), `generate_systemd_override` returns `validation_error` with an issue at path `unit`; *for any* name built only from allowlisted characters with no `..`, no leading `-`, length `≤ 256`, and a supported suffix, the unit name is accepted; names with `..`, a leading `-`, more than 256 characters, or an unsupported suffix are rejected.

**Validates: Requirements 23.2, 23.3, 33.3**

**Framework:** fast-check — `fc.tuple(fc.stringMatching(/^[a-zA-Z0-9:_.@-]{1,200}$/), fc.string({ minLength: 1 }).filter(hasCharOutsideAllowlist), fc.nat())` spliced at a random index; valid names from `fc.stringMatching` plus `fc.constantFrom(...UNIT_SUFFIXES)`.

### Property 63: Directive value and applicability validation
*For any* directive value string, a `MemoryMax` value is accepted iff the bigint oracle accepts it (16 MiB..16 TiB with optional `K`/`M`/`G`/`T`, `1%`..`100%`, or `infinity`), `CPUQuota` iff it is `1%`..`25600%`, and `Nice` iff it is an integer `0..19`; any value containing `\n`, `\r`, `[`, `]`, or `=` is rejected; a repeated directive is rejected; any directive for a `.timer`, `.target`, or `.path` unit and `Nice` for a `.slice` or `.scope` unit yields `validation_error` naming the directive and unit type.

**Validates: Requirements 23.1, 23.4, 23.5, 23.6, 23.7, 23.8**

**Framework:** fast-check — `fc.oneof(fc.string(), fc.stringMatching(/^[0-9]{1,21}[KMGT]?$/), fc.stringMatching(/^[0-9]{1,6}%$/), injectionArb)` per directive, unit types from `fc.constantFrom(...)`.

### Property 64: Override artifact is deterministic and inert
*For any* valid override input, two invocations return deep-equal results; `content`, `diff`, and `instructions` are byte-identical for any permutation of the input directive order; `drop_in_path` is `/etc/systemd/system/<unit>.d/50-necro-kernel.conf`; `content` contains no substring matching an ISO date or time pattern and consists only of the fixed header lines, the section line for the unit type, and one `Name=value` line per directive in canonical order; `diff` adds exactly the content lines; and `confirm: true` returns the same artifact with `applied: false` while the mocked `node:fs` and `node:child_process` modules record zero calls.

**Validates: Requirements 23.9, 23.10, 23.11, 23.13**

**Framework:** fast-check — `overrideInputArb` with `fc.shuffledSubarray` over directive order, `fc.constantFrom(undefined, false, true)` for `confirm`.

**MCP_Server**

### Property 65: Loopback-only configuration
*For any* URL string, `DAEMON_URL` is accepted iff it is an `http:` URL without credentials whose host is `localhost`, `[::1]`, or an IPv4 address in `127.0.0.0/8`; *for any* `MCP_HTTP_HOST` other than `127.0.0.1` (including `0.0.0.0`, `::`, `localhost`, and other loopback addresses), `loadConfig` fails; every failure carries an issue naming the variable.

**Validates: Requirements 17.2, 17.3, 18.2, 18.8**

**Framework:** fast-check — `fc.oneof(fc.webUrl(), fc.string(), loopbackUrlArb, fc.ipV4().map(toUrl), fc.ipV6().map(toUrl))`, hosts from `fc.oneof(fc.ipV4(), fc.domain(), fc.constantFrom("0.0.0.0", "::", "localhost", "127.0.0.2"))`.

### Property 66: Critical process configuration
*For any* `NECRO_CRITICAL_PROCESSES` value, a successful `loadConfig` produces a sorted, deduplicated denylist that contains every `BASELINE_DENYLIST` name plus each trimmed entry; any entry that after trimming is empty, longer than 64 characters, or outside `^[A-Za-z0-9._:+-]+$` makes `loadConfig` fail with an issue naming that entry; `REPLAY_MODE` other than `"true"` or `"false"` fails, and `REPLAY_MODE=true` without `TRACE_PATH` fails.

**Validates: Requirements 17.1, 17.9, 17.10, 17.11, 17.12**

**Framework:** fast-check — `fc.array(fc.oneof(validEntryArb, fc.string()), { maxLength: 20 }).map((xs) => xs.join(","))` with random surrounding whitespace.

### Property 67: Frame_Guard classification
*For any* frame (arbitrary bytes, invalid UTF-8, arbitrary JSON values, arrays, JSON-RPC-shaped objects with random fields and ids, requests for known and unknown methods, notifications, and frames longer than 1 MiB), `classifyFrame` returns a verdict without throwing: oversized → reply `-32600` with id `null`; invalid UTF-8 or invalid JSON → `-32700` with id `null`; arrays → `-32600`; invalid JSON-RPC → `-32600` with the id copied when it is a string, a safe integer, or `null`; unknown request method → `-32601` with its id; invalid or unknown notifications → `drop`; never a reply to a notification.

**Validates: Requirements 18.3, 18.4, 18.5, 18.6, 33.6**

**Framework:** fast-check — `fc.oneof(fc.uint8Array(), fc.string(), fc.jsonValue().map(JSON.stringify), jsonRpcLikeArb, oversizedArb)` with `knownRequestMethods` from the registry.

### Property 68: LineBuffer framing
*For any* byte stream and any partition into chunks, the lines emitted by `LineBuffer.push` equal the `0x0A`-separated segments of the stream that are within `maxLineBytes`, each longer segment produces exactly one `oversized` marker, and the buffer never holds more than `maxLineBytes` pending bytes.

**Validates: Requirements 18.6**

**Framework:** fast-check — `fc.array(fc.oneof(fc.uint8Array(), longLineArb))` concatenated and split at `fc.array(fc.nat())` cut points, `maxLineBytes` from `fc.integer({ min: 16, max: 4096 })`.

### Property 69: stdio transport survives any frame sequence
*For any* sequence of frames (from the Property 67 generator, chunked arbitrarily, including oversized lines) written to a `GuardedStdioTransport` over in-memory streams, followed by a valid `initialize` request and a `tools/list` request, every request frame receives exactly one response, the final request is answered with the five tools, `onclose` is never called, standard output contains only JSON-RPC lines, and log output appears only on the standard error stream.

**Validates: Requirements 18.1, 18.3, 18.4, 18.5, 18.6, 18.7, 33.6**

**Framework:** fast-check — `fc.array(frameArb, { maxLength: 30 })` written to a `PassThrough` with `fc.array(fc.nat())` chunk boundaries, using the real SDK `Server` and a fake Telemetry_Source.

### Property 70: HTTP transport guards and body cap
*For any* `Host` header, `Origin` header (present or absent), and request body up to 1.5 MiB, the Streamable_HTTP_Transport on `127.0.0.1` responds `403` iff the `Host` host part or a present `Origin` host is not `127.0.0.1` or `localhost`, responds `413` with a JSON-RPC error for bodies over 1 MiB, and in every case the next valid request on a fresh connection is answered.

**Validates: Requirements 18.2, 18.6, 18.9, 18.10**

**Framework:** fast-check — `fc.oneof(fc.domain(), fc.ipV4(), fc.constantFrom("127.0.0.1:8766", "localhost", "evil.example"))` sent with `node:http.request` (which allows arbitrary `Host` values) to a server on an ephemeral port; `fc.integer({ min: 0, max: 1_572_864 })` body sizes.

### Property 71: TypeScript SseParser chunking invariance
*For any* list of SSE messages serialized with mixed line endings and comments, and any partition of the bytes into chunks, the messages returned by `SseParser.feed` across all chunks equal the original messages; arbitrary bytes never throw; a message over `maxMessageBytes` is counted in `overflow` instead of being returned.

**Validates: Requirements 17.3, 17.7**

**Framework:** fast-check — `fc.array(sseMessageArb)` rendered with `fc.constantFrom("\n", "\r", "\r\n")`, split at `fc.array(fc.nat())`.

### Property 72: LiveSource reconnect and retention
*For any* scripted sequence of SSE responses (valid events, invalid `data`, connection errors, and Session_Start_Events with new session ids) from a fake `fetch`, the delays passed to the fake `sleep` are `min(30, 2^attempt)` seconds starting at 1 and reset after a Session_Start_Event, each reconnect sends `Last-Event-ID` equal to the last received session sequence, `snapshot()` holds at most the 3600 most recent hardware envelopes of the current session, a new session id clears retained events, and every invalid message appears in `localWarnings()`.

**Validates: Requirements 17.4, 17.5, 17.7**

**Framework:** fast-check — `fc.array(fc.oneof(validEventArb, invalidDataArb, errorArb, sessionStartArb), { maxLength: 5000 })` driving `createLiveSource(cfg, { fetch, sleep })`.

### Property 73: ReplaySource opens no network connection
*For any* trace bytes, `createReplaySource` with a fake `readFile` and a spy global `fetch` makes zero `fetch` calls, its store contains exactly the valid lines decoded by the Tool_Core Trace_Reader, and `localWarnings()` contains one warning per invalid line with its line number.

**Validates: Requirements 17.6, 17.7, 17.8**

**Framework:** fast-check — `fc.array(fc.oneof(validLineArb, fc.string()))` joined with `"\n"` and encoded with `TextEncoder`.

### Property 74: ReasoningBus events
*For any* sequence of invocations (ok, error, dry-run, simulated approval) in either mode, the events emitted by `ReasoningBus.emit` have `source: "mcp-server"`, sequences `0..n−1`, timestamp and `session_id` equal to the invocation anchor (or the fallback when no anchor exists), pass the Tool_Core `AgentReasoningEnvelope` schema, are delivered to every registered listener, and `recent()` returns at most the last 256; two buses fed equal invocation sequences emit equal events.

**Validates: Requirements 25.4, 26.1, 26.2, 26.3, 26.4, 26.6**

**Framework:** fast-check — `fc.array(invocationArb, { maxLength: 400 })` built by calling `invokeTool` on generated inputs and stores.

### Property 75: MCP_Server and Stitch_Lab produce equal tool results
*For any* tool name, valid input, generated store, and Tool_Context without a Priority_Effect, the `structuredContent` returned by the MCP_Server Tool_Registry for `tools/call` deep-equals the JSON form of `invokeTool(name, input, store, ctx).result` (value or error), which is the function the Stitch_Lab ToolInvoker calls.

**Validates: Requirements 36.1, 36.2, 36.7**

**Framework:** fast-check — `fc.constantFrom(...toolNames)` with `validInputArb` and `sessionEventsArb`; the registry is driven with a fake Telemetry_Source returning the same store.

**Stitch_Lab**

### Property 76: Event_Pipeline ordering and cap
*For any* multiset of valid envelopes pushed in any permutation (with duplicates), the pipeline snapshot is sorted by `compareEnvelopes` (timestamp, source, sequence), contains no duplicate, holds at most 5000 envelopes, equals the last 5000 of the deduplicated set in that order, and is the same for every permutation of the same input.

**Validates: Requirements 28.1, 28.4, 28.5**

**Framework:** fast-check — `fc.array(envelopeArb, { maxLength: 6000 })` with `fc.shuffledSubarray` and duplication.

### Property 77: Event_Pipeline invalid input
*For any* SSE `data` string or trace line, `pipeline.push` never throws; an invalid input becomes a warning entry carrying its line number or SSE id and the Zod issue summary and is never rendered as telemetry, and valid inputs pushed before and after it are unaffected.

**Validates: Requirements 28.2, 28.3**

**Framework:** fast-check — `fc.array(fc.oneof(validRawInputArb, fc.string().map(asSse), fc.string().map(asTraceLine)))`.

### Property 78: Replay_Player state is a function of trace and position
*For any* trace and any position `p` in `0..entries.length`, the snapshot after `seek(p)` equals the snapshot after `seek(0)` followed by `p` `step()` calls, equals the snapshot after `seek(q)` then `seek(p)` for any `q`, and, for every `p` at a timestamp-group boundary, equals the snapshot after playing at any speed in `{0.5, 1, 2, 4}` on a fake frame clock until exactly `p` entries are delivered.

**Validates: Requirements 29.4, 29.5**

**Framework:** fast-check — `fc.array(envelopeArb, { maxLength: 300 })` with clustered timestamps, `fc.nat()` positions, `fc.constantFrom(0.5, 1, 2, 4)`.

### Property 79: Stitch_Lab tool invocations
*For any* build target in `{local, cloud}`, mode, and sequence of tool invocations, the Tool_Context the ToolInvoker passes has no Priority_Effect and a denylist equal to `BASELINE_DENYLIST`, its mode is `replay` whenever the target is `cloud`, every confirmed remediation result is `simulated_approved` with `applied: false`, and each completed invocation pushes one `agent_reasoning` envelope with `source: "stitch-lab"` and the anchor timestamp into the Event_Pipeline.

**Validates: Requirements 17.13, 31.4, 31.6, 31.8**

**Framework:** fast-check — `fc.constantFrom("local", "cloud")`, `fc.array(fc.tuple(toolNameArb, validInputArb))`.

**Scripts**

### Property 80: Trace_Synthesizer determinism and validity
*For any* order of scenario execution and any pair of temporary output directories, two runs of the Trace_Synthesizer produce byte-identical files that equal the checked-in `pcie-downgrade.jsonl` and `thermal-throttle.jsonl`, every line decodes through `decode_line` to an envelope (never a warning), the first line is a Session_Start_Event with Provenance `synthesized`, and when an envelope construction is forced to raise `ValidationError`, no output file is written and the exit status is 1.

**Validates: Requirements 29.10, 29.11, 29.12, 29.13, 29.14**

**Framework:** hypothesis — `st.permutations(SCENARIOS)` and `st.text(alphabet="abcdef", min_size=1, max_size=8)` sub-directory names under `tmp_path`; `max_examples=5` because each example runs the synthesizer twice.

### Property 81: Fault_Injector argument bounds
*For any* values of `--mib`, `--duration`, `--workers`, `--ramp-steps`, `--ramp-interval`, and `--baseline`, any fake free-VRAM value, and any fake CPU count, the parsed `FaultRequest` is accepted iff every value is within its documented bounds (including `1 ≤ mib ≤ ⌊0.9 × free / MiB⌋` and `1 ≤ workers ≤ cpu_count`); every refusal exits with status 2, prints the permitted maximum for VRAM refusals, and records zero backend allocation calls and zero CPU_Worker starts.

**Validates: Requirements 15.2, 15.3, 16.2, 16.3**

**Framework:** hypothesis — `st.integers(-10, 10**6)` and `st.floats(allow_nan=True)` per flag, mocked VRAM backends and a mocked `multiprocessing` context recording calls.

### Property 82: Fault_Injector loopback URL and destination containment
*For any* `--daemon-url` string, the recorder accepts it iff its host is loopback by `ipaddress.ip_address(host).is_loopback` or equals `localhost`; *for any* `--trace-out` path (including `..` segments and symbolic links created in a temporary Incident_Trace_Directory), the request is accepted iff the fully resolved path is inside the directory; every refusal exits with status 2 before any connection attempt and before any allocation.

**Validates: Requirements 35.2, 35.3, 35.9**

**Framework:** hypothesis — `st.one_of(st.text(), url_strategy(hosts=st.one_of(st.ip_addresses(), st.from_regex(r"[a-z]{1,10}\.[a-z]{2,3}"), st.just("localhost"))))` and path segments from `st.lists(st.sampled_from(["..", ".", "a", "link"]))`.

**Static invariant checks**

These checks are not property-based. Each is one test that walks source files and fails on a violation.

- **S1 Tool_Core purity.** `packages/tool-core/test/purity.test.ts` walks the `src/` AST with the TypeScript compiler API and fails on Node.js built-in imports and on the forbidden globals listed in the Tool_Core section (Req 22.9, 36.3, 36.4, 36.5, 36.8, 36.10).
- **S2 No subprocess in the MCP_Server.** `mcp-server/test/no-subprocess.test.ts` fails if `mcp-server/src` imports `child_process` or `node:child_process` or references `exec`, `execFile`, `spawn`, or `fork` (Req 23.13, 24.11).
- **S3 Daemon subprocess discipline.** `daemon/tests/unit/test_static_invariants.py` walks the Python AST of `daemon/src` and fails on `shell=True`, `os.system`, `os.popen`, any `subprocess` import, or any `create_subprocess_exec`/`create_subprocess_shell` call outside `kernel_log.py` (Req 9.1, 15.8, 35.14).
- **S4 Parser purity.** The same test fails if a module in `necro_daemon/parsers/` imports `os`, `pathlib`, `io`, `subprocess`, `socket`, `psutil`, or `pynvml`, or calls `open` (Req 10.2).
- **S5 Daemon write discipline.** The same test fails on write-mode `open`, `Path.write_text`, `Path.write_bytes`, `os.replace`, `os.rename`, or `os.remove` in `daemon/src` outside `trace_writer.py`, `synth/`, and `fault/` (Req 10.8).
- **S6 `model_construct` ban.** The existing grep test over `daemon/src` (Req 11.9).
- **S7 NVML pairing.** The same test fails if any `nvmlInit` call in `daemon/src` is outside `NvmlAdapter.session` and the Fault_Injector free-VRAM helper, or is not followed by a `try` whose `finally` calls the guarded shutdown (Req 6.1, 15.7).
- **S8 Single TypeScript schema mirror.** `mcp-server/test/schema-source.test.ts` and `stitch-lab/src/schema-source.test.ts` fail if their `src/` declares a Zod object with a `schema_version` key or imports envelope schemas from anywhere other than `@necro-kernel/tool-core` (Req 1.9).
- **S9 No direct telemetry in the MCP_Server.** `mcp-server/test/no-direct-telemetry.test.ts` fails if `mcp-server/src` contains the strings `/proc`, `/sys`, or `nvml` (Req 17.8).
- **S10 JSON Schema drift.** The existing pytest that regenerates `schemas/event-envelope.schema.json` and compares bytes (Req 1.8).

## Error Handling

Every failure produces one of four structured reports: a Warning_Event (same Event_Envelope schema in SSE, JSONL, and the Stitch_Lab), a JSON-RPC error, a structured tool error (`ToolErrorCode`), or a standard-error message with a documented exit code. Warning sources and paths use the `WarningSource` values and the `source_path` conventions defined in Data Models.

| Failure | Detected by | Reported as | Behavior |
|---|---|---|---|
| `pynvml` cannot be imported | `load_nvml()` (`ImportError` → `NvmlUnavailable`) | Warning `source_unavailable`, source `nvml` | Non-NVML sources keep sampling; initialization is retried every 30 s; no `gpu_*` events meanwhile (Req 6.7, 6.8). |
| No driver, or `nvmlInit` raises | `NvmlAdapter.session()` raises `NvmlUnavailable` before `yield` | Warning `source_unavailable` | Same as above. `nvmlShutdown` is not called because initialization failed. |
| GPU lost | `NvmlSession.sample` sees `NVML_ERROR_GPU_IS_LOST` (15) and returns `gpu_lost = True` | Warning `source_unavailable`, message `GPU lost; NVML shut down` | The sampling loop returns, the `with` block exits, guarded `nvmlShutdown()` runs in `finally`, and the 30 s retry resumes (Req 6.9). |
| NVML metric not supported | `NvmlFail` with code `NVML_ERROR_NOT_SUPPORTED` (3) | Warning `not_supported`, `source_path` `nvml:gpu<index>:<metric>` | Metric set to null; the rest of the payload is emitted; rate-limited (Req 6.5). |
| Other NVML query error | `NvmlFail` with any other code | Warning `os_error`, same `source_path` form | Metric set to null. If `uuid` or `name` fails, no `gpu_metrics` payload is built for that GPU this cycle. Other metrics and GPUs continue (Req 6.6). |
| NVML values violate invariants (`used > total`, utilization outside 0–100) | Pydantic validation in `normalize_gpu_metrics` | Warning `out_of_range` | No `gpu_metrics` payload for that GPU this cycle (Req 6.4). |
| More than 16 GPUs | `NvmlSession.sample(max_gpus=16)` | Warning `out_of_range`, rate-limited | The first 16 GPUs are sampled. |
| `nvmlShutdown` raises | `NvmlAdapter._guarded_shutdown` | Log record at warning level on standard error; no Warning_Event | Any exception already in flight propagates unchanged (Req 6.2). |
| `/sys/class/drm` missing, no `card<N>` entry, or a card lacks link files | `read_drm_cards` | Warning `source_unavailable`, source `drm` | Remaining cards and sources continue (Req 5.7). `inspect_pcie_bus` returns `status: "unavailable"` when no `pcie_link` exists at the anchor (Req 20.8). |
| DRM link file unreadable | `read_or_warning` | Warning `not_found`, `permission_denied`, or `os_error` with the sysfs path | The field is reported as unknown (null); the `pcie_link` event is still emitted with the other fields (Req 5.6). |
| DRM link value corrupt | `parse_link_speed`, `parse_link_width` | Warning `empty`, `decode_error`, `malformed`, or `out_of_range` with the sysfs path | Field null; `inspect_pcie_bus` classifies the card `unknown` (Req 5.6, 20.7). `Unknown` or `Unknown speed` → null with no warning (Req 5.4). |
| `/proc/loadavg` or `/proc/meminfo` missing, unreadable, or I/O error | `read_or_warning` | Warning `not_found`, `permission_denied`, or `os_error` with the path | No `system_load` or `memory` event this cycle; the cycle continues with the next source (Req 10.3). |
| `/proc` content corrupt or undecodable | `parse_loadavg`, `parse_meminfo` | Warning `decode_error`, `empty`, `malformed`, or `out_of_range` | Same as above (Req 3.3, 4.5). |
| Process exits during sampling | `psutil.NoSuchProcess`; `not_found` reading `/proc/<pid>/stat` | No warning for the dropped process | The process is dropped from `processes` (Req 8.8). A GPU process whose PID is gone gets state `absent` (Req 8.4). An unreadable stat file gives `is_kernel_thread: null`, which the Renice_Tool refuses as `kernel_thread_unknown`. |
| psutil access denied | `psutil.AccessDenied` in the psutil reader | No warning; field-level unknowns | Affected fields are null or state `unknown`; GPU processes keep their NVML data (Req 8.5); `exe` is null (Req 8.9). |
| `journalctl` not found | `shutil.which("journalctl")` returns `None` | Warning `source_unavailable`, source `journal` | Next poll in 10 s (Req 9.5). `audit_kernel_throttling` reports the kernel log section `unavailable` with this message (Req 22.8). |
| `journalctl` exceeds 2 s | `asyncio.wait_for` timeout | Warning `timeout` | `proc.kill()`, then `await proc.wait()`; next poll in 10 s (Req 9.4). |
| `journalctl` exits non-zero | Return code | Warning `permission_denied` if standard error matches `/permission\|insufficient\|not permitted\|access denied/i`, else `os_error`; message is the first 512 characters of standard error | No `kernel_log` event for this poll (Req 9.6). |
| `journalctl` exits 0 with a permission hint | Standard-error pattern | Warning `permission_denied` | Standard output entries are still parsed. |
| `journalctl` output over 1 MiB | Output cap | Warning `malformed` | Output beyond the cap is discarded. |
| Journal entry malformed or undecodable | `parse_journal_json` | Warning `malformed` or `decode_error` per entry | The entry is skipped; valid entries are kept (Req 9.7). |
| Trace_File open, rotation, or write fails | `TraceWriter.open`, `TraceWriter.write` (`OSError`) | Warning `os_error`, source `trace_writer` | Recording stops for the rest of the session; SSE and `/snapshot` continue (Req 13.6). |
| Trace_File size limit reached | `TraceWriter.write` pre-check against `trace_max_bytes` | Warning `trace_limit` | Recording stops; streaming continues (Req 13.5). |
| Sampling cycle overruns | `TickScheduler.after_cycle` reports `skipped > 0` | Warning `overrun`, source `collector` | Missed ticks are skipped; the next cycle starts at the next scheduled tick (Req 10.4). |
| Slow SSE client | `ClientQueue.push` on a full queue | Client-scoped Warning `backpressure` (source `sse`, scope `client`, no SSE `id`) | The oldest pending event is dropped; one notice precedes the next delivered event; other clients are unaffected (Req 11.8). |
| Invalid or too-old `Last-Event-ID` | `/events` handler and `Hub.replay_after` returning `None` | Client-scoped Warning `backpressure` | After the Session_Start_Event, the client continues with live events (Req 11.5). |
| Non-`GET` request to `/events` or `/snapshot` | `MethodGuard` | HTTP `405`, `Allow: GET` | No state change (Req 12.4). |
| Daemon request with a bad `Host` header | `HostGuard` | HTTP `403` | Request rejected. |
| Cross-origin request from an origin outside the allowlist | `CorsAllowlist` | No CORS headers | The browser blocks the response read (Req 11.10). |
| Invalid Daemon environment | `DaemonConfig.from_environ` raises `ConfigError` | Standard error `{"error":"invalid_config","issues":[{"variable","message"}]}`, exit 2 | Exits before creating the app or binding the port (Req 14.2). |
| Invalid MCP environment (bad `REPLAY_MODE`, missing `TRACE_PATH`, non-loopback `DAEMON_URL`, `MCP_HTTP_HOST` other than `127.0.0.1`, invalid `NECRO_CRITICAL_PROCESSES` entry) | `loadConfig` (`McpEnvSchema.safeParse`) | Standard error `{"error":"invalid_config","issues":[...]}`, exit 2 | Exits before any transport is opened (Req 17.2, 17.12, 18.8). |
| Streamable HTTP request with a bad `Host` or `Origin` | Host and Origin guards in `transport/http.ts` (plus SDK DNS-rebinding options) | HTTP `403` | Request rejected; the server and other sessions stay open (Req 18.9, 18.10). |
| Frame is not valid UTF-8 or not valid JSON | `classifyFrame` | JSON-RPC `-32700`, id `null` | Transport stays open (Req 18.3). |
| Valid JSON that is not JSON-RPC 2.0 (including batch arrays) | `classifyFrame` | JSON-RPC `-32600`; id copied when it is a string, a safe integer, or `null` | Transport stays open (Req 18.4). |
| Request for an unregistered method | `classifyFrame` (`knownRequestMethods`) | JSON-RPC `-32601` with the request id | Transport stays open (Req 18.5). An invalid or unknown notification is dropped and logged to standard error. |
| Frame larger than 1 MiB | stdio: `LineBuffer` emits `oversized`; HTTP: body read cap | stdio: JSON-RPC `-32600`, message `frame exceeds 1048576 bytes`, id `null`; HTTP: status `413` with that JSON-RPC error | The frame is discarded (the HTTP body is drained); transport stays open (Req 18.6). |
| Unregistered tool name in `tools/call` | `invokeTool` | Tool error `unknown_tool` (`isError: true`) | No Reasoning_Trace_Event; logged to standard error (Req 18.5). |
| Tool input fails Zod validation | `invokeTool` `safeParse` | Tool error `validation_error` with `issues: [{ path, message }]` | Reasoning_Trace_Event with status `error` and `input: null` (Req 19.4, 26.1). |
| Handler throws, or result fails the output schema | `invokeTool` `try/catch` and output `safeParse` | Tool error `internal_error` with the message | Nothing is rethrown; transport stays open (Req 19.5, 19.6). |
| No anchor, or a required kind is missing at the anchor | `resolveAnchor` returns `null`; empty view lookups | Tool error `telemetry_unavailable` | `audit_kernel_throttling` reports missing sections as `unavailable` instead of failing when at least one of its kinds exists (Req 19.11, 22.8). |
| Renice target absent at the anchor | Renice_Tool step 2 | Tool error `process_not_found` | No Priority_Effect call (Req 24.5). |
| Renice target is a Critical_Process | Renice_Tool critical checks | Tool error `critical_process` with `matched_rule` | No Priority_Effect call (Req 24.6). |
| Renice target's snapshot nice is null | Renice_Tool step 4 | Tool error `current_nice_unknown` | No Priority_Effect call. |
| Requested nice below current nice (snapshot or live) | Renice_Tool step 4 and the live `getNice` re-check | Tool error `priority_raise_not_allowed` | `setNice` is not called (Req 24.7). |
| Process vanished during live renice | Priority_Effect returns `process_not_found` (`ESRCH`) | Tool error `process_not_found` | Transport stays open (Req 24.10). |
| Permission denied during live renice | Priority_Effect returns `permission_denied` (`EPERM`, `EACCES`) | Tool error `permission_denied` | Transport stays open (Req 24.10). |
| Other OS error during live renice | Priority_Effect returns `os_error` | Tool error `internal_error` with the OS message | `ToolErrorCode` has no `os_error`, so the Renice_Tool maps it to `internal_error`. |
| Read-back nice differs from the requested value | Second `getNice` | Tool error `readback_mismatch` with the read-back value in the message | The result is never `applied: true`; the operator checks the process manually. |
| Invalid trace line in the Python Trace_Reader | `decode_line` | Local Warning (source `trace_reader`, `source_path` `line`, `line_no`): `empty`, `decode_error`, `malformed` (including lines over 1 MiB) | Reading continues with the next line (Req 2.5). |
| Invalid SSE message or trace line in the MCP_Server | `LiveSource` (`decodeSseData`), `ReplaySource` (Tool_Core Trace_Reader) | Local Warning, source `sse_client` or `trace_reader`, retained among the last 512 local warnings and exposed by `localWarnings()` | The input is not added to the EventStore (Req 17.7). |
| Invalid SSE message or trace line in the Stitch_Lab | Event_Pipeline (Tool_Core `decodeSseData` and Trace_Reader) | Local warning entry with the line number or SSE id and the Zod issue summary | Skipped and displayed as a warning row; rendering continues (Req 28.3). |
| Unsupported schema major version | Version probe in every Trace_Reader | Local Warning `unsupported_version` | The line is skipped; reading continues (Req 2.6). |
| Local Trace_File over 50 MiB or 200000 lines | Incident_Replay_Selector (size before reading; `0x0A` count before decoding) | UI error naming the exceeded limit | The file is refused; the current replay is unchanged (Req 29.3). |
| Daemon SSE connection lost (MCP_Server) | `LiveSource` fetch error or stream end | Log line on standard error | Reconnect after `min(30, 2^attempt)` s starting at 1 s, with `Last-Event-ID`; tools keep evaluating retained events; a new `session_id` clears them (Req 17.4). |
| Daemon SSE connection lost (Stitch_Lab) | `EventSource` `error` | ConnectionStatus `disconnected` | The adapter closes the `EventSource` and reconnects with the same backoff (Req 28.7). |
| Recorder URL not loopback, or destination outside the Incident_Trace_Directory | URL host check; `dest.resolve().is_relative_to(traces_dir.resolve())` | Standard-error message, exit 2 | Before any connection and any allocation (Req 35.3, 35.9). |
| Recorder cannot reach the Daemon, or no Session_Start_Event within 5 s | `HTTPConnection(..., timeout=5)` | Standard-error message, exit 2 | No allocation (Req 35.4). |
| Recorder receives an invalid SSE message | `decode_line` | Standard-error warning naming the SSE id | No line is written for that message (Req 35.7). |
| Recording interrupted by connection loss, write error, or exception | Recorder thread | Standard-error message, exit 4 | The fault is released in `finally`, the temp file is deleted, and the destination is unchanged (Req 35.13). |
| `SIGINT` or `SIGTERM` during injection | Signal handlers set a `threading.Event` | Exit 130 or 143 | VRAM released within 2 s; during recording the temp file is deleted; CPU_Workers get `SIGTERM`, then `SIGKILL` after 2 s (Req 15.6, 16.5). |
| VRAM amount out of bounds, or NVML unavailable for the bound check | `FaultRequest` validation against free VRAM | Standard error with the permitted maximum, exit 2 | No allocation (Req 15.3). |
| No VRAM_Backend available | `auto` backend selection | Standard error listing each backend and the reason it failed, exit 3 | No allocation (Req 15.5). |
| Allocation fails after start | Backend error | Standard-error message, exit 4 | Chunks already allocated are released in `finally` (Req 15.6). |
| CPU worker count or duration out of range, or a flag that does not apply to the mode | `FaultRequest` validation | Standard-error message, exit 2 | No CPU_Worker is started (Req 16.3). |
| Synthesized envelope fails validation | Pydantic constructors in `necro_daemon.synth` | Standard-error message, exit 1 | No output file is written for any scenario (Req 29.13). |

### Principles

- **Catch narrowly.** Code catches named exception types (`FileNotFoundError`, `PermissionError`, `OSError`, `UnicodeDecodeError`, `ValidationError`, `ValueError`, `NVMLError`, `psutil.NoSuchProcess`, `psutil.AccessDenied`, `asyncio.TimeoutError`). The only broad handlers are `NvmlAdapter._guarded_shutdown`, which logs the exception, and the `invokeTool` `try/catch`, which converts it to `internal_error`.
- **Never swallow silently.** No bare `except:` and no empty `catch {}`. Every handler produces a Warning_Event, a structured error, or a log line.
- **Never crash the stream or the transport.** Each source fails in isolation inside a sampling cycle. Frame_Guard runs before the SDK sees a frame. Tool errors are tool results, not exceptions.
- **NVML shutdown is lexical and guarded.** Every successful `nvmlInit` is paired with a `finally` that calls the guarded shutdown, and a shutdown failure never masks an exception in flight.
- **Remediation fails closed.** Unknown kernel-thread status, unknown identity, unknown current nice, and read-back mismatch all refuse or report instead of guessing. No path writes a file or runs a subprocess.
- **Startup errors fail fast.** Invalid configuration exits with status 2 before any port is bound or transport is opened.

## Testing Strategy

### Test layout

```
daemon/tests/
├── conftest.py                 # hypothesis profiles, fake pynvml injection, fixture-root helpers
├── strategies.py               # model-driven strategies for every payload and envelope kind
├── unit/                       # example-based tests and static invariant checks
├── property/                   # hypothesis property tests (one file per module under test)
├── conformance/                # Schema_Conformance_Suite: fixtures and generated corpus
└── fixtures/
    ├── proc/                   # loadavg, meminfo, <pid>/stat variants (valid, empty, truncated, corrupt)
    └── sys/class/drm/          # card0, card1, card0-DP-1, cards missing link files, "Unknown speed"
packages/tool-core/test/        # vitest + fast-check; arbitraries.ts; purity.test.ts; incident tests
mcp-server/test/                # vitest + fast-check; transport, config, registry, sources
stitch-lab/src/**/*.test.ts(x)  # vitest + fast-check next to the modules they test
schemas/fixtures/               # hand-written valid/invalid lines and manifest.json
schemas/generated/corpus.jsonl  # hypothesis-generated cross-language corpus (checked in)
```

Tool_Core tests use a separate `tsconfig.test.json` that includes Node.js types, because the tests read fixture files. The purity check (S1) scans `src/` only.

### Property-based testing configuration

**hypothesis.** `daemon/tests/conftest.py` registers two profiles and loads the one named by `HYPOTHESIS_PROFILE` (default `dev`). The value is checked against the two names, and any other value stops the run with `pytest.UsageError`.

```python
settings.register_profile("ci", derandomize=True, max_examples=200, deadline=None, print_blob=True)
settings.register_profile(
    "dev", max_examples=100, deadline=None, print_blob=True,
    database=DirectoryBasedExampleDatabase(Path(__file__).parents[1] / ".hypothesis" / "examples"),
)
```

- The `ci` profile is deterministic: `derandomize=True` derives the seed from the test function, so CI does not depend on database contents.
- The `dev` profile keeps failing examples in `daemon/.hypothesis/` for local replay.
- Every failure found locally or in CI (where `print_blob` prints a reproduction blob) is copied into the test as an explicit `@example(...)`. These examples run under every profile and are the committed regression record (Req 34.2).
- NVML is mocked by a fake module injected as `sys.modules["pynvml"]` in a fixture, implementing the `NvmlModule` protocol with configurable return values and errors. psutil is replaced by a fake process sampler, and `journalctl` by a fake runner that patches `asyncio.create_subprocess_exec` in `kernel_log.py`. Tests need no GPU, no driver, no running Daemon, and no network beyond loopback servers they start themselves on ephemeral ports (Req 34.1).
- For testability, the Collector takes its reader roots, NVML loader, process sampler, journal runner, and monotonic clock as constructor arguments with production defaults.

**fast-check.** Each package has a vitest setup file (`vitest.setup.ts`) that calls `fc.configureGlobal({ seed, numRuns })`. `seed` comes from `FC_SEED` and `numRuns` from `FC_NUM_RUNS`; both are checked against `^[0-9]{1,10}$` and default to `20250101` and `200`. CI uses the defaults, so every run generates the same values (Req 34.3). When a property fails, fast-check prints the `seed` and `path`; the fix commits a regression test in the same file that calls `fc.assert(property, { seed, path, endOnFailure: true })`.

- The Priority_Effect in tests is a `vi.fn()`-backed object, so no test changes a real process priority (Req 34.5).
- `node:fs`, `node:fs/promises`, and `node:child_process` are replaced with `vi.mock` in the MCP_Server remediation tests, and the tests assert zero calls (Req 33.4).
- `GuardedStdioTransport` accepts injected readable and writable streams (defaulting to `process.stdin` and `process.stdout`), and the HTTP server factory accepts port `0`, so transport tests run on in-memory streams and ephemeral loopback ports.

### Commands

- Daemon: `uv run --project daemon pytest -q` (CI sets `HYPOTHESIS_PROFILE=ci`).
- TypeScript: `npm test --workspaces`; every package's `test` script is `vitest --run`. Watch mode is never used (Req 34.4).

### Cross-language conformance

The Schema_Conformance_Suite has two inputs, both checked by both languages (Property 37):

1. **Hand-written fixtures** in `schemas/fixtures/`, with outcomes in `manifest.json`. pytest uses `EVENT_ADAPTER.validate_json`, vitest uses `EventEnvelopeSchema.safeParse(JSON.parse(line))`, and a third check fails if the manifest and the files disagree.
2. **Generated corpus** `schemas/generated/corpus.jsonl`. Each line is `{"expect": "accept" | "reject", "line": "<envelope line>"}`. It is produced by `daemon/tests/conformance/test_generated_corpus.py` with the `ci` profile when `NECRO_WRITE_CORPUS=1` is set, and committed. In normal runs the pytest re-checks every recorded outcome against Pydantic and checks that every Event_Kind and every mutation operator appears at least once; `packages/tool-core/test/conformance.test.ts` checks every line against Zod. Because the file is checked in, a schema change in either language fails CI until both sides agree again (Req 1.8). A Hypothesis upgrade does not break CI: regeneration is an explicit maintainer step.

Lines with unpaired surrogate escapes are excluded from both inputs, as documented in `manifest.json`.

### Incident trace tests

- `daemon/tests/unit/test_incident_traces.py` decodes every line of every Incident_Trace with the Python Trace_Reader, fails on any warning, and checks that the first line is a Session_Start_Event whose Provenance matches the file (`recorded` for `vram-spike.jsonl`, `synthesized` for the other two) (Req 29.6, 29.9, 29.10).
- `packages/tool-core/test/incidents.test.ts` reads `stitch-lab/public/traces/anchors.json`, builds an EventStore from each trace, invokes the documented tool at the documented `at_sequence`, and checks the expected flag, classification, or finding (Req 29.7).
- **`vram-spike.jsonl` placeholder.** The test is strict and is expected to fail until the real recording is committed. It first asserts that the file exists and its Session_Start_Event has `provenance: "recorded"`, then that the anchor in `anchors.json` produces a `runaway` flag. With the placeholder anchor `0`, the anchor resolves to no hardware event and the tool returns `telemetry_unavailable`, so the test fails with a message telling the maintainer to run `inject_fault.py --record-traces` and `find-anchor`. It is not marked `test.fails` or skipped: `test.fails` would report success while the trace is missing and then fail once it is fixed, and a skip would hide the gap. CI stays red until the recorded trace and its anchor are committed.
- `daemon/tests/property/test_synth_props.py` (Property 80) compares fresh synthesizer output with the checked-in files (Req 29.14).

### Build checks

- `VITE_DEPLOY_TARGET=cloud npm run build -w stitch-lab` must succeed.
- `stitch-lab/src/build/cloud-bundle.test.ts` runs a cloud build with Vite's JavaScript `build()` API into a temporary directory and fails if any emitted text file (`.js`, `.css`, `.html`, `.json`, `.map`) contains `127.0.0.1`, `localhost`, `[::1]`, or `:8765` (Req 31.3). There is no allowlist: a match from a dependency must be reviewed and removed.
- `stitch-lab/src/theme/tokens.test.ts` recomputes every contrast ratio (Req 27.2).

### Example-based and integration tests

Requirements whose behavior is a fixed scenario are covered by example tests:

| Area | Test file | Requirements |
|---|---|---|
| Collector wiring, cpu count, NVML 30 s retry with a fake clock | `daemon/tests/unit/test_collector.py` | 3.4, 6.3, 6.8 |
| psutil reader with a fake psutil | `daemon/tests/unit/test_psutil_reader.py` | 8.3, 8.5, 8.8, 8.9 |
| Kernel_Log_Collector argument array, polling, timeout, missing executable, non-zero exit | `daemon/tests/unit/test_kernel_log.py` | 9.1, 9.2, 9.4, 9.5, 9.6 |
| HTTP binding constant, ping interval, CORS allowlist, `/snapshot` content | `daemon/tests/unit/test_http_app.py` | 11.1, 11.6, 11.10, 12.1 |
| Trace rotation naming and per-line flush | `daemon/tests/unit/test_trace_writer.py` | 13.3, 13.4 |
| DaemonConfig defaults | `daemon/tests/unit/test_config.py` | 14.4 |
| Fault_Injector VRAM and CPU flows with fake backends and a fake Daemon on `127.0.0.1` | `daemon/tests/unit/test_fault_vram.py`, `test_fault_cpu.py`, `test_fault_recorder.py` | 15.1, 15.4–15.8, 16.1, 16.4–16.6, 35.1, 35.4–35.8, 35.10–35.14 |
| Tool_Registry `tools/list` metadata and the five registered tools; Tool_Context construction per mode | `mcp-server/test/registry.test.ts` | 19.1, 19.2, 36.11 |
| Reasoning Trace_File recording | `mcp-server/test/reasoning-file.test.ts` | 26.5 |
| Stitch_Lab layout, panes, warning style, mode and Provenance display (rendered with `react-dom/server`, no added dependency) | `stitch-lab/src/components/*.test.tsx` | 27.1, 27.3–27.7, 29.1, 29.8, 31.1, 31.5 |
| Console_Pane approval logic (approve resends identical arguments with `confirm: true`, reject sends nothing), kept in pure functions next to the component | `stitch-lab/src/components/console-pane.test.ts` | 30.1–30.8 |
| Mode switch and live adapter backoff | `stitch-lab/src/pipeline/live-adapter.test.ts` | 28.6, 28.7 |
| Local file limits and browser-only reading | `stitch-lab/src/components/incident-replay-selector.test.ts` | 29.2, 29.3 |
| Cloud judge flow on each Incident_Trace through Tool_Core and the Event_Pipeline | `stitch-lab/src/judge-flow.test.ts` | 31.2, 31.7 |

### CI outline

`.github/workflows/ci.yml` (GitHub Actions):

```yaml
jobs:
  daemon:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v5
      - run: uv sync --project daemon --locked
      - run: uv run --project daemon pytest -q
        env: { HYPOTHESIS_PROFILE: ci }
  node:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci
      - run: npm test --workspaces            # vitest --run in tool-core, mcp-server, stitch-lab
      - run: npm run build -w stitch-lab
        env: { VITE_DEPLOY_TARGET: cloud }
  synth-drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v5
      - run: uv sync --project daemon --locked
      - run: uv run --project daemon python scripts/synthesize_traces.py --out-dir "$RUNNER_TEMP/traces"
      - run: |
          cmp "$RUNNER_TEMP/traces/pcie-downgrade.jsonl" stitch-lab/public/traces/pcie-downgrade.jsonl
          cmp "$RUNNER_TEMP/traces/thermal-throttle.jsonl" stitch-lab/public/traces/thermal-throttle.jsonl
```

The cloud bundle scan runs inside `npm test` (it builds into a temporary directory), and the explicit cloud build step checks that the deployable artifact builds. Action versions are pinned at implementation.

### Property and check index

| Property | Test file |
|---|---|
| 1, 2, 3 | `daemon/tests/property/test_loadavg_props.py` |
| 4, 5, 6 | `daemon/tests/property/test_meminfo_props.py` |
| 7, 8, 9, 10 | `daemon/tests/property/test_drm_props.py` |
| 11, 12 | `daemon/tests/property/test_proc_stat_props.py` |
| 13, 14, 15 | `daemon/tests/property/test_nvml_normalize_props.py` |
| 16 | `daemon/tests/property/test_processes_payload_props.py` |
| 17, 18 | `daemon/tests/property/test_throttle_props.py` |
| 19, 20 | `daemon/tests/property/test_journal_props.py` |
| 21 | `daemon/tests/property/test_sse_parser_props.py` |
| 22, 23, 24 | `daemon/tests/property/test_codec_props.py` |
| 25 | `daemon/tests/property/test_sse_format_props.py` |
| 26, 29 | `daemon/tests/property/test_emitter_props.py` |
| 27, 28 | `daemon/tests/property/test_hub_props.py` |
| 30 | `daemon/tests/property/test_snapshot_health_props.py` |
| 31 | `daemon/tests/property/test_http_method_guard_props.py` |
| 32 | `daemon/tests/property/test_scheduler_props.py` |
| 33 | `daemon/tests/property/test_collector_props.py` |
| 34 | `daemon/tests/property/test_nvml_adapter_props.py` |
| 35 | `daemon/tests/property/test_trace_writer_props.py` |
| 36 | `daemon/tests/property/test_config_props.py` |
| 37 | `daemon/tests/conformance/test_generated_corpus.py`, `daemon/tests/conformance/test_fixtures.py`, `packages/tool-core/test/conformance.test.ts` |
| 38 | `packages/tool-core/test/u64.property.test.ts` |
| 39 | `packages/tool-core/test/trace-reader.property.test.ts` |
| 40 | `packages/tool-core/test/encode.property.test.ts` |
| 41 | `packages/tool-core/test/store.property.test.ts` |
| 42 | `packages/tool-core/test/determinism.property.test.ts` |
| 43 | `packages/tool-core/test/anchor.property.test.ts` |
| 44 | `packages/tool-core/test/invoke.property.test.ts` |
| 45 | `packages/tool-core/test/diagnostic-inputs.property.test.ts` |
| 46, 47, 48 | `packages/tool-core/test/inspect-pcie-bus.property.test.ts` |
| 49, 50, 51 | `packages/tool-core/test/trace-vram-hogs.property.test.ts` |
| 52, 53 | `packages/tool-core/test/audit-kernel-throttling.property.test.ts` |
| 54, 55 | `packages/tool-core/test/renice-inputs.property.test.ts` |
| 56 | `packages/tool-core/test/remediation-confirm.property.test.ts` |
| 57 | `mcp-server/test/remediation-no-change.property.test.ts` |
| 58 | `packages/tool-core/test/remediation-simulated.property.test.ts` |
| 59 | `packages/tool-core/test/renice-apply.property.test.ts` |
| 60 | `packages/tool-core/test/renice-refusal.property.test.ts` |
| 61 | `packages/tool-core/test/denylist.property.test.ts` |
| 62, 63, 64 | `packages/tool-core/test/systemd-override.property.test.ts` |
| 65, 66 | `mcp-server/test/config.property.test.ts` |
| 67 | `mcp-server/test/frame-guard.property.test.ts` |
| 68 | `mcp-server/test/line-buffer.property.test.ts` |
| 69 | `mcp-server/test/stdio-transport.property.test.ts` |
| 70 | `mcp-server/test/http-transport.property.test.ts` |
| 71 | `mcp-server/test/sse-parser.property.test.ts` |
| 72 | `mcp-server/test/live-source.property.test.ts` |
| 73 | `mcp-server/test/replay-source.property.test.ts` |
| 74 | `mcp-server/test/reasoning-bus.property.test.ts` |
| 75 | `mcp-server/test/tool-parity.property.test.ts` |
| 76, 77 | `stitch-lab/src/pipeline/event-pipeline.test.ts` |
| 78 | `stitch-lab/src/pipeline/replay-player.test.ts` |
| 79 | `stitch-lab/src/tools/invoker.test.ts` |
| 80 | `daemon/tests/property/test_synth_props.py` |
| 81, 82 | `daemon/tests/property/test_fault_args_props.py` |
| S1 | `packages/tool-core/test/purity.test.ts` |
| S2 | `mcp-server/test/no-subprocess.test.ts` |
| S3, S4, S5, S7 | `daemon/tests/unit/test_static_invariants.py` |
| S6 | `daemon/tests/unit/test_no_model_construct.py` |
| S8 | `mcp-server/test/schema-source.test.ts`, `stitch-lab/src/schema-source.test.ts` |
| S9 | `mcp-server/test/no-direct-telemetry.test.ts` |
| S10 | `daemon/tests/unit/test_json_schema_drift.py` |
