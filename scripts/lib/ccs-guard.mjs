import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/**
 * Strip inline TOML comments that occur outside single/double quotes.
 */
function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Parse a section header like `[model_providers.ccs]` or `[model_providers."cc-switch"]`.
 */
function parseProviderSectionName(headerBody) {
  const trimmed = headerBody.trim();
  if (!trimmed.startsWith("model_providers.")) return null;
  const rest = trimmed.slice("model_providers.".length).trim();
  // Ignore nested tables like model_providers.foo.http_headers
  if (rest.startsWith('"')) {
    const endQuote = rest.indexOf('"', 1);
    if (endQuote === -1) return null;
    if (rest.slice(endQuote + 1).trim().length > 0) return null;
    return rest.slice(1, endQuote);
  }
  if (rest.startsWith("'")) {
    const endQuote = rest.indexOf("'", 1);
    if (endQuote === -1) return null;
    if (rest.slice(endQuote + 1).trim().length > 0) return null;
    return rest.slice(1, endQuote);
  }
  if (rest.includes(".")) return null;
  return rest;
}

/**
 * Lightweight zero-dependency TOML inspector focused on Codex provider routing fields.
 */
export function parseCodexConfigToml(content) {
  const result = {
    model: null,
    modelReasoningEffort: null,
    modelProvider: null,
    openaiBaseUrl: null,
    providers: {},
    effectiveProvider: "openai",
    effectiveBaseUrl: null,
    loopbackTarget: null,
  };

  if (typeof content !== "string" || !content.trim()) {
    return result;
  }

  let currentSection = "";
  let currentProviderId = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
      currentSection = line.slice(1, -1).trim();
      currentProviderId = parseProviderSectionName(currentSection);
      if (currentProviderId && !result.providers[currentProviderId]) {
        result.providers[currentProviderId] = {};
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = unquoteTomlString(line.slice(eqIdx + 1));

    if (!currentSection) {
      if (key === "model") result.model = val;
      else if (key === "model_reasoning_effort") result.modelReasoningEffort = val;
      else if (key === "model_provider") result.modelProvider = val;
      else if (key === "openai_base_url") result.openaiBaseUrl = val;
    } else if (currentProviderId) {
      if (key === "base_url" || key === "name" || key === "wire_api" || key === "env_key") {
        result.providers[currentProviderId][key] = val;
      }
    }
  }

  const activeProvider = result.modelProvider || "openai";
  result.effectiveProvider = activeProvider;

  if (result.providers[activeProvider]?.base_url) {
    result.effectiveBaseUrl = result.providers[activeProvider].base_url;
  } else if (result.openaiBaseUrl) {
    result.effectiveBaseUrl = result.openaiBaseUrl;
  } else if (activeProvider === "openai" && result.providers.openai?.base_url) {
    result.effectiveBaseUrl = result.providers.openai.base_url;
  }

  result.loopbackTarget = extractLoopbackTarget(result.effectiveBaseUrl);
  return result;
}

export function extractLoopbackTarget(urlString) {
  if (!urlString || typeof urlString !== "string") return null;
  try {
    const parsed = new URL(urlString);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (!isLoopback) return null;
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    return {
      host: host === "localhost" ? "127.0.0.1" : host.replace(/^\[|\]$/g, ""),
      port,
      origin: parsed.origin,
      url: urlString,
    };
  } catch {
    return null;
  }
}

export function inspectCodexFiles(codexHome) {
  const configPath = path.join(codexHome, "config.toml");
  const authPath = path.join(codexHome, "auth.json");

  let configExists = false;
  let parsedConfig = parseCodexConfigToml("");
  if (fs.existsSync(configPath)) {
    configExists = true;
    try {
      parsedConfig = parseCodexConfigToml(fs.readFileSync(configPath, "utf8"));
    } catch {
      // Keep default empty config on unreadable file
    }
  }

  // Strictly inspect auth.json metadata only — never expose raw keys or tokens!
  const authSummary = {
    path: authPath,
    exists: false,
    authMode: null,
    hasApiKey: false,
    isProxyManaged: false,
    hasChatGptTokens: false,
  };

  if (fs.existsSync(authPath)) {
    authSummary.exists = true;
    try {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
      if (auth && typeof auth === "object") {
        authSummary.authMode = typeof auth.auth_mode === "string" ? auth.auth_mode : null;
        const apiKey = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
        authSummary.hasApiKey = apiKey.length > 0;
        authSummary.isProxyManaged = /proxy_managed|cc[-_]?switch/i.test(apiKey);
        authSummary.hasChatGptTokens = Boolean(auth.tokens && Object.keys(auth.tokens).length > 0);
      }
    } catch {
      // Ignore malformed auth.json
    }
  }

  return {
    configPath,
    configExists,
    config: parsedConfig,
    auth: authSummary,
  };
}

