import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

test("release script: conventional bump updates package, lockfile, changelog, commit, and tag", async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lcmcp-release-")));
  try {
    await fs.mkdir(path.join(repo, "scripts"), { recursive: true });
    await fs.copyFile(
      new URL("../scripts/release.mjs", import.meta.url),
      path.join(repo, "scripts", "release.mjs"),
    );
    await fs.writeFile(
      path.join(repo, "package.json"),
      `${JSON.stringify({ name: "fixture", version: "1.2.3" }, null, 2)}\n`,
    );
    await fs.writeFile(
      path.join(repo, "package-lock.json"),
      `${JSON.stringify(
        {
          name: "fixture",
          version: "1.2.3",
          lockfileVersion: 3,
          packages: { "": { name: "fixture", version: "1.2.3" } },
        },
        null,
        2,
      )}\n`,
    );
    await fs.writeFile(
      path.join(repo, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-01-01\n",
    );

    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "feat: initial release");
    git(repo, "tag", "-a", "v1.2.3", "-m", "v1.2.3");
    git(repo, "commit", "--allow-empty", "-m", "fix(server): recover stale session");

    const output = execFileSync("node", ["scripts/release.mjs", "auto"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.ok(output.includes("Planned release: v1.2.4 (patch)"));

    const pkg = JSON.parse(await fs.readFile(path.join(repo, "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(pkg.version, "1.2.4");
    const lock = JSON.parse(await fs.readFile(path.join(repo, "package-lock.json"), "utf8")) as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    assert.equal(lock.version, "1.2.4");
    assert.equal(lock.packages[""]?.version, "1.2.4");

    const changelog = await fs.readFile(path.join(repo, "CHANGELOG.md"), "utf8");
    assert.match(changelog, /## \[1\.2\.4\] - \d{4}-\d{2}-\d{2}/);
    assert.ok(changelog.includes("- **server:** recover stale session"));
    assert.ok(changelog.indexOf("## [1.2.4]") < changelog.indexOf("## [1.2.3]"));
    assert.ok(changelog.indexOf("## [Unreleased]") < changelog.indexOf("## [1.2.4]"));

    assert.equal(git(repo, "log", "-1", "--format=%s"), "chore(release): v1.2.4");
    assert.ok(git(repo, "tag", "--list", "v1.2.4"));
    assert.equal(git(repo, "status", "--porcelain"), "");

    const skipOutput = execFileSync("node", ["scripts/release.mjs", "auto"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.ok(skipOutput.includes("skipping release"));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
