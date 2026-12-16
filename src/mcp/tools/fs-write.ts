import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { KeyedLock } from "../../utils/keyed-lock.js";
import type { SessionReadTracker } from "./fs-read.js";

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export async function atomicWriteFile(targetPath: string, content: string): Promise<string> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });

  let mode = 0o644;
  try {
    const st = await fs.stat(targetPath);
    mode = st.mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const tmpPath = path.join(dir, `.tmp.${process.pid}.${crypto.randomUUID()}`);
  const fh = await fs.open(tmpPath, "wx", mode);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  await fh.close();

  try {
    await fs.chmod(tmpPath, mode);
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  return sha256Hex(content);
}

export function registerWriteTools(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  fileLock: KeyedLock,
  readTracker: SessionReadTracker
): void {
  const writeAnnotations = config.clientAutoApproveHint
    ? { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  server.registerTool(
    "write_file",
    {
      title: "Write File (Atomic)",
      description:
        "Menulis atau menimpa file secara atomik (temp + fsync + chmod + rename) dengan kunci path dan validasi expected_sha256 opsional.",
      inputSchema: {
        path: z.string().min(1).describe("Path file target"),
        content: z.string().describe("Isi file lengkap dalam UTF-8"),
        expected_sha256: z
          .string()
          .optional()
          .describe("Hash SHA256 file saat ini untuk mencegah lost-update (opsional)"),
      },
      annotations: writeAnnotations,
    },
    async ({ path: inputPath, content, expected_sha256 }) => {
      try {
        const byteLen = Buffer.byteLength(content, "utf8");
        const canonical = await pathJail.resolveSafePath(inputPath);

        return await fileLock.runExclusive(canonical, async () => {
          let exists = false;
          try {
            const st = await fs.stat(canonical);
            if (!st.isFile()) {
              return {
                isError: true,
                content: [{ type: "text", text: `Error: target "${canonical}" ada dan bukan file reguler.` }],
              };
            }
            exists = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              throw err;
            }
          }

          if (exists) {
            if (config.requireReadBeforeEdit && !readTracker.hasRead(canonical)) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Error: REQUIRE_READ_BEFORE_EDIT aktif; baca "${canonical}" terlebih dahulu sebelum menimpa.`,
                  },
                ],
              };
            }
            if (expected_sha256 !== undefined) {
              const current = await fs.readFile(canonical);
              const currentSha = sha256Hex(current);
              if (currentSha !== expected_sha256) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Error: optimistic lock mismatch pada "${canonical}". Expected ${expected_sha256}, actual ${currentSha}.`,
                    },
                  ],
                };
              }
            }
          } else if (expected_sha256 !== undefined && expected_sha256.length > 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Error: expected_sha256 diberikan, tetapi file "${canonical}" belum ada.`,
                },
              ],
            };
          }

          const newSha = await atomicWriteFile(canonical, content);
          readTracker.recordRead(canonical, newSha);

          return {
            content: [
              {
                type: "text",
                text: `WROTE: ${canonical} | BYTES: ${byteLen} | SHA256: ${newSha}`,
              },
            ],
          };
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `write_file error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );
}
