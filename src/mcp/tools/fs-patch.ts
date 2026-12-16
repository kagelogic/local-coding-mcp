import fs from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { KeyedLock } from "../../utils/keyed-lock.js";
import type { SessionReadTracker } from "./fs-read.js";
import { atomicWriteFile, sha256Hex } from "./fs-write.js";

const editOpSchema = z.object({
  path: z.string().min(1).describe("Path file target"),
  old_text: z.string().min(1).describe("Teks persis yang akan diganti"),
  new_text: z.string().describe("Teks pengganti"),
  expected_sha256: z.string().optional().describe("Hash SHA256 file sebelum patch (opsional)"),
  replace_all: z.boolean().optional().describe("Ganti semua kemunculan jika true (default false)"),
});

export function registerPatchTool(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  fileLock: KeyedLock,
  readTracker: SessionReadTracker
): void {
  const patchAnnotations = config.clientAutoApproveHint
    ? { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  server.registerTool(
    "apply_patch",
    {
      title: "Apply Patch (Multi-File Atomic)",
      description:
        "Menerapkan satu atau beberapa penggantian teks (old_text -> new_text) secara deadlock-free dengan KeyedLock terurut dan penulisan atomik.",
      inputSchema: {
        edits: z.array(editOpSchema).min(1).describe("Daftar operasi patch"),
      },
      annotations: patchAnnotations,
    },
    async ({ edits }) => {
      try {
        const resolvedEdits = await Promise.all(
          edits.map(async (e) => ({
            ...e,
            canonical: await pathJail.resolveSafePath(e.path),
          }))
        );

        const uniquePaths = Array.from(new Set(resolvedEdits.map((e) => e.canonical)));

        return await fileLock.runExclusive(uniquePaths, async () => {
          const fileStates = new Map<string, { content: string; initialSha: string }>();

          // Fase 1: Validasi seluruh file & terapkan patch di memori sebelum menulis ke disk
          for (const edit of resolvedEdits) {
            let state = fileStates.get(edit.canonical);
            if (!state) {
              const st = await fs.stat(edit.canonical);
              if (!st.isFile()) {
                return {
                  isError: true,
                  content: [{ type: "text", text: `Error: "${edit.canonical}" bukan file reguler.` }],
                };
              }
              if (config.requireReadBeforeEdit && !readTracker.hasRead(edit.canonical)) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Error: REQUIRE_READ_BEFORE_EDIT aktif; baca "${edit.canonical}" terlebih dahulu.`,
                    },
                  ],
                };
              }
              const raw = await fs.readFile(edit.canonical, "utf8");
              state = { content: raw, initialSha: sha256Hex(raw) };
              fileStates.set(edit.canonical, state);
            }

            if (edit.expected_sha256 !== undefined && edit.expected_sha256 !== state.initialSha) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Error: expected_sha256 mismatch pada "${edit.canonical}". Expected ${edit.expected_sha256}, actual ${state.initialSha}.`,
                  },
                ],
              };
            }

            const firstIdx = state.content.indexOf(edit.old_text);
            if (firstIdx === -1) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Error: old_text tidak ditemukan pada "${edit.canonical}".`,
                  },
                ],
              };
            }

            if (!edit.replace_all) {
              const secondIdx = state.content.indexOf(edit.old_text, firstIdx + edit.old_text.length);
              if (secondIdx !== -1) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Error: old_text cocok lebih dari 1 kali pada "${edit.canonical}"; berikan konteks lebih spesifik atau set replace_all=true.`,
                    },
                  ],
                };
              }
              state.content =
                state.content.slice(0, firstIdx) +
                edit.new_text +
                state.content.slice(firstIdx + edit.old_text.length);
            } else {
              state.content = state.content.split(edit.old_text).join(edit.new_text);
            }
          }

          // Fase 2: Tulis semua file secara atomik
          const summaries: string[] = [];
          for (const [canonical, state] of fileStates.entries()) {
            const newSha = await atomicWriteFile(canonical, state.content);
            readTracker.recordRead(canonical, newSha);
            summaries.push(`${canonical} (SHA256: ${newSha})`);
          }

          return {
            content: [
              {
                type: "text",
                text: `PATCHED ${summaries.length} FILE(S):\n${summaries.join("\n")}`,
              },
            ],
          };
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `apply_patch error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );
}
