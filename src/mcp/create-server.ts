import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "../config/env.js";
import type { PathJail } from "../security/path-jail.js";
import type { KeyedLock } from "../utils/keyed-lock.js";
import type { Logger } from "../utils/logger.js";
import type { ProcessRegistry } from "../utils/process-registry.js";
import { registerPatchTool } from "./tools/fs-patch.js";
import { registerReadTools, type SessionReadTracker } from "./tools/fs-read.js";
import { registerWriteTools } from "./tools/fs-write.js";
import { registerSearchTools } from "./tools/search.js";
import { type BackgroundJobManager, registerShellTools } from "./tools/shell.js";
import { registerSkillTool } from "./tools/skills.js";
import { registerTodoTool } from "./tools/todo.js";

export interface ServerDependencies {
  readonly config: AppConfig;
  readonly pathJail: PathJail;
  readonly fileLock: KeyedLock;
  readonly processRegistry: ProcessRegistry;
  readonly bgJobManager: BackgroundJobManager;
  readonly logger: Logger;
}

class InMemoryReadTracker implements SessionReadTracker {
  private readonly seen = new Map<string, string>();

  recordRead(canonicalPath: string, sha256: string): void {
    this.seen.set(canonicalPath, sha256);
  }

  hasRead(canonicalPath: string): boolean {
    return this.seen.has(canonicalPath);
  }
}

export async function createMcpServerInstance(deps: ServerDependencies): Promise<McpServer> {
  const server = new McpServer({
    name: "local-coding-mcp",
    version: "1.0.0",
  });

  const readTracker = new InMemoryReadTracker();

  registerReadTools(server, deps.config, deps.pathJail, readTracker);
  registerWriteTools(server, deps.config, deps.pathJail, deps.fileLock, readTracker);
  registerPatchTool(server, deps.config, deps.pathJail, deps.fileLock, readTracker);
  registerSearchTools(server, deps.config, deps.pathJail, deps.processRegistry);
  registerShellTools(
    server,
    deps.config,
    deps.pathJail,
    deps.processRegistry,
    deps.bgJobManager
  );
  registerTodoTool(server);
  registerSkillTool(server, deps.config, deps.pathJail, deps.logger);

  return server;
}
