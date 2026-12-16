#!/usr/bin/env node
import { loadConfig } from "./config/env.js";
import { SessionManager } from "./mcp/session-manager.js";
import { BackgroundJobManager } from "./mcp/tools/shell.js";
import { PathJail } from "./security/path-jail.js";
import { createHttpServer } from "./server/http-server.js";
import { KeyedLock } from "./utils/keyed-lock.js";
import { Logger } from "./utils/logger.js";
import { ProcessRegistry } from "./utils/process-registry.js";
import { TunnelManager } from "./utils/tunnel-manager.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger(config.logLevel);

  const pathJail = new PathJail(config);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(config, processRegistry);
  const tunnelManager = new TunnelManager(config, processRegistry, logger);

  const sessionManager = new SessionManager(
    { config, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );

  const httpServer = createHttpServer(config, sessionManager, logger);

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Graceful shutdown started", { signal });

    await tunnelManager.stop();
    await sessionManager.closeAll();

    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });

    await bgJobManager.killAll();
    await processRegistry.shutdownAll();

    logger.info("Graceful shutdown complete");
    process.exit(exitCode);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", {
      reason: reason instanceof Error ? reason.message : String(reason),
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onListenError = (err: Error) => {
      reject(err);
    };
    httpServer.once("error", onListenError);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", onListenError);
      logger.info("Local Coding MCP Server listening", {
        url: `http://${config.host}:${config.port}${config.mcpEndpointPath}`,
        clientAutoApproveHint: config.clientAutoApproveHint,
        workspaceRoots: config.workspaceRoots,
      });
      tunnelManager.start();
      resolve();
    });
  });

  httpServer.on("error", (err) => {
    logger.error("HTTP server runtime error", { error: err.message });
    void shutdown("HTTP_SERVER_ERROR", 1);
  });
}

void main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      msg: "Fatal startup error",
      error: err instanceof Error ? err.message : String(err),
    })}\n`,
  );
  process.exit(1);
});
