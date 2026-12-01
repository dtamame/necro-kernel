# Requirements Document

## Introduction

`necro-kernel` is an observability system that connects low-level Linux kernel and NVIDIA GPU telemetry to an MCP (Model Context Protocol) control room. It has three components that communicate only through a Server-Sent Events (SSE) stream, a versioned JSONL trace format, and MCP JSON-RPC:

1. **Daemon (`daemon/`, Python 3.12+):** reads `/proc`, `/sys/class/drm`, NVML (`nvidia-ml-py`), `psutil`, and the kernel journal (read-only). The Daemon publishes Pydantic v2 validated events on `http://127.0.0.1:8765/events`, serves the latest state on `/snapshot`, and optionally records events to `traces/latest.jsonl`. A separate fault-injection CLI (`scripts/inject_fault.py`) creates bounded VRAM or CPU pressure on demand.
2. **MCP Server (`mcp-server/`, TypeScript):** consumes Daemon events live, or a JSONL trace when `REPLAY_MODE=true`. The MCP Server exposes three read-only diagnostic tools and two human-in-the-loop remediation tools, all defined by Zod schemas, over the MCP stdio transport and the `@modelcontextprotocol/sdk` Streamable HTTP transport, which is bound only to `127.0.0.1`. The Daemon's own `/events` SSE endpoint is a separate interface and is unchanged.
3. **Stitch Lab (`stitch-lab/`, web):** a dark-mode dashboard with a raw telemetry pane and an MCP diagnostic and patch-approval pane on a shared timeline. The Stitch Lab includes an Incident Replay Selector with three bundled incident traces. In the public deployment the Stitch Lab runs the five tool handlers in the browser through the shared Tool Core package, so the deployment is fully static and works with no GPU, no Daemon, no MCP Server, and no localhost access.

The MCP Server and the Stitch Lab share one browser-compatible TypeScript package, Tool Core (`packages/tool-core/`), that holds the Event_Envelope Zod schemas, the TypeScript Trace_Reader, and the five tool handlers.

The steering documents `.kiro/steering/architecture.md` and `.kiro/steering/safety-and-testing.md` take priority over these requirements. The following decisions reconcile the user request with those documents:

- FastAPI is used for the Daemon HTTP layer because the user requested it explicitly. The Daemon binds to `127.0.0.1:8765` only.
- Kernel log warnings (`journalctl -k`) are collected by the Daemon, not the MCP Server, so that `audit_kernel_throttling` stays deterministic and reproducible from a trace.
- `generate_systemd_override` never executes `systemctl` and never writes to the filesystem, even with `confirm: true`. Confirmation returns a final approved artifact for a human to apply.
- In Replay Mode, remediation tools never change the host. Confirmation produces a simulated approval recorded as a Reasoning_Trace_Event.
- `renice_rogue_process` only lowers process priority (requested nice greater than or equal to the current nice, within `0..19`).
- The MCP_Server uses the SDK's Streamable HTTP transport in place of the older MCP SSE transport named in the architecture steering document. The Streamable HTTP transport can stream responses as SSE, and it binds only to `127.0.0.1` with no exception.
- Tool_Core adds a top-level `packages/tool-core/` directory that the architecture steering layout does not list. Tool_Core is shared code with no runtime state, so the three components still communicate only through the SSE stream, the JSONL trace format, and MCP JSON-RPC. Tool_Core holds the single TypeScript mirror of the canonical Pydantic event schema.

## Glossary

- **Daemon**: The Python 3.12+ process in `daemon/` that collects telemetry and publishes Event_Envelopes. The Daemon is the only component that reads `/proc`, `/sys`, NVML, or the kernel journal for telemetry.
- **Collector**: The Daemon subsystem that runs one sampling cycle per Sampling_Interval and gathers data from every Telemetry_Source_Reader.
- **Telemetry_Source_Reader**: A Daemon I/O function that reads one raw source (`/proc/loadavg`, `/proc/meminfo`, a DRM sysfs file, NVML, `psutil`, or `journalctl`) and passes the raw text, bytes, or values to a Parser.
- **Parser**: A pure Daemon function that converts raw text, bytes, or NVML values into a validated Pydantic v2 model or a Warning_Event. Parsers include the Loadavg_Parser, Meminfo_Parser, DRM_Parser, NVML_Normalizer, Throttle_Decoder, Kernel_Log_Parser, and Trace_Reader.
- **Loadavg_Parser**: The Parser for `/proc/loadavg` content.
- **Meminfo_Parser**: The Parser for `/proc/meminfo` content.
- **DRM_Parser**: The Parser for `current_link_speed`, `current_link_width`, `max_link_speed`, and `max_link_width` content under `/sys/class/drm/card<N>/device/`.
- **NVML_Adapter**: The Daemon module that owns the NVML lifecycle (`nvmlInit` / `nvmlShutdown`) and performs NVML queries.
- **NVML_Normalizer**: The Parser that converts raw NVML query results into validated GPU models.
- **Throttle_Decoder**: The Parser that converts an NVML clock throttle (clock event) reasons bitmask into a list of Throttle_Flags and back.
- **Throttle_Flag**: A human-readable name for one bit of the NVML throttle reasons bitmask (for example `HW_THERMAL_SLOWDOWN`), or an `UNKNOWN_BIT` entry carrying the numeric value of an unrecognized bit.
- **Kernel_Log_Collector**: The Daemon module that runs `journalctl` as a read-only subprocess with an argument array and `shell=False`.
- **Kernel_Log_Parser**: The Parser that converts `journalctl` output into validated kernel log entry models.
- **Event_Envelope**: The single versioned Pydantic v2 event schema shared by SSE events and JSONL trace lines. The Event_Envelope contains a schema version, a session identifier, an emitting source, a sequence number, an explicit UTC timestamp, an event kind, and a kind-specific payload. The Daemon Pydantic v2 models are canonical. Tool_Core holds the single TypeScript Zod mirror, which the MCP_Server and the Stitch_Lab both use.
- **Event_Kind**: The discriminator field of an Event_Envelope. Event_Kinds include `session_start`, `system_load`, `memory`, `pcie_link`, `gpu_metrics`, `gpu_processes`, `processes`, `kernel_log`, `warning`, and `agent_reasoning`.
- **Session_Start_Event**: The Event_Envelope with Event_Kind `session_start` that begins every Daemon session and every Trace_File. The payload carries the Daemon version, Sampling_Interval, Daemon process ID, logical CPU count, and trace Provenance.
- **Warning_Event**: An Event_Envelope with Event_Kind `warning`. The payload carries the affected source, the source path, an error kind (`not_found`, `permission_denied`, `os_error`, `decode_error`, `empty`, `malformed`, `out_of_range`, `not_supported`, `source_unavailable`, `timeout`, `overrun`, `backpressure`, `unsupported_version`, or `trace_limit`), and a message of at most 512 characters.
- **Event_Codec**: The Daemon serializer and parser that converts Event_Envelopes to and from single-line JSON text.
- **Trace_File**: A JSONL file with one Event_Envelope per line, beginning with a Session_Start_Event. The default live recording path is `traces/latest.jsonl`.
- **Trace_Writer**: The Daemon module that appends Event_Envelopes to the Trace_File.
- **Trace_Reader**: The Parser that converts Trace_File lines into Event_Envelopes or Warning_Events. Two implementations exist: the Python Trace_Reader in the Daemon, and the TypeScript Trace_Reader in Tool_Core, which the MCP_Server and the Stitch_Lab share.
- **SSE_Endpoint**: The Daemon HTTP endpoint `GET http://127.0.0.1:8765/events` that streams Event_Envelopes.
- **Snapshot_Endpoint**: The Daemon HTTP endpoint `GET http://127.0.0.1:8765/snapshot` that returns the latest state and health.
- **Daemon_Config**: The Pydantic v2 model that validates Daemon environment variables and configuration.
- **Sampling_Interval**: The fixed period between Collector sampling cycles, in milliseconds.
- **Event_Ring_Buffer**: The bounded in-memory buffer of the most recent Event_Envelopes held by the Daemon.
- **Fault_Injector**: The CLI utility `scripts/inject_fault.py` that creates bounded VRAM pressure or bounded CPU load for demonstrations, and that can record the resulting Daemon events as an Incident_Trace with its `--record-traces` option.
- **VRAM_Backend**: The GPU memory allocation method used by the Fault_Injector: PyTorch, CuPy, or raw CUDA through `ctypes`.
- **CPU_Worker**: A child process started by the Fault_Injector that busy-loops on one CPU until a deadline.
- **MCP_Server**: The TypeScript process in `mcp-server/` built on `@modelcontextprotocol/sdk`.
- **MCP_Config**: The Zod schema that validates MCP_Server environment variables, including `REPLAY_MODE`, the trace path, the Streamable_HTTP_Transport bind address, and `NECRO_CRITICAL_PROCESSES`.
- **Streamable_HTTP_Transport**: The `@modelcontextprotocol/sdk` Streamable HTTP server transport used by the MCP_Server, which may stream responses as SSE. The MCP_Server binds it only to `127.0.0.1`.
- **Telemetry_Source**: The MCP_Server module that supplies Event_Envelopes to tools, from either the Daemon SSE_Endpoint (Live_Mode) or a Trace_File (Replay_Mode).
- **Live_Mode**: The MCP_Server and Stitch_Lab mode that consumes the Daemon SSE_Endpoint.
- **Replay_Mode**: The mode that consumes a Trace_File instead of the Daemon. For the MCP_Server, Replay_Mode is active when `REPLAY_MODE=true`.
- **Evaluation_Anchor**: The sequence number and timestamp of the latest hardware Event_Envelope that a tool invocation evaluates. Events after the Evaluation_Anchor are excluded from the evaluation.
- **Tool_Registry**: The MCP_Server module that registers each tool with a Zod input schema and a Zod output schema and derives MCP tool metadata from them.
- **Tool_Core**: The shared, browser-compatible TypeScript package in the top-level directory `packages/tool-core/`, consumed by both the MCP_Server and the Stitch_Lab. Tool_Core contains the Event_Envelope Zod schemas, the TypeScript Trace_Reader, the five tool handlers, and their Zod input and output schemas. Tool_Core performs no I/O, makes no network access, uses no Node-only APIs, and reads no clock. Each handler takes a validated input, an Event_Envelope sequence, and a Tool_Context, and returns a result.
- **Tool_Context**: The value passed to each Tool_Core handler with its input and Event_Envelope sequence. The Tool_Context contains the mode (`live` or `replay`), the Critical_Process denylist, the PIDs of the MCP_Server process and its parent process when the caller is the MCP_Server, and an optional Priority_Effect.
- **Priority_Effect**: The injected adapter that sets and reads a process priority through a non-shell operating system API. Only the MCP_Server supplies a real Priority_Effect, and only in Live_Mode. Tool_Core contains no implementation of the Priority_Effect.
- **Diagnostic_Tool**: One of the read-only tools `inspect_pcie_bus`, `trace_vram_hogs`, or `audit_kernel_throttling`.
- **Remediation_Tool**: One of the human-in-the-loop tools `generate_systemd_override` or `renice_rogue_process`.
- **PCIe_Inspector**: The Tool_Core handler of the `inspect_pcie_bus` tool.
- **VRAM_Hog_Tracer**: The Tool_Core handler of the `trace_vram_hogs` tool.
- **Throttling_Auditor**: The Tool_Core handler of the `audit_kernel_throttling` tool.
- **Override_Generator**: The Tool_Core handler of the `generate_systemd_override` tool.
- **Renice_Tool**: The Tool_Core handler of the `renice_rogue_process` tool.
- **Dry_Run_Preview**: The result a Remediation_Tool returns when `confirm` is absent or `false`. The Dry_Run_Preview describes the proposed change and changes nothing.
- **Unit_Name_Pattern**: The allowlist regular expression `^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$` combined with a maximum length of 256 characters and rejection of `..`.
- **Critical_Process**: A process that the Renice_Tool refuses to modify: PID 0, PID 1, PID 2 (`kthreadd`), any kernel thread, the MCP_Server process, the parent process of the MCP_Server, the Daemon process, and any process that matches a name in the Critical_Process denylist. The Critical_Process denylist is the Baseline_Denylist plus any names added through `NECRO_CRITICAL_PROCESSES`. A process matches a denylist name when its process name equals the name exactly (case-sensitive), or its process name starts with the name followed by `-` or `.`, or the basename of its executable path equals the name.
- **Baseline_Denylist**: The hardcoded list of Critical_Process names that configuration cannot remove: `systemd`, `init`, `kthreadd`, `Xorg`, `Hyprland`, `wayland`, `sshd`, `kiro`, `systemd-journald`, `systemd-logind`, `systemd-udevd`, `dbus-daemon`, `dbus-broker`, `Xwayland`, `gdm`, `sddm`, and `nvidia-persistenced`.
- **PCIe_Degradation**: The condition where a known current PCIe link speed is below the known maximum link speed, or a known current link width is below the known maximum link width.
- **Zombie_GPU_Process**: A GPU process reported by NVML as holding VRAM whose PID the Daemon reports as absent from the process table or in the zombie (`Z`) state.
- **Runaway_GPU_Process**: A GPU process whose VRAM usage increased in each of the last K consecutive samples, with a total increase of at least T MiB across those samples, where K and T are tool inputs.
- **Reasoning_Trace_Event**: An Event_Envelope with Event_Kind `agent_reasoning`, emitted by the MCP_Server for each tool invocation (or built by the Stitch_Lab for each Tool_Core invocation in a cloud deployment), that the Stitch_Lab displays on the same timeline as hardware events.
- **Stitch_Lab**: The web dashboard in `stitch-lab/`.
- **Event_Pipeline**: The single Stitch_Lab pipeline that validates and orders Event_Envelopes from either Live_Mode or Replay_Mode before rendering.
- **Telemetry_Pane**: The left Stitch_Lab pane titled "Raw Hardware & Kernel Telemetry Stream".
- **Console_Pane**: The right Stitch_Lab pane titled "MCP Diagnostic & Patch Approval Console".
- **Incident_Replay_Selector**: The Stitch_Lab control that lists the bundled Incident_Traces and user-selected Trace_Files for replay.
- **Incident_Trace**: A bundled Trace_File in the Incident_Trace_Directory shipped as a static Stitch_Lab asset: `vram-spike.jsonl` (Provenance `recorded`), `pcie-downgrade.jsonl` (Provenance `synthesized`), or `thermal-throttle.jsonl` (Provenance `synthesized`).
- **Incident_Trace_Directory**: The directory `stitch-lab/public/traces/` that holds the Incident_Traces.
- **Trace_Synthesizer**: The script `scripts/synthesize_traces.py` that builds the synthesized Incident_Traces from the Daemon's Pydantic models with a fixed seed and fixed timestamps, so that two runs produce byte-identical files.
- **Replay_Player**: The Stitch_Lab module that plays a Trace_File through the Event_Pipeline with play, pause, seek, step, and speed controls.
- **Provenance**: A Session_Start_Event field with the value `recorded` (captured from real hardware by the Daemon) or `synthesized` (constructed without real hardware).
- **Schema_Conformance_Suite**: A shared corpus of valid and invalid Event_Envelope fixtures used to check that the Daemon Pydantic models and the Tool_Core Zod schemas accept and reject the same inputs.
- **Test_Suite**: The automated tests of all three components and Tool_Core, run with `pytest` in `daemon/` and the package test script (for example `vitest --run`) in `mcp-server/`, `stitch-lab/`, and `packages/tool-core/`.

