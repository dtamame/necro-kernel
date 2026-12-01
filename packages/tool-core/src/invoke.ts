import { z } from "zod";
import type { ToolContext } from "./context.js";
import type { EventStore } from "./engine.js";
import { fail, type ToolIssue, type ToolResult } from "./result.js";
import * as tools from "./tools.js";
import {
  type AgentReasoningPayload,
  type Anchor,
  type AuditKernelThrottlingOutput,
  type InspectPcieBusOutput,
  type GenerateSystemdOverrideOutput,
  type Mode,
  type ReniceRogueProcessOutput,
  type TraceVramHogsOutput,
  AgentReasoningEnvelopeSchema,
  AuditKernelThrottlingInputSchema,
  AuditKernelThrottlingOutputSchema,
  EPOCH_TIMESTAMP,
  GenerateSystemdOverrideInputSchema,
  GenerateSystemdOverrideOutputSchema,
  InspectPcieBusInputSchema,
  InspectPcieBusOutputSchema,
  NIL_UUID,
  ReniceRogueProcessInputSchema,
  ReniceRogueProcessOutputSchema,
  SCHEMA_VERSION,
  TraceVramHogsInputSchema,
  TraceVramHogsOutputSchema,
} from "./schemas.js";

/** The dispatcher and reasoning builder. Both are pure and never throw. */

export const TOOL_NAMES = [
  "inspect_pcie_bus",
  "trace_vram_hogs",
  "audit_kernel_throttling",
  "generate_systemd_override",
  "renice_rogue_process",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolOutput =
  | InspectPcieBusOutput
  | TraceVramHogsOutput
  | AuditKernelThrottlingOutput
  | GenerateSystemdOverrideOutput
  | ReniceRogueProcessOutput;

/** Normalized tool input as recorded in an agent_reasoning event. */
export type NormalizedInput = NonNullable<AgentReasoningPayload["input"]>;

export interface Invocation {
  /** Tool name, or null for an unregistered name. */
  readonly tool: ToolName | null;
  readonly mode: Mode;
  /** Evaluation anchor the handler used, or null when the tool has none. */
  readonly anchor: Anchor | null;
  /** Input with defaults filled in, or null when input validation failed. */
  readonly normalizedInput: NormalizedInput | null;
  readonly result: ToolResult<ToolOutput>;
}

function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

interface RawIssue {
  readonly code: string;
  readonly message: string;
  readonly path: readonly PropertyKey[];
  readonly keys?: readonly string[];
}

/** Maps Zod issues to tool issues. Undeclared properties are reported under their own name. */
function invalidInput(tool: ToolName, mode: Mode, issues: readonly RawIssue[]): Invocation {
  const mapped: ToolIssue[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys" && issue.keys !== undefined) {
      for (const key of issue.keys) mapped.push({ path: key, message: "unrecognized property" });
    } else {
      mapped.push({ path: issue.path.map((p) => String(p)).join("."), message: issue.message });
    }
  }
  return {
    tool,
    mode,
    anchor: null,
    normalizedInput: null,
    result: fail("validation_error", "tool input failed validation", { issues: mapped }),
  };
}

/** Validates a handler output against its schema. A mismatch becomes internal_error. */
function checkOutput<O>(schema: z.ZodType<O>, result: ToolResult<O>): ToolResult<O> {
  if (!result.ok) return result;
  const parsed = schema.safeParse(result.value);
  if (!parsed.success) return fail("internal_error", "handler output failed schema validation");
  return { ok: true, value: parsed.data };
}

