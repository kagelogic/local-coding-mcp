import crypto from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Logger } from "../utils/logger.js";
import { createMcpServerInstance, type ServerDependencies } from "./create-server.js";

export interface McpSessionEntry {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
}

export interface SessionManagerOptions {
  readonly sseKeepAliveMs?: number;
}

// Explicit SSE comment heartbeat interval for Streamable HTTP streams. This keeps
// Cloudflare/proxy connections alive during long tool executions without adding SSE events.
export const SSE_KEEP_ALIVE_MS = 15_000;

export class SessionManager {
  private readonly sessions = new Map<string, McpSessionEntry>();
  private readonly sseKeepAliveMs: number;

  constructor(
    private readonly deps: ServerDependencies,
    private readonly logger: Logger,
    options: SessionManagerOptions = {},
  ) {
    this.sseKeepAliveMs = options.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS;
  }

  get(sessionId: string): McpSessionEntry | undefined {
    return this.sessions.get(sessionId);
  }

  async createSession(): Promise<{
    server: McpServer;
    transport: StreamableHTTPServerTransport;
    wasRegistered: () => boolean;
  }> {
    const server = await createMcpServerInstance(this.deps);
    let registeredId: string | null = null;

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      keepAliveMs: this.sseKeepAliveMs,
      // JSON responses on POST maximize compatibility with stricter MCP clients
      // (e.g. Gemini Web) while retaining Streamable HTTP GET SSE notifications.
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        registeredId = sessionId;
        this.sessions.set(sessionId, {
          server,
          transport,
        });
        this.logger.info("MCP session initialized", {
          sessionId,
          activeSessions: this.sessions.size,
        });
      },
    });

    transport.onclose = () => {
      const id = transport.sessionId ?? registeredId;
      if (id && this.sessions.delete(id)) {
        this.logger.info("MCP session closed", {
          sessionId: id,
          activeSessions: this.sessions.size,
        });
      }
      void server.close().catch(() => undefined);
    };

    transport.onerror = (error) => {
      this.logger.error("MCP transport error", {
        sessionId: transport.sessionId ?? registeredId ?? "unknown",
        error: error.message,
      });
    };

    try {
      await server.connect(transport);
    } catch (err) {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      throw err;
    }

    return {
      server,
      transport,
      wasRegistered: () => registeredId !== null,
    };
  }

  async closeAll(): Promise<void> {
    const snapshot = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.allSettled(
      snapshot.map(async (entry) => {
        await entry.transport.close().catch(() => undefined);
        await entry.server.close().catch(() => undefined);
      }),
    );
  }
}
