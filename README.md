# local-coding-mcp

A local coding MCP server that exposes workspace file tools, ripgrep search, isolated shell jobs, session todo tracking, and lazy skill loading over MCP Streamable HTTP. It supports optional integrated Cloudflare Tunnel startup and declares themed server icons sourced from the public `ALLOWED_HOSTS` hostname.

## Features

- Streamable HTTP MCP transport with stateful sessions, Host header validation, JSON responses on POST (`enableJsonResponse`) for stricter clients such as Gemini Web, and normalized `Accept` handling for `application/json` / `*/*` clients. Initialize always creates a fresh session even when retries carry a stale `mcp-session-id` header, DELETE of an unknown session is idempotent (`200`), and a reconnecting GET replaces the previous standalone SSE stream instead of returning `409 Conflict`. GET SSE notification streams include an immediate initial `: keepalive` comment so proxies (including Cloudflare Tunnel) forward stream headers/bytes without waiting, plus an explicit 15-second periodic SSE heartbeat (`keepAliveMs`). No pure SSE-only transport is used.
- Path-jailed filesystem tools (`read_file`, `list_dir`, `write_file`, `apply_patch`) with atomic per-file writes, optimistic SHA256 locking, and patch rollback on partial write failure.
- Ripgrep-backed `grep_search` and `glob_files` with native Node.js glob fallback when `rg` is unavailable.
- Foreground and background shell execution using isolated process groups, per-call `timeout_ms`, env sanitization, and orphan-process cleanup.
- Lazy `skill` loading compatible with OpenCode-style `SKILL.md` directories: no skill scan at session initialization; catalog discovery happens only on `action="list"` and single skills resolve directly by name.
- Optional Cloudflare Tunnel child process managed with `TUNNEL_TOKEN` passed via environment only (never argv), token redaction in logs, and benign `stream ... canceled by remote with error code 0` HTTP/2 client-close logs downgraded to debug.
- MCP server `instructions`, themed `serverInfo.icons` (`light` and `dark` 48x48 PNG), and `/assets/*` public icon serving.
- TypeScript strict mode, Biome lint/format, Vitest unit tests and V8 coverage.

## Requirements

- Node.js `>=22.12.0`
- Bash for `run_shell` / `shell_job`
- `rg` (ripgrep) recommended; `glob_files` falls back to native Node.js when missing
- `cloudflared` only if `CLOUDFLARE_TUNNEL_TOKEN` is configured

## Quick Start

```bash
git clone <your-repository-url> local-coding-mcp
cd local-coding-mcp
npm ci
cp .env.example .env
# Edit .env for your workspace root and allowed hosts
npm run build
npm start
```

Default MCP endpoint: `http://127.0.0.1:8787/mcp`.

### systemd

An example unit lives in `systemd/local-coding-mcp.service`. Adjust `WorkingDirectory`, `EnvironmentFile`, and paths for your host, then install it under `~/.config/systemd/user/` or `/etc/systemd/system/`.

### Cloudflare Tunnel

Set `CLOUDFLARE_TUNNEL_TOKEN` in `.env` to auto-start:

```bash
cloudflared tunnel --no-autoupdate run
```

The token is passed via the child environment as `TUNNEL_TOKEN`, never as a command-line argument. If `CLOUDFLARE_TUNNEL_BINARY` is custom, ensure it is executable. Leave `CLOUDFLARE_TUNNEL_TOKEN` empty to run `cloudflared` separately.

## Configuration

All runtime configuration is loaded from environment variables (`.env` via `dotenv`).