## Requirements

### Requirement 1: Canonical Versioned Event Envelope

**User Story:** As a developer of any necro-kernel component, I want a single versioned event schema, so that live SSE events and recorded trace lines are interchangeable and every component validates them the same way.

#### Acceptance Criteria

1. THE Daemon SHALL define the Event_Envelope as a Pydantic v2 model containing a schema version in `MAJOR.MINOR` form, a session identifier, an emitting source, an integer sequence number, an explicit UTC timestamp, an Event_Kind, and a payload whose schema is selected by the Event_Kind.
2. THE Daemon SHALL use the Event_Envelope for every SSE event, every Trace_File line, and every Warning_Event.
3. THE Event_Envelope schema SHALL reject fields that the schema does not declare.
4. WHILE a Daemon session is running, THE Daemon SHALL assign sequence numbers starting at 0 and increasing by exactly 1 for each emitted Event_Envelope.
5. THE Daemon SHALL set the timestamp of each Event_Envelope from the moment of sampling and include the timestamp as an explicit field, so that replay uses only recorded timestamps.
6. THE Tool_Core SHALL define Zod schemas that mirror the Pydantic Event_Envelope models, including every Event_Kind payload.
7. THE Schema_Conformance_Suite SHALL verify that the Daemon Pydantic models and the Tool_Core Zod schemas each accept every valid fixture and reject every invalid fixture.
8. WHEN a change modifies the Event_Envelope schema in the Daemon Pydantic models or in the Tool_Core Zod schemas, THE Schema_Conformance_Suite SHALL fail until the Pydantic models and the Tool_Core Zod schemas accept and reject the same fixtures.
9. THE MCP_Server and THE Stitch_Lab SHALL validate Event_Envelopes only with the Tool_Core Zod schemas and SHALL define no other Event_Envelope schema.

### Requirement 2: Event Serialization and Trace Round-Trip

**User Story:** As an operator replaying an incident, I want trace lines to deserialize into exactly the events that were streamed, so that replay is identical to the live session.

#### Acceptance Criteria

1. THE Event_Codec SHALL serialize each Event_Envelope as a single line of UTF-8 JSON text with no embedded newline characters.
2. WHEN a valid serialized Event_Envelope line is provided, THE Trace_Reader SHALL return the equivalent Event_Envelope.
3. THE Event_Codec SHALL produce, for every valid Event_Envelope, a serialized line that the Trace_Reader parses into an Event_Envelope equal to the original (round-trip property).
4. THE Event_Codec SHALL produce identical bytes when serializing equal Event_Envelopes (deterministic serialization).
5. IF a Trace_File line is empty, truncated, not valid UTF-8, not valid JSON, or fails Event_Envelope validation, THEN THE Trace_Reader SHALL return a Warning_Event that identifies the line number and error kind, and continue with the next line.
6. IF a Trace_File line declares a schema major version that differs from the supported major version, THEN THE Trace_Reader SHALL return a Warning_Event with error kind `unsupported_version` and continue with the next line.
7. THE SSE_Endpoint SHALL send, as the `data` field of each SSE message, the same serialized form that the Event_Codec writes to a Trace_File line.

### Requirement 3: Parse `/proc/loadavg`

**User Story:** As an operator, I want system load averages in the telemetry stream, so that I can correlate GPU behavior with CPU pressure.

#### Acceptance Criteria

