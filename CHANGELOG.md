# Changelog

All notable changes to keyless-agent are listed here. While the version is 0.x, a
change that breaks the command line, the library API or a file format on disk bumps
the minor version (0.1 to 0.2) and is listed under "Breaking"; fixes bump the patch.

## Unreleased

### Added

- `scan` and `clean` now cover GitHub Copilot CLI MCP config (`~/.copilot/mcp-config.json`), plain-file MCP secret/OAuth stores (`~/.copilot/mcp-secrets/**`, `~/.copilot/mcp-oauth-config/**`), and project `.github/mcp.json` (issue #16).

### Fixed

- `keyless-agent check` with a malformed URL now exits 64 with the input URL and an example instead of a raw `Invalid URL` error, and `keyless-agent restore` with an unknown backup ID now exits 1 with a clear message instead of an `ENOENT` stack. Contributed by Shubham-Mohite7 (#19, issue #15).

## 0.2.0 (2026-12-14)

### Added

- `scan` and `clean` read the session transcripts of every agent that
  [agent-session-trail](https://github.com/yashgupta-11/agent-session-trail) reads, not only
  Claude Code and Codex: GitHub Copilot CLI (`~/.copilot/session-state`, with each session
  folder's snapshots; #17), Gemini CLI, Qwen Code, OpenCode, Kilo, Cline, Roo Code, Continue,
  Goose, Cursor, Kimi Code, Crush, Pi, OpenHands and Mistral Vibe.
- Transcripts are found where each agent's own location variable puts them
  (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` and the others) and in the default
  folders under home; `TargetOptions.env` sets the environment the variables are read from.
- `.env` files an agent wrote are found from the write and edit tool calls of every agent
  above, database sessions included.
- Session databases (SQLite) are listed and skipped as binary; the scan summary says how
  many of the skipped files they are. `clean` still rewrites UTF-8 text files only.

### Changed

- One runtime dependency: `agent-session-trail` (same maintainer, no dependencies of its
  own). It finds the transcripts and reads the tool calls.
- Codex: a patch counts as a write only inside a tool call; patch text quoted in a message
  or a tool's output no longer adds a file.

### Breaking (library API)

- `TranscriptSource.discover(home, env?)` may return entries (`{ path, agent, session? }`)
  as well as paths, and `writtenPaths(file, entry?)` takes the entry. Sources that return
  paths keep working. `defaultSources` is now one source over every agent (`allAgents`);
  `claudeCode` and `codex` remain, built on the library.

## 0.1.1 (2026-12-05)

### Added

- Claude Code plugin: `/plugin marketplace add yashgupta-11/keyless-agent` installs the skill.
- `.pre-commit-hooks.yaml`, so the pre-commit framework can run `keyless-agent precommit` on staged changes.
- The README names the `npx skills add` install line for the skill.

### Changed

- npm keywords; tests whose timing limits failed on hosted CI runners now measure with more margin.

## 0.1.0 (2026-12-05)

First release.

- Vault: secrets encrypted at rest (AES-256-GCM) with their name, hosts, placeholder
  and request positions bound in; the whole file checked with an HMAC; changes taken
  under a lock.
- Proxy (`keyless-agent run`): the command gets placeholders; a local HTTPS proxy puts
  the real value into declared request positions for the secret's hosts only, and
  replaces every vault value in the answers of those hosts with its placeholder.
- Sandbox for the command: macOS (sandbox-exec, tested), Linux (bubblewrap,
  experimental). Windows is unsupported.
- Leak cleaner: `scan`, `clean` (with encrypted backups) and `restore` for secrets in
  agent-owned files.
- Claude Code hook preset and git pre-commit check.
- Broker mode (experimental): the vault under a separate OS user.
