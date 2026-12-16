import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { PathJail } from "../../security/path-jail.js";
import type { Logger } from "../../utils/logger.js";

const SKILL_FILENAME = "SKILL.md";
const SKILL_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", "dist", ".next", "__pycache__"]);

const frontmatterSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(SKILL_NAME_REGEX, "Skill name must match ^[a-z0-9]+(-[a-z0-9]+)*$"),
  description: z.string().min(1).max(1024),
  license: z.string().min(1).optional(),
  compatibility: z.string().min(1).max(500).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  "disable-model-invocation": z.boolean().optional(),
});

export interface DiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly baseDir: string;
  readonly skillMdPath: string;
  readonly autoInvoke: boolean;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

interface ParsedSkillMarkdown {
  readonly frontmatter: z.infer<typeof frontmatterSchema>;
  readonly body: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function foldBlockLines(lines: readonly string[], style: "|" | ">"): string {
  if (style === "|") {
    return lines.join("\n").trim();
  }
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(line.trim());
    }
  }
  if (current.length > 0) {
    paragraphs.push(current.join(" "));
  }
  return paragraphs.join("\n\n").trim();
}

/**
 * Mem-parse YAML frontmatter dan body Markdown dari SKILL.md secara deterministik
 * tanpa dependensi eksternal (mendukung scalar ber-quote, block scalar | / >, dan metadata nested).
 */