/**
 * Probe local CC Switch HTTP proxy directly (bypasses system proxy / VPN).
 * Any valid HTTP status code proves the local Axum HTTP listener is alive and responding.
 */
export function probeLocalProxy({ host, port, probePath = "/health", timeoutMs = 2000 }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve({
        ...outcome,
        host,
        port,
        url: `http://${host}:${port}${probePath}`,
        latencyMs: Date.now() - startedAt,
      });
    };

    const req = http.request(
      {
        hostname: host,
        port,
        path: probePath,
        method: "GET",
        timeout: timeoutMs,
        headers: {
          "User-Agent": "agy-codex-bridge/1.0",
          Connection: "close",
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        res.destroy();
        finish({
          reachable: statusCode >= 100 && statusCode < 600,
          statusCode,
          error: null,
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });

    req.on("error", (err) => {
      finish({
        reachable: false,
        statusCode: null,
        error: err.code || err.message,
      });
    });

    req.end();
  });
}

function queryWindowsCcSwitchRegistry() {
  if (process.platform !== "win32") return [];
  try {
    const ps = [
      "$paths = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
      "$items = Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '(?i)cc.?switch' };",
      "$out = @();",
      "foreach ($i in $items) {",
      "  if ($i.DisplayIcon) { $out += ($i.DisplayIcon -replace ',.*$', '').Trim('\"') }",
      "  if ($i.InstallLocation) { $out += (Join-Path $i.InstallLocation 'cc-switch.exe'); $out += (Join-Path $i.InstallLocation 'CC Switch.exe') }",
      "}",
      "$out | Select-Object -Unique",
    ].join(" ");

    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", ps],
      { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] }
    );
    return raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && /\.exe$/i.test(s));
  } catch {
    return [];
  }
}

function findCommandOnPath(names) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    try {
      const out = execFileSync(finder, [name], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch {
      // Not on PATH
    }
  }
  return null;
}

/**
 * Discover farion1231/cc-switch desktop executable on Windows / macOS / Linux.
 */
export function findCcSwitchExecutable(config, env = process.env) {
  const checkedPaths = [];

  if (config.ccs.executablePath) {
    checkedPaths.push(config.ccs.executablePath);
    if (fs.existsSync(config.ccs.executablePath)) {
      return { found: true, path: config.ccs.executablePath, source: "configured", checkedPaths };
    }
    return {
      found: false,
      path: null,
      source: "configured_missing",
      checkedPaths,
    };
  }

  const candidates = [];

  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

    candidates.push(
      path.join(localAppData, "cc-switch", "cc-switch.exe"),
      path.join(localAppData, "CC Switch", "cc-switch.exe"),
      path.join(localAppData, "CC Switch", "CC Switch.exe"),
      path.join(localAppData, "Programs", "cc-switch", "cc-switch.exe"),
      path.join(localAppData, "Programs", "CC Switch", "cc-switch.exe"),
      path.join(localAppData, "Programs", "CC Switch", "CC Switch.exe"),
      path.join(programFiles, "CC Switch", "cc-switch.exe"),
      path.join(programFiles, "CC Switch", "CC Switch.exe"),
      path.join(programFiles, "cc-switch", "cc-switch.exe"),
      path.join(programFilesX86, "CC Switch", "cc-switch.exe"),
      ...queryWindowsCcSwitchRegistry()
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/CC Switch.app",
      path.join(os.homedir(), "Applications", "CC Switch.app"),
      "/Applications/cc-switch.app"
    );
  } else {
    candidates.push(
      "/usr/bin/cc-switch",
      "/usr/local/bin/cc-switch",
      path.join(os.homedir(), ".local", "bin", "cc-switch")
    );
  }

  for (const candidate of candidates) {
    checkedPaths.push(candidate);
    if (fs.existsSync(candidate)) {
      return { found: true, path: candidate, source: "auto_discovered", checkedPaths };
    }
  }

  const fromPath = findCommandOnPath(
    process.platform === "win32" ? ["cc-switch.exe", "cc-switch"] : ["cc-switch"]
  );
  if (fromPath) {
    checkedPaths.push(fromPath);
    return { found: true, path: fromPath, source: "path", checkedPaths };
  }

  return { found: false, path: null, source: "not_found", checkedPaths };
}