function dispatch(name: string, raw: unknown, store: EventStore, ctx: ToolContext): Invocation {
  if (!isToolName(name)) {
    return {
      tool: null,
      mode: ctx.mode,
      anchor: null,
      normalizedInput: null,
      result: fail("unknown_tool", `unknown tool: ${name}`),
    };
  }

  switch (name) {
    case "inspect_pcie_bus": {
      const parsed = InspectPcieBusInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(name, ctx.mode, parsed.error.issues);
      const input = parsed.data;
      return {
        tool: name,
        mode: ctx.mode,
        anchor: store.resolveAnchor(input.at_sequence) ?? null,
        normalizedInput: { at_sequence: input.at_sequence ?? null },
        result: checkOutput(
          InspectPcieBusOutputSchema,
          tools.inspectPcieBus(input, store, ctx),
        ),
      };
    }
    case "trace_vram_hogs": {
      const parsed = TraceVramHogsInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(name, ctx.mode, parsed.error.issues);
      const input = parsed.data;
      const defaults = tools.TRACE_VRAM_DEFAULTS;
      return {
        tool: name,
        mode: ctx.mode,
        anchor: store.resolveAnchor(input.at_sequence) ?? null,
        normalizedInput: {
          at_sequence: input.at_sequence ?? null,
          limit: input.limit ?? defaults.limit,
          window_samples: input.window_samples ?? defaults.window_samples,
          growth_threshold_mib: input.growth_threshold_mib ?? defaults.growth_threshold_mib,
        },
        result: checkOutput(TraceVramHogsOutputSchema, tools.traceVramHogs(input, store, ctx)),
      };
    }
    case "audit_kernel_throttling": {
      const parsed = AuditKernelThrottlingInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(name, ctx.mode, parsed.error.issues);
      const input = parsed.data;
      return {
        tool: name,
        mode: ctx.mode,
        anchor: store.resolveAnchor(input.at_sequence) ?? null,
        normalizedInput: { at_sequence: input.at_sequence ?? null },
        result: checkOutput(
          AuditKernelThrottlingOutputSchema,
          tools.auditKernelThrottling(input, store, ctx),
        ),
      };
    }
    case "generate_systemd_override": {
      const parsed = GenerateSystemdOverrideInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(name, ctx.mode, parsed.error.issues);
      const input = parsed.data;
      return {
        tool: name,
        mode: ctx.mode,
        anchor: null,
        normalizedInput: {
          unit: input.unit,
          directives: input.directives,
          confirm: input.confirm ?? false,
        },
        result: checkOutput(
          GenerateSystemdOverrideOutputSchema,
          tools.generateSystemdOverride(input, store, ctx),
        ),
      };
    }
    case "renice_rogue_process": {
      const parsed = ReniceRogueProcessInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(name, ctx.mode, parsed.error.issues);
      const input = parsed.data;
      return {
        tool: name,
        mode: ctx.mode,
        anchor: store.resolveAnchor() ?? null,
        normalizedInput: { pid: input.pid, nice: input.nice, confirm: input.confirm ?? false },
        result: checkOutput(
          ReniceRogueProcessOutputSchema,
          tools.reniceRogueProcess(input, store, ctx),
        ),
      };
    }
  }
}

/**
 * Validates the raw input with the tool's Zod schema, runs the handler, and validates
 * the output. Unknown names return unknown_tool. Invalid input returns validation_error.
 * Handler exceptions return internal_error. This function never throws.
 */
export function invokeTool(name: string, rawInput: unknown, store: EventStore, ctx: ToolContext): Invocation {
  try {
    return dispatch(name, rawInput, store, ctx);
  } catch {
    return {
      tool: isToolName(name) ? name : null,
      mode: ctx.mode,
      anchor: null,
      normalizedInput: null,
      result: fail("internal_error", "tool invocation failed"),
    };
  }
}

/** One line for the Console_Pane timeline. Deterministic for equal outputs. */
function summarize(value: ToolOutput): string {
  switch (value.tool) {
    case "inspect_pcie_bus": {
      if (value.cards.length === 0) return "no pcie_link cards";
      return value.cards.map((c) => `${c.card} ${c.classification}`).join(", ");
    }
    case "trace_vram_hogs": {
      const flagged = value.processes.filter((p) => p.flags.length > 0).length;
      return `${value.total_candidates} GPU process(es) ranked, ${flagged} flagged`;
    }
    case "audit_kernel_throttling":
      return `${value.gpus.length} GPU(s), ${value.findings.length} finding(s)`;
    case "generate_systemd_override":
      return `${value.status} for ${value.artifact.unit}`;
    case "renice_rogue_process":
      return `${value.status} for pid ${value.pid}`;
  }
}

export interface ReasoningEventArgs {
  readonly source: "mcp-server" | "stitch-lab";
  /** Sequence number assigned by the caller (Req 26.3). */
  readonly sequence: number;
  readonly invocation: Invocation;
  /** Used when the invocation has no anchor. Defaults to the nil session and epoch timestamp. */
  readonly fallback?: { readonly session_id: string; readonly timestamp: string };
}

/**
 * Builds an agent_reasoning envelope from an invocation. The timestamp and session come
 * from the anchor. Returns null for unregistered tool names, which record no event.
 * The result is validated with the envelope schema before it is returned.
 */
export function buildReasoningEvent(args: ReasoningEventArgs) {
  const inv = args.invocation;
  if (inv.tool === null) return null;
  const fallback = args.fallback ?? { session_id: NIL_UUID, timestamp: EPOCH_TIMESTAMP };
  const r = inv.result;

  const envelope = {
    schema_version: SCHEMA_VERSION,
    session_id: inv.anchor?.session_id ?? fallback.session_id,
    source: args.source,
    sequence: args.sequence,
    timestamp: inv.anchor?.timestamp ?? fallback.timestamp,
    kind: "agent_reasoning",
    payload: {
      tool: inv.tool,
      status: r.ok ? r.value.status : "error",
      summary: (r.ok ? summarize(r.value) : `${r.error.code}: ${r.error.message}`).slice(0, 2048),
      error_code: r.ok ? null : r.error.code,
      anchor_sequence: inv.anchor?.sequence ?? null,
      mode: inv.mode,
      input: inv.normalizedInput,
    },
  };

  const parsed = AgentReasoningEnvelopeSchema.safeParse(envelope);
  return parsed.success ? parsed.data : null;
}
