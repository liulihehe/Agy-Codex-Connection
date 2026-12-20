import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class AsyncSemaphore {
  constructor(maxConcurrent = 2) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.active = 0;
    this.queue = [];
  }

  getStats() {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
    };
  }

  async acquire(signal) {
    if (signal?.aborted) {
      throw new Error("Operation cancelled before acquiring Codex execution slot.");
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this._createRelease();
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(new Error("Operation cancelled while waiting in Codex concurrency queue."));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  _createRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      while (this.queue.length > 0 && this.active < this.maxConcurrent) {
        const next = this.queue.shift();
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        this.active += 1;
        next.resolve(this._createRelease());
      }
    };
  }
}

export function mergeNoProxy(existing, extra = "127.0.0.1,localhost,::1") {
  const parts = new Set();
  for (const source of [existing, extra]) {
    if (!source || typeof source !== "string") continue;
    for (const token of source.split(",")) {
      const cleaned = token.trim();
      if (cleaned) parts.add(cleaned);
    }
  }
  return Array.from(parts).join(",");
}

export function buildChildEnv(baseEnv, config) {
  const env = { ...baseEnv };
  const mergedNoProxy = mergeNoProxy(
    env.NO_PROXY || env.no_proxy || "",
    config.codex.extraNoProxy || "127.0.0.1,localhost,::1"
  );
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  if (config.codex.codexHome) {
    env.CODEX_HOME = config.codex.codexHome;
  }
  return env;
}

export function buildExecArgs({
  cwd,
  sandbox = "workspace-write",
  model = "",
  addDirs = [],
  images = [],
  ephemeral = false,
  skipGitRepoCheck = true,
  outputFile = "",
}) {
  const args = ["-a", "never", "exec", "-s", sandbox, "-C", cwd, "--json"];
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  if (ephemeral) args.push("--ephemeral");
  if (model) args.push("-m", model);
  for (const dir of addDirs) {
    if (dir && typeof dir === "string") args.push("--add-dir", dir);
  }
  for (const img of images) {
    if (img && typeof img === "string") args.push("-i", img);
  }
  if (outputFile) args.push("-o", outputFile);
  // Read prompt from stdin to avoid Windows command-line length and quoting issues
  args.push("-");
  return args;
}

export function buildResumeArgs({
  sessionId,
  model = "",
  skipGitRepoCheck = true,
  outputFile = "",
}) {
  const args = ["-a", "never", "exec", "resume", "--json"];
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  if (model) args.push("-m", model);
  if (outputFile) args.push("-o", outputFile);
  args.push(sessionId, "-");
  return args;
}

export function buildReviewArgs({
  mode = "uncommitted",
  baseBranch = "",
  commitSha = "",
  title = "",
  model = "",
  hasPrompt = false,
  skipGitRepoCheck = true,
  outputFile = "",
}) {
  const args = ["-a", "never", "exec", "review", "--json"];
  if (mode === "base" && baseBranch) {
    args.push("--base", baseBranch);
  } else if (mode === "commit" && commitSha) {
    args.push("--commit", commitSha);
    if (title) args.push("--title", title);
  } else {
    args.push("--uncommitted");
  }
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  if (model) args.push("-m", model);
  if (outputFile) args.push("-o", outputFile);
  if (hasPrompt) args.push("-");
  return args;
}

/**
 * Parse Codex CLI `--json` JSONL stream defensively across CLI versions.
 */
export function parseCodexJsonl(stdoutText) {
  const parsed = {
    sessionId: null,
    agentMessages: [],
    modifiedFiles: [],
    commands: [],
    usage: null,
    errors: [],
    eventCount: 0,
  };

  if (!stdoutText || typeof stdoutText !== "string") return parsed;

  const seenFiles = new Set();

  for (const rawLine of stdoutText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;

    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    parsed.eventCount += 1;

    if (!parsed.sessionId) {
      const candidateId = ev.thread_id || ev.session_id || ev.conversation_id || ev.thread?.id;
      if (typeof candidateId === "string" && candidateId.trim()) {
        parsed.sessionId = candidateId.trim();
      }
    }

    if (ev.type === "turn.completed" && ev.usage) {
      parsed.usage = ev.usage;
    } else if (ev.type === "turn.failed") {
      const msg = ev.error?.message || ev.message || "Codex turn failed";
      parsed.errors.push(String(msg));
    } else if (ev.type === "error") {
      const msg = ev.message || ev.error?.message || JSON.stringify(ev);
      parsed.errors.push(String(msg));
    } else if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
      const item = ev.item;
      if (
        (item.type === "agent_message" || item.type === "message") &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        parsed.agentMessages.push(item.text.trim());
      } else if (item.type === "file_change" && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          const p = ch?.path || ch?.file;
          if (typeof p === "string" && p.trim()) {
            const label = ch?.kind ? `${ch.kind}: ${p}` : p;
            if (!seenFiles.has(label)) {
              seenFiles.add(label);
              parsed.modifiedFiles.push(label);
            }
          }
        }
      } else if (item.type === "command_execution") {
        parsed.commands.push({
          command: item.command || "",
          exitCode: item.exit_code ?? item.exitCode ?? null,
          status: item.status || null,
        });
      }
    }
  }

  return parsed;
}

function killProcessTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === "win32") {
    execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }, 1500).unref();
  }
}

export class CodexRunner {
  constructor(config, { spawnFn = spawn } = {}) {
    this.config = config;
    this.spawnFn = spawnFn;
    this.semaphore = new AsyncSemaphore(config.codex.maxConcurrency);
  }