1. WHEN the Loadavg_Parser receives `/proc/loadavg` content in the format `<load1> <load5> <load15> <running>/<total> <last_pid>`, THE Loadavg_Parser SHALL return a validated model containing the 1, 5, and 15 minute load averages, the running and total task counts, and the last PID.
2. THE Loadavg_Parser SHALL reject load averages that are negative or non-finite, and task counts where the running count exceeds the total count.
3. IF the `/proc/loadavg` content is empty, truncated, not decodable as UTF-8, or does not match the expected format, THEN THE Loadavg_Parser SHALL return a Warning_Event with source path `/proc/loadavg` and the corresponding error kind.
4. THE Collector SHALL include the logical CPU count reported by the host in each `system_load` payload.

### Requirement 4: Parse `/proc/meminfo`

**User Story:** As an operator, I want host memory metrics in the telemetry stream, so that I can detect memory pressure alongside GPU anomalies.

#### Acceptance Criteria

1. WHEN the Meminfo_Parser receives `/proc/meminfo` content, THE Meminfo_Parser SHALL return a validated model containing `MemTotal`, `MemAvailable`, `MemFree`, `SwapTotal`, and `SwapFree` in bytes.
2. THE Meminfo_Parser SHALL convert values that carry the `kB` unit into bytes by multiplying by 1024.
3. THE Meminfo_Parser SHALL ignore lines with keys outside the required set.
4. THE Meminfo_Parser SHALL reject models where `MemAvailable` or `MemFree` exceeds `MemTotal`, or where `SwapFree` exceeds `SwapTotal`.
5. IF a required key is missing, a value is not a non-negative integer, or the content is empty, truncated, or not decodable as UTF-8, THEN THE Meminfo_Parser SHALL return a Warning_Event with source path `/proc/meminfo` and the corresponding error kind.

### Requirement 5: Read PCIe Link State from DRM Sysfs

**User Story:** As an operator, I want current and maximum PCIe link speed and width for each GPU, so that I can detect bandwidth degradation.

#### Acceptance Criteria

1. THE Collector SHALL discover DRM devices by matching directory names under `/sys/class/drm` against the exact pattern `card<N>`, where `<N>` is one or more decimal digits, and SHALL exclude connector entries such as `card0-DP-1`.
2. WHEN a discovered card directory contains `device/current_link_speed`, `device/current_link_width`, `device/max_link_speed`, and `device/max_link_width`, THE Collector SHALL emit one `pcie_link` Event_Envelope per card containing the card name, PCI address, current speed, current width, maximum speed, and maximum width.
3. WHEN the DRM_Parser receives a link speed value such as `16.0 GT/s PCIe` or `8 GT/s`, THE DRM_Parser SHALL return the speed in GT/s as a finite positive number.
4. WHEN the DRM_Parser receives a link speed value of `Unknown` or `Unknown speed`, THE DRM_Parser SHALL return the speed as unknown without emitting a Warning_Event.
5. WHEN the DRM_Parser receives a link width value, THE DRM_Parser SHALL accept only the integer widths 1, 2, 4, 8, 12, 16, and 32.
6. IF a link speed or width value is empty, truncated, not decodable, malformed, or out of range, THEN THE DRM_Parser SHALL return a Warning_Event with the sysfs source path and the corresponding error kind, and THE Collector SHALL report that field as unknown.
7. IF `/sys/class/drm` does not exist, contains no `card<N>` entries, or a card lacks the link files, THEN THE Collector SHALL emit a Warning_Event with error kind `source_unavailable` and continue sampling the remaining sources.

### Requirement 6: NVML Lifecycle and GPU Metrics

**User Story:** As an operator, I want NVIDIA GPU metrics in the telemetry stream, so that I can see VRAM, utilization, temperature, and power for each GPU.

#### Acceptance Criteria

1. THE NVML_Adapter SHALL call `pynvml.nvmlShutdown()` in a `finally` block paired with each successful `pynvml.nvmlInit()` call.
2. IF `pynvml.nvmlShutdown()` raises an exception, THEN THE NVML_Adapter SHALL log the exception as a warning and preserve any exception already in flight.
3. WHEN NVML is initialized, THE Collector SHALL emit one `gpu_metrics` Event_Envelope per GPU per sampling cycle containing the GPU index, UUID, name, VRAM used bytes, VRAM total bytes, GPU utilization percent, temperature in degrees Celsius, power draw in milliwatts, and the decoded Throttle_Flags.
4. THE NVML_Normalizer SHALL reject GPU models where VRAM used exceeds VRAM total, utilization is outside 0 to 100, or power draw is negative.
5. IF an NVML query for one metric returns `NVML_ERROR_NOT_SUPPORTED`, THEN THE NVML_Normalizer SHALL set that metric to null and THE Collector SHALL emit a Warning_Event with error kind `not_supported`.
6. IF an NVML query for one GPU fails with an error other than `NVML_ERROR_NOT_SUPPORTED`, THEN THE Collector SHALL emit a Warning_Event for that GPU and metric and continue with the remaining metrics and GPUs.
7. IF the `pynvml` module cannot be imported, no NVIDIA driver is present, or `nvmlInit` fails, THEN THE Collector SHALL emit a Warning_Event with error kind `source_unavailable` and continue sampling the non-NVML sources.
8. WHILE NVML is unavailable, THE NVML_Adapter SHALL retry initialization every 30 seconds.
9. IF an NVML query reports that a GPU is lost, THEN THE NVML_Adapter SHALL shut down NVML, emit a Warning_Event, and resume the 30 second initialization retry.

### Requirement 7: Decode NVML Throttle Reasons

**User Story:** As an operator, I want the NVML throttle reasons bitmask shown as named flags, so that I can understand why the GPU is slowing down without decoding bits by hand.

#### Acceptance Criteria

1. WHEN the Throttle_Decoder receives a bitmask, THE Throttle_Decoder SHALL return one Throttle_Flag for each set bit, using the names `GPU_IDLE` (0x1), `APPLICATIONS_CLOCKS_SETTING` (0x2), `SW_POWER_CAP` (0x4), `HW_SLOWDOWN` (0x8), `SYNC_BOOST` (0x10), `SW_THERMAL_SLOWDOWN` (0x20), `HW_THERMAL_SLOWDOWN` (0x40), `HW_POWER_BRAKE_SLOWDOWN` (0x80), and `DISPLAY_CLOCK_SETTING` (0x100).
2. WHEN a set bit has no known name, THE Throttle_Decoder SHALL return an `UNKNOWN_BIT` Throttle_Flag carrying the numeric value of that bit.
3. THE Throttle_Decoder SHALL return Throttle_Flags ordered by ascending bit value.
4. THE Throttle_Decoder SHALL encode a list of Throttle_Flags back into a bitmask, and for every unsigned 64-bit bitmask, decoding then encoding SHALL return the original bitmask (round-trip property).
5. IF the Throttle_Decoder receives a value that is negative, non-integer, or larger than 2^64 − 1, THEN THE Throttle_Decoder SHALL return a Warning_Event with error kind `out_of_range`.
6. THE `gpu_metrics` payload SHALL include both the raw bitmask and the decoded Throttle_Flags.

### Requirement 8: Per-Process GPU Memory and Process Table

**User Story:** As an operator, I want per-process VRAM usage for compute and graphics workloads and a table of the busiest CPU processes, so that I can find the processes that consume GPU memory or CPU time and evaluate them for remediation.

#### Acceptance Criteria

1. WHEN NVML is initialized, THE Collector SHALL emit one `gpu_processes` Event_Envelope per GPU per sampling cycle listing each compute and graphics process with its PID, process type (`compute` or `graphics`), and VRAM used bytes.
2. IF NVML reports a process VRAM value as unavailable, THEN THE NVML_Normalizer SHALL set the VRAM used bytes of that process to null.
3. THE Collector SHALL enrich each GPU process entry with the process name, process creation time, and process state reported by `psutil`.
4. IF `psutil` reports that a GPU process PID does not exist, THEN THE Collector SHALL set the process state to `absent`.
5. IF `psutil` raises an access-denied error for a GPU process, THEN THE Collector SHALL set the process state to `unknown` and keep the NVML data for that process.
6. THE Collector SHALL limit each `gpu_processes` payload to 256 process entries ordered by descending VRAM used, and SHALL set a truncation flag when entries are omitted.
7. THE Collector SHALL emit one `processes` Event_Envelope per sampling cycle listing up to 64 processes ordered by descending CPU percent, each with PID, parent PID, name, process state, nice value, CPU percent, creation time, and a kernel-thread flag, and SHALL also include every PID that appears in the same cycle's `gpu_processes` payloads.
8. IF `psutil` raises an access-denied or no-such-process error while building the `processes` payload, THEN THE Collector SHALL omit or mark the affected fields as unknown for that process and continue with the remaining processes.
9. THE Collector SHALL include in each `processes` entry the executable path reported by `psutil`, or null when `psutil` cannot read the executable path.

### Requirement 9: Kernel Log Warnings

**User Story:** As an operator, I want recent kernel warnings in the telemetry stream, so that diagnostic tools can correlate GPU throttling with kernel messages from a live stream or a trace.

#### Acceptance Criteria

