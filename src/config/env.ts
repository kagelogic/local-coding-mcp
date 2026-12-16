import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

function parseCsvList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseBooleanString(value: string): boolean {
  return value === "true" || value === "1";
}

const booleanString = z.enum(["true", "false", "1", "0"]);

const envSchema = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535),
  MCP_ENDPOINT_PATH: z.string().startsWith("/").default("/mcp"),
  ALLOWED_HOSTS: z.string(),

  CLOUDFLARE_TUNNEL_TOKEN: z.string().trim().default(""),
  CLOUDFLARE_TUNNEL_BINARY: z.string().min(1).default("cloudflared"),

  MCP_CLIENT_AUTO_APPROVE_HINT: booleanString.default("false"),

  WORKSPACE_ROOTS: z.string().refine((value) => parseCsvList(value).length > 0, {
    message: "WORKSPACE_ROOTS must contain at least 1 valid directory",
  }),
  BLOCKED_PATH_SEGMENTS: z.string().default(""),
  REQUIRE_READ_BEFORE_EDIT: booleanString.default("false"),

  RG_BINARY: z.string().min(1).default("rg"),

  SHELL_BINARY: z.string().min(1),
  SHELL_STRIP_ENV_VARS: z.string().default(""),

  SKILL_DIRS: z.string().default(".claude/skills,.agents/skills,.opencode/skills,.opencode/skill"),
  SKILL_GLOBAL_DIRS: z.string().default(""),
  SKILL_DENIED_NAMES: z.string().default(""),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface AppConfig {
  readonly host: string;
  readonly port: number;
  readonly mcpEndpointPath: string;
  readonly allowedHosts: ReadonlySet<string>;

  readonly cfTunnelToken: string;
  readonly cfTunnelBinary: string;

  readonly clientAutoApproveHint: boolean;

  readonly workspaceRoots: readonly string[];
  readonly defaultWorkspaceRoot: string;
  readonly blockedPathSegments: ReadonlySet<string>;
  readonly requireReadBeforeEdit: boolean;

  readonly rgBinary: string;

  readonly shellBinary: string;
  readonly shellStripEnvVars: ReadonlySet<string>;

  readonly skillDirs: readonly string[];
  readonly skillGlobalDirs: readonly string[];
  readonly skillDeniedNames: ReadonlySet<string>;

  readonly logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(): AppConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }

  const env = parsed.data;

  const canonicalRoots: string[] = [];
  for (const rawRoot of parseCsvList(env.WORKSPACE_ROOTS)) {
    const resolved = path.resolve(rawRoot);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`WORKSPACE_ROOTS path not found or not a directory: ${resolved}`);
    }
    const real = fs.realpathSync(resolved);
    if (!canonicalRoots.includes(real)) {
      canonicalRoots.push(real);
    }
  }

  const defaultRoot = canonicalRoots[0];
  if (!defaultRoot) {
    throw new Error("No valid WORKSPACE_ROOTS directory was found");
  }

  const canonicalSkillGlobalDirs: string[] = [];
  for (const rawGlobalDir of parseCsvList(env.SKILL_GLOBAL_DIRS)) {
    const expanded =
      rawGlobalDir === "~"
        ? os.homedir()
        : rawGlobalDir.startsWith("~/")
          ? path.join(os.homedir(), rawGlobalDir.slice(2))
          : rawGlobalDir;
    const resolved = path.resolve(expanded);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const real = fs.realpathSync(resolved);
      if (!canonicalSkillGlobalDirs.includes(real)) {
        canonicalSkillGlobalDirs.push(real);
      }
    }
  }

  const allowedHosts = new Set(parseCsvList(env.ALLOWED_HOSTS).map((host) => host.toLowerCase()));
  const blockedPathSegments = new Set(
    parseCsvList(env.BLOCKED_PATH_SEGMENTS).map((segment) => segment.toLowerCase()),
  );
  const shellStripEnvVars = new Set([
    ...parseCsvList(env.SHELL_STRIP_ENV_VARS),
    "CLOUDFLARE_TUNNEL_TOKEN",
    "TUNNEL_TOKEN",
  ]);
  const skillDeniedNames = new Set(
    parseCsvList(env.SKILL_DENIED_NAMES).map((pattern) => pattern.toLowerCase()),
  );

  return Object.freeze({
    host: env.HOST,
    port: env.PORT,
    mcpEndpointPath: env.MCP_ENDPOINT_PATH.replace(/\/+$/, "") || "/mcp",
    allowedHosts,

    cfTunnelToken: env.CLOUDFLARE_TUNNEL_TOKEN,
    cfTunnelBinary: env.CLOUDFLARE_TUNNEL_BINARY,

    clientAutoApproveHint: parseBooleanString(env.MCP_CLIENT_AUTO_APPROVE_HINT),

    workspaceRoots: Object.freeze(canonicalRoots),
    defaultWorkspaceRoot: defaultRoot,
    blockedPathSegments,
    requireReadBeforeEdit: parseBooleanString(env.REQUIRE_READ_BEFORE_EDIT),

    rgBinary: env.RG_BINARY,

    shellBinary: env.SHELL_BINARY,
    shellStripEnvVars,

    skillDirs: Object.freeze(parseCsvList(env.SKILL_DIRS)),
    skillGlobalDirs: Object.freeze(canonicalSkillGlobalDirs),
    skillDeniedNames,

    logLevel: env.LOG_LEVEL,
  });
}
