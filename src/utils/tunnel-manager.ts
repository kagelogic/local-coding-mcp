import { type ChildProcess, spawn } from "node:child_process";
import readline from "node:readline";
import type { AppConfig } from "../config/env.js";
import type { Logger } from "./logger.js";
import type { ProcessRegistry } from "./process-registry.js";

/**
 * Manages the integrated `cloudflared` process lifecycle using the `TUNNEL_TOKEN`
 * env var (without exposing the token in argv/`ps`) and Process Group isolation.
 */
export class TunnelManager {
  private child: ChildProcess | null = null;
  private stopping = false;

  constructor(
    private readonly config: AppConfig,
    private readonly processRegistry: ProcessRegistry,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (!this.config.cfTunnelToken) {
      this.logger.debug("Cloudflare tunnel auto-start skipped (CLOUDFLARE_TUNNEL_TOKEN empty)");
      return;
    }
    if (this.child !== null || this.stopping) {
      return;
    }

    const child = spawn(this.config.cfTunnelBinary, ["tunnel", "--no-autoupdate", "run"], {
      env: {
        ...process.env,
        TUNNEL_TOKEN: this.config.cfTunnelToken,
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.processRegistry.track(child);

    const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });

    const redactToken = (line: string): string => {
      const token = this.config.cfTunnelToken;
      return token.length > 0 ? line.split(token).join("[REDACTED]") : line;
    };

    const logLine = (rawLine: string): void => {
      if (!rawLine.trim()) return;
      const line = redactToken(rawLine);
      // cloudflared logs normal HTTP/2 NO_ERROR client disconnects at ERR; keep them out of info logs.
      if (/stream \d+ canceled by remote with error code 0\b/.test(rawLine)) {
        this.logger.debug("cloudflared stream closed by client", { line });
        return;
      }
      this.logger.info("cloudflared", { line });
    };

    rlOut.on("line", logLine);
    rlErr.on("line", logLine);

    const cleanupStreams = () => {
      rlOut.close();
      rlErr.close();
    };

    child.once("error", (err: NodeJS.ErrnoException) => {
      cleanupStreams();
      if (this.child === child) this.child = null;
      if (err.code === "ENOENT") {
        this.logger.error("cloudflared binary not found", {
          binary: this.config.cfTunnelBinary,
        });
      } else {
        this.logger.error("cloudflared process error", { error: err.message });
      }
    });

    child.once("exit", (code, signal) => {
      cleanupStreams();
      if (this.child === child) this.child = null;
      if (!this.stopping) {
        this.logger.warn("cloudflared exited unexpectedly", { code, signal });
      } else {
        this.logger.info("cloudflared stopped", { code, signal });
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const current = this.child;
    if (!current) return;
    this.child = null;
    await this.processRegistry.killProcessGroup(current);
  }
}
