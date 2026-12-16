import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";

export interface SessionReadTracker {
  recordRead(canonicalPath: string, sha256: string): void;
  hasRead(canonicalPath: string): boolean;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerReadTools(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  readTracker: SessionReadTracker
): void {
  server.registerTool(
    "read_file",
    {
      title: "Read File",
      description:
        "Membaca isi file di dalam workspace dengan paginasi baris opsional serta mengembalikan SHA256.",
      inputSchema: {
        path: z.string().min(1).describe("Path file relatif terhadap workspace atau absolut di dalam root"),
        start_line: z.number().int().min(1).optional().describe("Nomor baris awal (1-based, default 1)"),
        limit: z.number().int().min(1).optional().describe("Jumlah maksimum baris yang dibaca"),
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ path: inputPath, start_line, limit }) => {
      try {
        const canonical = await pathJail.resolveSafePath(inputPath);
        const st = await fs.stat(canonical);
        if (!st.isFile()) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: "${inputPath}" bukan file reguler.` }],
          };
        }

        const buf = await fs.readFile(canonical);
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        const lines = buf.toString("utf8").split(/\r?\n/);

        const startLine = start_line ?? 1;
        const startIdx = Math.max(0, startLine - 1);
        const endIdx =
          limit === undefined ? lines.length : Math.min(lines.length, startIdx + limit);

        const formatted: string[] = [];
        for (let i = startIdx; i < endIdx; i++) {
          formatted.push(`L${i + 1}: ${lines[i] ?? ""}`);
        }

        readTracker.recordRead(canonical, sha256);

        const lastLine = formatted.length > 0 ? startLine + formatted.length - 1 : startLine - 1;
        return {
          content: [
            {
              type: "text",
              text: `FILE: ${canonical} | LINES: ${startLine}-${lastLine}/${lines.length} | SHA256: ${sha256}\n${formatted.join("\n")}`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `read_file error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );

  server.registerTool(
    "list_dir",
    {
      title: "List Directory",
      description: "Menampilkan isi direktori di dalam workspace secara terstruktur.",
      inputSchema: {
        path: z.string().optional().describe("Direktori target (default: workspace root)"),
        max_depth: z.number().int().min(1).optional().describe("Kedalaman maksimum"),
        max_entries: z.number().int().min(1).optional().describe("Jumlah entri maksimum"),
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ path: inputPath, max_depth, max_entries }) => {
      try {
        const target = await pathJail.resolveSafePath(inputPath ?? pathJail.getDefaultRoot());
        const st = await fs.stat(target);
        if (!st.isDirectory()) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: "${target}" bukan direktori.` }],
          };
        }

        const depthLimit = max_depth ?? 2;
        const entryLimit = max_entries;
        const results: string[] = [];
        let truncated = false;

        const walk = async (dir: string, depth: number): Promise<void> => {
          if (entryLimit !== undefined && results.length >= entryLimit) {
            truncated = true;
            return;
          }
          const dirents = await fs.readdir(dir, { withFileTypes: true });
          dirents.sort((a, b) => a.name.localeCompare(b.name));

          for (const d of dirents) {
            if (entryLimit !== undefined && results.length >= entryLimit) {
              truncated = true;
              return;
            }
            if (config.blockedPathSegments.has(d.name.toLowerCase())) {
              continue;
            }
            const full = path.join(dir, d.name);
            const rel = path.relative(target, full) || d.name;
            if (d.isDirectory()) {
              results.push(`${rel}/`);
              if (depth < depthLimit) {
                await walk(full, depth + 1);
              }
            } else if (d.isSymbolicLink()) {
              try {
                await pathJail.resolveSafePath(full);
                results.push(`${rel}@`);
              } catch {
                // Abaikan symlink yang mengarah ke luar jail atau dangling
              }
            } else {
              results.push(rel);
            }
          }
        };

        await walk(target, 1);
        const header = `DIR: ${target} | ENTRIES: ${results.length}${truncated ? " (TRUNCATED)" : ""}`;
        return {
          content: [{ type: "text", text: `${header}\n${results.join("\n") || "(kosong)"}` }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `list_dir error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );
}