export function parseSkillMarkdown(rawContent: string): ParsedSkillMarkdown {
  const withoutBom = rawContent.startsWith("\uFEFF") ? rawContent.slice(1) : rawContent;
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  if (lines[0]?.trim() !== "---") {
    throw new Error("SKILL.md wajib diawali blok YAML frontmatter '---' pada baris pertama");
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]?.trim();
    if (trimmed === "---" || trimmed === "...") {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx === -1) {
    throw new Error("Blok YAML frontmatter '---' pada SKILL.md tidak ditutup");
  }

  const fmLines = lines.slice(1, closingIdx);
  const body = lines.slice(closingIdx + 1).join("\n").trim();

  const rawData: Record<string, unknown> = {};
  const metadataMap: Record<string, string> = {};
  let hasMetadata = false;
  let inMetadata = false;

  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (indent > 0 && inMetadata) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0) {
        const subKey = unquoteYamlScalar(trimmed.slice(0, colonIdx));
        const subVal = unquoteYamlScalar(trimmed.slice(colonIdx + 1));
        if (subKey.length > 0) {
          metadataMap[subKey] = subVal;
        }
      }
      i++;
      continue;
    }

    inMetadata = false;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      i++;
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();

    if (key === "metadata" && rest.length === 0) {
      hasMetadata = true;
      inMetadata = true;
      i++;
      continue;
    }

    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const blockStyle: "|" | ">" = rest.startsWith("|") ? "|" : ">";
      const collected: string[] = [];
      let blockIndent: number | null = null;
      i++;

      while (i < fmLines.length) {
        const bLine = fmLines[i] ?? "";
        if (bLine.trim().length === 0) {
          collected.push("");
          i++;
          continue;
        }
        const curIndent = bLine.length - bLine.trimStart().length;
        if (curIndent === 0) {
          break;
        }
        if (blockIndent === null) {
          blockIndent = curIndent;
        }
        collected.push(bLine.slice(Math.min(blockIndent, curIndent)));
        i++;
      }

      rawData[key] = foldBlockLines(collected, blockStyle);
      continue;
    }

    if (key === "disable-model-invocation") {
      const lowered = unquoteYamlScalar(rest).toLowerCase();
      if (lowered === "true") rawData[key] = true;
      else if (lowered === "false") rawData[key] = false;
      else rawData[key] = rest;
    } else {
      rawData[key] = unquoteYamlScalar(rest);
    }

    i++;
  }

  if (hasMetadata) {
    rawData.metadata = metadataMap;
  }

  const parsed = frontmatterSchema.safeParse(rawData);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "frontmatter"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Frontmatter SKILL.md tidak valid: ${details}`);
  }

  return {
    frontmatter: parsed.data,
    body,
  };
}

function isDeniedSkill(skillName: string, deniedPatterns: ReadonlySet<string>): boolean {
  if (deniedPatterns.size === 0) return false;
  const target = skillName.toLowerCase();
  for (const pattern of deniedPatterns) {
    if (pattern === "*") return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (target.startsWith(prefix)) return true;
    } else if (target === pattern) {
      return true;
    }
  }
  return false;
}

function createDiscoveredSkill(
  frontmatter: z.infer<typeof frontmatterSchema>,
  canonicalSkillDir: string,
  canonicalSkillMd: string
): DiscoveredSkill {
  const metaAutoInvoke = frontmatter.metadata?.["opencode/autoinvoke"]?.toLowerCase();
  const autoInvoke =
    frontmatter["disable-model-invocation"] !== true && metaAutoInvoke !== "false";

  return {
    name: frontmatter.name,
    description: frontmatter.description,
    baseDir: canonicalSkillDir,
    skillMdPath: canonicalSkillMd,
    autoInvoke,
    ...(frontmatter.license !== undefined ? { license: frontmatter.license } : {}),
    ...(frontmatter.compatibility !== undefined
      ? { compatibility: frontmatter.compatibility }
      : {}),
    ...(frontmatter.metadata !== undefined ? { metadata: frontmatter.metadata } : {}),
  };
}

export class SkillRegistry {
  constructor(
    private readonly config: AppConfig,
    private readonly pathJail: PathJail,
    private readonly logger: Logger
  ) {}

  /**
   * Memindai katalog skill secara malas (hanya saat action=list dipanggil),
   * dengan prioritas direktori berikutnya menimpa direktori sebelumnya.
   */
  async discover(): Promise<readonly DiscoveredSkill[]> {
    const nextCatalog = new Map<string, DiscoveredSkill>();
    const candidateRoots = this.buildPrecedenceSearchDirs();

    for (const rawDir of candidateRoots) {
      let canonicalSearchDir: string;
      try {
        const st = await fsp.stat(rawDir);
        if (!st.isDirectory()) continue;
        canonicalSearchDir = await this.pathJail.resolveSafePath(rawDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          this.logger.debug("Skipping inaccessible skill search directory", {
            dir: rawDir,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(canonicalSearchDir, { withFileTypes: true });
      } catch {
        continue;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (this.config.blockedPathSegments.has(entry.name.toLowerCase())) continue;

        const rawSkillDir = path.join(canonicalSearchDir, entry.name);
        const skill = await this.readSkillDirectory(rawSkillDir);
        if (skill) {
          nextCatalog.set(skill.name, skill);
        }
      }
    }

    return Array.from(nextCatalog.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Memuat metadata satu skill langsung dari direktori skill berprioritas
   * tertinggi tanpa memindai seluruh katalog.
   */
  async resolve(name: string): Promise<DiscoveredSkill | undefined> {
    if (!SKILL_NAME_REGEX.test(name)) return undefined;
    if (this.config.blockedPathSegments.has(name.toLowerCase())) return undefined;

    const candidateRoots = this.buildPrecedenceSearchDirs();
    for (let i = candidateRoots.length - 1; i >= 0; i--) {
      const rootDir = candidateRoots[i];
      if (!rootDir) continue;

      const rawSkillDir = path.join(rootDir, name);
      const skill = await this.readSkillDirectory(rawSkillDir);
      if (skill && skill.name === name) {
        return skill;
      }
    }

    return undefined;
  }

  private async readSkillDirectory(rawSkillDir: string): Promise<DiscoveredSkill | undefined> {
    try {
      const canonicalSkillDir = await this.pathJail.resolveSafePath(rawSkillDir);
      const dirStat = await fsp.stat(canonicalSkillDir);
      if (!dirStat.isDirectory()) return undefined;

      const rawSkillMd = path.join(canonicalSkillDir, SKILL_FILENAME);
      const canonicalSkillMd = await this.pathJail.resolveSafePath(rawSkillMd);
      const mdStat = await fsp.stat(canonicalSkillMd);
      if (!mdStat.isFile()) return undefined;

      const content = await fsp.readFile(canonicalSkillMd, "utf8");
      const { frontmatter } = parseSkillMarkdown(content);

      const dirName = path.basename(canonicalSkillDir);
      if (dirName !== frontmatter.name) {
        this.logger.warn("Skipping skill with mismatched directory and frontmatter name", {
          dirName,
          frontmatterName: frontmatter.name,
          path: canonicalSkillMd,
        });
        return undefined;
      }

      if (isDeniedSkill(frontmatter.name, this.config.skillDeniedNames)) {
        this.logger.debug("Skipping denied skill", { name: frontmatter.name });
        return undefined;
      }

      return createDiscoveredSkill(frontmatter, canonicalSkillDir, canonicalSkillMd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        this.logger.warn("Failed to load candidate skill", {
          dir: rawSkillDir,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      return undefined;
    }
  }

  /**
   * Mengumpulkan daftar file pendukung di dalam baseDir skill secara iteratif (BFS),
   * tervalidasi PathJail, dan mengecualikan SKILL.md.
   */
  async listFiles(skill: DiscoveredSkill): Promise<string[]> {
    const collected: string[] = [];
    const queue: string[] = [skill.baseDir];

    while (queue.length > 0) {
      const currentDir = queue.shift();
      if (!currentDir) break;

      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (SKIP_SCAN_DIRS.has(entry.name)) continue;
        if (this.config.blockedPathSegments.has(entry.name.toLowerCase())) continue;

        const candidate = path.join(currentDir, entry.name);
        let canonical: string;
        try {
          canonical = await this.pathJail.resolveSafePath(candidate);
        } catch {
          continue;
        }

        if (canonical === skill.skillMdPath) continue;

        let st: fs.Stats;
        try {
          st = await fsp.stat(canonical);
        } catch {
          continue;
        }

        if (st.isDirectory()) {
          queue.push(canonical);
        } else if (st.isFile()) {
          collected.push(canonical);
        }
      }
    }

    collected.sort((a, b) => a.localeCompare(b));
    return collected;
  }

  /**
   * Urutan prioritas terendah -> tertinggi (selaras OpenCode v2):
   * 1. SKILL_GLOBAL_DIRS (berurutan)
   * 2. WORKSPACE_ROOTS (dari root sekunder ke primary root) x SKILL_DIRS (berurutan)
   */
  private buildPrecedenceSearchDirs(): string[] {
    const ordered: string[] = [];

    for (const globalDir of this.config.skillGlobalDirs) {
      ordered.push(globalDir);
    }

    for (let rIdx = this.config.workspaceRoots.length - 1; rIdx >= 0; rIdx--) {
      const wsRoot = this.config.workspaceRoots[rIdx];
      if (!wsRoot) continue;
      for (const relOrAbsDir of this.config.skillDirs) {
        ordered.push(path.resolve(wsRoot, relOrAbsDir));
      }
    }

    // Pertahankan kemunculan terakhir (prioritas tertinggi) bila ada path duplikat
    const dedupedReversed: string[] = [];
    const seen = new Set<string>();
    for (let i = ordered.length - 1; i >= 0; i--) {
      const item = ordered[i];
      if (!item || seen.has(item)) continue;
      seen.add(item);
      dedupedReversed.push(item);
    }

    return dedupedReversed.reverse();
  }
}

function buildSkillListText(skills: readonly DiscoveredSkill[]): string {
  if (skills.length === 0) {
    return "(tidak ada skill terpasang di direktori konfigurasi)";
  }

  return skills
    .map(
      (skill) =>
        `- ${skill.name}${skill.autoInvoke ? "" : ' [autoinvoke="false"]'}: ${skill.description}`
    )
    .join("\n");
}

export function registerSkillTool(
  server: McpServer,
  config: AppConfig,
  pathJail: PathJail,
  logger: Logger
): SkillRegistry {
  const registry = new SkillRegistry(config, pathJail, logger);

  const SKILL_TOOL_DESCRIPTION =
    'Load a specialized skill\'s instructions and resources into the current conversation when the task at hand matches its description. Use action="list" to browse available skills; skills marked autoinvoke="false" require an explicit user request.';

  server.registerTool(
    "skill",
    {
      title: "Load Specialized Skill",
      description: SKILL_TOOL_DESCRIPTION,
      inputSchema: {
        action: z
          .enum(["load", "list"])
          .optional()
          .describe(
            'list = pindai dan tampilkan katalog skill saat ini; load (default) = muat satu skill berdasarkan name'
          ),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Nama skill dari katalog (wajib untuk action=load)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ action, name }) => {
      const effectiveAction = action ?? (name ? "load" : "list");
      if (effectiveAction === "list") {
        const skills = await registry.discover();
        return {
          content: [
            {
              type: "text",
              text: buildSkillListText(skills),
            },
          ],
        };
      }

      const normalizedName = name?.trim() ?? "";
      if (!normalizedName) {
        return {
          isError: true,
          content: [{ type: "text", text: "skill error: parameter 'name' wajib diisi untuk action=load." }],
        };
      }

      if (!SKILL_NAME_REGEX.test(normalizedName)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `skill error: nama skill "${normalizedName}" tidak valid (format: ^[a-z0-9]+(-[a-z0-9]+)*$).`,
            },
          ],
        };
      }

      if (isDeniedSkill(normalizedName, config.skillDeniedNames)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `skill error: skill "${normalizedName}" diblokir oleh kebijakan SKILL_DENIED_NAMES.`,
            },
          ],
        };
      }

      const skill = await registry.resolve(normalizedName);
      if (!skill) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Skill "${normalizedName}" not found. Use skill with action="list" to browse available skills.`,
            },
          ],
        };
      }

      try {
        const canonicalSkillMd = await pathJail.resolveSafePath(skill.skillMdPath);
        const st = await fsp.stat(canonicalSkillMd);
        if (!st.isFile()) {
          throw new Error(`"${canonicalSkillMd}" bukan file reguler.`);
        }

        const rawMarkdown = await fsp.readFile(canonicalSkillMd, "utf8");
        const { frontmatter, body } = parseSkillMarkdown(rawMarkdown);
        const files = await registry.listFiles(skill);

        const sections: string[] = [
          `<skill_content name="${escapeXml(frontmatter.name)}">`,
          `# Skill: ${frontmatter.name}`,
          "",
          body,
          "",
          `Base directory for this skill: ${skill.baseDir}`,
          "Relative paths in this skill (e.g., scripts/, references/, assets/) are relative to this base directory.",
        ];

        if (files.length > 0) {
          sections.push("");
          sections.push("<skill_files>");
          for (const filePath of files) {
            sections.push(`<file>${escapeXml(filePath)}</file>`);
          }
          sections.push("</skill_files>");
        }

        sections.push("</skill_content>");

        return {
          content: [{ type: "text", text: sections.join("\n") }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `skill error: gagal memuat "${normalizedName}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }
  );

  return registry;
}
