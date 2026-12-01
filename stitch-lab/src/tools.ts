import {
  BASELINE_DENYLIST,
  EventStore,
  buildReasoningEvent,
  invokeTool,
  type AgentReasoningEnvelope,
  type EventEnvelope,
  type Invocation,
  type ToolContext,
} from "@necro-kernel/tool-core";

/**
 * Stitch_Lab tool context: replay mode, the baseline denylist, and no PriorityEffect.
 * The Stitch_Lab never changes host state, so no effect is ever passed in.
 */
export const STITCH_TOOL_CONTEXT: ToolContext = {
  mode: "replay",
  denylist: BASELINE_DENYLIST,
  selfPids: null,
};

export interface ToolRun {
  readonly invocation: Invocation;
  /** agent_reasoning event for the timeline, or null when it could not be built. */
  readonly reasoning: AgentReasoningEnvelope | null;
}

/** Runs one tool over the given events and builds its reasoning event (source stitch-lab). */
export function runTool(
  name: string,
  rawInput: unknown,
  events: readonly EventEnvelope[],
  sequence: number,
): ToolRun {
  const store = EventStore.fromEvents(events);
  const invocation = invokeTool(name, rawInput, store, STITCH_TOOL_CONTEXT);
  const start = store.sessionStart;
  const reasoning = buildReasoningEvent({
    source: "stitch-lab",
    sequence,
    invocation,
    ...(start === null ? {} : { fallback: { session_id: start.session_id, timestamp: start.timestamp } }),
  });
  return { invocation, reasoning };
}