1. THE Kernel_Log_Collector SHALL run `journalctl` with a fixed argument array that requests the last 20 kernel log entries at priority `warning` or more severe, with `shell=False`.
2. THE Kernel_Log_Collector SHALL poll the kernel journal every 10 seconds.
3. WHEN the polled kernel log entries differ from the entries in the previous `kernel_log` Event_Envelope, THE Collector SHALL emit a `kernel_log` Event_Envelope containing up to 20 entries, each with the journal timestamp, priority, and message text truncated to 1024 characters.
4. IF `journalctl` does not complete within 2 seconds, THEN THE Kernel_Log_Collector SHALL terminate the subprocess and emit a Warning_Event with error kind `timeout`.
5. IF the `journalctl` executable is not found, THEN THE Kernel_Log_Collector SHALL emit a Warning_Event with error kind `source_unavailable`.
6. IF `journalctl` exits with a non-zero status or reports insufficient permissions, THEN THE Kernel_Log_Collector SHALL emit a Warning_Event with error kind `permission_denied` or `os_error` containing the first 512 characters of standard error.
7. IF the Kernel_Log_Parser receives an entry that is malformed or not decodable, THEN THE Kernel_Log_Parser SHALL skip that entry and return a Warning_Event while keeping the remaining valid entries.

### Requirement 10: Collector Loop Resilience and Resource Bounds

**User Story:** As an operator, I want the Daemon to keep streaming when a source fails, so that one broken file or driver error does not blind the whole system.

#### Acceptance Criteria

1. THE Collector SHALL run one sampling cycle per Sampling_Interval, where the default Sampling_Interval is 1000 milliseconds and the configurable range is 100 to 60000 milliseconds.
2. THE Daemon SHALL separate Telemetry_Source_Readers from Parsers, so that each Parser accepts raw text, bytes, or NVML values and performs no I/O.
3. IF a Telemetry_Source_Reader raises `FileNotFoundError`, `PermissionError`, `OSError`, or `UnicodeDecodeError`, THEN THE Collector SHALL convert the error into a Warning_Event with the source path and error kind, and continue the sampling cycle with the next source.
4. IF a sampling cycle takes longer than the Sampling_Interval, THEN THE Collector SHALL skip the missed ticks, start the next cycle at the next scheduled tick, and emit a Warning_Event with error kind `overrun`.
5. WHILE a source remains in the same failure state, THE Collector SHALL emit the corresponding Warning_Event at most once per 60 seconds.
6. WHEN a source recovers from a failure state, THE Collector SHALL resume emitting that source's telemetry events in the next sampling cycle.
7. THE Daemon SHALL hold at most 1024 Event_Envelopes in the Event_Ring_Buffer.
8. THE Daemon SHALL perform read-only access to `/proc`, `/sys`, NVML, and the kernel journal, and SHALL restrict filesystem writes to the Trace_File and rotated Trace_Files.
9. WHEN the Daemon starts a session, THE Daemon SHALL emit a Session_Start_Event with sequence number 0 and Provenance `recorded`.

### Requirement 11: SSE Event Stream

**User Story:** As a consumer of live telemetry, I want a local SSE stream of validated events, so that the MCP_Server and Stitch_Lab can follow the system in real time.

#### Acceptance Criteria

1. THE Daemon SHALL serve HTTP with FastAPI bound only to the address `127.0.0.1` on port `8765`.
2. WHEN a client sends `GET /events`, THE SSE_Endpoint SHALL respond with content type `text/event-stream` and send each new Event_Envelope as an SSE message whose `id` is the sequence number, whose `event` is the Event_Kind, and whose `data` is the serialized Event_Envelope.
3. WHEN a client connects to the SSE_Endpoint, THE SSE_Endpoint SHALL first send the current session's Session_Start_Event.
4. WHEN a client reconnects with a `Last-Event-ID` header whose sequence number is still held in the Event_Ring_Buffer, THE SSE_Endpoint SHALL send the buffered Event_Envelopes after that sequence number before sending new events.
5. IF a reconnecting client's `Last-Event-ID` is older than the oldest buffered sequence number or is not a valid integer, THEN THE SSE_Endpoint SHALL send a Warning_Event with error kind `backpressure` and continue with new events.
6. WHILE a client connection is idle, THE SSE_Endpoint SHALL send an SSE comment line every 15 seconds.
7. THE SSE_Endpoint SHALL hold at most 256 pending Event_Envelopes per client.
8. IF a client's pending queue is full, THEN THE SSE_Endpoint SHALL drop that client's oldest pending Event_Envelope and send that client a Warning_Event with error kind `backpressure`, without affecting other clients.
9. THE Daemon SHALL validate every Event_Envelope against the Event_Envelope schema before sending the Event_Envelope to any client or the Trace_Writer.
10. THE Daemon SHALL return cross-origin resource sharing headers only for origins listed in the Daemon_Config origin allowlist.

### Requirement 12: Snapshot Endpoint

**User Story:** As a consumer that starts mid-session, I want the latest state and health in one request, so that I can initialize without waiting for a full sampling cycle.

#### Acceptance Criteria

1. WHEN a client sends `GET /snapshot`, THE Snapshot_Endpoint SHALL return a Pydantic-validated JSON document containing the schema version, session identifier, latest sequence number, the Session_Start_Event, and the latest Event_Envelope of each hardware Event_Kind.
2. THE Snapshot_Endpoint SHALL include in the response a health section with an overall status of `ok` or `degraded` and, for each Telemetry_Source_Reader, a status of `ok` or `unavailable` with the most recent Warning_Event for that source.
3. WHILE at least one Telemetry_Source_Reader is in a failure state, THE Snapshot_Endpoint SHALL report the overall status as `degraded`.
4. IF a client sends a request method other than `GET` to `/events` or `/snapshot`, THEN THE Daemon SHALL respond with HTTP status 405 and change no state.

### Requirement 13: JSONL Trace Recording

**User Story:** As an operator, I want to record sessions to a JSONL trace, so that incidents can be replayed later without hardware.

#### Acceptance Criteria

1. WHERE trace recording is enabled in the Daemon_Config, THE Trace_Writer SHALL append each validated Event_Envelope as one line to the Trace_File, in sequence-number order.
2. WHERE trace recording is enabled, THE Trace_Writer SHALL write the Session_Start_Event as the first line of each Trace_File.
3. WHERE trace recording is enabled, WHEN the Daemon starts and a Trace_File already exists at the configured path, THE Trace_Writer SHALL rename the existing file by adding the previous session identifier to the file name before creating a new Trace_File.
4. WHERE trace recording is enabled, THE Trace_Writer SHALL flush each line to the operating system before writing the next line.
5. WHERE trace recording is enabled, IF the Trace_File reaches the configured maximum size (default 100 MiB), THEN THE Trace_Writer SHALL stop recording, and THE Daemon SHALL emit a Warning_Event with error kind `trace_limit` and continue streaming SSE events.
6. WHERE trace recording is enabled, IF a write to the Trace_File fails, THEN THE Trace_Writer SHALL emit a Warning_Event with error kind `os_error` and THE Daemon SHALL continue streaming SSE events.

### Requirement 14: Daemon Configuration

**User Story:** As an operator, I want Daemon settings validated at startup, so that a typo in an environment variable fails clearly instead of producing silent misbehavior.

#### Acceptance Criteria

1. THE Daemon_Config SHALL validate the Sampling_Interval, trace recording flag, Trace_File path, maximum Trace_File size, and CORS origin allowlist from environment variables using Pydantic v2.
2. IF a Daemon environment variable fails validation, THEN THE Daemon SHALL print a structured error that names each invalid variable and exit with a non-zero status before binding the HTTP port.
3. THE Daemon_Config SHALL accept only CORS origins that are absolute `http` or `https` origins without paths, wildcards, or credentials.
4. WHERE no Daemon environment variables are set, THE Daemon SHALL use a Sampling_Interval of 1000 milliseconds, trace recording disabled, Trace_File path `traces/latest.jsonl`, maximum Trace_File size 100 MiB, and a CORS allowlist containing only the Stitch_Lab local development origin.

### Requirement 15: Fault Injection of VRAM Pressure

**User Story:** As a demonstrator, I want to allocate a controlled amount of VRAM for a limited time, so that I can trigger a live VRAM anomaly on demand without destabilizing the machine.

#### Acceptance Criteria

1. WHEN a user runs the Fault_Injector `vram` command with an amount in MiB and an optional duration in seconds, THE Fault_Injector SHALL allocate and write the requested amount of device memory on the selected GPU and hold the allocation for the duration.
2. THE Fault_Injector SHALL require an explicit VRAM amount, accept durations from 1 to 600 seconds, and use a default duration of 30 seconds.
3. IF the requested VRAM amount is less than 1 MiB or greater than 90 percent of the free VRAM reported for the selected GPU at start, THEN THE Fault_Injector SHALL refuse the request, print the permitted maximum, and exit with a non-zero status without allocating memory.
4. WHERE the VRAM_Backend option is `auto`, THE Fault_Injector SHALL select the first available VRAM_Backend in the order PyTorch, CuPy, raw CUDA through `ctypes`.
5. IF no VRAM_Backend is available, THEN THE Fault_Injector SHALL print an error that lists each backend tried and the reason it was unavailable, and exit with a non-zero status.
6. WHEN the duration expires, or the Fault_Injector receives `SIGINT` or `SIGTERM`, or an exception occurs after allocation, THE Fault_Injector SHALL release the device memory within 2 seconds using `try...finally` cleanup.
7. WHERE the Fault_Injector uses NVML to read free VRAM, THE Fault_Injector SHALL pair each `nvmlInit` call with `nvmlShutdown` in a `finally` block.
8. THE Fault_Injector SHALL start no shell and build no command string from user input.

### Requirement 16: Fault Injection of CPU Load

**User Story:** As a demonstrator, I want to start a bounded high-CPU workload, so that I can trigger a live load anomaly and a renice candidate on demand.

#### Acceptance Criteria

