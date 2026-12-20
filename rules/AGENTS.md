# Codex Bridge Rules (`agy-codex-bridge`)

- Whenever the user asks to summon, delegate to, or review with **Codex** (in normal chat or inside `/swarm`), use the `agy-codex-bridge` MCP tools (`codex_health`, `codex_run`, `codex_resume`, `codex_review`) instead of running raw `codex` via `run_command`.
- Always pass the exact absolute working directory as `cwd`. Inside `/swarm` with isolated workspaces (`share` or `branch`), pass that worker's own working copy path so Codex never edits another worker's files.
- Choose `sandbox: "read-only"` for codebase investigation or audits, and `sandbox: "workspace-write"` for code changes.
- Preserve and reuse the returned `sessionId` with `codex_resume` for multi-turn follow-ups or `/swarm` verifier fix cycles.
- Never bypass a CC Switch pre-flight error returned by the bridge; report the diagnostic reason directly to the user.
