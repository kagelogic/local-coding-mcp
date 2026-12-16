import type { ChildProcess } from "node:child_process";
import type { Logger } from "./logger.js";

const KILL_GRACE_MS = 3000;
const GROUP_POLL_MS = 25;

/**
 * Tracks active child processes with Process Group (PGID) isolation
 * to guarantee zero zombie/orphan processes during timeouts and shutdown.
 */
export class ProcessRegistry {
  private readonly active = new Set<ChildProcess>();
  private readonly groups = new Map<number, ChildProcess>();
  private readonly killing = new WeakMap<ChildProcess, Promise<void>>();

  constructor(private readonly logger: Logger) {}

  track(child: ChildProcess): void {
    this.active.add(child);
    const pid = child.pid;
    if (pid !== undefined && process.platform !== "win32") {
      this.groups.set(pid, child);
    }

    const cleanup = () => {
      this.active.delete(child);
      if (pid !== undefined && process.platform !== "win32" && !this.isGroupAlive(pid)) {
        this.groups.delete(pid);
      }
    };
    child.once("exit", cleanup);
    child.once("error", cleanup);
  }

  killProcessGroup(child: ChildProcess): Promise<void> {
    const existing = this.killing.get(child);
    if (existing) return existing;

    const promise = this.killProcessGroupInternal(child).finally(() => {
      this.killing.delete(child);
    });
    this.killing.set(child, promise);
    return promise;
  }

  private async killProcessGroupInternal(child: ChildProcess): Promise<void> {
    const pid = child.pid;
    if (pid === undefined) {
      this.active.delete(child);
      return;
    }

    if (process.platform === "win32") {
      return this.killWindowsProcess(child);
    }

    if (!this.isGroupAlive(pid)) {
      this.active.delete(child);
      this.groups.delete(pid);
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let hardTimeout: NodeJS.Timeout | undefined;
      let pollTimer: NodeJS.Timeout | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (pollTimer !== undefined) clearInterval(pollTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (hardTimeout !== undefined) clearTimeout(hardTimeout);
        this.active.delete(child);
        this.groups.delete(pid);
        resolve();
      };

      const checkGroup = () => {
        if (!settled && !this.isGroupAlive(pid)) {
          finish();
        }
      };

      this.sendSignal(child, "SIGTERM");
      pollTimer = setInterval(checkGroup, GROUP_POLL_MS);
      killTimer = setTimeout(() => {
        if (!settled && this.isGroupAlive(pid)) {
          this.sendSignal(child, "SIGKILL");
        }
      }, KILL_GRACE_MS);
      hardTimeout = setTimeout(finish, KILL_GRACE_MS + 2000);
    });
  }

  private killWindowsProcess(child: ChildProcess): Promise<void> {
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
        child.removeListener("exit", finish);
        child.removeListener("error", finish);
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

      const hardTimeout = setTimeout(finish, KILL_GRACE_MS + 2000);
      hardTimeout.unref();
    });
  }

  async shutdownAll(): Promise<void> {
    const snapshot = new Set<ChildProcess>([...this.active, ...this.groups.values()]);
    if (snapshot.size === 0) return;
    this.logger.info("Terminating active child process groups", { count: snapshot.size });
    await Promise.allSettled(Array.from(snapshot, (child) => this.killProcessGroup(child)));
  }

  private isGroupAlive(pgid: number): boolean {
    if (process.platform === "win32") return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  private sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      if (process.platform !== "win32") {
        // Negative PID targets the entire Process Group (parent + grandchildren)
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
          // Process has already exited
        }
      }
    }
  }
}
