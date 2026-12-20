---
name: codex
description: >-
  Summon local OpenAI Codex CLI through the CC Switch-guarded MCP bridge
  (`codex_health`, `codex_run`, `codex_resume`, `codex_review`). Use when the
  user asks to delegate coding, debugging, refactoring, or code review to Codex
  in either a normal conversation or a `/swarm` session.
---

# Codex Bridge Workflow (`/codex`)

This skill teaches you how to invoke the local OpenAI Codex CLI reliably through
the `agy-codex-bridge` MCP server in both normal chats and `/swarm` workers.

## Core Principles

1. **Always use the MCP tools, never raw `codex` shell commands.**
   The MCP bridge (`codex_run`, `codex_resume`, `codex_review`, `codex_health`)
   enforces the CC Switch (`farion1231/cc-switch`) pre-flight gate:
   - **`auto` mode (default)**: inspects `~/.codex/config.toml` — uses `proxy` checks for loopback URLs (e.g. `127.0.0.1:15721`) and `direct` checks for third-party HTTP(S) provider URLs (process alive/auto-launch + remote connectivity probe).
   - **`proxy` mode**: probes the local proxy port, auto-launches CC Switch if down, verifies local proxy takeover in `~/.codex/config.toml`, and injects `NO_PROXY=127.0.0.1,localhost,::1`.
   - **`direct` mode**: verifies CC Switch desktop process is running (auto-launching if stopped), confirms `~/.codex/config.toml` routes to a third-party provider, and probes endpoint connectivity.
2. **Never bypass a blocked pre-flight gate.**
   If the MCP tool reports that CC Switch could not be launched, proxy takeover
   is inactive, no third-party provider is configured, or the endpoint is
   unreachable, stop and report the exact diagnostic steps to the user. Do not
   fall back to raw `run_command` `codex`.
3. **Always pass an explicit `cwd`.**
   Pass the exact workspace root (or the `/swarm` worker's own isolated working
   copy path) as `cwd`.

## Tool Selection

| Goal | Tool | Notes |
| --- | --- | --- |
| Check CC Switch & Codex status | `codex_health` | Pass `autoStart: true` to warm up CC Switch ahead of a batch |
| New implementation / debug / analysis | `codex_run` | Use `sandbox: "read-only"` for analysis/audits, `"workspace-write"` for edits |
| Multi-turn follow-up / fix review findings | `codex_resume` | Pass the `sessionId` returned by `codex_run` to keep Codex context |
| Independent cross-model code review | `codex_review` | Supports `mode: "uncommitted"`, `"base"`, or `"commit"` |

## Writing Effective Codex Prompts

Give Codex a self-contained brief so it succeeds in one turn:
- **Exact scope**: Target files/directories to read or edit, plus files NOT to touch.
- **Expected behavior**: Requirements, edge cases, and architectural constraints.
- **Verification**: Exact test/build command Codex should run before finishing.

## Using Codex in `/swarm`

- **Coordinator pattern**: Spawn lightweight workers (e.g., on `Gemini Hydrogen`
  or `flash`) when you want them to act as Codex delegates on the shared board.
  Give each worker disjoint file ownership (or `workspace: "share"` / `"branch"`).
- **Isolated workspace rule**: Every swarm worker MUST pass its **own** active
  working directory as `cwd` to `codex_run` / `codex_resume` / `codex_review`.
- **Fix loop**: Save the `sessionId` returned by `codex_run`. When `@verifier`
  reports issues on the board, call `codex_resume` with that `sessionId` so
  Codex fixes the issues with full prior context.
- **Cross-model verification**: A `@verifier` worker can call `codex_review`
  (`mode: "uncommitted"` or `"base"`) to audit Antigravity-authored diffs with
  Codex.
- **Concurrency**: The bridge automatically queues concurrent Codex calls
  (default max 2) and deduplicates CC Switch auto-starts across parallel workers.

## Background Delegation in Normal Chat

If the user wants Codex to work in the background while keeping the main chat
responsive, invoke the `codex-delegate` custom subagent (optionally with
`Workspace: "branch"` or `"share"` for isolation).