export function launchCcSwitchProcess(exePath, launchArgs = []) {
  if (process.platform === "darwin" && exePath.endsWith(".app")) {
    const child = spawn("open", ["-a", exePath, ...(launchArgs.length ? ["--args", ...launchArgs] : [])], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { pid: child.pid ?? null, command: "open" };
  }

  const child = spawn(exePath, launchArgs, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid ?? null, command: exePath };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stateful CC Switch pre-flight guard with single-flight auto-start deduplication
 * (prevents multiple parallel /swarm workers from launching duplicate CC Switch instances).
 */
export class CcsGuard {
  constructor(config, deps = {}) {
    this.config = config;
    this.probeFn = deps.probeFn || probeLocalProxy;
    this.findExeFn = deps.findExeFn || findCcSwitchExecutable;
    this.launchFn = deps.launchFn || launchCcSwitchProcess;
    this.inspectFilesFn = deps.inspectFilesFn || inspectCodexFiles;
    this.sleepFn = deps.sleepFn || sleep;
    this.pendingStartPromise = null;
  }

  resolveProxyTarget(codexFiles) {
    if (this.config.ccs.portExplicit) {
      return {
        host: this.config.ccs.host,
        port: this.config.ccs.port,
        source: "configured",
      };
    }
    if (codexFiles.config.loopbackTarget) {
      return {
        host: codexFiles.config.loopbackTarget.host,
        port: codexFiles.config.loopbackTarget.port,
        source: "codex_config_toml",
      };
    }
    return {
      host: this.config.ccs.host,
      port: this.config.ccs.port,
      source: "default",
    };
  }

  evaluateTakeover(codexFiles, target) {
    const loopback = codexFiles.config.loopbackTarget;
    if (!loopback) {
      return {
        active: false,
        reason: `Codex config (${codexFiles.configPath}) is currently routed to provider "${codexFiles.config.effectiveProvider}"${
          codexFiles.config.effectiveBaseUrl ? ` (${codexFiles.config.effectiveBaseUrl})` : " (official OpenAI default)"
        }, not a local CC Switch proxy.`,
      };
    }
    if (loopback.port !== target.port) {
      return {
        active: false,
        reason: `Codex config points to local port ${loopback.port}, which differs from configured CC Switch port ${target.port}.`,
      };
    }
    return { active: true, reason: null };
  }

  async checkOnly() {
    const codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
    const target = this.resolveProxyTarget(codexFiles);
    const probe = await this.probeFn({
      host: target.host,
      port: target.port,
      probePath: this.config.ccs.probePath,
      timeoutMs: this.config.ccs.probeTimeoutMs,
    });
    const exeInfo = this.findExeFn(this.config);
    const takeover = this.evaluateTakeover(codexFiles, target);

    const ready =
      probe.reachable && (!this.config.ccs.requireProxyTakeover || takeover.active);

    return {
      ok: ready,
      autoStarted: false,
      target,
      probe,
      takeover,
      exeInfo,
      codexFiles,
    };
  }

  async ensureReady({ allowAutoStart = this.config.ccs.autoStart } = {}) {
    let codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
    let target = this.resolveProxyTarget(codexFiles);

    let probe = await this.probeFn({
      host: target.host,
      port: target.port,
      probePath: this.config.ccs.probePath,
      timeoutMs: this.config.ccs.probeTimeoutMs,
    });

    let autoStarted = false;
    let exeInfo = null;

    if (!probe.reachable) {
      if (!allowAutoStart) {
        return {
          ok: false,
          stage: "proxy_unreachable",
          autoStarted: false,
          target,
          probe,
          codexFiles,
          message:
            `CC Switch local proxy is not reachable at http://${target.host}:${target.port} (${probe.error}). ` +
            `Auto-start is disabled. Please start CC Switch and enable local proxy takeover for Codex.`,
        };
      }

      const startResult = await this._autoStartSingleFlight(target);
      if (!startResult.ok) {
        return {
          ...startResult,
          codexFiles,
        };
      }

      autoStarted = true;
      probe = startResult.probe;
      exeInfo = startResult.exeInfo;

      // Give CC Switch a short settle window after boot to write takeover config into ~/.codex/config.toml
      const settleDeadline = Date.now() + this.config.ccs.configSettleMs;
      codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
      while (
        this.config.ccs.requireProxyTakeover &&
        !this.evaluateTakeover(codexFiles, target).active &&
        Date.now() < settleDeadline
      ) {
        await this.sleepFn(250);
        codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
      }
    }

    const takeover = this.evaluateTakeover(codexFiles, target);
    if (this.config.ccs.requireProxyTakeover && !takeover.active) {
      return {
        ok: false,
        stage: "proxy_takeover_not_active",
        autoStarted,
        target,
        probe,
        takeover,
        exeInfo,
        codexFiles,
        message:
          `CC Switch proxy responded at http://${target.host}:${target.port}, but Codex local proxy takeover is not active: ${takeover.reason} ` +
          `Please enable "Local Proxy Takeover" for Codex inside CC Switch (or set ccs.requireProxyTakeover=false if intentional).`,
      };
    }

    return {
      ok: true,
      stage: "ready",
      autoStarted,
      target,
      probe,
      takeover,
      exeInfo,
      codexFiles,
      message: autoStarted
        ? `Auto-started CC Switch and verified local proxy at http://${target.host}:${target.port}.`
        : `CC Switch local proxy is healthy at http://${target.host}:${target.port}.`,
    };
  }

  async _autoStartSingleFlight(target) {
    if (this.pendingStartPromise) {
      return this.pendingStartPromise;
    }

    this.pendingStartPromise = (async () => {
      const exeInfo = this.findExeFn(this.config);
      if (!exeInfo.found || !exeInfo.path) {
        return {
          ok: false,
          stage: "ccs_executable_not_found",
          autoStarted: false,
          target,
          exeInfo,
          message:
            `CC Switch proxy at http://${target.host}:${target.port} is down, and cc-switch executable could not be auto-discovered. ` +
            `Please set CCSWITCH_EXE_PATH or "ccs.executablePath" in ~/.gemini/config/codex-bridge.json to your cc-switch.exe path (e.g. portable install folder).`,
        };
      }

      try {
        process.stderr.write(
          `[agy-codex-bridge] CC Switch proxy not reachable at ${target.host}:${target.port}; auto-launching ${exeInfo.path}...\n`
        );
        this.launchFn(exeInfo.path, this.config.ccs.launchArgs);
      } catch (err) {
        return {
          ok: false,
          stage: "ccs_launch_failed",
          autoStarted: false,
          target,
          exeInfo,
          message: `Failed to launch CC Switch executable (${exeInfo.path}): ${err.message}`,
        };
      }

      const deadline = Date.now() + this.config.ccs.startTimeoutMs;
      let lastProbe = null;
      while (Date.now() < deadline) {
        await this.sleepFn(this.config.ccs.pollIntervalMs);
        lastProbe = await this.probeFn({
          host: target.host,
          port: target.port,
          probePath: this.config.ccs.probePath,
          timeoutMs: this.config.ccs.probeTimeoutMs,
        });
        if (lastProbe.reachable) {
          return {
            ok: true,
            stage: "started",
            autoStarted: true,
            target,
            probe: lastProbe,
            exeInfo,
          };
        }
      }

      return {
        ok: false,
        stage: "ccs_start_timeout",
        autoStarted: true,
        target,
        probe: lastProbe,
        exeInfo,
        message:
          `Launched CC Switch (${exeInfo.path}), but local proxy http://${target.host}:${target.port} did not become ready within ${this.config.ccs.startTimeoutMs}ms ` +
          `(last error: ${lastProbe?.error || "unknown"}). Please check CC Switch Settings > Local Proxy and confirm the port and auto-start proxy toggle.`,
      };
    })();

    try {
      return await this.pendingStartPromise;
    } finally {
      this.pendingStartPromise = null;
    }
  }
}
