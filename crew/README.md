# necro-kernel Kiro Crew

Three agents work as one team over the `necro-kernel` MCP server. The Kernel Watcher notices drift, the NVML Analyst finds the process behind it, and the Patch Surgeon proposes a bounded fix. A human approves every change.

This folder is self-contained so it can be copied unchanged into a standalone `necro-kernel-crew` repository. The machine-specific values are the two absolute paths in `mcp.json`: the built server and the trace directory.

## Roles and tools

| Agent | Definition | Tools it may call | Writes to the host? |
|---|---|---|---|
| Kernel Watcher | [`agents/kernel-watcher.md`](agents/kernel-watcher.md) | `inspect_pcie_bus`, `audit_kernel_throttling` | never |
| NVML Analyst | [`agents/nvml-analyst.md`](agents/nvml-analyst.md) | `trace_vram_hogs` | never |
| Patch Surgeon | [`agents/patch-surgeon.md`](agents/patch-surgeon.md) | `generate_systemd_override`, `renice_rogue_process` | only after a human sends `confirm: true` |

Only the Patch Surgeon can reach a remediation tool, and each remediation call starts as a dry run.

## Workflow

```
  ┌──────────────────┐   finding (degraded link, throttle, rising VRAM)
  │ Kernel Watcher   │──────────────────────────────┐
  │ read-only poll   │                              ▼
  └────────┬─────────┘                   ┌──────────────────────┐
           │ throttle or PCIe finding    │ NVML Analyst         │
           └────────────────────────────►│ trace_vram_hogs      │
                                         │ slope of VRAM growth │
                                         └──────────┬───────────┘
                                                    │ target PID, evidence
                                                    ▼
                                         ┌──────────────────────┐   dry-run preview
                                         │ Patch Surgeon        │──────────────────┐
                                         │ propose override or  │                  ▼
                                         │ bounded renice       │        ┌────────────────────┐
                                         └──────────────────────┘        │ Human reviews      │
                                                    ▲                    │ sends confirm:true │
                                                    └────────────────────┤ or rejects         │
                                                  approved request only  └────────────────────┘
```

1. **Watch.** The Kernel Watcher calls `inspect_pcie_bus` and `audit_kernel_throttling` at a fixed interval (for example every 60 seconds). It writes a finding only when something changed since the last poll.
2. **Analyze.** On a throttle or a PCIe finding, the NVML Analyst calls `trace_vram_hogs` with a window and a growth threshold. It reports zombie and runaway processes, plus the VRAM growth slope for each runaway candidate.
3. **Propose.** The Patch Surgeon turns a confirmed candidate into one of two proposals: a `MemoryMax`, `CPUQuota`, or `Nice` drop-in for a systemd unit, or a lower nice value for one PID. It always runs the dry run first and shows the diff or the current and requested nice values.
4. **Decide.** A human reviews the preview. Only an explicit approval causes a second call with `confirm: true`. Otherwise the proposal is closed as rejected, and the Patch Surgeon records why.

## Safety rules for the whole crew

- No agent runs a shell command or edits a file on the host. The MCP server has no such tool.
- No agent may call a remediation tool with `confirm: true` unless a human approved that exact request in the same conversation.
- Renice only lowers priority. Values outside 0 to 19 are refused, and PIDs 0, 1, and 2 and the system denylist are refused.
- Systemd override artifacts are produced for a human to review. Nothing is applied with `systemctl` from this crew.
- Every finding names the evidence: tool name, anchor sequence, and the values it read.

## Connecting the crew

1. Build the server: `npm run build -w @necro-kernel/tool-core && npm run build -w @necro-kernel/mcp-server`.
2. Start the local daemon: `cd daemon && uv run necro-daemon`.
3. Copy `mcp.json` into the crew's MCP configuration and replace `REPLACE_WITH_ABSOLUTE_PATH` with the absolute path to `mcp-server/dist/main.js`.
4. Start the crew. For replay without hardware, set `REPLAY_MODE` to `true` and point `TRACE_ROOT` and `TRACE_PATH` at a bundled incident trace.

The crew configuration uses the standard `mcpServers` shape. Check the field names against the Kiro version you run; the `autoApprove` list only ever names the three read-only tools.

## Where this fits

The crew is the agent layer of the README's architecture. It never reads `/proc`, `/sys`, or NVML directly; it sees the host only through the MCP tools, which read the daemon's validated event stream.
