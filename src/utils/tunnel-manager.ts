import { type ChildProcess, spawn } from "node:child_process";
import readline from "node:readline";
import type { AppConfig } from "../config/env.js";
import type { Logger } from "./logger.js";
import type { ProcessRegistry } from "./process-registry.js";

/**
 * Mengelola lifecycle proses `cloudflared` terintegrasi menggunakan `TUNNEL_TOKEN`
 * env var (tanpa mengekspos token di argv/`ps`) serta isolasi Process Group.
 */
export class TunnelManager {
  private child: ChildProcess | null = null;
  private stopping = false;

  constructor(
    private readonly config: AppConfig,
    private readonly processRegistry: ProcessRegistry,
    private readonly logger: Logger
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

    rlOut.on("line", (line) => {
      if (line.trim()) this.logger.info("cloudflared", { line });
    });
    rlErr.on("line", (line) => {
      if (line.trim()) this.logger.info("cloudflared", { line });
    });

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
