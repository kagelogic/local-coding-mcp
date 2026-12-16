import type { ChildProcess } from "node:child_process";
import type { Logger } from "./logger.js";

const KILL_GRACE_MS = 3000;

/**
 * Mengelola seluruh child process aktif dengan isolasi Process Group (PGID)
 * untuk menjamin ZERO zombie/orphan process saat timeout maupun shutdown.
 */
export class ProcessRegistry {
  private readonly active = new Set<ChildProcess>();

  constructor(private readonly logger: Logger) {}

  track(child: ChildProcess): void {
    this.active.add(child);
    const cleanup = () => {
      this.active.delete(child);
    };
    child.once("exit", cleanup);
    child.once("error", cleanup);
  }

  killProcessGroup(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      this.active.delete(child);
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimeout);
        this.active.delete(child);
        resolve();
      };

      child.once("exit", finish);
      child.once("error", finish);

      this.sendSignal(child, "SIGTERM");

      const killTimer = setTimeout(() => {
        if (!settled) {
          this.sendSignal(child, "SIGKILL");
        }
      }, KILL_GRACE_MS);
      killTimer.unref();

      const hardTimeout = setTimeout(() => {
        finish();
      }, KILL_GRACE_MS + 2000);
      hardTimeout.unref();
    });
  }

  async shutdownAll(): Promise<void> {
    const snapshot = Array.from(this.active);
    if (snapshot.length === 0) return;
    this.logger.info("Terminating active child process groups", { count: snapshot.length });
    await Promise.allSettled(snapshot.map((child) => this.killProcessGroup(child)));
  }

  private sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      if (process.platform !== "win32") {
        // Negatif PID menargetkan seluruh Process Group (parent + grandchildren)
        process.kill(-pid, signal);
      } else {
        child.kill(signal);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        try {
          child.kill(signal);
        } catch {
          // Proses sudah keluar
        }
      }
    }
  }
}