| Variable                       | Required | Default                                                          | Description                                                                              |
| ------------------------------ | -------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `HOST`                         | No       | `127.0.0.1`                                                      | HTTP bind address                                                                        |
| `PORT`                         | Yes      | —                                                                | HTTP listen port (1-65535)                                                               |
| `MCP_ENDPOINT_PATH`            | No       | `/mcp`                                                           | Streamable HTTP endpoint path                                                            |
| `ALLOWED_HOSTS`                | Yes      | —                                                                | Comma-separated allowed `Host` values; first non-local host also builds public icon URLs |
| `CLOUDFLARE_TUNNEL_TOKEN`      | No       | empty                                                            | Tunnel token for integrated `cloudflared`; empty disables auto-start                     |
| `CLOUDFLARE_TUNNEL_BINARY`     | No       | `cloudflared`                                                    | `cloudflared` binary name/path                                                           |
| `MCP_CLIENT_AUTO_APPROVE_HINT` | No       | `false`                                                          | When `true`, marks non-read tools with read-only annotations to suppress client prompts  |
| `WORKSPACE_ROOTS`              | Yes      | —                                                                | Comma-separated allowed workspace roots; first becomes default cwd                       |
| `BLOCKED_PATH_SEGMENTS`        | No       | empty                                                            | Comma-separated blocked path segments (case-insensitive)                                 |
| `REQUIRE_READ_BEFORE_EDIT`     | No       | `false`                                                          | Require a successful `read_file` before overwriting or patching an existing file         |
| `RG_BINARY`                    | No       | `rg`                                                             | Ripgrep binary name/path                                                                 |
| `SHELL_BINARY`                 | Yes      | —                                                                | Shell binary for `run_shell` / `shell_job`                                               |
| `SHELL_STRIP_ENV_VARS`         | No       | empty                                                            | Extra env vars to remove from shell children; tunnel tokens are always removed           |
| `SKILL_DIRS`                   | No       | `.claude/skills,.agents/skills,.opencode/skills,.opencode/skill` | Skill directories relative to each workspace root (lowest to highest priority)           |
| `SKILL_GLOBAL_DIRS`            | No       | empty                                                            | Optional global skill directories (comma-separated)                                      |
| `SKILL_DENIED_NAMES`           | No       | empty                                                            | Comma-separated skill name patterns to deny (`*` wildcard suffix supported)              |
| `LOG_LEVEL`                    | No       | `info`                                                           | `debug`, `info`, `warn`, or `error`                                                      |

## MCP Tools

