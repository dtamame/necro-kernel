import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { HTTP_HOST } from "../config.js";
import { INVALID_REQUEST, MAX_FRAME_BYTES, classifyFrame } from "../frame-guard.js";
import { describeError, logLine } from "../log.js";

/**
 * Streamable HTTP transport on 127.0.0.1 only. Each MCP session gets its own SDK server and
 * transport. Host and Origin must name loopback on this port (403 otherwise). Bodies over
 * 1 MiB get 413, and the body is drained so the server stays up.
 */

export const MCP_PATH = "/mcp";
export const MAX_SESSIONS = 16;
const INTERNAL_ERROR = -32603;
const SESSION_REQUIRED = -32000;

export interface HttpTransportOptions {
  readonly port: number;
  readonly createSessionServer: () => McpServer;
}

interface Session {
  readonly transport: StreamableHTTPServerTransport;
  readonly server: McpServer;
}

type BodyRead = { readonly tooLarge: true } | { readonly tooLarge: false; readonly bytes: Uint8Array };

function readBody(req: IncomingMessage, max: number): Promise<BodyRead> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.byteLength;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(tooLarge ? { tooLarge: true } : { tooLarge: false, bytes: Buffer.concat(chunks) });
    });
    req.on("error", reject);
  });
}

function sendJsonRpcError(res: ServerResponse, status: number, id: string | number | null, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }));
}

function sendPlain(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(message);
}

export function startHttpTransport(options: HttpTransportOptions): Promise<HttpServer> {
  const port = options.port;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const sessions = new Map<string, Session>();

  const openSession = async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    if (sessions.size >= MAX_SESSIONS) {
      sendJsonRpcError(res, 503, null, SESSION_REQUIRED, "too many MCP sessions");
      return;
    }
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId: string) => {
        sessions.set(sessionId, { transport, server });
      },
    });
    const server = options.createSessionServer();
    transport.onclose = () => {
      for (const [id, session] of sessions) {
        if (session.transport === transport) sessions.delete(id);
      }
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = req.headers.host?.toLowerCase();
    if (host === undefined || !allowedHosts.has(host)) return sendPlain(res, 403, "forbidden host");
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) return sendPlain(res, 403, "forbidden origin");

    const url = new URL(req.url ?? "/", `http://${HTTP_HOST}:${port}`);
    if (url.pathname !== MCP_PATH) return sendPlain(res, 404, "not found");

    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionHeader === "string" ? sessionHeader : undefined;

    if (req.method === "POST") {
      const body = await readBody(req, MAX_FRAME_BYTES);
      if (body.tooLarge) return sendJsonRpcError(res, 413, null, INVALID_REQUEST, `frame exceeds ${MAX_FRAME_BYTES} bytes`);

      const verdict = classifyFrame(body.bytes);
      if (verdict.kind === "error") return sendJsonRpcError(res, 400, verdict.id, verdict.code, verdict.message);
      if (verdict.kind === "drop") {
        res.writeHead(202).end();
        return;
      }
      const parsed = JSONRPCMessageSchema.safeParse(verdict.message);
      if (!parsed.success) return sendJsonRpcError(res, 400, null, INVALID_REQUEST, "invalid JSON-RPC message");

      if (sessionId !== undefined) {
        const session = sessions.get(sessionId);
        if (session === undefined) return sendJsonRpcError(res, 404, null, SESSION_REQUIRED, "unknown session");
        await session.transport.handleRequest(req, res, parsed.data);
        return;
      }
      if (!("method" in parsed.data) || parsed.data.method !== "initialize") {
        return sendJsonRpcError(res, 400, null, SESSION_REQUIRED, "missing mcp-session-id header");
      }
      await openSession(req, res, parsed.data);
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      const session = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (session === undefined) return sendJsonRpcError(res, 404, null, SESSION_REQUIRED, "unknown session");
      await session.transport.handleRequest(req, res);
      return;
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    sendPlain(res, 405, "method not allowed");
  };

  const httpServer = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      logLine("error", "http request failed", { message: describeError(err) });
      if (!res.headersSent) sendJsonRpcError(res, 500, null, INTERNAL_ERROR, "internal error");
    });
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, HTTP_HOST, () => {
      httpServer.off("error", reject);
      resolve(httpServer);
    });
  });
}
