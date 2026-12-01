import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AuditKernelThrottlingInputSchema,
  EventStore,
  GenerateSystemdOverrideInputSchema,
  InspectPcieBusInputSchema,
  ReniceRogueProcessInputSchema,
  TraceVramHogsInputSchema,
  buildReasoningEvent,
  invokeTool,
  type AgentReasoningEnvelope,
  type Mode,
  type PriorityEffect,
  type ToolContext,
  type ToolError,
  type ToolName,
  type ToolOutput,
  type ToolResult,
} from "@necro-kernel/tool-core";
import { z } from "zod";
import type { DataSource } from "./data-source.js";
import { describeError, logLine } from "./log.js";

/** Builds the MCP server that exposes the five Tool_Core tools. */

export interface ServerDeps {
  readonly source: Pick<DataSource, "events">;
  readonly mode: Mode;
  readonly denylist: readonly string[];
  /** Real priority adapter. Passed only in live mode. */
  readonly effect?: PriorityEffect;
  /** Receives each agent_reasoning event. Errors are logged and never reach the client. */
  readonly onReasoning: (event: AgentReasoningEnvelope) => void;
}

interface ToolDefinition {
  readonly name: ToolName;
  readonly description: string;
  readonly input: z.ZodType;
}

const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "inspect_pcie_bus",
    description: "Compare current and maximum PCIe link speed and width per card at the evaluation anchor. Read-only.",
    input: InspectPcieBusInputSchema,
  },
  {
    name: "trace_vram_hogs",
    description: "Rank GPU processes by VRAM and flag zombie and runaway processes. Read-only.",
    input: TraceVramHogsInputSchema,
  },
  {
    name: "audit_kernel_throttling",
    description: "Correlate GPU throttle reasons, CPU and memory pressure, and kernel log entries. Read-only.",
    input: AuditKernelThrottlingInputSchema,
  },
  {
    name: "generate_systemd_override",
    description:
      "Generate a systemd drop-in for a human to review and apply. Never runs systemctl or writes files. confirm must be the boolean true to approve.",
    input: GenerateSystemdOverrideInputSchema,
  },
  {
    name: "renice_rogue_process",
    description:
      "Lower the priority (raise nice) of one process. Dry run unless confirm is the boolean true. Live mode only.",
    input: ReniceRogueProcessInputSchema,
  },
];

/** Derives the MCP input schema from the Zod input schema. Refinements do not appear in the JSON schema. */
function inputSchemaOf(schema: z.ZodType): Tool["inputSchema"] {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema, { io: "input" }) };
  delete json.$schema;
  return { ...json, type: "object" } as Tool["inputSchema"];
}

const TOOL_LIST: readonly Tool[] = TOOL_DEFINITIONS.map((definition) => ({
  name: definition.name,
  description: definition.description,
  inputSchema: inputSchemaOf(definition.input),
}));

function errorResult(error: ToolError): CallToolResult {
  const plain: Record<string, unknown> = { ...error };
  return {
    isError: true,
    content: [{ type: "text", text: error.message }],
    structuredContent: { error: plain },
  };
}

function toCallToolResult(result: ToolResult<ToolOutput>): CallToolResult {
  if (!result.ok) return errorResult(result.error);
  const structured: Record<string, unknown> = { ...result.value };
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify(result.value) }],
    structuredContent: structured,
  };
}

function internalError(): CallToolResult {
  return errorResult({ code: "internal_error", message: "tool invocation failed" });
}

export function createMcpServer(deps: ServerDeps): Server {
  const server = new Server(
    { name: "necro-kernel-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  // Per-process counter. It advances only when an agent_reasoning event is emitted (Req 26.3).
  let reasoningSequence = 0;

  const contextFor = (): ToolContext => ({
    mode: deps.mode,
    denylist: deps.denylist,
    selfPids: { server: process.pid, parent: process.ppid },
    ...(deps.mode === "live" && deps.effect !== undefined ? { priorityEffect: deps.effect } : {}),
  });

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...TOOL_LIST] }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    try {
      const store = EventStore.fromEvents(deps.source.events());
      const invocation = invokeTool(request.params.name, request.params.arguments ?? {}, store, contextFor());

      const sessionStart = store.sessionStart;
      const event = buildReasoningEvent({
        source: "mcp-server",
        sequence: reasoningSequence,
        invocation,
        fallback:
          sessionStart === null ? undefined : { session_id: sessionStart.session_id, timestamp: sessionStart.timestamp },
      });
      if (event !== null) {
        reasoningSequence += 1;
        try {
          deps.onReasoning(event);
        } catch (err) {
          logLine("error", "reasoning sink failed", { message: describeError(err) });
        }
      }
      return toCallToolResult(invocation.result);
    } catch (err) {
      logLine("error", "tool call failed", { tool: request.params.name, message: describeError(err) });
      return internalError();
    }
  });

  return server;
}
