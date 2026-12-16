#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUMP_TYPES = new Set(["auto", "patch", "minor", "major"]);
const PATCH_TYPES = new Set(["fix", "perf", "refactor", "revert"]);
const CHANGELOG_FILE = path.join(ROOT, "CHANGELOG.md");
const PACKAGE_FILE = path.join(ROOT, "package.json");
const PACKAGE_LOCK_FILE = path.join(ROOT, "package-lock.json");

function runGit(args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFailure) return "";
    const stderr = err.stderr ? String(err.stderr).trim() : "";
    throw new Error(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

function getLastTag() {
  const raw = runGit(["tag", "--merged", "HEAD", "--list", "v*.*.*", "--sort=-version:refname"], {
    allowFailure: true,
  });
  return (
    raw
      .split("\n")
      .map((tag) => tag.trim())
      .find((tag) => /^v\d+\.\d+\.\d+$/.test(tag)) ?? null
  );
}

function parseCommit(hash, subject, body) {
  const match = /^([a-zA-Z0-9_-]+)(?:\(([^)]+)\))?(!)?:\s*(.*)$/.exec(subject);
  const breaking =
    /^[a-zA-Z0-9_-]+(?:\([^)]+\))?!:/i.test(subject) || /(^|\n)BREAKING[ -]CHANGE:/.test(body);
  if (!match) {
    return { hash, type: "other", scope: "", breaking, summary: subject };
  }
  return {
    hash,
    type: match[1].toLowerCase(),
    scope: match[2] ?? "",
    breaking,
    summary: match[4].trim(),
  };
}

function getCommits(range) {
  const format = "%H%x1f%s%x1f%b%x1e";
  const raw = runGit(["log", `--format=${format}`, range], { allowFailure: true });
  return raw
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash = "", subject = "", body = ""] = record.split("\x1f");
      return parseCommit(hash, subject, body);
    });
}

function decideBump(commits, requested) {
  if (requested !== "auto") return requested;
  if (commits.some((commit) => commit.breaking)) return "major";
  if (commits.some((commit) => commit.type === "feat")) return "minor";
  if (commits.some((commit) => PATCH_TYPES.has(commit.type))) return "patch";
  return null;
}

function nextVersion(current, bump) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!match) {
    throw new Error(`package.json version must be plain semver (x.y.z), got: ${current}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function formatBullet(commit) {
  const scope = commit.scope ? `**${commit.scope}:** ` : "";
  return `- ${scope}${commit.summary} (${commit.hash.slice(0, 7)})`;
}

function buildChangelogSection(version, date, commits) {
  const groups = new Map([
    ["Breaking Changes", []],
    ["Features", []],
    ["Fixes", []],
    ["Performance", []],
    ["Other Changes", []],
  ]);
  for (const commit of commits) {
    let heading = "Other Changes";
    if (commit.breaking) heading = "Breaking Changes";
    else if (commit.type === "feat") heading = "Features";
    else if (commit.type === "fix") heading = "Fixes";
    else if (commit.type === "perf") heading = "Performance";
    groups.get(heading)?.push(formatBullet(commit));
  }
  const lines = [`## [${version}] - ${date}`, ""];
  for (const [heading, entries] of groups) {
    if (entries.length === 0) continue;
    lines.push(`### ${heading}`, "", ...entries, "");
  }
  if (commits.length === 0) {
    lines.push("### Changes", "", "- No user-facing changes.", "");
  }
  return lines.join("\n").trimEnd();
}

function insertChangelogSection(existing, section) {
  const unreleased = /^## \[Unreleased\][^\n]*\n(?:\n)?/m.exec(existing);
  if (unreleased) {
    const insertAt = unreleased.index + unreleased[0].length;
    const before = existing.slice(0, insertAt);
    const after = existing.slice(insertAt);
    return `${before}${section}\n${after ? `\n${after}` : ""}`;
  }
  const firstHeading = /^## \[/m.exec(existing);
  if (firstHeading) {
    const insertAt = firstHeading.index;
    return `${existing.slice(0, insertAt)}${section}\n\n${existing.slice(insertAt)}`;
  }
  return `${existing.trimEnd()}\n\n${section}\n`;
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function appendGithubOutput(values) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  fs.appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const positional = args.filter((arg) => arg !== "--dry-run");
  const requestedArg = positional[0]?.trim() || process.env.BUMP?.trim() || "auto";
  if (positional.length > 1 || !BUMP_TYPES.has(requestedArg)) {
    throw new Error("Usage: node scripts/release.mjs [auto|patch|minor|major] [--dry-run]");
  }
  const requested = requestedArg;
  if (!dryRun && runGit(["status", "--porcelain"]).length > 0) {
    throw new Error("Working tree is not clean; commit or stash changes before releasing.");
  }

  const packageJson = JSON.parse(fs.readFileSync(PACKAGE_FILE, "utf8"));
  const currentVersion = typeof packageJson.version === "string" ? packageJson.version : "";
  const lastTag = getLastTag();
  const range = lastTag ? `${lastTag}..HEAD` : "HEAD";
  const commits = getCommits(range);
  const bump = decideBump(commits, requested);
  if (!bump) {
    console.log(`No releasable commits since ${lastTag ?? "repository start"}; skipping release.`);
    appendGithubOutput({ released: "false" });
    return;
  }

  const version = nextVersion(currentVersion, bump);
  const date = new Date().toISOString().slice(0, 10);
  const changelog = fs.existsSync(CHANGELOG_FILE)
    ? fs.readFileSync(CHANGELOG_FILE, "utf8")
    : "# Changelog\n\nAll notable changes to this project will be documented in this file.\n";
  const section = buildChangelogSection(version, date, commits);
  const nextChangelog = insertChangelogSection(changelog, section);
  const lock = fs.existsSync(PACKAGE_LOCK_FILE)
    ? JSON.parse(fs.readFileSync(PACKAGE_LOCK_FILE, "utf8"))
    : null;

  console.log(`Planned release: v${version} (${bump}) from ${commits.length} commit(s).`);
  console.log(section);
  if (dryRun) {
    appendGithubOutput({ released: "false" });
    return;
  }

  packageJson.version = version;
  writeJson(PACKAGE_FILE, packageJson);
  if (lock) {
    lock.version = version;
    if (lock.packages?.[""]) lock.packages[""].version = version;
    writeJson(PACKAGE_LOCK_FILE, lock);
  }
  fs.writeFileSync(CHANGELOG_FILE, nextChangelog, "utf8");

  const files = [PACKAGE_FILE, PACKAGE_LOCK_FILE, CHANGELOG_FILE]
    .filter((file) => fs.existsSync(file))
    .map((file) => path.relative(ROOT, file));
  runGit(["add", "--", ...files]);
  runGit(["commit", "-m", `chore(release): v${version}`]);
  runGit(["tag", "-a", `v${version}`, "-m", `v${version}`]);
  appendGithubOutput({ released: "true", version, tag: `v${version}` });
  console.log(`Committed and tagged v${version}.`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