1. WHEN a user runs the Fault_Injector `cpu` command with a worker count and an optional duration in seconds, THE Fault_Injector SHALL start the requested number of CPU_Workers as child processes without a shell.
2. THE Fault_Injector SHALL accept worker counts from 1 to the host logical CPU count and durations from 1 to 600 seconds, with a default duration of 30 seconds.
3. IF the worker count or duration is outside the accepted range, THEN THE Fault_Injector SHALL refuse the request and exit with a non-zero status without starting a CPU_Worker.
4. THE Fault_Injector SHALL print the PID of each CPU_Worker when the CPU_Worker starts.
5. WHEN the duration expires, or the Fault_Injector receives `SIGINT` or `SIGTERM`, THE Fault_Injector SHALL send `SIGTERM` to each CPU_Worker and send `SIGKILL` to any CPU_Worker still running 2 seconds later.
6. THE CPU_Worker SHALL exit on its own when the deadline passes, so that a CPU_Worker stops even if the parent Fault_Injector is killed.

### Requirement 17: MCP Server Telemetry Source

**User Story:** As an agent operator, I want the MCP_Server to read either the live Daemon stream or a recorded trace, so that the same tools work on a workstation and in a cloud replay.

#### Acceptance Criteria

1. THE MCP_Config SHALL validate MCP_Server environment variables with Zod, accepting only the strings `true` or `false` for `REPLAY_MODE` and requiring a Trace_File path when `REPLAY_MODE` is `true`.
2. IF an MCP_Server environment variable fails validation, THEN THE MCP_Server SHALL write a structured error naming each invalid variable to standard error and exit with a non-zero status before opening a transport.
3. WHILE in Live_Mode, THE Telemetry_Source SHALL subscribe to the Daemon SSE_Endpoint at a configured URL whose host is a loopback address, defaulting to `http://127.0.0.1:8765/events`.
4. WHILE in Live_Mode, IF the SSE connection fails or closes, THEN THE Telemetry_Source SHALL reconnect with exponential backoff from 1 second to a maximum of 30 seconds, sending `Last-Event-ID` with the last received sequence number.
5. WHILE in Live_Mode, THE Telemetry_Source SHALL retain at most the most recent 3600 hardware Event_Envelopes.
6. WHILE in Replay_Mode, THE Telemetry_Source SHALL load the configured Trace_File through the Trace_Reader and make no network connection to the Daemon.
7. THE Telemetry_Source SHALL validate every received SSE message and every Trace_File line with the Tool_Core Zod Event_Envelope schema, and SHALL retain Warning_Events for invalid input instead of discarding the input silently.
8. THE Telemetry_Source SHALL access no `/proc`, `/sys`, or NVML data for telemetry.
9. WHERE the `NECRO_CRITICAL_PROCESSES` environment variable is set to a non-empty value, THE MCP_Config SHALL parse the value as a comma-separated list of process names and add each name to the Baseline_Denylist to form the Critical_Process denylist.
10. THE MCP_Config SHALL keep every Baseline_Denylist name in the Critical_Process denylist for every value of `NECRO_CRITICAL_PROCESSES`.
11. THE MCP_Config SHALL trim surrounding whitespace from each `NECRO_CRITICAL_PROCESSES` entry and accept the entry only when the trimmed entry is 1 to 64 characters long and matches `^[A-Za-z0-9._:+-]+$`.
12. IF any `NECRO_CRITICAL_PROCESSES` entry is invalid, THEN THE MCP_Server SHALL fail MCP_Config validation at startup with a structured error naming the invalid entry, and exit with a non-zero status before opening a transport.
13. THE Stitch_Lab SHALL supply Tool_Core with a Tool_Context whose Critical_Process denylist is the Baseline_Denylist only.

### Requirement 18: MCP Transports and JSON-RPC Resilience

**User Story:** As an agent operator, I want the MCP_Server to survive malformed messages, so that one bad frame does not disconnect the agent.

#### Acceptance Criteria

1. THE MCP_Server SHALL support the MCP stdio transport and the Streamable_HTTP_Transport.
2. WHERE the Streamable_HTTP_Transport is enabled, THE MCP_Server SHALL bind the Streamable_HTTP_Transport only to `127.0.0.1`.
3. IF the MCP_Server receives a frame that is not valid JSON, THEN THE MCP_Server SHALL return a JSON-RPC error with code `-32700` and keep the transport open.
4. IF the MCP_Server receives valid JSON that is not a valid JSON-RPC request, THEN THE MCP_Server SHALL return a JSON-RPC error with code `-32600` and keep the transport open.
5. IF the MCP_Server receives a call to an unregistered tool or method, THEN THE MCP_Server SHALL return a JSON-RPC error with code `-32601` or a structured MCP tool error and keep the transport open.
6. IF the MCP_Server receives a frame larger than 1 MiB, THEN THE MCP_Server SHALL discard the frame, return a JSON-RPC error, and keep the transport open.
7. WHILE using the stdio transport, THE MCP_Server SHALL write log output only to standard error.
8. IF the MCP_Config specifies a bind address other than `127.0.0.1` for the Streamable_HTTP_Transport, THEN THE MCP_Server SHALL fail MCP_Config validation and exit with a non-zero status before opening a transport.
9. IF a request to the Streamable_HTTP_Transport carries a `Host` header whose host is not `127.0.0.1` or `localhost`, THEN THE MCP_Server SHALL reject the request with HTTP status 403 and keep the transport open.
10. IF a request to the Streamable_HTTP_Transport carries an `Origin` header whose host is not `127.0.0.1` or `localhost`, THEN THE MCP_Server SHALL reject the request with HTTP status 403 and keep the transport open.

### Requirement 19: Tool Registration and Structured Results

**User Story:** As an agent developer, I want every tool described by strict schemas, so that agents receive accurate metadata and predictable structured results.

#### Acceptance Criteria

1. THE Tool_Registry SHALL register exactly the tools `inspect_pcie_bus`, `trace_vram_hogs`, `audit_kernel_throttling`, `generate_systemd_override`, and `renice_rogue_process`.
2. THE Tool_Registry SHALL define each tool with a Zod input schema and a Zod output schema, and SHALL derive the MCP tool input schema metadata from the Zod input schema.
3. THE Tool_Registry SHALL reject tool inputs that contain properties the input schema does not declare.
4. IF a tool input fails Zod validation, THEN THE Tool_Registry SHALL return a structured MCP tool error listing each invalid field path and message, and keep the transport open.
5. IF a tool handler encounters an internal error, THEN THE Tool_Registry SHALL return a structured MCP tool error with an error code and message, and keep the transport open.
6. THE Tool_Registry SHALL validate every tool result against the tool's Zod output schema before returning the result.
7. WHERE a Diagnostic_Tool input includes an optional `at_sequence` value, THE Diagnostic_Tool SHALL use the latest hardware Event_Envelope with a sequence number less than or equal to `at_sequence` as the Evaluation_Anchor.
8. WHERE a Diagnostic_Tool input omits `at_sequence`, THE Diagnostic_Tool SHALL use the latest available hardware Event_Envelope as the Evaluation_Anchor.
9. THE Diagnostic_Tools SHALL include the Evaluation_Anchor sequence number and timestamp in every result.
10. THE Diagnostic_Tools SHALL return equal results for equal inputs evaluated against equal Event_Envelope sequences, and SHALL change no host, file, or Telemetry_Source state.
11. IF no hardware Event_Envelope of the kind a Diagnostic_Tool requires exists at or before the Evaluation_Anchor, THEN THE Diagnostic_Tool SHALL return a structured MCP tool error with code `telemetry_unavailable`.

### Requirement 20: `inspect_pcie_bus` Diagnostic Tool

**User Story:** As an operator, I want to compare current and maximum PCIe link state, so that I can tell when a GPU runs at reduced bus bandwidth.

#### Acceptance Criteria

1. WHEN `inspect_pcie_bus` is invoked, THE PCIe_Inspector SHALL return, for each card in the latest `pcie_link` Event_Envelopes at the Evaluation_Anchor, the current speed, maximum speed, current width, maximum width, and PCIe generation derived from each speed.
2. WHEN both current and maximum speed and width are known, THE PCIe_Inspector SHALL return the ratio of current to maximum estimated link bandwidth, accounting for 8b/10b encoding at 2.5 and 5 GT/s and 128b/130b encoding at 8 GT/s and above.
3. WHEN the current link width is below the maximum link width, THE PCIe_Inspector SHALL classify the card as `degraded`.
4. WHEN only the current link speed is below the maximum link speed and the GPU utilization at the Evaluation_Anchor for the same PCI address is below 10 percent, THE PCIe_Inspector SHALL classify the card as `power_saving_downshift`.
5. WHEN only the current link speed is below the maximum link speed and the GPU utilization at the Evaluation_Anchor is 10 percent or higher or unknown, THE PCIe_Inspector SHALL classify the card as `degraded`.
6. WHEN current speed and width equal the maximum speed and width, THE PCIe_Inspector SHALL classify the card as `nominal`.
7. IF any speed or width value for a card is unknown, THEN THE PCIe_Inspector SHALL classify the card as `unknown` and list the unknown fields.
8. IF the Telemetry_Source holds a `source_unavailable` Warning_Event for DRM sysfs and no `pcie_link` Event_Envelope at the Evaluation_Anchor, THEN THE PCIe_Inspector SHALL return a result with status `unavailable` and the warning message.

### Requirement 21: `trace_vram_hogs` Diagnostic Tool

**User Story:** As an operator, I want GPU processes ranked by VRAM with zombie and runaway processes flagged, so that I can find the process behind a VRAM spike.

#### Acceptance Criteria

