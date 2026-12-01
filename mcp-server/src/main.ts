import { appendFile } from "node:fs/promises";
import type { AgentReasoningEnvelope } from "@necro-kernel/tool-core";
import { loadConfig } from "./config.js";
import { LiveSource, ReplaySource, type DataSource } from "./data-source.js";
import { describeError, logLine } from "./log.js";
import { nodePriorityEffect } from "./priority-effect.js";
import { createMcpServer } from "./server.js";
import { GuardedStdioTransport } from "./transport/guarded-stdio.js";
import { startHttpTransport } from "./transport/http.js";

function writeStderrJson(payload: unknown): void {
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Appends each reasoning event as one JSON line. Writes are chained so the file keeps
 * sequence order. A failed write is logged and does not affect the tool result.
 */
function createReasoningSink(filePath: string | null): (event: AgentReasoningEnvelope) => void {
  let chain: Promise<void> = Promise.resolve();
  return (event) => {
    if (filePath === null) return;
    const line = `${JSON.stringify(event)}\n`;
    chain = chain
      .then(() => appendFile(filePath, line, "utf8"))
      .catch((err: unknown) => {
        logLine("error", "reasoning trace write failed", { message: describeError(err) });
      });
  };
}

function installShutdown(source: DataSource, stdin: NodeJS.ReadableStream | null): void {
  const stop = (): void => {
    source.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  stdin?.once("end", stop);
}

async function main(): Promise<void> {
  const loaded = loadConfig(process.env);
  if (!loaded.ok) {
    writeStderrJson({ error: "invalid_config", issues: loaded.issues });
    process.exit(2);
  }
  const config = loaded.config;
  const mode = config.replay === null ? "live" : "replay";

  const source: DataSource =
    config.replay === null
      ? new LiveSource(config.daemonOrigin)
      : new ReplaySource(config.replay.tracePath, config.traceRoot);

  try {
    await source.start();
  } catch (err) {
    writeStderrJson({ error: "source_unavailable", message: describeError(err) });
    process.exit(1);
  }

  // Replay mode never receives a priority effect, so it can never change a process.
  const effect = config.replay === null ? nodePriorityEffect : undefined;
  const serverDeps = {
    source,
    mode,
    denylist: config.denylist,
    effect,
    onReasoning: createReasoningSink(config.reasoningTracePath),
  } as const;

  if (config.transport === "stdio") {
    const server = createMcpServer(serverDeps);
    await server.connect(new GuardedStdioTransport({ input: process.stdin, output: process.stdout }));
    installShutdown(source, process.stdin);
    return;
  }

  await startHttpTransport({
    port: config.httpPort,
    createSessionServer: () => createMcpServer(serverDeps),
  });
  logLine("info", "streamable http transport listening", { host: config.httpHost, port: config.httpPort });
  installShutdown(source, null);
}

main().catch((err: unknown) => {
  writeStderrJson({ error: "fatal", message: describeError(err) });
  process.exit(1);
});
