# necro-kernel Safety and Testing Rules

These rules apply to all code generation, agent orchestration, and tests in this repository. Where they conflict with convenience or speed, these rules win.

## 1. Strict Schema Validation

Every boundary crossing must be validated against an explicit schema.

- **Python (`daemon/`):** use Pydantic v2 models (`BaseModel`, `model_validate`, `model_validate_json`). Do not use v1 APIs (`parse_obj`, `validator`, `class Config`).
- **TypeScript (`mcp-server/`, `stitch-lab/`):** use Zod schemas and `safeParse` or `parse` on all external input.
- **What counts as a boundary:**
  - Parsed output of `/proc`, `/sys/class/drm`, and NVML calls.
  - SSE events (emitted and consumed).
  - JSONL trace lines (written and read).
  - MCP tool inputs and outputs, and JSON-RPC messages.
  - Environment variables and config files.
- Never pass unvalidated `dict`, `any`, or `unknown` data across a boundary. Use strict types, and avoid `Any` and `any`.
- Validation failures produce structured errors or warning events. They must not produce unhandled exceptions.

## 2. Hardware and OS Safety

### NVML lifecycle

- `pynvml.nvmlShutdown()` must always run, and it must run inside a `try...finally` block that pairs with each `pynvml.nvmlInit()`.
- Do not rely on `atexit`, garbage collection, or the happy path for shutdown.
- Guard the shutdown itself so a failure there is logged as a warning and does not mask the original exception.

```python
pynvml.nvmlInit()
try:
    ...  # all NVML queries
finally:
    pynvml.nvmlShutdown()
```

### Remediation tools

`generate_systemd_override` and `renice_rogue_process` are human-in-the-loop tools. The following applies to both.

- **Never execute destructive shell commands directly.** No `exec`/`spawn`/`system` call may build a command from tool input. `generate_systemd_override` produces override file content and instructions for a human to review and apply. `renice_rogue_process` must not shell out with interpolated strings.
- **No shell interpolation.** If a subprocess is ever unavoidable, use an argument array with `shell: false`, and never join user input into a command string.
- **Explicit confirmation is required.** Each tool takes a `confirm` parameter. Without `confirm: true`, the tool changes nothing and returns a dry-run preview of what it would do. `confirm` must be validated as the literal `true` (`z.literal(true)` when applying). Truthy values such as `"true"`, `1`, or `"yes"` must be rejected.
- **Strict input validation:**
  - `nice` values are integers strictly bounded between `0` and `19` inclusive. Reject floats, `NaN`, negatives, and values above 19. Raising priority (negative nice) is out of scope.
  - PIDs are positive integers. Reject PID `0`, PID `1`, and other critical system processes.
  - systemd unit names are sanitized with a strict allowlist regex, for example `^[a-zA-Z0-9:_.@-]+\.(service|socket|timer|mount|target|path|slice|scope)$`. They have a length limit, and `/`, `..`, whitespace, shell metacharacters, and control characters are rejected.
  - Override values (such as resource limits) are validated against per-field allowlists or numeric bounds. Free-form directive injection (embedded newlines, extra sections) is rejected.
- Diagnostic tools (`inspect_pcie_bus`, `trace_vram_hogs`, `audit_kernel_throttling`) are read-only. They must never write to hardware, `/proc`, `/sys`, or the filesystem outside of the trace output.
- The daemon only reads from `/proc`, `/sys`, and NVML. It never writes to them.

## 3. Resilient Parsing

Corrupted, truncated, or missing files in `/sys/class/drm` or `/proc` are expected in the field (driver resets, hot-unplugged GPUs, containers, permissions, races with process exit).

- Treat every read as fallible: `FileNotFoundError`, `PermissionError`, `OSError`, `UnicodeDecodeError`, empty files, partial lines, unexpected fields, and values out of range.
- On failure, the parser returns a structured **warning event** (with a source path, an error kind, and a short message) and the collector continues with the next sample.
- A parse failure must never crash the SSE stream, the collector loop, or the MCP JSON-RPC transport. Catch narrowly, report structurally, and keep going.
- Never swallow errors silently. Never use bare `except:` or `catch {}` with no reporting.
- Warning events use the same event schema and appear in SSE, in JSONL traces, and in the Stitch Lab.
- Malformed JSON-RPC input to the MCP server returns a proper JSON-RPC error and leaves the transport open.

## 4. Property-Based Testing (PBT) Mandate

- **Python:** every low-level parser in `daemon/` (`/proc`, `/sys/class/drm`, NVML output normalizers, JSONL line readers) must have `hypothesis` property tests.
- **TypeScript:** every MCP tool input handler and transport handler in `mcp-server/` must have `fast-check` property tests.
- **Properties every parser and handler suite should cover:**
  - **Totality:** arbitrary input (random bytes, random text, truncated valid input) never raises an unhandled exception. It returns either a valid model or a structured warning or error.
  - **Round-trip:** valid model → serialize → parse returns an equal model (for JSONL and SSE payloads).
  - **Bounds:** validated outputs always satisfy the schema's invariants.
  - **Remediation inputs:** for `renice_rogue_process`, every integer outside `0..19` is rejected and every integer inside is accepted. For `generate_systemd_override`, generated unit names containing characters outside the allowlist are always rejected. For both, any call without `confirm: true` never applies a change.
  - **Transport:** arbitrary or malformed JSON-RPC frames never close or crash the transport.
- Example-based unit tests complement PBT tests but do not replace them. A new parser or tool handler is not complete without its property tests.
- PBT tests must be deterministic in CI: pin or record seeds, and keep failing examples (`hypothesis` database, `fast-check` `seed` and `path`) as regression cases.
- Tests must not require GPU hardware. Mock NVML and use fixture files for `/proc` and `/sys/class/drm` content.
- Commands (once the projects are scaffolded): `pytest` in `daemon/`, and the package's test script (for example `vitest --run`) in `mcp-server/` and `stitch-lab/`. Do not run watch-mode commands from agents.
