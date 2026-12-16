import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { type AppConfig, loadConfig } from "../dist/config/env.js";
import { SessionManager } from "../dist/mcp/session-manager.js";
import { BackgroundJobManager } from "../dist/mcp/tools/shell.js";
import { parseSkillMarkdown } from "../dist/mcp/tools/skills.js";
import { PathJail, PathJailError } from "../dist/security/path-jail.js";
import { createHttpServer } from "../dist/server/http-server.js";
import { KeyedLock } from "../dist/utils/keyed-lock.js";
import { Logger } from "../dist/utils/logger.js";
import { ProcessRegistry } from "../dist/utils/process-registry.js";
import { TunnelManager } from "../dist/utils/tunnel-manager.js";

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

async function parseSseOrJson(res: Response): Promise<any> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((l) => l.startsWith("data: "));
    assert.ok(dataLine, `Expected SSE data line, got: ${text}`);
    return JSON.parse(dataLine.slice(6));
  }
  return JSON.parse(text);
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
    logger
  );
  const server = createHttpServer(cfg, sessionManager, logger);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, { method: "GET" });
    assert.equal(res.status, 403);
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
    logger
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
    const listRes = await callTool(7, "list_dir", {});
    assert.ok(listRes.content[0].text.includes("hello.txt"));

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
    { mode: 0o755 }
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
    "Review git diffs for security flaws. Use when auditing a PR."
  );
  assert.equal(parsed.frontmatter.license, "MIT");
  assert.equal(parsed.frontmatter.metadata?.["opencode/autoinvoke"], "false");
  assert.equal(parsed.frontmatter.metadata?.owner, "sec-team");
  assert.equal(parsed.body, "# Review Steps\n\nRun `git diff` first.");

  assert.throws(
    () => parseSkillMarkdown("---\nname: Invalid_Name\ndescription: x\n---\nbody"),
    /Frontmatter SKILL\.md tidak valid/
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
    logger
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
      "utf8"
    );
    await fs.writeFile(
      path.join(opencodeSkillDir, "SKILL.md"),
      "---\nname: deploy-check\ndescription: Canonical opencode skill\n---\nNEW OPENCODE BODY\n",
      "utf8"
    );
    await fs.writeFile(path.join(opencodeSkillDir, "references/a.md"), "ref a", "utf8");
    await fs.writeFile(path.join(opencodeSkillDir, "references/b.md"), "ref b", "utf8");
    await fs.writeFile(path.join(opencodeSkillDir, "scripts/c.sh"), "echo ok", "utf8");

    // Escaping symlink inside skill dir must be excluded by PathJail
    await fs.symlink(outsideFile, path.join(opencodeSkillDir, "references/evil-link.txt"));

    // 2. Mismatched directory name must be ignored
    const badDir = path.join(skillWs, ".opencode/skills/wrong-dir-name");
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(
      path.join(badDir, "SKILL.md"),
      "---\nname: actual-name\ndescription: Mismatched folder\n---\nBODY\n",
      "utf8"
    );

    // 3. Denied skill must be hidden & blocked
    const deniedDir = path.join(skillWs, ".opencode/skills/blocked-secret");
    await fs.mkdir(deniedDir, { recursive: true });
    await fs.writeFile(
      path.join(deniedDir, "SKILL.md"),
      "---\nname: blocked-secret\ndescription: Should be denied\n---\nBODY\n",
      "utf8"
    );

    // 4. Malformed skill: hanya boleh memicu warning saat discovery malas (action=list)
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

      // Skill baru setelah sesi init harus langsung bisa di-load tanpa restart
      const lateDir = path.join(skillWs, ".opencode/skills/late-skill");
      await fs.mkdir(lateDir, { recursive: true });
      await fs.writeFile(
        path.join(lateDir, "SKILL.md"),
        "---\nname: late-skill\ndescription: Added after session init\n---\nLATE BODY\n",
        "utf8"
      );

      // Invoke `skill` tool for `deploy-check` (direct resolve, tanpa scan katalog penuh)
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

      // Missing skill tidak boleh memicu scan/pemuatan seluruh katalog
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

      // action=list baru memindai katalog secara malas (dan menemukan late-skill)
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
    logger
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
        "utf8"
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
      const listText = await listRes.text();
      assert.ok(listText.length < 20_000, `tools/list response still too large: ${listText.length}`);
      const listBody = JSON.parse(
        listText.split("\n").find((l) => l.startsWith("data: "))!.slice(6)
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