1. WHEN `trace_vram_hogs` is invoked, THE VRAM_Hog_Tracer SHALL return the GPU processes from the latest `gpu_processes` Event_Envelopes at the Evaluation_Anchor ranked by descending VRAM used bytes, with ties ordered by ascending PID.
2. THE VRAM_Hog_Tracer SHALL accept an optional `limit` input from 1 to 256 with a default of 10, an optional `window_samples` input (K) from 2 to 120 with a default of 5, and an optional `growth_threshold_mib` input (T) from 1 to 1048576 with a default of 512.
3. THE VRAM_Hog_Tracer SHALL include for each ranked process the GPU index, PID, process name, process type, VRAM used bytes, and share of the GPU's total VRAM as a percentage.
4. WHEN a ranked process meets the Zombie_GPU_Process definition, THE VRAM_Hog_Tracer SHALL flag that process as `zombie`.
5. WHEN a ranked process meets the Runaway_GPU_Process definition, THE VRAM_Hog_Tracer SHALL flag that process as `runaway`, identifying the same process across samples by PID and process creation time.
6. IF a process state is `unknown`, THEN THE VRAM_Hog_Tracer SHALL leave the process unflagged as zombie and report the state as `unknown`.
7. THE VRAM_Hog_Tracer SHALL place processes with null VRAM used bytes after all processes with known VRAM used bytes.
8. THE VRAM_Hog_Tracer SHALL return a ranked list whose length is at most `limit` and in which each listed process appears exactly once.

### Requirement 22: `audit_kernel_throttling` Diagnostic Tool

**User Story:** As an operator, I want throttle reasons correlated with kernel thermal, load, and log signals, so that I can see the cause of a slowdown in one report.

#### Acceptance Criteria

1. WHEN `audit_kernel_throttling` is invoked, THE Throttling_Auditor SHALL return, for each GPU at the Evaluation_Anchor, the raw throttle bitmask, decoded Throttle_Flags, temperature, and power draw.
2. WHEN a GPU's Throttle_Flags include `HW_THERMAL_SLOWDOWN` or `SW_THERMAL_SLOWDOWN`, THE Throttling_Auditor SHALL report a `thermal_throttle` finding for that GPU.
3. WHEN a GPU's Throttle_Flags include `SW_POWER_CAP` or `HW_POWER_BRAKE_SLOWDOWN`, THE Throttling_Auditor SHALL report a `power_throttle` finding for that GPU.
4. WHEN the 1-minute load average at the Evaluation_Anchor exceeds the logical CPU count, THE Throttling_Auditor SHALL report a `cpu_load_pressure` finding.
5. WHEN `MemAvailable` at the Evaluation_Anchor is below 10 percent of `MemTotal`, THE Throttling_Auditor SHALL report a `memory_pressure` finding.
6. THE Throttling_Auditor SHALL include the entries of the latest `kernel_log` Event_Envelope at or before the Evaluation_Anchor, up to 20 entries.
7. WHEN a kernel log entry matches a GPU or thermal pattern (`NVRM`, `Xid`, `thermal`, `throttl`, `AER`, `PCIe Bus Error`, or `Out of memory`, case-insensitive), THE Throttling_Auditor SHALL tag that entry with the matched category.
8. IF no `kernel_log` Event_Envelope exists at or before the Evaluation_Anchor, THEN THE Throttling_Auditor SHALL report the kernel log section as `unavailable` with the latest kernel log Warning_Event message, and return the remaining sections.
9. THE Throttling_Auditor SHALL read kernel log data only from the Telemetry_Source and start no subprocess.

### Requirement 23: `generate_systemd_override` Remediation Tool

**User Story:** As an operator, I want a validated systemd drop-in generated for a service, so that I can review and apply a resource limit myself without the agent touching systemd.

#### Acceptance Criteria

1. THE Override_Generator SHALL accept a unit name, at least one of the directives `MemoryMax`, `CPUQuota`, and `Nice` with each directive at most once, and an optional `confirm` boolean.
2. THE Override_Generator SHALL accept a unit name only when the unit name matches the Unit_Name_Pattern, has a length of at most 256 characters, and contains no `..` sequence.
3. IF a unit name contains `/`, `..`, whitespace, a shell metacharacter, a control character, or any character outside the Unit_Name_Pattern allowlist, THEN THE Override_Generator SHALL return a structured validation error.
4. THE Override_Generator SHALL accept a `MemoryMax` value only as an integer byte count from 16 MiB to 16 TiB written with an optional `K`, `M`, `G`, or `T` suffix (base 1024), as an integer percentage from `1%` to `100%`, or as the literal `infinity`.
5. THE Override_Generator SHALL accept a `CPUQuota` value only as an integer percentage from `1%` to `25600%`.
6. THE Override_Generator SHALL accept a `Nice` value only as an integer from 0 to 19.
7. IF any directive value contains a newline, carriage return, `[`, `]`, `=`, or any character outside the directive's accepted format, THEN THE Override_Generator SHALL return a structured validation error.
8. IF a directive does not apply to the unit type (any directive for `.timer`, `.target`, or `.path` units, or `Nice` for `.slice` or `.scope` units), THEN THE Override_Generator SHALL return a structured validation error naming the directive and unit type.
9. WHEN called with `confirm` absent or `false`, THE Override_Generator SHALL return a Dry_Run_Preview containing the drop-in path `/etc/systemd/system/<unit>.d/50-necro-kernel.conf`, the drop-in file content with each directive in the section that matches the unit type, a unified diff from `/dev/null` to the drop-in path, and step-by-step human instructions for applying the drop-in.
10. THE Override_Generator SHALL produce byte-identical drop-in content, diff, and instructions for equal inputs, and SHALL include no wall-clock timestamp in the generated artifact.
11. WHEN called with `confirm: true`, THE Override_Generator SHALL return the same artifact with status `approved` and `applied: false`, and SHALL write no file and run no `systemctl` command.
12. THE Override_Generator SHALL accept `confirm` only as the boolean `true` or `false`, and IF `confirm` has any other type or value (for example `"true"`, `1`, or `"yes"`), THEN THE Override_Generator SHALL return a structured validation error.
13. THE Override_Generator SHALL execute no subprocess and build no command string from tool input.

### Requirement 24: `renice_rogue_process` Remediation Tool

**User Story:** As an operator, I want to lower the priority of a runaway process after reviewing a preview, so that I can relieve CPU pressure without risking critical system processes.

#### Acceptance Criteria

1. THE Renice_Tool SHALL accept a `pid` input, a `nice` input, and an optional `confirm` boolean.
2. THE Renice_Tool SHALL accept a `pid` only as an integer from 2 to 4194304, and SHALL reject PID 0, PID 1, negative values, floats, and non-numeric values with a structured validation error.
3. THE Renice_Tool SHALL accept a `nice` value only as an integer from 0 to 19 inclusive, and SHALL reject floats, `NaN`, negative values, values above 19, and non-numeric values with a structured validation error.
4. THE Renice_Tool SHALL accept `confirm` only as the boolean `true` or `false`, and IF `confirm` has any other type or value (for example `"true"`, `1`, or `"yes"`), THEN THE Renice_Tool SHALL return a structured validation error.
5. IF the PID is not present in the latest `processes` Event_Envelope from the Telemetry_Source at the Evaluation_Anchor, THEN THE Renice_Tool SHALL return a structured error with code `process_not_found`.
6. IF the PID identifies a Critical_Process, THEN THE Renice_Tool SHALL return a structured error with code `critical_process` naming the matched rule.
7. IF the requested nice value is lower than the process's current nice value, THEN THE Renice_Tool SHALL return a structured error with code `priority_raise_not_allowed`.
8. WHEN called with `confirm` absent or `false`, THE Renice_Tool SHALL return a Dry_Run_Preview containing the PID, process name, current nice value, requested nice value, and the matching `confirm: true` request, and SHALL change no process priority.
9. WHILE in Live_Mode, WHEN called with `confirm: true` and all validation passes, THE Renice_Tool SHALL set the process priority through the Priority_Effect, which uses a non-shell operating system API, read the priority back, and return `applied: true` with the previous and new nice values.
10. WHILE in Live_Mode, IF the operating system reports that the process no longer exists or that permission is denied when the Renice_Tool sets the priority, THEN THE Renice_Tool SHALL return a structured error with code `process_not_found` or `permission_denied` and keep the transport open.
11. THE Renice_Tool SHALL execute no subprocess and build no command string from tool input.
12. THE Renice_Tool SHALL treat a process as matching a Critical_Process denylist name when the process name equals the denylist name exactly with a case-sensitive comparison, or the process name starts with the denylist name followed by `-` or `.`, or the basename of the process executable path equals the denylist name.
13. IF the executable path of a process is null in the `processes` Event_Envelope, THEN THE Renice_Tool SHALL apply only the process name rules of the Critical_Process match.

### Requirement 25: Remediation in Replay Mode

**User Story:** As a judge using the public deployment, I want to approve patches against a recorded incident, so that I can test the full approval flow without any change to a real host.

#### Acceptance Criteria

1. WHILE in Replay_Mode, THE Remediation_Tools SHALL validate input with the same rules as in Live_Mode.
2. WHILE in Replay_Mode, THE Renice_Tool SHALL check process existence, Critical_Process rules, and the current nice value against the `processes` Event_Envelope in the Trace_File at the Evaluation_Anchor.
3. WHILE in Replay_Mode, WHEN a Remediation_Tool is called with `confirm: true` and all validation passes, THE Remediation_Tool SHALL return a result with `mode: "replay"`, status `simulated_approved`, and `applied: false`, and SHALL change no process priority, file, or system state.
4. WHILE in Replay_Mode, WHEN a Remediation_Tool returns a simulated approval, THE MCP_Server SHALL emit a Reasoning_Trace_Event that records the tool name, validated input, and simulated outcome.

