#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./lib/config.mjs";
import { CcsGuard } from "./lib/ccs-guard.mjs";
import { resolveCodexBinary } from "./lib/codex-locator.mjs";
import { CodexRunner } from "./lib/codex-runner.mjs";
import { McpStdioServer } from "./lib/mcp-protocol.mjs";

const SERVER_INSTRUCTIONS = [
  "agy-codex-bridge connects Google Antigravity (normal chat and /swarm workers) to your local OpenAI Codex CLI.",
  "Every execution tool (codex_run, codex_resume, codex_review) enforces a CC Switch (farion1231/cc-switch) local proxy pre-flight gate first, auto-launching CC Switch and waiting for its proxy port before invoking Codex.",
  "In /swarm, always pass each worker's exact assigned working directory as `cwd` so Codex edits only that worker's isolated workspace.",
].join(" ");

function formatCodexRunOutput(title, runResult, preflight, codexInfo) {
  const lines = [
    `### ${title}`,
    `- **Status**: ${runResult.ok ? "SUCCESS" : "FAILED"} (exitCode: ${runResult.exitCode ?? "null"}, duration: ${(runResult.durationMs / 1000).toFixed(1)}s)`,
    `- **CC Switch Proxy**: http://${preflight.target.host}:${preflight.target.port} (${preflight.autoStarted ? "auto-started & ready" : "already running"})`,
    `- **Codex CLI**: ${codexInfo.version || "detected"} (${codexInfo.source})`,
  ];

  if (runResult.sessionId) {
    lines.push(`- **Session ID**: \`${runResult.sessionId}\` *(pass to \`codex_resume\` for follow-up turns)*`);
  }
  if (runResult.usage) {
    const u = runResult.usage;
    lines.push(
      `- **Tokens**: input=${u.input_tokens ?? "?"}, cached=${u.cached_input_tokens ?? 0}, output=${u.output_tokens ?? "?"}`
    );
  }
  if (runResult.modifiedFiles.length > 0) {
    lines.push(`- **Modified Files**:`);
    for (const f of runResult.modifiedFiles.slice(0, 30)) {
      lines.push(`  - \`${f}\``);
    }
    if (runResult.modifiedFiles.length > 30) {
      lines.push(`  - ... (+${runResult.modifiedFiles.length - 30} more)`);
    }
  }
  if (runResult.commands.length > 0) {
    lines.push(`- **Commands Executed**: ${runResult.commands.length}`);
  }

  if (runResult.timedOut) {
    lines.push("", `**Error**: Codex execution timed out after ${(runResult.durationMs / 1000).toFixed(1)}s.`);
  }
  if (runResult.cancelled) {
    lines.push("", "**Notice**: Codex execution was cancelled.");
  }
  if (runResult.errors.length > 0) {
    lines.push("", "**Codex Errors**:", ...runResult.errors.map((e) => `- ${e}`));
  }

  if (runResult.finalMessage) {
    lines.push("", "---", "", runResult.finalMessage);
  }

  if (!runResult.ok && runResult.stderr) {
    const trimmedStderr =
      runResult.stderr.length > 3000 ? `${runResult.stderr.slice(-3000)}\n...(truncated)` : runResult.stderr;
    lines.push("", "**Stderr**:", "```text", trimmedStderr, "```");
  }

  return lines.join("\n");
}

