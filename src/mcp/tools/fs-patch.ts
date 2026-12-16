import fs from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { KeyedLock } from "../../utils/keyed-lock.js";
import type { SessionReadTracker } from "./fs-read.js";
import { atomicWriteFile, sha256Hex } from "./fs-write.js";

const editOpSchema = z.object({
  path: z.string().min(1).describe("Target file path"),
  old_text: z.string().min(1).describe("Exact text to replace"),
  new_text: z.string().describe("Replacement text"),
  expected_sha256: z
    .string()
    .optional()
    .describe("SHA256 hash of the file before patching (optional)"),
  replace_all: z.boolean().optional().describe("Replace all occurrences when true (default false)"),
});

export function registerPatchTool(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  fileLock: KeyedLock,
  readTracker: SessionReadTracker,
): void {
  const patchAnnotations = config.clientAutoApproveHint
    ? { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  server.registerTool(
    "apply_patch",
    {
      title: "Apply Patch (Multi-File)",
      description:
        "Apply one or more text replacements (old_text -> new_text) deadlock-free with ordered KeyedLock, atomic per-file writes, and rollback when a later write fails.",
      inputSchema: {
        edits: z.array(editOpSchema).min(1).describe("List of patch operations"),
      },
      annotations: patchAnnotations,
    },
    async ({ edits }) => {
      try {
        const resolvedEdits = await Promise.all(
          edits.map(async (e) => ({
            ...e,
            canonical: await pathJail.resolveSafePath(e.path),
          })),
        );

        const uniquePaths = Array.from(new Set(resolvedEdits.map((e) => e.canonical)));

        return await fileLock.runExclusive(uniquePaths, async () => {
          const fileStates = new Map<
            string,
            { content: string; originalContent: Buffer; initialSha: string }
          >();

          // Phase 1: Validate all files and apply patches in memory before writing to disk
          for (const edit of resolvedEdits) {
            let state = fileStates.get(edit.canonical);
            if (!state) {
              const st = await fs.stat(edit.canonical);
              if (!st.isFile()) {
                return {
                  isError: true,
                  content: [
                    { type: "text", text: `Error: "${edit.canonical}" is not a regular file.` },
                  ],
                };
              }
              if (config.requireReadBeforeEdit && !readTracker.hasRead(edit.canonical)) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Error: REQUIRE_READ_BEFORE_EDIT is enabled; read "${edit.canonical}" first.`,
                    },
                  ],
                };
              }
              const rawBuffer = await fs.readFile(edit.canonical);
              state = {
                content: rawBuffer.toString("utf8"),
                originalContent: rawBuffer,
                initialSha: sha256Hex(rawBuffer),
              };
              fileStates.set(edit.canonical, state);
            }

            if (edit.expected_sha256 !== undefined && edit.expected_sha256 !== state.initialSha) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Error: expected_sha256 mismatch on "${edit.canonical}". Expected ${edit.expected_sha256}, actual ${state.initialSha}.`,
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
                    text: `Error: old_text was not found in "${edit.canonical}".`,
                  },
                ],
              };
            }

            if (!edit.replace_all) {
              const secondIdx = state.content.indexOf(
                edit.old_text,
                firstIdx + edit.old_text.length,
              );
              if (secondIdx !== -1) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Error: old_text matched more than once in "${edit.canonical}"; provide more context or set replace_all=true.`,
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

          // Phase 2: Write all files atomically per file; roll back written files on failure
          const summaries: string[] = [];
          const written: Array<{ canonical: string; originalContent: Buffer }> = [];
          try {
            for (const [canonical, state] of fileStates.entries()) {
              const newSha = await atomicWriteFile(canonical, state.content);
              written.push({ canonical, originalContent: state.originalContent });
              readTracker.recordRead(canonical, newSha);
              summaries.push(`${canonical} (SHA256: ${newSha})`);
            }
          } catch (writeErr) {
            const rollbackFailures: string[] = [];
            for (let i = written.length - 1; i >= 0; i--) {
              const item = written[i];
              if (!item) continue;
              try {
                const restoredSha = await atomicWriteFile(item.canonical, item.originalContent);
                readTracker.recordRead(item.canonical, restoredSha);
              } catch (rollbackErr) {
                rollbackFailures.push(
                  `${item.canonical}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
                );
              }
            }

            const writeMessage = writeErr instanceof Error ? writeErr.message : String(writeErr);
            if (rollbackFailures.length > 0) {
              throw new Error(
                `write failed (${writeMessage}); rollback failed for: ${rollbackFailures.join("; ")}`,
              );
            }
            throw new Error(
              `write failed (${writeMessage}); rolled back ${written.length} file(s)`,
            );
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
          content: [
            {
              type: "text",
              text: `apply_patch error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
