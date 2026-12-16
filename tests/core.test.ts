import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll as after, beforeAll as before, test } from "vitest";
import { type AppConfig, loadConfig } from "../src/config/env.js";
import { SessionManager } from "../src/mcp/session-manager.js";
import { BackgroundJobManager } from "../src/mcp/tools/shell.js";
import { parseSkillMarkdown } from "../src/mcp/tools/skills.js";
import { PathJail, PathJailError } from "../src/security/path-jail.js";
import { createHttpServer } from "../src/server/http-server.js";
import { KeyedLock } from "../src/utils/keyed-lock.js";
import { Logger } from "../src/utils/logger.js";
import { ProcessRegistry } from "../src/utils/process-registry.js";
import { TunnelManager } from "../src/utils/tunnel-manager.js";

function makeTestConfig(workspaceRoot: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return Object.freeze({
    host: "127.0.0.1",
    port: 0,
    mcpEndpointPath: "/mcp",
    allowedHosts: new Set(["127.0.0.1", "localhost"]),

    cfTunnelToken: "",
    cfTunnelBinary: "cloudflared",

    clientAutoApproveHint: true,

    workspaceRoots: [workspaceRoot],
    defaultWorkspaceRoot: workspaceRoot,
    blockedPathSegments: new Set([".ssh", "id_rsa"]),
    requireReadBeforeEdit: false,

    rgBinary: "rg",

    shellBinary: "/bin/bash",
    shellStripEnvVars: new Set(["CUSTOM_SECRET"]),

    skillDirs: [".claude/skills", ".agents/skills", ".opencode/skills", ".opencode/skill"],
    skillGlobalDirs: [],
    skillDeniedNames: new Set<string>(),

    logLevel: "error",
    ...overrides,
  });
}

interface JsonRpcTestResponse {
  result: {
    isError?: boolean;
    content: Array<{ type?: string; text: string }>;
    tools: Array<{ name: string; description: string }>;
    serverInfo: { icons?: unknown; [key: string]: unknown };
    [key: string]: unknown;
  };
}

async function parseSseOrJson(res: Response): Promise<JsonRpcTestResponse> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    assert.ok(dataLine, `Expected SSE data line, got: ${text}`);
    return JSON.parse(dataLine.slice(6)) as JsonRpcTestResponse;
  }
  return JSON.parse(text) as JsonRpcTestResponse;
}

function rawHttpRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("utf8");
    let response = "";
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

let tmpRoot = "";
let outsideFile = "";

before(async () => {
  tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-test-")));
  outsideFile = path.join(os.tmpdir(), `lcmcp-outside-${Date.now()}.txt`);
  await fs.writeFile(outsideFile, "secret", "utf8");
});

after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  await fs.rm(outsideFile, { force: true }).catch(() => undefined);
});

test("S3: PathJail blocks traversal, NUL byte, dangling symlink, and blocked segments", async () => {
  const cfg = makeTestConfig(tmpRoot);
  const jail = new PathJail(cfg);

  const valid = await jail.resolveSafePath("sub/file.txt");
  assert.equal(valid, path.join(tmpRoot, "sub/file.txt"));

  await assert.rejects(() => jail.resolveSafePath("../escape.txt"), PathJailError);
  await assert.rejects(() => jail.resolveSafePath("bad\0name.txt"), PathJailError);
  await assert.rejects(() => jail.resolveSafePath(".ssh/id_rsa"), PathJailError);

  const dangling = path.join(tmpRoot, "dangling-link");
  await fs.symlink(path.join(tmpRoot, "..", "nonexistent-outside"), dangling);
  await assert.rejects(() => jail.resolveSafePath("dangling-link"), PathJailError);

  const escapeLink = path.join(tmpRoot, "escape-link");
  await fs.symlink(outsideFile, escapeLink);
  await assert.rejects(() => jail.resolveSafePath("escape-link"), PathJailError);
});

