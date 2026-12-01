# Implementation Plan: necro-kernel

This task list is derived from `requirements.md` (requirements 1 to 36) and `design.md` (components, data models, and correctness properties 1 to 82). Each task names the requirements it covers and, where a design property applies, the property number.

Checkbox meaning:
- `[x]` the code for the task is written on disk. Verification by a fresh run is noted where it is still pending.
- `[ ]` the task is not done. It needs hardware, a deployment, or a step that has not been run.

Verification status, as of the last recorded local runs:
- Daemon pytest suite: 57 tests collected. The last run had one failure, which has been fixed; a fresh run is still needed.
- Tool-core suite: 22 tests passed. MCP server suite: 13 tests passed. Stitch Lab suite: 8 tests passed.
- TypeScript and Vite builds for tool-core, mcp-server, and stitch-lab completed.

---

## 1. Shared event schema

- [x] 1.1 Define the canonical Pydantic v2 event envelope and all payload models in `daemon/src/necro_daemon/models.py`, including `session_start`, `system_load`, `memory`, `pcie_link`, `gpu_metrics`, `gpu_processes`, `processes`, `kernel_log`, `warning`, and `agent_reasoning`. _Requirements 1.1 to 1.5, 26.6. Design: Data Models._
- [x] 1.2 Mirror the envelope in Zod inside `packages/tool-core/src/schemas.ts`, accepting and rejecting the same input. _Requirements 1.6 to 1.8, 36. Design: Tool_Core Zod mirror._
- [x] 1.3 Add the hand-written fixture corpus used by both languages (`schemas/fixtures/`). _Requirement 1.7. Design: Schema_Conformance_Suite._
- [ ] 1.4 Generate `shared/event-envelope.schema.json` from the Pydantic models and commit it. Run `uv run --project daemon python -c "from necro_daemon.models import export_json_schema; export_json_schema()"` after every model change. A CI step should fail if the committed file differs from the export. _Requirement 1.8. Design: Schema export (drift check)._
- [x] 1.5 Implement the Event_Codec: one compact line per envelope, deterministic bytes, and a line reader with totality (never raises). _Requirements 2.1 to 2.7. Design: Event_Codec and Trace_Reader._

## 2. Daemon (`daemon/`, Python 3.12, FastAPI)

### 2a. Configuration and parsers

- [x] 2.1 Validate daemon environment variables with Pydantic, reject unknown `NECRO_DAEMON_*` names, and exit before binding the port on error. _Requirement 14. Design: DaemonConfig._
- [x] 2.2 Implement the `/proc/loadavg` parser, with the CPU count passed in. _Requirement 3._
- [x] 2.3 Implement the `/proc/meminfo` parser, converting kB to bytes and checking the required keys. _Requirement 4._
- [x] 2.4 Implement the DRM parsers for link speed, link width, PCI address, and card directory names, including the `Unknown` speed case. _Requirement 5._
- [x] 2.5 Implement the `/proc/<pid>/stat` flags parser used for the kernel-thread flag. _Requirement 8.7. Design: proc_stat._
- [x] 2.6 Implement the throttle-bitmask decoder, round-trip encoder, and the `UNKNOWN_BIT` handling. _Requirement 7. Design: Throttle_Decoder._
- [x] 2.7 Implement the NVML normalizer that turns raw GPU values into validated metrics and warnings, and the per-process normalizer that orders entries and sets the truncation flag. _Requirements 6.4, 6.5, 8.1, 8.2, 8.6. Design: NVML_Normalizer._
- [x] 2.8 Implement the `journalctl -o json` parser, skipping malformed lines with a warning. _Requirement 9.7. Design: Kernel_Log_Parser._

### 2b. Collectors and NVML lifecycle

- [x] 2.9 Implement the readers that return raw bytes and convert file errors into warnings, so one failing source never stops the cycle. _Requirements 5.7, 10.3. Design: Telemetry_Source_Readers._
- [x] 2.10 Implement the NVML adapter. `nvmlShutdown` runs in `finally` after every successful `nvmlInit`, and a shutdown failure is logged without hiding the original error. _Requirements 6.1, 6.2. Design: NVML_Adapter._
- [x] 2.11 Implement the NVML retry loop: a 30 second retry after unavailability, and recovery after a lost GPU. _Requirements 6.7 to 6.9._
- [x] 2.12 Implement the fixed-tick scheduler and the overrun warning. _Requirements 10.1, 10.4. Design: TickScheduler._
- [x] 2.13 Implement the kernel log poll: a fixed argument list, no shell, a 2 second timeout, and a change-only `kernel_log` event. _Requirements 9.1 to 9.6._
- [x] 2.14 Emit the `processes` event each tick: the top 64 processes by CPU plus every GPU process PID from the same tick. _Requirements 8.7, 8.8. Design: process selection._
- [x] 2.15 Limit per-source warnings to one per 60 seconds, and reset a source's warning state when it recovers. _Requirements 10.5, 10.6._

