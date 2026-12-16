import { readFileSync } from "node:fs";

interface PackageMetadata {
  readonly version?: unknown;
}

/**
 * Single source of truth for the published server version.
 *
 * Resolves package.json relative to the compiled module so `src/version.ts` and
 * `dist/version.js` both read the repository root manifest.
 *
 * @invariants Always reads the manifest from disk at module load; release tooling only
 * needs to bump `package.json` (and lockfile/changelog) for MCP `serverInfo.version` to update.
 */
function readPackageVersion(): string {
  const packageUrl = new URL("../package.json", import.meta.url);
  const parsed = JSON.parse(readFileSync(packageUrl, "utf8")) as PackageMetadata;
  return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : "0.0.0";
}

export const SERVER_VERSION = readPackageVersion();