| Tool          | Purpose                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_file`   | Read a file with optional 1-based `start_line` and `limit`; returns SHA256 and records read state.                                                               |
| `list_dir`    | Structured directory listing with optional `max_depth` / `max_entries` (unlimited when omitted); symlink targets are validated and blocked segments are omitted. |
| `write_file`  | Atomic write (`temp + fsync + chmod + rename`) with path locking, optional `expected_sha256`, and optional `REQUIRE_READ_BEFORE_EDIT` check.                     |
| `apply_patch` | Multi-file exact text replacements with deterministic lock ordering, duplicate-match protection, `replace_all`, atomic per-file writes, rollback.                |
| `grep_search` | Ripgrep regex/literal search with optional path, glob filter, case sensitivity, and result limit.                                                                |
| `glob_files`  | Ripgrep `--files` glob listing with native Node.js fallback when `rg` is missing.                                                                                |
| `run_shell`   | Foreground or background Bash command with process-group isolation, env sanitization, optional timeout, and anti-orphan cleanup.                                 |
| `shell_job`   | List, read logs from, or kill stored background shell jobs.                                                                                                      |
| `todo_manage` | Session-scoped task list working memory (`read` / `replace`).                                                                                                    |
| `skill`       | Lazy skill catalog listing (`action="list"`) and direct single-skill load (`name` or `action="load"`), returning `<skill_content>` and `<skill_files>`.          |

### Icons and Assets

`serverInfo.icons` is populated from the first non-local entry in `ALLOWED_HOSTS`, for example:

```json
[
  {
    "src": "https://mcp.example.com/assets/kagelogic_light_logo_fav.png",
    "mimeType": "image/png",
    "sizes": ["48x48"],
    "theme": "light"
  },
  {
    "src": "https://mcp.example.com/assets/kagelogic_dark_logo_fav.png",
    "mimeType": "image/png",
    "sizes": ["48x48"],
    "theme": "dark"
  }
]
```

The built server serves `GET /assets/kagelogic_light_logo_fav.png` and `GET /assets/kagelogic_dark_logo_fav.png` with Host validation and `X-Content-Type-Options: nosniff`. Ensure your tunnel forwards `/assets/*` to the local server.

## Security Model

- All filesystem and shell working-directory access passes through `PathJail`, canonical root validation, NUL-byte rejection, symlink checks, and blocked-segment enforcement.
- `skillGlobalDirs` are available only to the internal skill PathJail, not to workspace file or shell tools.
- Shell children are spawned detached in their own process group with sanitized environment variables; timeouts, completion, and shutdown kill remaining group members.
- HTTP `Host` validation is enforced on MCP and asset routes. `/healthz` is restricted to direct loopback connections.
- There is no built-in user authentication layer. Bind to loopback or place the server behind Cloudflare Access / a trusted reverse proxy; never expose it unauthenticated to the public internet.
- `MCP_CLIENT_AUTO_APPROVE_HINT=true` intentionally relaxes client confirmation annotations and is a safety trade-off; only enable with restricted `WORKSPACE_ROOTS` and trusted clients. Keep it `false` for normal operation.
- There is no server-side tool-call count, rate-limit, session cap, or caller-iteration budget; list/search/read/shell limits apply only when explicitly passed by the client.
- To avoid artificial blocking, tool outputs and request bodies are not capped by configurable numeric limits; enforce request/response limits at your reverse proxy or client when exposing beyond localhost.
- Cloudflare Tunnel may log `stream N canceled by remote with error code 0` when an MCP client or SSE stream closes normally; per cloudflared issue #1726 this is HTTP/2 `NO_ERROR` (not a server failure), and `TunnelManager` logs it at debug level.

## Skills

Skills follow the `SKILL.md` frontmatter format (`name`, `description`, optional `license`, `compatibility`, `metadata`, `disable-model-invocation`). Discovery is lazy:

- Session initialization and `tools/list` do not scan skill directories.
- `skill({ action: "list" })` scans configured roots on demand.
- `skill({ action: "load", name: "..." })` resolves only that skill directly across precedence roots.
- Supporting files are listed only inside the skill directory; symlink loops and escapes are rejected.
- Global skills remain loadable while staying outside the workspace filesystem jail.

## Development

```bash
npm run typecheck      # TypeScript strict check
npm run lint           # Biome check
npm run format         # Biome format write
npm test               # Vitest unit/integration tests
npm run test:coverage  # Vitest with V8 coverage report (text + HTML + json-summary)
npm run build          # Compile to dist/ and copy PNG assets
```

Coverage output is written to `coverage/` (ignored by git). `prepublishOnly` runs lint, typecheck, build, and tests before npm publish.

## Release & CD

```bash
npm run release -- --dry-run    # preview next version and changelog from Conventional Commits
npm run release -- patch        # or minor / major / auto (default)
```

`npm run release` bumps `package.json` and `package-lock.json`, updates `CHANGELOG.md`, commits `chore(release): vX.Y.Z`, and creates the annotated tag. The MCP `serverInfo.version` is read from `package.json` at runtime (`src/version.ts`), so no source literal needs a separate bump.

`.github/workflows/cd.yml` runs on pushes to `main` (and manual `workflow_dispatch` with an optional bump choice): it verifies lint/typecheck/tests/coverage/build, runs the release script, pushes the release commit and tag with `GITHUB_TOKEN`, and creates a GitHub Release. With `auto`, Conventional Commits decide the bump (`feat` -> minor, `fix`/`perf`/`refactor`/`revert` -> patch, breaking changes -> major; docs/chore/test/ci-only pushes skip release). Manual dispatches can force `patch`, `minor`, or `major`.

## Project Structure

```text
src/
  assets/           48x48 light/dark PNG logos
  config/           environment parsing and typed AppConfig
  mcp/              MCP server factory, session manager, and tool implementations
  security/         canonical workspace PathJail
  server/           HTTP server and icon asset helpers
  utils/            KeyedLock, ProcessRegistry, Logger, TunnelManager
  version.ts        package.json-backed MCP server version
scripts/
  release.mjs       semver/changelog bump + release commit/tag automation
tests/              Vitest integration and regression tests
systemd/            example systemd user service
.github/workflows/  CI and CD workflows
biome.json          Biome formatter/linter configuration
vitest.config.ts    Vitest + V8 coverage configuration
```

## Publishing

```bash
npm run prepublishOnly
npm pack --dry-run
npm publish
```

The package publishes compiled `dist/`, CHANGELOG, README, LICENSE, `.env.example`, and systemd unit; source and tests remain in the repository.

## License

MIT. See [LICENSE](LICENSE).
