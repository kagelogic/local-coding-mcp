import fsp from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config/env.js";
import type { SessionManager } from "../mcp/session-manager.js";
import type { Logger } from "../utils/logger.js";
import { ASSETS_URL_PREFIX, resolveIconAsset } from "./icons.js";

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

function isAllowedHost(req: IncomingMessage, allowedHosts: ReadonlySet<string>): boolean {
  const rawHost = req.headers.host;
  const host = typeof rawHost === "string" ? rawHost.trim().toLowerCase() : "";
  return host.length > 0 && allowedHosts.has(host);
}

export // Cloudflare Tunnel / edge proxies may hold response headers until the first body byte.
// SSE handlers otherwise flush no bytes until the first event/keepalive tick, causing
// clients to time out while opening the Streamable HTTP notification stream. Inject an
// immediate SSE comment as soon as the transport flushes SSE headers.
function installInitialSseHeartbeat(res: ServerResponse): void {
  const originalWriteHead = res.writeHead.bind(res);
  const originalFlushHeaders = res.flushHeaders.bind(res);
  let isSseResponse = false;
  let heartbeatSent = false;

  res.writeHead = ((...args: Parameters<ServerResponse["writeHead"]>) => {
    for (const arg of args.slice(1)) {
      if (typeof arg === "object" && arg !== null && !Array.isArray(arg)) {
        for (const [key, value] of Object.entries(arg as Record<string, unknown>)) {
          if (
            key.toLowerCase() === "content-type" &&
            typeof value === "string" &&
            value.includes("text/event-stream")
          ) {
            isSseResponse = true;
          }
        }
      }
    }
    return originalWriteHead(...args);
  }) as ServerResponse["writeHead"];

  res.flushHeaders = () => {
    originalFlushHeaders();
    if (isSseResponse && !heartbeatSent && !res.writableEnded) {
      heartbeatSent = true;
      res.write(": keepalive\n\n");
    }
  };
}

function normalizePostAcceptHeader(req: IncomingMessage): void {
  if (req.method !== "POST") return;
  const raw = req.headers.accept;
  const accept = typeof raw === "string" ? raw.toLowerCase() : "";
  // JSON response mode plus Streamable HTTP requires both media types per the SDK,
  // but stricter clients (Gemini Web) send only application/json, */*, or no Accept.
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    req.headers.accept = "application/json, text/event-stream";
  }
}

export function parseRequestPathname(rawUrl: string | undefined): string {
  const url = new URL(rawUrl && rawUrl.length > 0 ? rawUrl : "/", "http://localhost");
  return url.pathname.replace(/\/+$/, "") || "/";
}

export function createHttpServer(
  config: AppConfig,
  sessionManager: SessionManager,
  logger: Logger,
): http.Server {
  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    let pathname: string;
    try {
      pathname = parseRequestPathname(req.url);
    } catch {
      sendJson(res, 400, { error: "Bad Request" });
      return;
    }

    // Internal loopback healthcheck (systemd/docker) without exposing info publicly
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

    if (pathname.startsWith(ASSETS_URL_PREFIX)) {
      if (!isAllowedHost(req, config.allowedHosts)) {
        sendJson(res, 403, { error: "Forbidden: Host header not allowed" });
        return;
      }
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }

      const fileName = pathname.slice(ASSETS_URL_PREFIX.length);
      const asset = resolveIconAsset(fileName);
      if (!asset) {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }

      try {
        const data = await fsp.readFile(asset.filePath);
        res.writeHead(200, {
          "Content-Type": asset.mimeType,
          "Content-Length": data.byteLength,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(data);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          sendJson(res, 404, { error: "Not Found" });
          return;
        }
        logger.error("Failed to serve icon asset", {
          file: asset.filePath,
          error: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 500, { error: "Internal Server Error" });
      }
      return;
    }

    if (pathname !== config.mcpEndpointPath) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    // Validate the Host header to prevent DNS rebinding
    if (!isAllowedHost(req, config.allowedHosts)) {
      sendJson(res, 403, { error: "Forbidden: Host header not allowed" });
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId =
      typeof sessionIdHeader === "string" && sessionIdHeader.trim().length > 0
        ? sessionIdHeader.trim()
        : undefined;

    normalizePostAcceptHeader(req);
    installInitialSseHeartbeat(res);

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

        // Always create a fresh session for initialize, ignoring any stale/retired
        // mcp-session-id header. Stricter clients (Gemini / MCP Java SDK) treat 400/404
        // on an initialize retry carrying a session header as fatal session loss.
        if (isInitializeRequest(parsedBody)) {
          let created: Awaited<ReturnType<SessionManager["createSession"]>>;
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
        } else if (sessionId) {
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
        } else {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Bad Request: Missing mcp-session-id or initialize payload",
            },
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
          if (req.method === "DELETE") {
            // DELETE is idempotent: a stale client closing an already-gone session
            // must not receive 404, which triggers session invalidation in some clients.
            res.writeHead(200, { "Content-Length": 0, "Cache-Control": "no-store" });
            res.end();
            return;
          }
          sendJson(res, 404, { error: "Session not found or expired" });
          return;
        }
        if (req.method === "GET") {
          // Replace any previous standalone SSE stream before opening a new one so
          // quick reconnects after a dropped stream do not fail with 409 Conflict.
          existing.transport.closeStandaloneSSEStream();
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

  // Prevent slowloris without breaking long-lived SSE streams; keepAliveTimeout > 90s Go net/http cloudflared pool
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 120_000;
  server.requestTimeout = 0;

  return server;
}