  getConcurrencyStats() {
    return this.semaphore.getStats();
  }

  async _execute({ codexBin, args, cwd, stdinText = null, timeoutMs, signal }) {
    if (!cwd || !fs.existsSync(cwd)) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }

    const release = await this.semaphore.acquire(signal);
    const tmpOutFile = path.join(
      os.tmpdir(),
      `agy-codex-last-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.txt`
    );

    // Replace placeholder if caller didn't pass outputFile, or inject -o before final `-`
    const finalArgs = args.map((a) => (a === "__TMP_OUT_FILE__" ? tmpOutFile : a));
    const effectiveTimeoutMs = timeoutMs || this.config.codex.timeoutMs;
    const childEnv = buildChildEnv(process.env, this.config);
    const startedAt = Date.now();

    try {
      return await new Promise((resolve, reject) => {
        let spawnCmd = codexBin;
        let spawnArgs = finalArgs;

        // Node 20+ on Windows cannot spawn .cmd/.bat with shell:false directly
        if (process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin)) {
          spawnCmd = "cmd.exe";
          spawnArgs = ["/d", "/s", "/c", codexBin, ...finalArgs];
        }

        const child = this.spawnFn(spawnCmd, spawnArgs, {
          cwd,
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let cancelled = false;
        const maxCaptureBytes = 4 * 1024 * 1024;

        child.stdout.on("data", (chunk) => {
          if (stdout.length < maxCaptureBytes) {
            stdout += chunk.toString("utf8");
          }
        });

        child.stderr.on("data", (chunk) => {
          if (stderr.length < maxCaptureBytes) {
            stderr += chunk.toString("utf8");
          }
        });

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, effectiveTimeoutMs);
        timer.unref?.();

        const onAbort = () => {
          cancelled = true;
          killProcessTree(child);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        child.on("error", (err) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(new Error(`Failed to spawn Codex binary (${codexBin}): ${err.message}`));
        });

        child.on("close", (exitCode, termSignal) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);

          let lastMessageFromFile = "";
          if (fs.existsSync(tmpOutFile)) {
            try {
              lastMessageFromFile = fs.readFileSync(tmpOutFile, "utf8").trim();
            } catch {
              // Fallback to JSONL / stdout
            }
          }

          const parsed = parseCodexJsonl(stdout);
          const finalMessage =
            lastMessageFromFile ||
            parsed.agentMessages[parsed.agentMessages.length - 1] ||
            (parsed.eventCount === 0 ? stdout.trim() : "");

          resolve({
            ok: exitCode === 0 && !timedOut && !cancelled && parsed.errors.length === 0,
            exitCode,
            termSignal,
            timedOut,
            cancelled,
            durationMs: Date.now() - startedAt,
            sessionId: parsed.sessionId,
            finalMessage,
            modifiedFiles: parsed.modifiedFiles,
            commands: parsed.commands,
            usage: parsed.usage,
            errors: parsed.errors,
            stderr: stderr.trim(),
          });
        });

        if (typeof stdinText === "string" && stdinText.length > 0) {
          child.stdin.write(stdinText, "utf8");
        }
        child.stdin.end();
      });
    } finally {
      release();
      try {
        if (fs.existsSync(tmpOutFile)) fs.unlinkSync(tmpOutFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  async runTask({
    codexBin,
    prompt,
    cwd,
    sandbox,
    model,
    addDirs = [],
    images = [],
    ephemeral = false,
    timeoutSeconds,
    signal,
  }) {
    const resolvedSandbox = sandbox || this.config.codex.defaultSandbox;
    const resolvedModel = model || this.config.codex.defaultModel;
    const args = buildExecArgs({
      cwd,
      sandbox: resolvedSandbox,
      model: resolvedModel,
      addDirs,
      images,
      ephemeral,
      skipGitRepoCheck: this.config.codex.skipGitRepoCheck,
      outputFile: "__TMP_OUT_FILE__",
    });

    return this._execute({
      codexBin,
      args,
      cwd,
      stdinText: prompt,
      timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
      signal,
    });
  }

  async resumeTask({ codexBin, sessionId, prompt, cwd, model, timeoutSeconds, signal }) {
    const resolvedModel = model || this.config.codex.defaultModel;
    const args = buildResumeArgs({
      sessionId,
      model: resolvedModel,
      skipGitRepoCheck: this.config.codex.skipGitRepoCheck,
      outputFile: "__TMP_OUT_FILE__",
    });

    return this._execute({
      codexBin,
      args,
      cwd,
      stdinText: prompt,
      timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
      signal,
    });
  }

  async reviewTask({
    codexBin,
    cwd,
    mode = "uncommitted",
    baseBranch = "",
    commitSha = "",
    title = "",
    prompt = "",
    model = "",
    timeoutSeconds,
    signal,
  }) {
    const resolvedModel = model || this.config.codex.defaultModel;
    const hasPrompt = typeof prompt === "string" && prompt.trim().length > 0;
    const args = buildReviewArgs({
      mode,
      baseBranch,
      commitSha,
      title,
      model: resolvedModel,
      hasPrompt,
      skipGitRepoCheck: this.config.codex.skipGitRepoCheck,
      outputFile: "__TMP_OUT_FILE__",
    });

    return this._execute({
      codexBin,
      args,
      cwd,
      stdinText: hasPrompt ? prompt : null,
      timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
      signal,
    });
  }
}
