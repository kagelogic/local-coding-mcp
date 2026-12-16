import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";

export class PathJailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathJailError";
  }
}

export class PathJail {
  private readonly roots: readonly string[];
  private readonly defaultRoot: string;
  private readonly blockedSegments: ReadonlySet<string>;

  constructor(config: AppConfig) {
    const combinedRoots = Array.from(
      new Set([...config.workspaceRoots, ...(config.skillGlobalDirs ?? [])])
    );
    this.roots = combinedRoots;
    this.defaultRoot = config.defaultWorkspaceRoot;
    this.blockedSegments = config.blockedPathSegments;
  }

  getDefaultRoot(): string {
    return this.defaultRoot;
  }

  getRoots(): readonly string[] {
    return this.roots;
  }

  /**
   * Memvalidasi path terhadap canonical workspace root dan mencegah:
   * - Path traversal (../)
   * - NUL byte injection
   * - Symlink escape (termasuk dangling symlink)
   * - Akses ke segmen direktori/file terlarang
   */
  async resolveSafePath(inputPath: string, baseDir?: string): Promise<string> {
    if (!inputPath || inputPath.includes("\0")) {
      throw new PathJailError("Path tidak valid atau mengandung NUL byte");
    }

    const anchor = baseDir ? await this.resolveSafePath(baseDir) : this.defaultRoot;
    const candidate = path.resolve(anchor, inputPath);

    // Cari ancestor terdalam yang benar-benar ada di disk; tolak dangling symlink.
    let probe = candidate;
    const missingTail: string[] = [];

    while (true) {
      try {
        const st = await fs.lstat(probe);
        if (st.isSymbolicLink()) {
          // Pastikan symlink bukan dangling dan targetnya berada di dalam root
          try {
            await fs.realpath(probe);
          } catch {
            throw new PathJailError(`Dangling symlink ditolak: ${inputPath}`);
          }
        }
        const realBase = await fs.realpath(probe);
        const canonical =
          missingTail.length > 0
            ? path.join(realBase, ...missingTail.reverse())
            : realBase;

        this.assertWithinRoots(canonical, inputPath);
        this.assertNoBlockedSegments(canonical);
        return canonical;
      } catch (err) {
        if (err instanceof PathJailError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw new PathJailError(
            `Gagal memvalidasi path "${inputPath}": ${err instanceof Error ? err.message : String(err)}`
          );
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          throw new PathJailError(`Path di luar workspace: ${inputPath}`);
        }
        missingTail.push(path.basename(probe));
        probe = parent;
      }
    }
  }

  private assertWithinRoots(canonicalPath: string, rawInput: string): void {
    const allowed = this.roots.some(
      (root) => canonicalPath === root || canonicalPath.startsWith(root + path.sep)
    );
    if (!allowed) {
      throw new PathJailError(`Akses path di luar WORKSPACE_ROOTS ditolak: ${rawInput}`);
    }
  }

  private assertNoBlockedSegments(canonicalPath: string): void {
    if (this.blockedSegments.size === 0) return;
    const segments = canonicalPath.split(path.sep);
    for (const seg of segments) {
      if (seg && this.blockedSegments.has(seg.toLowerCase())) {
        throw new PathJailError(`Akses ke segmen path terlarang ditolak: ${seg}`);
      }
    }
  }
}
