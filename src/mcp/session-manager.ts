import crypto from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Logger } from "../utils/logger.js";
import { createMcpServerInstance, type ServerDependencies } from "./create-server.js";

export interface McpSessionEntry {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
}

export class SessionManager {
  private readonly sessions = new Map<string, McpSessionEntry>();

  constructor(
    private readonly deps: ServerDependencies,
    private readonly logger: Logger,
  ) {}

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
