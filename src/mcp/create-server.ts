import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "../config/env.js";
import type { PathJail } from "../security/path-jail.js";
import { buildServerIcons } from "../server/icons.js";
import type { KeyedLock } from "../utils/keyed-lock.js";
import type { Logger } from "../utils/logger.js";
import type { ProcessRegistry } from "../utils/process-registry.js";
import { SERVER_VERSION } from "../version.js";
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

const SERVER_INSTRUCTIONS = [
  "Local coding MCP server for workspace file reading, writing, patching, search, shell execution, session todo tracking, and on-demand skill loading.",
  "Keep all filesystem and shell paths inside the configured workspace roots; read files before editing when required, use apply_patch for targeted replacements, and use background shell jobs for long-running commands.",
  'Use the skill tool with action="list" to browse available skills and action="load" with name to load one skill on demand.',
].join(" ");

export async function createMcpServerInstance(deps: ServerDependencies): Promise<McpServer> {
  const icons = buildServerIcons(deps.config);
  const server = new McpServer(
    {
      name: "local-coding-mcp",
      version: SERVER_VERSION,
      ...(icons !== undefined ? { icons } : {}),
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const readTracker = new InMemoryReadTracker();

  registerReadTools(server, deps.config, deps.pathJail, readTracker);
  registerWriteTools(server, deps.config, deps.pathJail, deps.fileLock, readTracker);
  registerPatchTool(server, deps.config, deps.pathJail, deps.fileLock, readTracker);
  registerSearchTools(server, deps.config, deps.pathJail, deps.processRegistry);
  registerShellTools(server, deps.config, deps.pathJail, deps.processRegistry, deps.bgJobManager);
  registerTodoTool(server);
  registerSkillTool(server, deps.config, deps.logger);

  return server;
}