export function createBridgeServer({ env = process.env, deps = {} } = {}) {
  const config = loadConfig(env);
  const ccsGuard = new CcsGuard(config, deps.ccsDeps);
  const runner = new CodexRunner(config, deps.runnerDeps);
  const resolveCodexFn = deps.resolveCodexFn || resolveCodexBinary;

  function refreshConfig() {
    const fresh = loadConfig(env);
    ccsGuard.config = fresh;
    runner.config = fresh;
    runner.semaphore.maxConcurrent = Math.max(1, fresh.codex.maxConcurrency);
    return fresh;
  }

  const server = new McpStdioServer({
    name: "agy-codex-bridge",
    version: "1.0.0",
    instructions: SERVER_INSTRUCTIONS,
    input: deps.input || process.stdin,
    output: deps.output || process.stdout,
  });

  async function runPreFlight() {
    const activeConfig = refreshConfig();
    const ccs = await ccsGuard.ensureReady();
    if (!ccs.ok) {
      return {
        ok: false,
        errorResponse: {
          isError: true,
          content: [
            {
              type: "text",
              text: [
                "### CC Switch Pre-flight Gate Blocked Codex Execution",
                `- **Stage**: \`${ccs.stage}\``,
                `- **Proxy Target**: \`http://${ccs.target.host}:${ccs.target.port}\` (source: ${ccs.target.source})`,
                `- **Reason**: ${ccs.message}`,
                "",
                "Codex was **NOT** invoked so you won't accidentally hit the wrong endpoint or waste requests.",
                "Run `node scripts/doctor.mjs` or call `codex_health` for full diagnostics.",
              ].join("\n"),
            },
          ],
        },
      };
    }

    const codexInfo = resolveCodexFn(activeConfig, { env });
    if (!codexInfo.found) {
      return {
        ok: false,
        errorResponse: {
          isError: true,
          content: [
            {
              type: "text",
              text: [
                "### Local Codex CLI Not Found",
                `- **CC Switch Proxy**: Ready at \`http://${ccs.target.host}:${ccs.target.port}\``,
                `- **Error**: ${codexInfo.error}`,
              ].join("\n"),
            },
          ],
        },
      };
    }

    return { ok: true, ccs, codexInfo };
  }

  // Tool 1: codex_health
  server.registerTool(
    {
      name: "codex_health",
      description:
        "Inspect CC Switch local proxy status, ~/.codex/config.toml proxy takeover alignment, and local Codex CLI binary discovery. Optionally auto-start CC Switch when autoStart=true.",
      inputSchema: {
        type: "object",
        properties: {
          autoStart: {
            type: "boolean",
            description: "If true, attempt to auto-start CC Switch when the local proxy port is not listening. Defaults to false.",
          },
        },
        additionalProperties: false,
      },
    },
    async (args) => {
      const activeConfig = refreshConfig();
      const wantAutoStart = Boolean(args?.autoStart);
      const ccsStatus = wantAutoStart
        ? await ccsGuard.ensureReady({ allowAutoStart: true })
        : await ccsGuard.checkOnly();
      const codexInfo = resolveCodexFn(activeConfig, { bypassCache: true, env });
      const concurrency = runner.getConcurrencyStats();

      const report = {
        ready: Boolean(ccsStatus.ok && codexInfo.found),
        ccSwitch: {
          ok: ccsStatus.ok,
          autoStarted: Boolean(ccsStatus.autoStarted),
          target: ccsStatus.target,
          probe: ccsStatus.probe,
          takeover: ccsStatus.takeover,
          executable: ccsStatus.exeInfo || null,
          requireProxyTakeover: activeConfig.ccs.requireProxyTakeover,
          autoStartEnabled: activeConfig.ccs.autoStart,
        },
        codex: {
          found: codexInfo.found,
          path: codexInfo.path,
          source: codexInfo.source,
          version: codexInfo.version,
          effectiveProvider: ccsStatus.codexFiles?.config?.effectiveProvider || null,
          effectiveBaseUrl: ccsStatus.codexFiles?.config?.effectiveBaseUrl || null,
          model: ccsStatus.codexFiles?.config?.model || null,
          authMode: ccsStatus.codexFiles?.auth?.authMode || null,
          isProxyManagedKey: ccsStatus.codexFiles?.auth?.isProxyManaged || false,
        },
        concurrency,
        loadedConfigFiles: activeConfig.loadedConfigFiles,
      };

      const summary = [
        `### Agy-Codex-Bridge Health Report`,
        `- **Overall Ready**: ${report.ready ? "YES" : "NO"}`,
        `- **CC Switch Proxy**: \`http://${ccsStatus.target.host}:${ccsStatus.target.port}\` — ${
          ccsStatus.probe?.reachable
            ? `REACHABLE (HTTP ${ccsStatus.probe.statusCode}, ${ccsStatus.probe.latencyMs}ms)`
            : `UNREACHABLE (${ccsStatus.probe?.error || "not listening"})`
        }`,
        `- **Codex Proxy Takeover**: ${
          ccsStatus.takeover?.active ? "ACTIVE" : `INACTIVE (${ccsStatus.takeover?.reason || "unknown"})`
        }`,
        `- **Codex CLI**: ${
          codexInfo.found ? `${codexInfo.version} at \`${codexInfo.path}\` (${codexInfo.source})` : `NOT FOUND (${codexInfo.error})`
        }`,
        `- **Concurrency Queue**: active=${concurrency.active}, queued=${concurrency.queued}, max=${concurrency.maxConcurrent}`,
        "",
        "```json",
        JSON.stringify(report, null, 2),
        "```",
      ].join("\n");

      return {
        isError: false,
        content: [{ type: "text", text: summary }],
      };
    }
  );

  // Tool 2: codex_run
  server.registerTool(
    {
      name: "codex_run",
      description:
        "Delegate a coding, debugging, refactoring, or analysis task to the local OpenAI Codex CLI (`codex exec`). Automatically checks CC Switch proxy health and auto-launches CC Switch if needed before invoking Codex. Always pass the exact workspace directory as `cwd` (critical in /swarm isolated workspaces).",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Clear, self-contained task instructions for Codex (include target files, constraints, and verification expectations).",
          },
          cwd: {
            type: "string",
            description: "Absolute path to the workspace or /swarm worker working copy where Codex should operate.",
          },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description: "Codex sandbox policy. Use 'read-only' for analysis/audits and 'workspace-write' for code edits. Defaults to config.codex.defaultSandbox ('workspace-write').",
          },
          model: {
            type: "string",
            description: "Optional model override passed via `-m`. Omit to use your ~/.codex/config.toml / CC Switch default.",
          },
          addDirs: {
            type: "array",
            items: { type: "string" },
            description: "Optional extra writable directories passed via `--add-dir`.",
          },
          images: {
            type: "array",
            items: { type: "string" },
            description: "Optional image file paths attached via `-i`.",
          },
          ephemeral: {
            type: "boolean",
            description: "Run without persisting a Codex session on disk (note: ephemeral sessions cannot be resumed via codex_resume).",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: 10,
            maximum: 3600,
            description: "Optional execution timeout in seconds (defaults to 600).",
          },
        },
        required: ["prompt", "cwd"],
        additionalProperties: false,
      },
    },
    async (args, { signal }) => {
      if (!args.prompt || !args.prompt.trim()) {
        return {
          isError: true,
          content: [{ type: "text", text: "Parameter `prompt` must be a non-empty string." }],
        };
      }
      const pre = await runPreFlight();
      if (!pre.ok) return pre.errorResponse;

      const result = await runner.runTask({
        codexBin: pre.codexInfo.path,
        prompt: args.prompt,
        cwd: args.cwd,
        sandbox: args.sandbox,
        model: args.model,
        addDirs: args.addDirs,
        images: args.images,
        ephemeral: Boolean(args.ephemeral),
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });

      return {
        isError: !result.ok,
        content: [
          {
            type: "text",
            text: formatCodexRunOutput("Codex Task Result", result, pre.ccs, pre.codexInfo),
          },
        ],
      };
    }
  );

  // Tool 3: codex_resume
  server.registerTool(
    {
      name: "codex_resume",
      description:
        "Continue an existing Codex session (`codex exec resume`) using the `sessionId` returned by `codex_run`. Ideal for multi-turn iteration or fixing review feedback in /swarm without losing Codex context. Runs the CC Switch pre-flight check first.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "Codex thread/session UUID returned by a prior `codex_run` call.",
          },
          prompt: {
            type: "string",
            description: "Follow-up instruction or review fixes to send to the existing Codex session.",
          },
          cwd: {
            type: "string",
            description: "Absolute path to the workspace or /swarm worker directory.",
          },
          model: {
            type: "string",
            description: "Optional model override.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: 10,
            maximum: 3600,
            description: "Optional execution timeout in seconds.",
          },
        },
        required: ["sessionId", "prompt", "cwd"],
        additionalProperties: false,
      },
    },
    async (args, { signal }) => {
      if (!args.sessionId || !args.sessionId.trim()) {
        return {
          isError: true,
          content: [{ type: "text", text: "Parameter `sessionId` is required." }],
        };
      }
      const pre = await runPreFlight();
      if (!pre.ok) return pre.errorResponse;

      const result = await runner.resumeTask({
        codexBin: pre.codexInfo.path,
        sessionId: args.sessionId.trim(),
        prompt: args.prompt,
        cwd: args.cwd,
        model: args.model,
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });

      return {
        isError: !result.ok,
        content: [
          {
            type: "text",
            text: formatCodexRunOutput("Codex Resumed Session Result", result, pre.ccs, pre.codexInfo),
          },
        ],
      };
    }
  );

  // Tool 4: codex_review
  server.registerTool(
    {
      name: "codex_review",
      description:
        "Run an independent non-interactive code review using local Codex (`codex exec review`). Great for cross-model verification in normal chat or as a /swarm `@verifier`. Enforces the CC Switch pre-flight check first.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: {
            type: "string",
            description: "Absolute path to the Git repository / workspace to review.",
          },
          mode: {
            type: "string",
            enum: ["uncommitted", "base", "commit"],
            description: "Review target mode: 'uncommitted' (default), 'base' (diff against baseBranch), or 'commit' (specific commitSha).",
          },
          baseBranch: {
            type: "string",
            description: "Required when mode='base' (e.g. 'main').",
          },
          commitSha: {
            type: "string",
            description: "Required when mode='commit'.",
          },
          title: {
            type: "string",
            description: "Optional commit title context when mode='commit'.",
          },
          prompt: {
            type: "string",
            description: "Optional custom review instructions/focus areas.",
          },
          model: {
            type: "string",
            description: "Optional model override.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: 10,
            maximum: 3600,
            description: "Optional timeout in seconds.",
          },
        },
        required: ["cwd"],
        additionalProperties: false,
      },
    },
    async (args, { signal }) => {
      const mode = args.mode || "uncommitted";
      if (mode === "base" && !args.baseBranch) {
        return {
          isError: true,
          content: [{ type: "text", text: "Parameter `baseBranch` is required when `mode` is 'base'." }],
        };
      }
      if (mode === "commit" && !args.commitSha) {
        return {
          isError: true,
          content: [{ type: "text", text: "Parameter `commitSha` is required when `mode` is 'commit'." }],
        };
      }

      const pre = await runPreFlight();
      if (!pre.ok) return pre.errorResponse;

      const result = await runner.reviewTask({
        codexBin: pre.codexInfo.path,
        cwd: args.cwd,
        mode,
        baseBranch: args.baseBranch,
        commitSha: args.commitSha,
        title: args.title,
        prompt: args.prompt,
        model: args.model,
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });

      return {
        isError: !result.ok,
        content: [
          {
            type: "text",
            text: formatCodexRunOutput("Codex Code Review Result", result, pre.ccs, pre.codexInfo),
          },
        ],
      };
    }
  );

  return { server, config, ccsGuard, runner };
}

// Run when executed directly as an MCP stdio entrypoint
const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun && !process.env.AGY_CODEX_BRIDGE_NO_AUTOSTART_SERVER) {
  const { server } = createBridgeServer();
  server.start();
}