### 2c. Server, snapshot, and trace recording

- [x] 2.16 Serve `GET /events` as SSE with session start first, replay on `Last-Event-ID`, and client-scoped backpressure notices. _Requirements 11.1 to 11.8._
- [x] 2.17 Serve `GET /snapshot` with the latest event of each kind and a health section. _Requirements 12.1 to 12.3._
- [x] 2.18 Reject non-GET methods on the event paths with 405, and check the `Host` and `Origin` headers. _Requirements 11.10, 12.4. Design: HTTP app guards._
- [x] 2.19 Record the session to a JSONL trace with rotation, a size limit, and flush per line. _Requirement 13._
- [x] 2.20 Emit the session start with sequence 0 and provenance `recorded`. _Requirements 10.9, 1.4._

### 2d. Daemon tests

- [x] 2.21 Hypothesis properties for every parser, the codec, the throttle round-trip, and the journal parser. _Requirements 32.1 to 32.5. Design properties 1 to 36._
- [x] 2.22 Collector resilience test over corrupted `/proc` files. _Requirement 32.6._
- [x] 2.23 `/snapshot` and HTTP guard tests, the NVML fallback tests, and the process selection tests. _Requirements 11, 12, 6.7, 8.7._
- [ ] 2.24 Run `uv run pytest -v` in `daemon/` against the fixed test file and record a clean run. The last recorded run had one failure, which is fixed but not yet re-run.

## 3. Tool_Core (`packages/tool-core/`, shared pure TypeScript)

- [x] 3.1 Implement the Zod schemas for every envelope kind, the tool inputs and outputs, and the decimal-string throttle masks. _Requirements 1.6, 19.2, 36. Design: Zod mirror._
- [x] 3.2 Implement the trace reader that returns an envelope or a local warning and never throws. _Requirements 2.5, 33.8._
- [x] 3.3 Implement the ordered, immutable `EventStore` and the anchor resolution by `at_sequence`. _Requirements 19.7 to 19.10. Design: EventStore._
- [x] 3.4 Implement the tool context, the baseline denylist, the critical-process matching rule, and the `PriorityEffect` interface. _Requirements 24.6, 24.12, 24.13, 36._
- [x] 3.5 Implement the five tool handlers: `inspect_pcie_bus`, `trace_vram_hogs`, `audit_kernel_throttling`, `generate_systemd_override`, and `renice_rogue_process`. _Requirements 20 to 25._
- [x] 3.6 Implement `invokeTool`, the reasoning event builder, and the public exports. _Requirements 19.4, 26.1, 26.2._
- [x] 3.7 Property tests for the nice range, protected processes, corrupted lines, `confirm` values, no effect without approval, unit-name injection, and the purity check. _Requirements 33.2 to 33.5, 36.5. Design properties for Tool_Core._

## 4. MCP server (`mcp-server/`)

- [x] 4.1 Validate the environment: the replay switch, the trace path, the loopback daemon URL, the HTTP host and port, and the extra denylist names. _Requirements 17.1, 17.2, 17.9 to 17.13, 18.8._
- [x] 4.2 Implement the path guard: no `..` segment, and the resolved path must stay inside the trace root, including through symlinks. _Requirement 17.6. Design: path containment._
- [x] 4.3 Implement the live data source with SSE, backoff from 1 to 30 seconds, and `Last-Event-ID`. _Requirements 17.3, 17.4, 17.5._
- [x] 4.4 Implement the replay data source that reads only the trace file, with no network. _Requirement 17.6._
- [x] 4.5 Implement the frame guard: byte limit, UTF-8 check, JSON parse, and the JSON-RPC shape checks, returning forward, error, or drop. _Requirements 18.3 to 18.6, 33.6._
- [x] 4.6 Implement the stdio transport that writes logs only to stderr. _Requirement 18.7._
- [x] 4.7 Implement the Streamable HTTP transport on `127.0.0.1:8766/mcp`, with host and origin checks and a 1 MiB body limit. _Requirements 18.1, 18.2, 18.9, 18.10._
- [x] 4.8 Register the five tools with Zod-derived metadata, delegate to Tool_Core, and return structured errors. _Requirements 19.1 to 19.6._
- [x] 4.9 Implement the Node priority effect with `os.getPriority` and `os.setPriority`. No subprocess. _Requirements 24.9, 24.11._
- [x] 4.10 Emit one reasoning event per tool call, with the anchor timestamp, and optionally append it to a reasoning trace file. _Requirements 26.1 to 26.5._
- [x] 4.11 Property tests for the frame guard verdicts, the truncated and oversized requests, the tool input rules, the `confirm` gate, and the trace path guard. _Requirements 33.2 to 33.6. Design properties on the MCP server._
- [ ] 4.12 Replace the stale `DEFAULT_HTTP_PORT` expectations with an explicit port test, and confirm the HTTP transport starts on 8766 in a live run.

## 5. Fault injection and incident traces (`scripts/`, `stitch-lab/public/traces/`)

