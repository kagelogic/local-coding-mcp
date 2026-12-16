import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config/env.js";
import type { SessionManager } from "../mcp/session-manager.js";
import type { Logger } from "../utils/logger.js";

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    req.once("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new SyntaxError("Invalid JSON payload"));
      }
    });

    req.once("error", (err) => {
      reject(err);
    });
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export function createHttpServer(
  config: AppConfig,
  sessionManager: SessionManager,
  logger: Logger
): http.Server {
  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    // Healthcheck khusus loopback internal (systemd/docker) tanpa memaparkan info ke publik
    if (pathname === "/healthz" && req.method === "GET") {
      const remote = req.socket.remoteAddress ?? "";
      const isDirectLoopback =
        (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") &&
        !req.headers["cf-connecting-ip"];
      if (!isDirectLoopback) {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }
      sendJson(res, 200, { status: "ok", uptimeSec: Math.floor(process.uptime()) });
      return;
    }

    if (pathname !== config.mcpEndpointPath) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    // Validasi Host header untuk mencegah DNS rebinding
    const rawHost = req.headers.host;
    const host = typeof rawHost === "string" ? rawHost.trim().toLowerCase() : "";
    if (!host || !config.allowedHosts.has(host)) {
      sendJson(res, 403, { error: "Forbidden: Host header not allowed" });
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId =
      typeof sessionIdHeader === "string" && sessionIdHeader.trim().length > 0
        ? sessionIdHeader.trim()
        : undefined;

    try {
      if (req.method === "POST") {
        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBody(req);
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: Invalid JSON" },
            id: null,
          });
          return;
        }

        if (sessionId) {
          const existing = sessionManager.get(sessionId);
          if (!existing) {
            sendJson(res, 404, {
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found or expired" },
              id: null,
            });
            return;
          }
          await existing.transport.handleRequest(req, res, parsedBody);
        } else if (isInitializeRequest(parsedBody)) {
          let created;
          try {
            created = await sessionManager.createSession();
          } catch (err) {
            sendJson(res, 503, {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : "Service unavailable",
              },
              id: null,
            });
            return;
          }

          try {
            await created.transport.handleRequest(req, res, parsedBody);
          } finally {
            if (!created.wasRegistered()) {
              await created.transport.close().catch(() => undefined);
              await created.server.close().catch(() => undefined);
            }
          }
        } else {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: Missing mcp-session-id or initialize payload" },
            id: null,
          });
          return;
        }
      } else if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId) {
          sendJson(res, 400, { error: "Missing mcp-session-id header" });
          return;
        }
        const existing = sessionManager.get(sessionId);
        if (!existing) {
          sendJson(res, 404, { error: "Session not found or expired" });
          return;
        }
        await existing.transport.handleRequest(req, res);
      } else {
        res.setHeader("Allow", "GET, POST, DELETE");
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }

      logger.debug("MCP request handled", {
        method: req.method,
        sessionId: sessionId ?? "init",
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      logger.error("Unhandled MCP request error", {
        method: req.method,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Cegah slowloris tanpa memutus SSE stream jangka panjang; keepAliveTimeout > 90s Go net/http cloudflared pool
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 120_000;
  server.requestTimeout = 0;

  return server;
}
