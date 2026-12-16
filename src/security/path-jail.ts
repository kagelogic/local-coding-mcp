import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";

export class PathJailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathJailError";
  }
}

export interface PathJailOptions {
  readonly extraRoots?: readonly string[];
}

export class PathJail {
  private readonly roots: readonly string[];
  private readonly defaultRoot: string;
  private readonly blockedSegments: ReadonlySet<string>;

  constructor(config: AppConfig, options: PathJailOptions = {}) {
    const combinedRoots = Array.from(
      new Set([...config.workspaceRoots, ...(options.extraRoots ?? [])]),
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
   * Validates a path against canonical workspace roots and prevents:
   * - Path traversal (../)
   * - NUL byte injection
   * - Symlink escape (including dangling symlinks)
   * - Access to blocked directory/file segments
   */
  async resolveSafePath(inputPath: string, baseDir?: string): Promise<string> {
    if (!inputPath || inputPath.includes("\0")) {
      throw new PathJailError("Path is invalid or contains a NUL byte");
    }

    const anchor = baseDir ? await this.resolveSafePath(baseDir) : this.defaultRoot;
    const candidate = path.resolve(anchor, inputPath);

    // Find the deepest ancestor that exists on disk; reject dangling symlinks.
    let probe = candidate;
    const missingTail: string[] = [];

    while (true) {
      try {
        const st = await fs.lstat(probe);
        if (st.isSymbolicLink()) {
          // Ensure the symlink is not dangling and its target stays inside the roots.
          try {
            await fs.realpath(probe);
          } catch {
            throw new PathJailError(`Dangling symlink rejected: ${inputPath}`);
          }
        }
        const realBase = await fs.realpath(probe);
        const canonical =
          missingTail.length > 0 ? path.join(realBase, ...missingTail.reverse()) : realBase;

        this.assertWithinRoots(canonical, inputPath);
        this.assertNoBlockedSegments(canonical);
        return canonical;
      } catch (err) {
        if (err instanceof PathJailError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw new PathJailError(
            `Failed to validate path "${inputPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          throw new PathJailError(`Path is outside the workspace: ${inputPath}`);
        }
        missingTail.push(path.basename(probe));
        probe = parent;
      }
    }
  }

  private assertWithinRoots(canonicalPath: string, rawInput: string): void {
    const allowed = this.roots.some(
      (root) => canonicalPath === root || canonicalPath.startsWith(root + path.sep),
    );
    if (!allowed) {
      throw new PathJailError(`Path access outside WORKSPACE_ROOTS denied: ${rawInput}`);
    }
  }

  private assertNoBlockedSegments(canonicalPath: string): void {
    if (this.blockedSegments.size === 0) return;
    const segments = canonicalPath.split(path.sep);
    for (const seg of segments) {
      if (seg && this.blockedSegments.has(seg.toLowerCase())) {
        throw new PathJailError(`Access to blocked path segment denied: ${seg}`);
      }
    }
  }
}