- [x] 5.1 Implement `scripts/inject_fault.py` with `--mode vram` and `--mode cpu`. The VRAM run ramps allocations, using the PyTorch, CuPy, or CUDA runtime backend. The CPU run starts marked worker processes. _Requirements 15, 16._
- [x] 5.2 Add the bounded limits to fault injection: a duration limit, a size limit, and release on exit, `Ctrl-C`, or a signal. _Requirements 15.2, 15.3, 15.6, 16.5, 16.6._
- [x] 5.3 Add `--record-traces`: it writes to a temporary file and renames it only after a clean finish, and it refuses to start when the daemon is unreachable. _Requirement 35._
- [x] 5.4 Implement `scripts/synthesize_traces.py`, a deterministic generator with a fixed session id and fixed timestamps. _Requirement 29.9 to 29.13._
- [x] 5.5 Write `pcie-downgrade.jsonl` and `thermal-throttle.jsonl` as synthesized traces, with `anchors.json` listing the evaluation anchors. _Requirements 29.7, 29.8._
- [x] 5.6 Write a synthesized placeholder `vram-spike.jsonl`, labeled `synthesized`, so the replay path works before a real recording exists.
- [ ] 5.7 Run `uv run --project daemon python scripts/synthesize_traces.py` and confirm that the checked-in traces match the generator output. Fix whichever side differs.
- [ ] 5.8 Record `vram-spike.jsonl` on the RTX 4060 with `inject_fault.py --mode vram --record-traces`, so its provenance is `recorded`. Then update `anchors.json` with the anchor from the real recording. _Requirements 29.1, 29.7, 29.8. Blocks the recorded-provenance test._

## 6. The Stitch Lab (`stitch-lab/`)

- [x] 6.1 Build the shared event pipeline: validate every incoming line, skip invalid lines with a warning, order by timestamp, source, and sequence, and cap at 5000 events. _Requirements 28.1 to 28.5. Design: Event_Pipeline._
- [x] 6.2 Build the replay player with play, pause, seek, step, and the speeds 0.5x, 1x, 2x, and 4x. The displayed state depends only on the trace and the position. _Requirements 29.4, 29.5._
- [x] 6.3 Build the incident replay selector for the three bundled traces, with the 50 MiB and 200000-line limits and the synthesized label. _Requirements 29.1 to 29.3, 29.8._
- [x] 6.4 Build the telemetry pane, the MCP console, the dry-run and approval cards, and the approved drop-in copy control. _Requirements 27.1, 27.3, 30.1 to 30.8._
- [x] 6.5 Build the live adapter with `EventSource`, the backoff from 1 to 30 seconds, and a local-only build path. _Requirements 28.7, 27.7._
- [x] 6.6 Run the remediation tools only in replay mode and show their result `mode`, `status`, and `applied`. _Requirements 31.3, 30.8._
- [x] 6.7 Add the theme tokens with a contrast check of at least 4.5:1 for text. _Requirement 27.2._
- [x] 6.8 Tests for the loader, the scrubber math, the speed set, the backoff, and the contrast ratios. _Requirements 32.6, 34.4._
- [ ] 6.9 Add the cloud bundle scan test: a cloud build must contain no `127.0.0.1`, `localhost`, `[::1]`, or `:8765`. The design requires it, and it is not written yet. _Requirement 31.2._

## 7. Cloud deployment

- [ ] 7.1 Build the cloud target with `VITE_DEPLOY_TARGET=cloud npm run build -w @necro-kernel/stitch-lab`, and confirm the output starts in replay mode, hides live mode, and makes no requests except to its own static assets. _Requirements 31.1 to 31.4, 31.7._
- [ ] 7.2 Deploy the static build to a public host, and check that each incident trace loads and the diagnostic and approval flows complete with no daemon and no GPU. _Requirements 29.1, 31.2, 31.3._

## 8. Hackathon deliverables (outside the formal requirements)

- [x] 8.1 Root `README.md`: architecture, quickstart, `.kiro` artifacts, and the property-based testing section.
- [x] 8.2 Kiro Crew folder `crew/`: the three agents, the workflow, and the MCP wiring.
- [x] 8.3 Kiro hooks `.kiro/hooks/pbt-daemon-on-save.json` and `.kiro/hooks/pbt-mcp-server-on-save.json`, which run the property-based suites on save.

## 9. Final verification

- [ ] 9.1 Run every suite from a clean install: `npm install`, `cd daemon && uv sync`, then the daemon, tool-core, mcp-server, and stitch-lab test commands, and the three builds.
- [ ] 9.2 Replay each incident trace through the MCP server in `REPLAY_MODE=true`, and confirm the anchor findings: `trace_vram_hogs` flags a runaway process in `vram-spike.jsonl`, `inspect_pcie_bus` flags a degraded card in `pcie-downgrade.jsonl`, and `audit_kernel_throttling` reports a thermal throttle in `thermal-throttle.jsonl`.
