import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { ProcessRegistry } from "../../utils/process-registry.js";

const SEARCH_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  enoent: boolean;
}

async function runSearchProcess(
  binary: string,
  args: string[],
  cwd: string,
  processRegistry: ProcessRegistry,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    processRegistry.track(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let settled = false;

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      if (err.code === "ENOENT") {
        resolve({ code: null, stdout: "", stderr: "", enoent: true });
      } else {
        reject(err);
      }
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        enoent: false,
      });
    });
  });
}

async function fallbackGlobWalk(
  rootDir: string,
  pattern: string,
  maxResults: number | undefined,
  blockedSegments: ReadonlySet<string>,
  pathJail: PathJail,
): Promise<string[]> {
  const results: string[] = [];

  const walk = async (dir: string): Promise<void> => {
    if (maxResults !== undefined && results.length >= maxResults) return;
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      if (maxResults !== undefined && results.length >= maxResults) return;
      if (blockedSegments.has(d.name.toLowerCase())) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        await walk(full);
      } else if (d.isFile() || d.isSymbolicLink()) {
        if (d.isSymbolicLink()) {
          try {
            await pathJail.resolveSafePath(full);
          } catch {
            continue;
          }
        }
        const rel = path.relative(rootDir, full);
        if (path.matchesGlob(rel, pattern)) {
          results.push(rel);
        }
      }
    }
  };

  await walk(rootDir);
  return results;
}

export function registerSearchTools(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  processRegistry: ProcessRegistry,
): void {
  server.registerTool(
    "grep_search",
    {
      title: "Grep Search (ripgrep)",
      description: "Search text or regular expressions inside the workspace using ripgrep.",
      inputSchema: {
        pattern: z.string().min(1).describe("Regex or literal pattern to search for"),
        path: z.string().optional().describe("Target directory or file (default: workspace root)"),
        glob: z.string().optional().describe("Optional glob file filter (e.g. *.ts)"),
        case_sensitive: z.boolean().optional().describe("Case-sensitive (default true)"),
        max_results: z.number().int().min(1).optional().describe("Maximum number of results"),
      },
      annotations: SEARCH_ANNOTATIONS,
    },
    async ({ pattern, path: inputPath, glob, case_sensitive, max_results }) => {
      try {
        const target = await pathJail.resolveSafePath(inputPath ?? pathJail.getDefaultRoot());

        const args = ["--no-heading", "--line-number", "--color", "never"];
        if (max_results !== undefined) {
          args.push("--max-count", String(max_results));
        }
        if (case_sensitive === false) args.push("--ignore-case");
        if (glob) args.push("--glob", glob);
        for (const seg of config.blockedPathSegments) {
          args.push("--glob", `!**/${seg}/**`, "--glob", `!**/${seg}`);
        }
        args.push("--", pattern, target);

        const res = await runSearchProcess(
          config.rgBinary,
          args,
          pathJail.getDefaultRoot(),
          processRegistry,
        );

        if (res.enoent) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Error: binary "${config.rgBinary}" was not found on the system.`,
              },
            ],
          };
        }
        if (res.code === 1) {
          return { content: [{ type: "text", text: "(no matches found)" }] };
        }
        if (res.code !== 0) {
          return {
            isError: true,
            content: [
              { type: "text", text: `grep_search error (exit ${res.code}): ${res.stderr}` },
            ],
          };
        }

        const allLines = res.stdout.trimEnd().split("\n");
        const lines = max_results === undefined ? allLines : allLines.slice(0, max_results);
        return {
          content: [{ type: "text", text: lines.join("\n") || "(no matches found)" }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `grep_search error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "glob_files",
    {
      title: "Glob Files",
      description:
        "List files matching a glob pattern (ripgrep --files, with native Node.js fallback).",
      inputSchema: {
        pattern: z.string().min(1).describe("Glob pattern (e.g. **/*.ts)"),
        path: z.string().optional().describe("Search root directory (default: workspace root)"),
        max_results: z.number().int().min(1).optional().describe("Maximum number of files"),
      },
      annotations: SEARCH_ANNOTATIONS,
    },
    async ({ pattern, path: inputPath, max_results }) => {
      try {
        const target = await pathJail.resolveSafePath(inputPath ?? pathJail.getDefaultRoot());

        const args = ["--files", "--color", "never", "--glob", pattern];
        for (const seg of config.blockedPathSegments) {
          args.push("--glob", `!**/${seg}/**`, "--glob", `!**/${seg}`);
        }

        const res = await runSearchProcess(config.rgBinary, args, target, processRegistry);

        let files: string[];
        if (res.enoent) {
          files = await fallbackGlobWalk(
            target,
            pattern,
            max_results,
            config.blockedPathSegments,
            pathJail,
          );
        } else if (res.code !== 0 && res.code !== 1) {
          return {
            isError: true,
            content: [{ type: "text", text: `glob_files error (exit ${res.code}): ${res.stderr}` }],
          };
        } else {
          files = res.stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          if (max_results !== undefined) {
            files = files.slice(0, max_results);
          }
        }

        return {
          content: [{ type: "text", text: files.join("\n") || "(no matching files)" }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `glob_files error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
