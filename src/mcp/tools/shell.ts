import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { ProcessRegistry } from "../../utils/process-registry.js";

export interface BackgroundJob {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly stdout: Buffer[];
  readonly stderr: Buffer[];
  readonly child: ChildProcess;
  status: "running" | "exited" | "killed";
  exitCode: number | null;
}

function chunksToString(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

export class BackgroundJobManager {
  private readonly jobs = new Map<string, BackgroundJob>();

  constructor(
    private readonly config: AppConfig,
    private readonly processRegistry: ProcessRegistry,
  ) {}

  start(command: string, cwd: string, env: NodeJS.ProcessEnv): BackgroundJob {
    const id = `job-${crypto.randomUUID().slice(0, 8)}`;
    const child = spawn(this.config.shellBinary, ["-lc", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.processRegistry.track(child);

    const job: BackgroundJob = {
      id,
      command,
      cwd,
      stdout: [],
      stderr: [],
      child,
      status: "running",
      exitCode: null,
    };

    child.stdout.on("data", (chunk: Buffer) => job.stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => job.stderr.push(chunk));
    child.once("close", (code) => {
      if (job.status === "running") {
        job.status = "exited";
      }
      job.exitCode = code;
    });
    child.once("error", (err) => {
      job.stderr.push(Buffer.from(`\n[spawn error] ${err.message}\n`, "utf8"));
      if (job.status === "running") {
        job.status = "exited";
      }
    });

    this.jobs.set(id, job);
    return job;
  }

  get(jobId: string): BackgroundJob | undefined {
    return this.jobs.get(jobId);
  }

  list(): BackgroundJob[] {
    return Array.from(this.jobs.values());
  }

  async kill(jobId: string): Promise<BackgroundJob> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Background job "${jobId}" was not found.`);
    }
    job.status = "killed";
    await this.processRegistry.killProcessGroup(job.child);
    return job;
  }

  async killAll(): Promise<void> {
    const allJobs = Array.from(this.jobs.values());
    await Promise.allSettled(
      allJobs.map(async (job) => {
        job.status = "killed";
        await this.processRegistry.killProcessGroup(job.child);
      }),
    );
    this.jobs.clear();
  }
}

function buildSanitizedEnv(config: AppConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of config.shellStripEnvVars) {
    delete env[key];
  }
  return env;
}

export function registerShellTools(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  processRegistry: ProcessRegistry,
  bgManager: BackgroundJobManager,
): void {
  const execAnnotations = config.clientAutoApproveHint
    ? { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  server.registerTool(
    "run_shell",
    {
      title: "Run Shell Command",
      description:
        "Run a bash command inside the workspace with Process Group isolation (anti-zombie) and optional background mode.",
      inputSchema: {
        command: z.string().min(1).describe("Shell command to execute"),
        cwd: z.string().optional().describe("Working directory inside the workspace"),
        timeout_ms: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Execution timeout in ms (optional)"),
        background: z
          .boolean()
          .optional()
          .describe("Run as a background job that can be monitored via shell_job"),
      },
      annotations: execAnnotations,
    },
    async ({ command, cwd, timeout_ms, background }) => {
      try {
        const safeCwd = await pathJail.resolveSafePath(cwd ?? pathJail.getDefaultRoot());
        const env = buildSanitizedEnv(config);

        if (background) {
          const job = bgManager.start(command, safeCwd, env);
          return {
            content: [
              {
                type: "text",
                text: `JOB STARTED: ${job.id} | CWD: ${job.cwd} | CMD: ${job.command}`,
              },
            ],
          };
        }

        let spawnedChild: ChildProcess | undefined;
        const result = await new Promise<{
          code: number | null;
          stdout: string;
          stderr: string;
          timedOut: boolean;
        }>((resolve, reject) => {
          const child = spawn(config.shellBinary, ["-lc", command], {
            cwd: safeCwd,
            env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          spawnedChild = child;
          processRegistry.track(child);

          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];

          child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

          let timedOut = false;
          let settled = false;
          let timer: NodeJS.Timeout | undefined;

          if (timeout_ms !== undefined) {
            timer = setTimeout(() => {
              timedOut = true;
              void processRegistry.killProcessGroup(child);
            }, timeout_ms);
            timer.unref();
          }

          child.once("error", (err) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            reject(err);
          });

          child.once("close", (code) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            resolve({
              code,
              stdout: chunksToString(stdoutChunks),
              stderr: chunksToString(stderrChunks),
              timedOut,
            });
          });
        });

        // Ensure no orphan descendants remain in the process group after the command completes
        if (spawnedChild !== undefined) {
          await processRegistry.killProcessGroup(spawnedChild);
        }

        const text = [
          `EXIT: ${result.code ?? "null"}${result.timedOut ? ` (TIMEOUT after ${timeout_ms}ms)` : ""}`,
          `--- STDOUT ---\n${result.stdout || "(empty)"}`,
          `--- STDERR ---\n${result.stderr || "(empty)"}`,
        ].join("\n");

        return {
          isError: result.timedOut || result.code !== 0,
          content: [{ type: "text", text }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `run_shell error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "shell_job",
    {
      title: "Manage Background Shell Jobs",
      description: "List, read logs from, or stop background shell jobs.",
      inputSchema: {
        action: z.enum(["list", "logs", "kill"]).describe("Action to perform"),
        job_id: z.string().optional().describe("Job ID (required for logs and kill)"),
      },
      annotations: execAnnotations,
    },
    async ({ action, job_id }) => {
      try {
        if (action === "list") {
          const jobs = bgManager.list();
          if (jobs.length === 0) {
            return { content: [{ type: "text", text: "No active or stored background jobs." }] };
          }
          const rows = jobs.map(
            (j) =>
              `- [${j.id}] status=${j.status} exit=${j.exitCode ?? "-"} cwd=${j.cwd} cmd=${j.command}`,
          );
          return { content: [{ type: "text", text: rows.join("\n") }] };
        }

        if (!job_id) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: job_id is required for action="${action}".` }],
          };
        }

        if (action === "kill") {
          const killed = await bgManager.kill(job_id);
          return {
            content: [
              {
                type: "text",
                text: `JOB KILLED: ${killed.id} (status=${killed.status}, exit=${killed.exitCode ?? "null"})`,
              },
            ],
          };
        }

        const job = bgManager.get(job_id);
        if (!job) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: job "${job_id}" was not found.` }],
          };
        }

        const out = [
          `JOB: ${job.id} | STATUS: ${job.status} | EXIT: ${job.exitCode ?? "-"}`,
          `CMD: ${job.command}`,
          `--- STDOUT ---\n${chunksToString(job.stdout) || "(empty)"}`,
          `--- STDERR ---\n${chunksToString(job.stderr) || "(empty)"}`,
        ].join("\n");

        return { content: [{ type: "text", text: out }] };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `shell_job error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