test("S2: HTTP server rejects disallowed Host header with 403", async () => {
  const logger = new Logger("error");
  const cfg = makeTestConfig(tmpRoot, { allowedHosts: new Set(["mcp.example.com"]) });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, { method: "GET" });
    assert.equal(res.status, 403);

    const malformedUrl = await rawHttpRequest(addr.port, "GET //[ HTTP/1.1");
    assert.ok(
      malformedUrl.startsWith("HTTP/1.1 400"),
      `Expected 400 for malformed request URL, got: ${malformedUrl.slice(0, 120)}`,
    );
  } finally {
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("S5: KeyedLock orders multi-key locks lexicographically without deadlock", async () => {
  const lock = new KeyedLock();
  const order: string[] = [];

  await Promise.all([
    lock.runExclusive(["b", "a"], async () => {
      order.push("first-start");
      await new Promise((r) => setTimeout(r, 20));
      order.push("first-end");
    }),
    lock.runExclusive(["a", "b"], async () => {
      order.push("second-start");
      order.push("second-end");
    }),
  ]);

  assert.deepEqual(order, ["first-start", "first-end", "second-start", "second-end"]);
});

test("S1, S4, S6: Full MCP Streamable HTTP lifecycle, tools, optimistic lock, and shell timeout", async () => {
  const logger = new Logger("error");
  const cfg = makeTestConfig(tmpRoot);
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );

  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  // Recreate guard/config with actual bound port in allowedHosts
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);

  try {
    // Healthz check
    const hz = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
    assert.equal(hz.status, 200);

    // 1. Initialize MCP session
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId, "Expected mcp-session-id header");
    await parseSseOrJson(initRes);

    // Send initialized notification
    const notifRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.ok(notifRes.status === 200 || notifRes.status === 202);

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const r = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      assert.equal(r.status, 200);
      const body = await parseSseOrJson(r);
      return body.result;
    };

    // 2. write_file & read_file (S1)
    const writeRes = await callTool(2, "write_file", {
      path: "hello.txt",
      content: "line1\nline2\nline3\n",
    });
    assert.ok(!writeRes.isError);
    assert.ok(writeRes.content[0].text.includes("WROTE:"));

    const readRes = await callTool(3, "read_file", { path: "hello.txt" });
    assert.ok(!readRes.isError);
    assert.ok(readRes.content[0].text.includes("L2: line2"));

    // 3. Optimistic lock mismatch (S4)
    const badWrite = await callTool(4, "write_file", {
      path: "hello.txt",
      content: "overwrite",
      expected_sha256: "0000",
    });
    assert.equal(badWrite.isError, true);

    // 4. apply_patch (S1 & S4)
    const patchOk = await callTool(5, "apply_patch", {
      edits: [{ path: "hello.txt", old_text: "line2", new_text: "LINE_TWO" }],
    });
    assert.ok(!patchOk.isError);

    const patchBad = await callTool(6, "apply_patch", {
      edits: [{ path: "hello.txt", old_text: "nonexistent", new_text: "x" }],
    });
    assert.equal(patchBad.isError, true);

    // 5. list_dir, grep_search, glob_files, todo_manage (S1)
    await fs.mkdir(path.join(tmpRoot, "tiny/empty"), { recursive: true });
    const tinyListRes = await callTool(70, "list_dir", { path: "tiny", max_entries: 1 });
    assert.ok(!tinyListRes.content[0].text.includes("TRUNCATED"));

    await fs.mkdir(path.join(tmpRoot, "deep/a/b/c"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "deep/a/b/c/leaf.txt"), "deep leaf\n", "utf8");

    const listRes = await callTool(7, "list_dir", {});
    assert.ok(listRes.content[0].text.includes("hello.txt"));
    assert.ok(
      listRes.content[0].text.includes("deep/a/b/c/leaf.txt"),
      "list_dir without max_depth must not silently truncate deep directories",
    );

    const grepRes = await callTool(8, "grep_search", { pattern: "LINE_TWO" });
    assert.ok(grepRes.content[0].text.includes("LINE_TWO"));

    const globRes = await callTool(9, "glob_files", { pattern: "*.txt" });
    assert.ok(globRes.content[0].text.includes("hello.txt"));

    const todoRes = await callTool(10, "todo_manage", {
      action: "replace",
      items: [{ id: "1", content: "verify", status: "completed" }],
    });
    assert.ok(todoRes.content[0].text.includes("[completed] (1) verify"));

    // 6. run_shell timeout kills PGID (S6)
    const timeoutShell = await callTool(11, "run_shell", {
      command: "sleep 10",
      timeout_ms: 1000,
    });
    assert.equal(timeoutShell.isError, true);
    assert.ok(timeoutShell.content[0].text.includes("TIMEOUT"));

    const orphanShell = await callTool(14, "run_shell", {
      command: "sleep 30 >/dev/null 2>&1 & echo $!",
    });
    assert.ok(!orphanShell.isError);
    const orphanMatch = orphanShell.content[0].text.match(/--- STDOUT ---\n(\d+)/);
    assert.ok(orphanMatch, `Expected child pid in: ${orphanShell.content[0].text}`);
    const orphanPid = Number(orphanMatch[1]);
    try {
      assert.equal(
        await waitForPidGone(orphanPid),
        true,
        `Expected foreground descendant ${orphanPid} to be terminated`,
      );
    } finally {
      try {
        process.kill(orphanPid, "SIGKILL");
      } catch {
        // already gone
      }
    }

    // 7. background job + shell_job list/kill (S6)
    const bgStart = await callTool(12, "run_shell", {
      command: "sleep 10",
      background: true,
    });
    assert.ok(!bgStart.isError);
    const match = bgStart.content[0].text.match(/JOB STARTED: (job-[a-f0-9]+)/);
    assert.ok(match, `Expected job id in: ${bgStart.content[0].text}`);
    const jobId = match[1];

    const jobKill = await callTool(13, "shell_job", { action: "kill", job_id: jobId });
    assert.ok(!jobKill.isError);
    assert.ok(jobKill.content[0].text.includes("JOB KILLED"));
  } finally {
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("apply_patch: rollback earlier files when a later file write fails", async () => {
  const patchWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-patch-")));
  const lockedDir = path.join(patchWs, "locked");
  await fs.mkdir(lockedDir);
  await fs.writeFile(path.join(patchWs, "a.txt"), "AAA\n", "utf8");
  await fs.writeFile(path.join(lockedDir, "b.txt"), "BBB\n", "utf8");
  await fs.chmod(lockedDir, 0o500);

  const logger = new Logger("error");
  const cfg = makeTestConfig(patchWs, { allowedHosts: new Set(["127.0.0.1"]) });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "patch-rollback-test", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await parseSseOrJson(initRes);

    const patchRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "apply_patch",
          arguments: {
            edits: [
              { path: "a.txt", old_text: "AAA", new_text: "XXX" },
              { path: "locked/b.txt", old_text: "BBB", new_text: "YYY" },
            ],
          },
        },
      }),
    });
    const patchBody = await parseSseOrJson(patchRes);
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!isRoot) {
      assert.equal(patchBody.result.isError, true);
      assert.ok(patchBody.result.content[0].text.includes("rolled back 1 file(s)"));
      assert.equal(await fs.readFile(path.join(patchWs, "a.txt"), "utf8"), "AAA\n");
      assert.equal(await fs.readFile(path.join(lockedDir, "b.txt"), "utf8"), "BBB\n");
    }
  } finally {
    await fs.chmod(lockedDir, 0o700).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(patchWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("PathJail: skillGlobalDirs are isolated from workspace tools but usable by skill tool", async () => {
  const globalRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-global-skills-")),
  );
  const globalSkillDir = path.join(globalRoot, "global-check");
  await fs.mkdir(globalSkillDir, { recursive: true });
  await fs.writeFile(
    path.join(globalSkillDir, "SKILL.md"),
    "---\nname: global-check\ndescription: Global skill\n---\nGLOBAL BODY\n",
    "utf8",
  );

  const logger = new Logger("error");
  const cfg = makeTestConfig(tmpRoot, {
    skillGlobalDirs: [globalRoot],
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  await assert.rejects(() => pathJail.resolveSafePath(globalSkillDir), PathJailError);
  await assert.rejects(
    () => pathJail.resolveSafePath(path.join(globalSkillDir, "SKILL.md")),
    PathJailError,
  );

  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "global-skill-test", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await parseSseOrJson(initRes);

    const hdr = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-session-id": sessionId,
    };

    const skillRes = await fetch(baseUrl, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "skill", arguments: { name: "global-check" } },
      }),
    });
    const skillBody = await parseSseOrJson(skillRes);
    assert.ok(!skillBody.result.isError);
    assert.ok(skillBody.result.content[0].text.includes("GLOBAL BODY"));

    const readRes = await fetch(baseUrl, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: path.join(globalSkillDir, "SKILL.md") } },
      }),
    });
    const readBody = await parseSseOrJson(readRes);
    assert.equal(readBody.result.isError, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(globalRoot, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("TunnelManager: S1/S2/S4 lifecycle, env token passing, and ENOENT safety", async () => {
  const logger = new Logger("error");
  const registry = new ProcessRegistry(logger);

  // S2: Empty token is a safe no-op
  const emptyCfg = makeTestConfig(tmpRoot, { cfTunnelToken: "" });
  const emptyMgr = new TunnelManager(emptyCfg, registry, logger);
  emptyMgr.start();
  await emptyMgr.stop();

  // S4: Missing binary logs error without throwing
  const missingCfg = makeTestConfig(tmpRoot, {
    cfTunnelToken: "secret-token-123",
    cfTunnelBinary: "nonexistent-cloudflared-bin-xyz",
  });
  const missingMgr = new TunnelManager(missingCfg, registry, logger);
  missingMgr.start();
  await new Promise((r) => setTimeout(r, 50));
  await missingMgr.stop();

  // S1: Mock cloudflared script verifies TUNNEL_TOKEN env & clean PGID stop
  const mockBin = path.join(tmpRoot, "mock-cloudflared.sh");
  const tokenCaptureFile = path.join(tmpRoot, "captured-token.txt");
  await fs.writeFile(
    mockBin,
    `#!/bin/bash\necho "$TUNNEL_TOKEN|$*" > "${tokenCaptureFile}"\nsleep 30\n`,
    { mode: 0o755 },
  );

  const validCfg = makeTestConfig(tmpRoot, {
    cfTunnelToken: "eyJ-test-tunnel-token",
    cfTunnelBinary: mockBin,
  });
  const mgr = new TunnelManager(validCfg, registry, logger);
  mgr.start();
  await new Promise((r) => setTimeout(r, 150));
  await mgr.stop();
  await registry.shutdownAll();

  const captured = (await fs.readFile(tokenCaptureFile, "utf8")).trim();
  assert.equal(captured, "eyJ-test-tunnel-token|tunnel --no-autoupdate run");
});

test("TunnelManager S3: loadConfig strips CLOUDFLARE_TUNNEL_TOKEN and TUNNEL_TOKEN from shellStripEnvVars", () => {
  const prevEnv = { ...process.env };
  try {
    process.env.HOST = "127.0.0.1";
    process.env.PORT = "8787";
    process.env.ALLOWED_HOSTS = "127.0.0.1:8787";
    process.env.WORKSPACE_ROOTS = tmpRoot;
    process.env.SHELL_BINARY = "/bin/bash";
    process.env.SHELL_STRIP_ENV_VARS = "CUSTOM_SECRET";
    process.env.CLOUDFLARE_TUNNEL_TOKEN = "secret-tok";

    const loaded = loadConfig();
    assert.equal(loaded.cfTunnelToken, "secret-tok");
    assert.ok(loaded.shellStripEnvVars.has("CLOUDFLARE_TUNNEL_TOKEN"));
    assert.ok(loaded.shellStripEnvVars.has("TUNNEL_TOKEN"));
    assert.ok(loaded.shellStripEnvVars.has("CUSTOM_SECRET"));
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  }
});

test("Skills: parseSkillMarkdown handles block scalars, nested metadata, and validation", () => {
  const validMd = [
    "---",
    "name: pr-security-review",
    "description: >",
    "  Review git diffs for security flaws.",
    "  Use when auditing a PR.",
    "license: MIT",
    "metadata:",
    '  opencode/autoinvoke: "false"',
    "  owner: sec-team",
    "---",
    "# Review Steps",
    "",
    "Run `git diff` first.",
  ].join("\n");

  const parsed = parseSkillMarkdown(validMd);
  assert.equal(parsed.frontmatter.name, "pr-security-review");
  assert.equal(
    parsed.frontmatter.description,
    "Review git diffs for security flaws. Use when auditing a PR.",
  );
  assert.equal(parsed.frontmatter.license, "MIT");
  assert.equal(parsed.frontmatter.metadata?.["opencode/autoinvoke"], "false");
  assert.equal(parsed.frontmatter.metadata?.owner, "sec-team");
  assert.equal(parsed.body, "# Review Steps\n\nRun `git diff` first.");

  assert.throws(
    () => parseSkillMarkdown("---\nname: Invalid_Name\ndescription: x\n---\nbody"),
    /Invalid SKILL\.md frontmatter/,
  );
});

test("Skills: lazy discovery/load, precedence, <skill_content> XML, file list, symlink protection, and deny rules", async () => {
  const skillWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-skill-")));
  const logger = new Logger("error");
  let warnCount = 0;
  const originalWarn = logger.warn.bind(logger);
  logger.warn = (msg, fields) => {
    warnCount++;
    originalWarn(msg, fields);
  };
  const cfg = makeTestConfig(skillWs, {
    skillDeniedNames: new Set(["blocked-*"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );

  try {
    // 1. Lower precedence (.claude/skills) vs Higher precedence (.opencode/skills)
    const claudeSkillDir = path.join(skillWs, ".claude/skills/deploy-check");
    const opencodeSkillDir = path.join(skillWs, ".opencode/skills/deploy-check");
    await fs.mkdir(claudeSkillDir, { recursive: true });
    await fs.mkdir(path.join(opencodeSkillDir, "references"), { recursive: true });
    await fs.mkdir(path.join(opencodeSkillDir, "scripts"), { recursive: true });

    await fs.writeFile(
      path.join(claudeSkillDir, "SKILL.md"),
      "---\nname: deploy-check\ndescription: Legacy claude skill\n---\nOLD BODY\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(opencodeSkillDir, "SKILL.md"),
      "---\nname: deploy-check\ndescription: Canonical opencode skill\n---\nNEW OPENCODE BODY\n",
      "utf8",
    );
    await fs.writeFile(path.join(opencodeSkillDir, "references/a.md"), "ref a", "utf8");
    await fs.writeFile(path.join(opencodeSkillDir, "references/b.md"), "ref b", "utf8");
    await fs.writeFile(path.join(opencodeSkillDir, "scripts/c.sh"), "echo ok", "utf8");

    // Escaping symlink inside skill dir must be excluded by PathJail
    await fs.symlink(outsideFile, path.join(opencodeSkillDir, "references/evil-link.txt"));

    // Symlink loops/escapes inside the workspace root must still be rejected by skill containment
    const workspaceSecret = path.join(skillWs, "workspace-secret.txt");
    await fs.writeFile(workspaceSecret, "TOP SECRET", "utf8");
    await fs.symlink(skillWs, path.join(opencodeSkillDir, "loop-to-workspace"));
    await fs.symlink(workspaceSecret, path.join(opencodeSkillDir, "leak-file.txt"));

    // 2. Mismatched directory name must be ignored
    const badDir = path.join(skillWs, ".opencode/skills/wrong-dir-name");
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(
      path.join(badDir, "SKILL.md"),
      "---\nname: actual-name\ndescription: Mismatched folder\n---\nBODY\n",
      "utf8",
    );

    // 3. Denied skill must be hidden & blocked
    const deniedDir = path.join(skillWs, ".opencode/skills/blocked-secret");
    await fs.mkdir(deniedDir, { recursive: true });
    await fs.writeFile(
      path.join(deniedDir, "SKILL.md"),
      "---\nname: blocked-secret\ndescription: Should be denied\n---\nBODY\n",
      "utf8",
    );

    // 4. Malformed skill: must only emit a warning during lazy discovery (action=list)
    const brokenDir = path.join(skillWs, ".opencode/skills/broken-skill");
    await fs.mkdir(brokenDir, { recursive: true });
    await fs.writeFile(path.join(brokenDir, "SKILL.md"), "MISSING FRONTMATTER\n", "utf8");

    const server = createHttpServer(cfg, sessionManager, logger);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
    const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "skill-test", version: "1.0.0" },
          },
        }),
      });
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);
      await parseSseOrJson(initRes);

      await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      // Verify tools/list exposes compact `skill` tool description
      const listToolsRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const toolsBody = await parseSseOrJson(listToolsRes);
      const skillTool = toolsBody.result.tools.find((t: { name: string }) => t.name === "skill");
      assert.ok(skillTool, "Expected 'skill' tool in tools/list");
      assert.ok(skillTool.description.length < 500);
      assert.ok(skillTool.description.includes('action="list"'));
      assert.ok(!skillTool.description.includes("blocked-secret"));
      assert.ok(!skillTool.description.includes("actual-name"));
      assert.equal(warnCount, 0, "Session init/tools-list must not scan or parse skill files");

      // A new skill created after session init must be loadable immediately without restart
      const lateDir = path.join(skillWs, ".opencode/skills/late-skill");
      await fs.mkdir(lateDir, { recursive: true });
      await fs.writeFile(
        path.join(lateDir, "SKILL.md"),
        "---\nname: late-skill\ndescription: Added after session init\n---\nLATE BODY\n",
        "utf8",
      );

      // Invoke `skill` tool for `deploy-check` (direct resolve, without a full catalog scan)
      const callSkillRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "skill", arguments: { name: "deploy-check" } },
        }),
      });
      const skillCallBody = await parseSseOrJson(callSkillRes);
      assert.ok(!skillCallBody.result.isError);
      const outputText: string = skillCallBody.result.content[0].text;
      assert.ok(outputText.includes('<skill_content name="deploy-check">'));
      assert.ok(outputText.includes("NEW OPENCODE BODY"));
      assert.ok(!outputText.includes("OLD BODY"));
      assert.ok(outputText.includes(`Base directory for this skill: ${opencodeSkillDir}`));
      assert.ok(outputText.includes("references/a.md"));
      assert.ok(outputText.includes("references/b.md"));
      assert.ok(outputText.includes("scripts/c.sh"));
      assert.ok(!outputText.includes("evil-link.txt"));
      assert.ok(!outputText.includes("workspace-secret.txt"));
      assert.ok(!outputText.includes("loop-to-workspace"));
      assert.equal(warnCount, 0, "Loading one skill must not scan unrelated skill directories");

      const lateSkillRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "skill", arguments: { action: "load", name: "late-skill" } },
        }),
      });
      const lateSkillBody = await parseSseOrJson(lateSkillRes);
      assert.ok(!lateSkillBody.result.isError);
      assert.ok(lateSkillBody.result.content[0].text.includes("LATE BODY"));
      assert.equal(warnCount, 0);

      // Missing skill must not trigger a full catalog scan/load
      const missingSkillRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "skill", arguments: { action: "load", name: "missing-skill" } },
        }),
      });
      const missingSkillBody = await parseSseOrJson(missingSkillRes);
      assert.equal(missingSkillBody.result.isError, true);
      assert.ok(missingSkillBody.result.content[0].text.includes('action="list"'));
      assert.equal(warnCount, 0);

      // action=list lazily scans the catalog (and discovers late-skill)
      const listSkillRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "skill", arguments: { action: "list" } },
        }),
      });
      const listSkillBody = await parseSseOrJson(listSkillRes);
      const listSkillText: string = listSkillBody.result.content[0].text;
      assert.ok(listSkillText.includes("deploy-check: Canonical opencode skill"));
      assert.ok(listSkillText.includes("late-skill: Added after session init"));
      assert.ok(!listSkillText.includes("blocked-secret"));
      assert.ok(!listSkillText.includes("actual-name"));
      assert.ok(warnCount > 0, "action=list must trigger lazy skill discovery");

      // Denied skill call must return error
      const deniedCallRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "skill", arguments: { name: "blocked-secret" } },
        }),
      });
      const deniedBody = await parseSseOrJson(deniedCallRes);
      assert.equal(deniedBody.result.isError, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  } finally {
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(skillWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Skills: compact tools/list description & action=list for large catalogs", async () => {
  const skillWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-skill-many-")));
  const logger = new Logger("error");
  const cfg = makeTestConfig(skillWs);
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );

  try {
    const skillsDir = path.join(skillWs, ".opencode/skills");
    for (let i = 0; i < 60; i++) {
      const name = `skill-${String(i).padStart(2, "0")}`;
      const dir = path.join(skillsDir, name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${"Long description ".repeat(20).trim()}\n---\nBODY ${name}\n`,
        "utf8",
      );
    }

    const server = createHttpServer(cfg, sessionManager, logger);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
    const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "skill-many-test", version: "1.0.0" },
          },
        }),
      });
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);
      await parseSseOrJson(initRes);

      const hdr = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      };
      await fetch(baseUrl, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      const listRes = await fetch(baseUrl, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listBody = await parseSseOrJson(listRes);
      const listText = JSON.stringify(listBody);
      assert.ok(
        listText.length < 20_000,
        `tools/list response still too large: ${listText.length}`,
      );
      const skillTool = listBody.result.tools.find((t: { name: string }) => t.name === "skill");
      assert.ok(skillTool);
      assert.ok(skillTool.description.length < 500);
      assert.ok(skillTool.description.includes('action="list"'));

      const listCatalogRes = await fetch(baseUrl, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "skill", arguments: { action: "list" } },
        }),
      });
      const catalogBody = await parseSseOrJson(listCatalogRes);
      assert.ok(!catalogBody.result.isError);
      const catalogText: string = catalogBody.result.content[0].text;
      assert.ok(catalogText.includes("skill-00"));
      assert.ok(catalogText.includes("skill-59"));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  } finally {
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(skillWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Icons: serverInfo icons use non-local ALLOWED_HOSTS and /assets serves PNGs", async () => {
  const logger = new Logger("error");
  const cfg = makeTestConfig(tmpRoot, {
    allowedHosts: new Set(["127.0.0.1", "localhost:8787", "lcm.kagelogic.com"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "icon-test", version: "1.0.0" },
        },
      }),
    });
    const initBody = await parseSseOrJson(initRes);
    assert.ok(
      typeof initBody.result.instructions === "string" &&
        initBody.result.instructions.includes("Local coding MCP server"),
    );
    assert.deepEqual(initBody.result.serverInfo.icons, [
      {
        src: "https://lcm.kagelogic.com/assets/kagelogic_light_logo_fav.png",
        mimeType: "image/png",
        sizes: ["48x48"],
        theme: "light",
      },
      {
        src: "https://lcm.kagelogic.com/assets/kagelogic_dark_logo_fav.png",
        mimeType: "image/png",
        sizes: ["48x48"],
        theme: "dark",
      },
    ]);

    const lightRes = await fetch(`${baseUrl}/assets/kagelogic_light_logo_fav.png`);
    assert.equal(lightRes.status, 200);
    assert.equal(lightRes.headers.get("content-type"), "image/png");
    assert.equal(lightRes.headers.get("x-content-type-options"), "nosniff");
    const lightBytes = Buffer.from(await lightRes.arrayBuffer());
    const expectedLight = await fs.readFile("src/assets/kagelogic_light_logo_fav.png");
    assert.deepEqual(lightBytes, expectedLight);

    const darkRes = await fetch(`${baseUrl}/assets/kagelogic_dark_logo_fav.png`);
    assert.equal(darkRes.status, 200);
    const darkBytes = Buffer.from(await darkRes.arrayBuffer());
    const expectedDark = await fs.readFile("src/assets/kagelogic_dark_logo_fav.png");
    assert.deepEqual(darkBytes, expectedDark);

    const unknownRes = await fetch(`${baseUrl}/assets/unknown.png`);
    assert.equal(unknownRes.status, 404);

    const postRes = await fetch(`${baseUrl}/assets/kagelogic_light_logo_fav.png`, {
      method: "POST",
    });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
  }
});

test("Search: missing rg returns clear grep error and glob uses native fallback", async () => {
  const searchWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-search-")));
  await fs.mkdir(path.join(searchWs, "nested"), { recursive: true });
  await fs.writeFile(path.join(searchWs, "a.ts"), "export const a = 1;\n", "utf8");
  await fs.writeFile(path.join(searchWs, "nested/b.ts"), "export const b = 2;\n", "utf8");
  await fs.writeFile(path.join(searchWs, "note.txt"), "plain text\n", "utf8");

  const logger = new Logger("error");
  const cfg = makeTestConfig(searchWs, {
    rgBinary: "definitely-missing-rg-binary",
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "search-fallback-test", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await parseSseOrJson(initRes);

    const hdr = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-session-id": sessionId,
    };

    const grepRes = await fetch(baseUrl, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "grep_search", arguments: { pattern: "export" } },
      }),
    });
    const grepBody = await parseSseOrJson(grepRes);
    assert.equal(grepBody.result.isError, true);
    assert.ok(grepBody.result.content[0].text.includes("was not found"));

    const globRes = await fetch(baseUrl, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "glob_files",
          arguments: { pattern: "**/*.ts", max_results: 1 },
        },
      }),
    });
    const globBody = await parseSseOrJson(globRes);
    assert.ok(!globBody.result.isError);
    const globLines = globBody.result.content[0].text.trim().split("\n");
    assert.equal(globLines.length, 1);
    assert.ok(globLines[0].endsWith(".ts"));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(searchWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Streamable HTTP: explicit SSE keep-alive heartbeat arrives immediately", async () => {
  const heartbeatWs = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-heartbeat-")),
  );
  const logger = new Logger("error");
  const cfg = makeTestConfig(heartbeatWs, {
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
    { sseKeepAliveMs: 60_000 },
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "heartbeat-test", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await initRes.text();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const started = Date.now();
    const streamRes = await fetch(baseUrl, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        "mcp-session-id": sessionId,
      },
      signal: controller.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.headers.get("content-type")?.includes("text/event-stream"));
    const reader = streamRes.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let received = "";
    try {
      while (!received.includes(": keepalive")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      clearTimeout(timeout);
    }
    assert.ok(
      received.includes(": keepalive") && Date.now() - started < 1000,
      `missing immediate keepalive heartbeat: ${received}`,
    );
    await reader.cancel().catch(() => undefined);
    controller.abort();
  } finally {
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(heartbeatWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Streamable HTTP: Gemini JSON handshake and Accept normalization", async () => {
  const geminiWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-gemini-")));
  const logger = new Logger("error");
  const cfg = makeTestConfig(geminiWs, {
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initPayload = {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: { listChanged: true }, sampling: {} },
        clientInfo: { name: "mcp", version: "0.1.0" },
      },
    };
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(initPayload),
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.headers.get("content-type")?.includes("application/json"));
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const initBody = JSON.parse(await initRes.text());
    assert.equal(initBody.result.protocolVersion, "2025-11-25");
    assert.equal(initBody.result.serverInfo.name, "local-coding-mcp");
    const packageVersion = (
      JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string;
      }
    ).version;
    assert.equal(initBody.result.serverInfo.version, packageVersion);

    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "mcp-session-id": sessionId,
    };
    const notifRes = await fetch(baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.ok(notifRes.status === 202 || notifRes.status === 200);

    const listRes = await fetch(baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.headers.get("content-type")?.includes("application/json"));
    const listBody = JSON.parse(await listRes.text());
    assert.ok(listBody.result.tools.length >= 10);

    // Gemini's initialize retries ~1s apart create new sessions; both must succeed.
    const retryRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "*/*" },
      body: JSON.stringify({ ...initPayload, id: 1 }),
    });
    assert.equal(retryRes.status, 200);
    assert.ok(retryRes.headers.get("content-type")?.includes("application/json"));
    assert.ok(retryRes.headers.get("mcp-session-id"));
  } finally {
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(geminiWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Streamable HTTP: stale initialize headers and unknown DELETE recover for Gemini", async () => {
  const recoveryWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-recover-")));
  const logger = new Logger("error");
  const cfg = makeTestConfig(recoveryWs, {
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const initPayload = {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "gemini-recover", version: "0.1.0" },
      },
    };
    const baselineRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(initPayload),
    });
    assert.equal(baselineRes.status, 200);
    const baselineSid = baselineRes.headers.get("mcp-session-id");
    assert.ok(baselineSid);
    assert.equal((await parseSseOrJson(baselineRes)).result.serverInfo.name, "local-coding-mcp");

    const staleSid = "00000000-0000-4000-8000-000000000000";
    const staleInitRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "mcp-session-id": staleSid,
      },
      body: JSON.stringify({ ...initPayload, id: 1 }),
    });
    assert.equal(staleInitRes.status, 200);
    assert.ok(staleInitRes.headers.get("content-type")?.includes("application/json"));
    const staleInitSid = staleInitRes.headers.get("mcp-session-id");
    assert.ok(staleInitSid && staleInitSid !== staleSid);
    assert.equal((await parseSseOrJson(staleInitRes)).result.serverInfo.name, "local-coding-mcp");

    const existingInitRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "mcp-session-id": baselineSid,
      },
      body: JSON.stringify({ ...initPayload, id: 2 }),
    });
    assert.equal(existingInitRes.status, 200);
    const existingInitSid = existingInitRes.headers.get("mcp-session-id");
    assert.ok(existingInitSid && existingInitSid !== baselineSid);
    await existingInitRes.text();

    const unknownDeleteRes = await fetch(baseUrl, {
      method: "DELETE",
      headers: { "mcp-session-id": staleSid },
    });
    assert.equal(unknownDeleteRes.status, 200);
    assert.equal(await unknownDeleteRes.text(), "");

    const unknownPostRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "mcp-session-id": staleSid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    assert.equal(unknownPostRes.status, 404);
    const unknownBody = await unknownPostRes.json();
    assert.equal(unknownBody.error.code, -32001);
  } finally {
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(recoveryWs, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Streamable HTTP: GET SSE reconnect replaces active standalone stream", async () => {
  const reconnectWs = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-sse-")));
  const logger = new Logger("error");
  const cfg = makeTestConfig(reconnectWs, {
    allowedHosts: new Set(["127.0.0.1"]),
  });
  const pathJail = new PathJail(cfg);
  const fileLock = new KeyedLock();
  const processRegistry = new ProcessRegistry(logger);
  const bgJobManager = new BackgroundJobManager(cfg, processRegistry);
  const sessionManager = new SessionManager(
    { config: cfg, pathJail, fileLock, processRegistry, bgJobManager, logger },
    logger,
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  (cfg.allowedHosts as Set<string>).add(`127.0.0.1:${addr.port}`);
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const openSse = (sessionId: string) =>
    fetch(baseUrl, {
      method: "GET",
      headers: { Accept: "text/event-stream", "mcp-session-id": sessionId },
    });
  const readFirstChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    return new TextDecoder().decode(chunk.value);
  };

  try {
    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "gemini-sse", version: "0.1.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await initRes.text();

    const stream1 = await openSse(sessionId);
    assert.equal(stream1.status, 200);
    const reader1 = stream1.body?.getReader();
    assert.ok(reader1);
    assert.ok((await readFirstChunk(reader1)).includes(": keepalive"));

    // A quick reconnect arrives while the previous standalone SSE stream is still mapped.
    const stream2 = await openSse(sessionId);
    assert.equal(stream2.status, 200);
    const reader2 = stream2.body?.getReader();
    assert.ok(reader2);
    assert.ok((await readFirstChunk(reader2)).includes(": keepalive"));

    const stream1Closed = await Promise.race([
      reader1.read().then((r) => r.done),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
    ]);
    assert.equal(stream1Closed, true);

    await reader2.cancel().catch(() => undefined);
    const stream3 = await openSse(sessionId);
    assert.equal(stream3.status, 200);
    const reader3 = stream3.body?.getReader();
    assert.ok(reader3);
    assert.ok((await readFirstChunk(reader3)).includes(": keepalive"));
    await reader3.cancel().catch(() => undefined);

    const deleteRes = await fetch(baseUrl, {
      method: "DELETE",
      headers: { "mcp-session-id": sessionId },
    });
    assert.equal(deleteRes.status, 200);
  } finally {
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    await sessionManager.closeAll();
    await bgJobManager.killAll();
    await processRegistry.shutdownAll();
    await fs.rm(reconnectWs, { recursive: true, force: true }).catch(() => undefined);
  }
});