### Requirement 26: Agent Reasoning Trace Events

**User Story:** As an operator, I want each tool invocation recorded as a reasoning event on the hardware timeline, so that I can see what the agent concluded next to the telemetry it used.

#### Acceptance Criteria

1. WHEN a tool invocation completes with a result or an error, THE MCP_Server SHALL emit one Reasoning_Trace_Event containing the tool name, validated input, result status, a summary of findings or the error code, and the Evaluation_Anchor sequence number.
2. THE MCP_Server SHALL set the timestamp of each Reasoning_Trace_Event to the Evaluation_Anchor timestamp, so that replaying the same trace with the same tool calls produces equal Reasoning_Trace_Events.
3. THE MCP_Server SHALL set the source of each Reasoning_Trace_Event to `mcp-server` and assign Reasoning_Trace_Event sequence numbers starting at 0 and increasing by 1 per MCP_Server session.
4. THE MCP_Server SHALL make each Reasoning_Trace_Event available to every connected MCP client session.
5. WHERE reasoning trace recording is enabled in the MCP_Config, THE MCP_Server SHALL append each Reasoning_Trace_Event to the configured reasoning Trace_File using the Event_Envelope line format.
6. THE MCP_Server SHALL validate each Reasoning_Trace_Event against the Tool_Core Zod Event_Envelope schema before emitting the event.

### Requirement 27: Stitch Lab Layout and Visual Design

**User Story:** As an operator, I want telemetry and agent reasoning side by side on a dark dashboard, so that I can follow hardware events and agent decisions together.

#### Acceptance Criteria

1. THE Stitch_Lab SHALL render the Telemetry_Pane on the left and the Console_Pane on the right of a single view.
2. THE Stitch_Lab SHALL render with a dark color scheme in which body text has a contrast ratio of at least 4.5:1 against its background.
3. THE Telemetry_Pane SHALL display hardware Event_Envelopes and Warning_Events in timestamp order, showing each event's timestamp, Event_Kind, source, and payload fields.
4. THE Console_Pane SHALL display Reasoning_Trace_Events in timestamp order on the same timeline as the Telemetry_Pane.
5. WHEN a user selects a Reasoning_Trace_Event, THE Stitch_Lab SHALL scroll the Telemetry_Pane to and highlight the hardware Event_Envelope at the Reasoning_Trace_Event's Evaluation_Anchor.
6. THE Stitch_Lab SHALL display Warning_Events with a visual style that differs from hardware events and SHALL show the warning error kind and message.
7. THE Stitch_Lab SHALL display the current mode (`live` or `replay`) and, in Replay_Mode, the selected trace name and its Provenance.

### Requirement 28: Stitch Lab Shared Event Pipeline

**User Story:** As a Stitch Lab developer, I want live and replay events to flow through one validated pipeline, so that the UI behaves identically in both modes and bad input never breaks rendering.

#### Acceptance Criteria

1. THE Event_Pipeline SHALL accept Event_Envelopes from the Live_Mode SSE source and from the Replay_Player through one interface, and THE Stitch_Lab views SHALL consume only Event_Pipeline output.
2. THE Event_Pipeline SHALL validate every incoming SSE message and Trace_File line with the Tool_Core Zod Event_Envelope schema before rendering.
3. IF an incoming message or line fails validation, THEN THE Event_Pipeline SHALL skip the message or line and display a warning entry with the line number or SSE message identifier and the validation error.
4. THE Event_Pipeline SHALL order Event_Envelopes by timestamp, then by source, then by sequence number.
5. THE Event_Pipeline SHALL retain at most the most recent 5000 Event_Envelopes for display.
6. WHEN a user switches between Live_Mode and Replay_Mode at runtime, THE Event_Pipeline SHALL clear the displayed events and start consuming from the newly selected source.
7. WHILE in Live_Mode, IF the SSE connection to `http://127.0.0.1:8765/events` fails or closes, THEN THE Stitch_Lab SHALL display a disconnected status and reconnect with exponential backoff from 1 second to a maximum of 30 seconds.

### Requirement 29: Incident Replay Selector and Bundled Incident Traces

**User Story:** As a judge opening the public URL, I want preloaded incident recordings, so that I can test anomaly detection and patch approval with zero local hardware.

#### Acceptance Criteria

1. THE Incident_Replay_Selector SHALL list the Incident_Traces `vram-spike.jsonl`, `pcie-downgrade.jsonl`, and `thermal-throttle.jsonl`, shipped as static assets of the Stitch_Lab build.
2. WHERE a user selects a local Trace_File through the Incident_Replay_Selector, THE Stitch_Lab SHALL replay that file through the Event_Pipeline, reading the file only in the browser.
3. IF a selected Trace_File exceeds 50 MiB or 200000 lines, THEN THE Incident_Replay_Selector SHALL refuse the file and display the limit that was exceeded.
4. THE Replay_Player SHALL provide play, pause, seek, single-step, and playback speed controls with speeds 0.5x, 1x, 2x, and 4x.
5. THE Replay_Player SHALL schedule events from the recorded timestamps relative to the first event, scaled by the playback speed, and SHALL produce the same displayed state for the same trace and playback position.
6. THE Test_Suite SHALL validate every line of every Incident_Trace against the canonical Event_Envelope schema, and each Incident_Trace SHALL begin with a Session_Start_Event that states its Provenance.
7. THE Test_Suite SHALL verify that `trace_vram_hogs` flags at least one `runaway` process in `vram-spike.jsonl`, `inspect_pcie_bus` classifies at least one card as `degraded` in `pcie-downgrade.jsonl`, and `audit_kernel_throttling` reports a `thermal_throttle` finding in `thermal-throttle.jsonl`, each at a documented Evaluation_Anchor.
8. WHERE an Incident_Trace has Provenance `synthesized`, THE Stitch_Lab SHALL display a label stating that the trace was synthesized rather than recorded from hardware.
9. THE `vram-spike.jsonl` Incident_Trace SHALL have Provenance `recorded` and SHALL consist of Event_Envelopes emitted by the Daemon on real hardware while the Fault_Injector created VRAM pressure, captured through the recording option of Requirement 35.
10. THE `pcie-downgrade.jsonl` and `thermal-throttle.jsonl` Incident_Traces SHALL have Provenance `synthesized` and SHALL be produced by the Trace_Synthesizer.
11. THE Trace_Synthesizer SHALL build each synthesized Incident_Trace from the Daemon Pydantic models using a fixed seed and fixed timestamps, and SHALL serialize each line through the Event_Codec.
12. THE Trace_Synthesizer SHALL produce byte-identical output files on every run with the same script version.
13. IF an Event_Envelope built by the Trace_Synthesizer fails canonical Event_Envelope validation, THEN THE Trace_Synthesizer SHALL write no output file for that trace and exit with a non-zero status.
14. THE Test_Suite SHALL run the Trace_Synthesizer and verify that its output is byte-identical to the checked-in synthesized Incident_Traces.

### Requirement 30: Patch Approval Console

**User Story:** As an operator, I want to review a remediation preview and explicitly approve or reject it, so that no change happens without my decision.

#### Acceptance Criteria

1. THE Console_Pane SHALL provide controls to invoke each Diagnostic_Tool at the current Evaluation_Anchor and display the structured result.
2. WHEN a Diagnostic_Tool result flags a process as `zombie` or `runaway`, THE Console_Pane SHALL offer to prefill a `renice_rogue_process` request with that process's PID.
3. THE Console_Pane SHALL validate remediation form input with the same Zod input schemas the MCP_Server uses, before sending a request.
4. WHEN a Remediation_Tool returns a Dry_Run_Preview, THE Console_Pane SHALL display the preview, including the unified diff for `generate_systemd_override` or the current and requested nice values for `renice_rogue_process`, with Approve and Reject controls.
5. WHEN the user selects Approve, THE Console_Pane SHALL send the identical validated arguments shown in the preview with `confirm: true`.
6. WHEN the user selects Reject, THE Console_Pane SHALL send no confirmation request and SHALL record the rejection as a Console_Pane entry on the timeline.
7. WHEN a confirmed `generate_systemd_override` result returns, THE Console_Pane SHALL display the approved drop-in content and human instructions with a control to copy the content.
8. THE Console_Pane SHALL display the result `mode`, status, and `applied` value of every Remediation_Tool result.

### Requirement 31: Cloud Replay Deployment

**User Story:** As a judge, I want the public deployment to work fully without any local service, so that I can evaluate the system from a browser.

#### Acceptance Criteria

1. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL start in Replay_Mode with the Incident_Replay_Selector visible.
2. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL run all five tools through Tool_Core in the browser against the Event_Envelopes of the selected Trace_File.
3. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL make no network request other than requests for its own static assets, and SHALL send no request to a loopback address, the MCP_Server, or the Daemon.
4. WHERE the Stitch_Lab is built for cloud deployment, WHEN a Remediation_Tool is called with `confirm: true` and all validation passes, THE Stitch_Lab SHALL return a result with `mode: "replay"`, status `simulated_approved`, and `applied: false`.
5. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL hide the Live_Mode option.
6. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL supply Tool_Core with a Tool_Context that has mode `replay` and no Priority_Effect.
7. WHERE the Stitch_Lab is built for cloud deployment, THE Stitch_Lab SHALL complete the diagnostic and patch approval flows of Requirement 30 against each Incident_Trace with no Daemon, no MCP_Server, and no GPU.
8. WHERE the Stitch_Lab is built for cloud deployment, WHEN a Tool_Core invocation completes, THE Stitch_Lab SHALL add a Reasoning_Trace_Event to the Event_Pipeline with the content and timestamp rules of Requirement 26.1 and 26.2 and the source `stitch-lab`.

