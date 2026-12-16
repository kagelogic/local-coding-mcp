# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-16

### Features

- add changelog and automated semantic release (248d301)

### Fixes

- **ci:** install ripgrep in CI and CD workflows (945932d)

## [1.0.0] - 2026-12-16

### Features

- Local coding MCP server with workspace file read/write/patch tools, ripgrep search, isolated shell jobs, session todos, lazy skill loading, server icons, and integrated Cloudflare Tunnel support over Streamable HTTP.
- Streamable HTTP JSON responses, normalized `Accept` handling, immediate and periodic SSE keepalive comments, and unlimited `list_dir` traversal unless explicitly limited.

### Fixes

- Recover stale MCP sessions for Gemini clients with fresh initialize sessions, idempotent `DELETE` handling, and standalone SSE stream replacement on reconnect.
- Filter benign Cloudflare Tunnel stream cancellation logs and redact tunnel tokens from process logs.