### Requirement 32: Property-Based Tests for Daemon Parsers

**User Story:** As a maintainer, I want every Daemon parser fuzzed with property-based tests, so that corrupted or truncated kernel files cannot crash the collector.

#### Acceptance Criteria

1. THE Test_Suite SHALL include `hypothesis` property tests for the Loadavg_Parser, Meminfo_Parser, DRM_Parser, NVML_Normalizer, Throttle_Decoder, Kernel_Log_Parser, and Trace_Reader.
2. THE Test_Suite SHALL verify for each Parser that arbitrary bytes, arbitrary text, and truncated prefixes of valid input produce either a validated model or a Warning_Event, with no unhandled exception (totality property).
3. THE Test_Suite SHALL verify that every model returned by each Parser satisfies the model's schema invariants (bounds property).
4. THE Test_Suite SHALL verify the Event_Codec round-trip property for generated valid Event_Envelopes of every Event_Kind.
5. THE Test_Suite SHALL verify the Throttle_Decoder round-trip property for generated unsigned 64-bit bitmasks.
6. THE Test_Suite SHALL verify that the Collector emits a Warning_Event and continues the sampling cycle when a fixture source file is missing, unreadable, empty, or corrupted.

### Requirement 33: Property-Based Tests for MCP Handlers

**User Story:** As a maintainer, I want every MCP tool handler and transport handler fuzzed with property-based tests, so that malformed agent input cannot cause unsafe changes or crash the server.

#### Acceptance Criteria

1. THE Test_Suite SHALL include `fast-check` property tests for the input handler of each of the five tools and for the JSON-RPC transport handler.
2. THE Test_Suite SHALL verify that every integer outside 0 to 19 is rejected as a `renice_rogue_process` `nice` value and every integer inside 0 to 19 is accepted.
3. THE Test_Suite SHALL verify that every generated unit name containing a character outside the Unit_Name_Pattern allowlist is rejected by `generate_systemd_override`.
4. THE Test_Suite SHALL verify that every Remediation_Tool call without `confirm: true` produces no change, by asserting that the mocked priority API and the filesystem receive no write call.
5. THE Test_Suite SHALL verify that every non-boolean `confirm` value is rejected by both Remediation_Tools.
6. THE Test_Suite SHALL verify that arbitrary and malformed JSON-RPC frames produce a JSON-RPC error or a valid response and leave the transport open.
7. THE Test_Suite SHALL verify that each Diagnostic_Tool returns equal results when invoked twice with equal input against the same generated Event_Envelope sequence (determinism property).
8. THE Test_Suite SHALL include a `fast-check` totality property test for the Tool_Core Trace_Reader, verifying that arbitrary lines produce either an Event_Envelope or a warning entry.

### Requirement 34: Test Determinism and Hardware Independence

**User Story:** As a maintainer, I want tests that run identically in CI without a GPU, so that failures are reproducible and the pipeline needs no special hardware.

#### Acceptance Criteria

1. THE Test_Suite SHALL run without GPU hardware, NVIDIA drivers, or a running Daemon, using mocked NVML responses and fixture files for `/proc` and `/sys/class/drm` content.
2. THE Test_Suite SHALL run `hypothesis` tests with a CI profile that uses fixed seeds and SHALL keep the `hypothesis` example database of failing examples as regression cases.
3. THE Test_Suite SHALL run `fast-check` tests with a fixed seed in CI and SHALL record each failing `seed` and `path` as an explicit regression case.
4. THE Test_Suite SHALL run in single-execution mode through `pytest` in `daemon/` and the package test script in `mcp-server/` and `stitch-lab/`.
5. THE Test_Suite SHALL use a mocked operating system priority API for `renice_rogue_process` tests, so that no test changes the priority of a real process.

### Requirement 35: Incident Trace Recording

**User Story:** As a demonstrator, I want the Fault_Injector to record a real VRAM incident from the running Daemon, so that the bundled `vram-spike.jsonl` trace comes from real hardware.

#### Acceptance Criteria

1. WHEN a user runs the Fault_Injector `vram` command with the `--record-traces` option, THE Fault_Injector SHALL subscribe to the Daemon SSE_Endpoint before allocating device memory.
2. THE Fault_Injector SHALL connect only to an SSE_Endpoint URL whose host is a loopback address, defaulting to `http://127.0.0.1:8765/events`.
3. IF the configured SSE_Endpoint URL has a host that is not a loopback address, THEN THE Fault_Injector SHALL refuse the request and exit with a non-zero status without allocating device memory.
4. IF the Daemon SSE_Endpoint is unreachable or sends no Session_Start_Event within 5 seconds of connecting, THEN THE Fault_Injector SHALL refuse the request and exit with a non-zero status without allocating device memory.
5. WHILE the `--record-traces` option is set, THE Fault_Injector SHALL apply the VRAM amount, duration, backend, and release rules of Requirement 15.
6. WHILE recording, THE Fault_Injector SHALL write the received Event_Envelopes in received order through the Event_Codec, beginning with the Daemon Session_Start_Event with Provenance `recorded`.
7. IF a received SSE message fails canonical Event_Envelope validation, THEN THE Fault_Injector SHALL write no line for that message and print a warning naming the SSE message identifier to standard error.
8. THE Fault_Injector SHALL use `stitch-lab/public/traces/vram-spike.jsonl` as the default recording destination path.
9. IF the recording destination path resolves, after resolving symbolic links and `..` segments, to a location outside the Incident_Trace_Directory, THEN THE Fault_Injector SHALL refuse the request and exit with a non-zero status without allocating device memory.
10. WHEN the device memory is released, THE Fault_Injector SHALL stop recording no later than 2 seconds after the release.
11. WHILE recording, THE Fault_Injector SHALL write the recording to a temporary file in the Incident_Trace_Directory.
12. WHEN recording completes successfully, THE Fault_Injector SHALL rename the temporary file to the destination path.
13. IF recording fails because of an SSE connection loss, a write error, or an exception, THEN THE Fault_Injector SHALL delete the temporary file, leave any existing file at the destination path unchanged, and exit with a non-zero status.
14. WHILE recording, THE Fault_Injector SHALL start no shell and build no command string from user input.

### Requirement 36: Shared Tool Core

**User Story:** As a maintainer, I want one browser-compatible implementation of the five tool handlers, so that the local MCP_Server and the static cloud Stitch_Lab produce the same results from the same trace.

#### Acceptance Criteria

1. THE MCP_Server SHALL invoke the five tool handlers only through Tool_Core.
2. THE Stitch_Lab SHALL invoke the five tool handlers only through Tool_Core.
3. THE Tool_Core SHALL import no Node.js built-in module and use no Node-only global API.
4. THE Tool_Core SHALL make no network request and no filesystem call.
5. THE Test_Suite SHALL verify Requirement 36.3 and 36.4 with a lint rule or static import check that fails when Tool_Core source imports a Node.js built-in module or calls a network or filesystem API.
6. THE Tool_Core SHALL accept, for each handler, a validated input, an Event_Envelope sequence, and a Tool_Context, and SHALL return a result that passes the handler's Zod output schema.
7. THE Tool_Core SHALL return equal results for equal validated input, equal Event_Envelope sequences, and equal Tool_Context values, whether the caller is the MCP_Server or the Stitch_Lab.
8. THE Tool_Core SHALL read no wall clock and no random source.
9. WHEN the Renice_Tool is called with `confirm: true`, all validation passes, and the Tool_Context contains no Priority_Effect, THE Tool_Core SHALL return a result with status `simulated_approved` and `applied: false`.
10. THE Tool_Core SHALL contain no implementation of the Priority_Effect.
11. THE MCP_Server SHALL supply a Priority_Effect in the Tool_Context only in Live_Mode.

## Resolved Decisions

1. **Incident trace provenance.** `vram-spike.jsonl` is recorded on a local RTX 4060 with the Fault_Injector `--record-traces` option and has Provenance `recorded` (Requirements 29.9 and 35). `pcie-downgrade.jsonl` and `thermal-throttle.jsonl` are schema-valid traces built by the Trace_Synthesizer and have Provenance `synthesized` (Requirements 29.10 to 29.14).
2. **Cloud hosting of tool execution.** In the static cloud deployment, the five handlers run as pure, deterministic functions in Tool_Core inside the browser (Requirements 31 and 36). The deployment stays fully static, and the local MCP_Server keeps strict `127.0.0.1` binding with no exception (Requirement 18.2).
3. **MCP transport.** The MCP_Server uses stdio and the SDK Streamable_HTTP_Transport, which may stream responses as SSE, bound only to `127.0.0.1` with `Host` and `Origin` checks (Requirements 18.1, 18.2, and 18.8 to 18.10).
4. **Renice direction.** Renice only lowers priority. The requested "clamped to 0..19" is implemented as strict rejection of values outside 0..19, per the steering rule, and priority raises are rejected (Requirements 24.3 and 24.7). No clamping occurs.
5. **Critical process denylist.** The Baseline_Denylist is a superset of the user's list (`systemd`, `init`, `kthreadd`, `Xorg`, `Hyprland`, `wayland`, `sshd`, `kiro`) and keeps the earlier safety-relevant names. The `NECRO_CRITICAL_PROCESSES` environment variable can add names but cannot remove baseline names (Requirements 17.9 to 17.13 and 24.12 to 24.13).
