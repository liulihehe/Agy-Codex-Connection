import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const BAD_GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);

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
 * Never retains raw bearer tokens or API keys in memory.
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
    const rawVal = line.slice(eqIdx + 1).trim();
    const val = unquoteTomlString(rawVal);

    if (!currentSection) {
      if (key === "model") result.model = val;
      else if (key === "model_reasoning_effort") result.modelReasoningEffort = val;
      else if (key === "model_provider") result.modelProvider = val;
      else if (key === "openai_base_url") result.openaiBaseUrl = val;
    } else if (currentProviderId) {
      if (key === "base_url" || key === "name" || key === "wire_api" || key === "env_key") {
        result.providers[currentProviderId][key] = val;
      } else if (key === "experimental_bearer_token") {
        // Store only presence metadata — never keep secret tokens
        result.providers[currentProviderId].hasBearerToken = Boolean(val);
      } else if (key === "requires_openai_auth") {
        if (rawVal === "true") result.providers[currentProviderId].requiresOpenAiAuth = true;
        else if (rawVal === "false") result.providers[currentProviderId].requiresOpenAiAuth = false;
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
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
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

export function isOfficialOpenAiHost(urlString) {
  if (!urlString || typeof urlString !== "string") return true;
  try {
    const host = new URL(urlString).hostname.toLowerCase();
    return (
      host === "api.openai.com" ||
      host.endsWith(".openai.com") ||
      host === "chatgpt.com" ||
      host.endsWith(".chatgpt.com")
    );
  } catch {
    return false;
  }
}

export function isValidHttpUrl(urlString) {
  if (!urlString || typeof urlString !== "string") return false;
  try {
    const parsed = new URL(urlString);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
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
          "User-Agent": "agy-codex-bridge/1.1",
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

/**
 * Probe a direct third-party HTTP(S) provider endpoint without sending credentials.
 * 1xx-4xx (and 500/501) prove DNS, TCP, TLS, and the HTTP service are alive;
 * gateway/origin outage codes (502/503/504/520-526) and network errors report unreachable.
 */
export function probeRemoteEndpoint({ url, timeoutMs = 10000 }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let parsed;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }
    } catch (err) {
      resolve({
        reachable: false,
        statusCode: null,
        error: err.message,
        url: String(url || ""),
        origin: null,
        latencyMs: 0,
      });
      return;
    }

    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve({
        ...outcome,
        url: parsed.href,
        origin: parsed.origin,
        latencyMs: Date.now() - startedAt,
      });
    };

    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      parsed,
      {
        method: "GET",
        timeout: timeoutMs,
        headers: {
          "User-Agent": "agy-codex-bridge/1.1",
          Connection: "close",
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        res.destroy();
        if (BAD_GATEWAY_STATUSES.has(statusCode)) {
          finish({
            reachable: false,
            statusCode,
            error: `HTTP ${statusCode}`,
          });
          return;
        }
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

/**
 * Check whether the CC Switch desktop process is currently running.
 */
export function checkCcSwitchProcess(exeInfo = null) {
  if (process.platform === "win32") {
    const names = new Set(["cc-switch.exe", "CC Switch.exe"]);
    if (exeInfo?.found && exeInfo.path && /\.exe$/i.test(exeInfo.path)) {
      names.add(path.basename(exeInfo.path));
    }

    let lastError = null;
    for (const imageName of names) {
      try {
        const out = execFileSync(
          "tasklist.exe",
          ["/NH", "/FO", "CSV", "/FI", `IMAGENAME eq ${imageName}`],
          { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
        );
        for (const rawLine of out.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('"')) continue;
          const match = line.match(/^"([^"]+)","(\d+)"/);
          if (match && match[1].toLowerCase() === imageName.toLowerCase()) {
            return {
              running: true,
              pid: Number.parseInt(match[2], 10),
              processName: match[1],
              error: null,
            };
          }
        }
      } catch (err) {
        lastError = err.message;
      }
    }
    return { running: false, pid: null, processName: null, error: lastError };
  }

  const patterns = new Set(["cc-switch"]);
  if (exeInfo?.found && exeInfo.path) {
    const base = path.basename(exeInfo.path).replace(/\.app$/i, "");
    if (base) patterns.add(base);
  }

  for (const pattern of patterns) {
    try {
      const args =
        process.platform === "darwin" && /\s/.test(pattern) ? ["-f", `${pattern}.app`] : ["-xi", pattern];
      const out = execFileSync("pgrep", args, {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const firstPid = out
        .split(/\r?\n/)
        .map((s) => Number.parseInt(s.trim(), 10))
        .find((n) => Number.isFinite(n) && n > 0);
      if (firstPid) {
        return { running: true, pid: firstPid, processName: pattern, error: null };
      }
    } catch {
      // Exit code 1 means no matching process
    }
  }
  return { running: false, pid: null, processName: null, error: null };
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
 * Stateful CC Switch pre-flight guard supporting `auto`, `proxy`, and `direct` modes
 * with single-flight auto-start deduplication across parallel /swarm workers.
 */
export class CcsGuard {
  constructor(config, deps = {}) {
    this.config = config;
    this.probeFn = deps.probeFn || probeLocalProxy;
    this.probeRemoteFn = deps.probeRemoteFn || probeRemoteEndpoint;
    this.checkProcessFn = deps.checkProcessFn || checkCcSwitchProcess;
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

  evaluateDirectProvider(codexFiles) {
    const cfg = codexFiles.config;
    const provider = cfg.effectiveProvider || "openai";
    const providerMeta = cfg.providers?.[provider] || null;
    const baseUrl = cfg.effectiveBaseUrl || null;
    const isLoopback = Boolean(cfg.loopbackTarget);

    if (!baseUrl) {
      return {
        configured: false,
        provider,
        providerName: providerMeta?.name || null,
        baseUrl: null,
        isLoopback: false,
        hasBearerToken: Boolean(providerMeta?.hasBearerToken),
        hasEnvKey: Boolean(providerMeta?.env_key),
        requiresOpenAiAuth: providerMeta?.requiresOpenAiAuth ?? null,
        reason: `Codex config (${codexFiles.configPath}) uses official OpenAI default (provider "${provider}" with no custom base_url).`,
      };
    }

    if (!isValidHttpUrl(baseUrl)) {
      return {
        configured: false,
        provider,
        providerName: providerMeta?.name || null,
        baseUrl,
        isLoopback: false,
        hasBearerToken: Boolean(providerMeta?.hasBearerToken),
        hasEnvKey: Boolean(providerMeta?.env_key),
        requiresOpenAiAuth: providerMeta?.requiresOpenAiAuth ?? null,
        reason: `Codex config (${codexFiles.configPath}) has an invalid provider base_url: "${baseUrl}".`,
      };
    }

    if (isOfficialOpenAiHost(baseUrl)) {
      return {
        configured: false,
        provider,
        providerName: providerMeta?.name || null,
        baseUrl,
        isLoopback: false,
        hasBearerToken: Boolean(providerMeta?.hasBearerToken),
        hasEnvKey: Boolean(providerMeta?.env_key),
        requiresOpenAiAuth: providerMeta?.requiresOpenAiAuth ?? null,
        reason: `Codex config (${codexFiles.configPath}) points to official OpenAI endpoint (${baseUrl}), not a third-party provider.`,
      };
    }

    return {
      configured: true,
      provider,
      providerName: providerMeta?.name || null,
      baseUrl,
      isLoopback,
      hasBearerToken: Boolean(providerMeta?.hasBearerToken),
      hasEnvKey: Boolean(providerMeta?.env_key),
      requiresOpenAiAuth: providerMeta?.requiresOpenAiAuth ?? null,
      reason: null,
    };
  }

  resolveEffectiveMode(codexFiles) {
    const configuredMode = this.config.ccs.mode || "auto";
    if (configuredMode === "proxy") return "proxy";
    if (configuredMode === "direct") return "direct";

    // Auto mode: detect routing intent from ~/.codex/config.toml
    if (codexFiles.config.loopbackTarget) return "proxy";
    if (this.evaluateDirectProvider(codexFiles).configured) return "direct";
    return "unconfigured";
  }

  async checkOnly() {
    const configuredMode = this.config.ccs.mode || "auto";
    const codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
    const effectiveMode = this.resolveEffectiveMode(codexFiles);
    const target = this.resolveProxyTarget(codexFiles);
    const exeInfo = this.findExeFn(this.config);
    const processInfo = this.checkProcessFn(exeInfo);
    const takeover = this.evaluateTakeover(codexFiles, target);
    const directProvider = this.evaluateDirectProvider(codexFiles);

    if (effectiveMode === "direct") {
      const probe = directProvider.baseUrl && isValidHttpUrl(directProvider.baseUrl)
        ? await this.probeRemoteFn({
            url: directProvider.baseUrl,
            timeoutMs: this.config.ccs.directProbeTimeoutMs,
          })
        : null;

      const providerOk = !this.config.ccs.requireThirdPartyProvider || directProvider.configured;
      const endpointOk = !directProvider.baseUrl || !isValidHttpUrl(directProvider.baseUrl)
        ? !this.config.ccs.requireThirdPartyProvider
        : Boolean(probe?.reachable);
      const ok = Boolean(processInfo.running && providerOk && endpointOk);

      let stage = "ready";
      if (!processInfo.running) stage = "ccs_process_not_running";
      else if (!providerOk) stage = "direct_provider_not_configured";
      else if (!endpointOk) stage = "direct_endpoint_unreachable";

      return {
        ok,
        stage,
        configuredMode,
        mode: "direct",
        autoStarted: false,
        target: directProvider.baseUrl
          ? { url: directProvider.baseUrl, source: "codex_config_toml" }
          : { url: null, source: "codex_config_toml" },
        probe,
        takeover,
        directProvider,
        process: processInfo,
        exeInfo,
        codexFiles,
      };
    }

    // proxy or unconfigured (in auto mode)
    const probe = await this.probeFn({
      host: target.host,
      port: target.port,
      probePath: this.config.ccs.probePath,
      timeoutMs: this.config.ccs.probeTimeoutMs,
    });

    if (effectiveMode === "unconfigured") {
      const ok = Boolean(probe.reachable && !this.config.ccs.requireProxyTakeover);
      return {
        ok,
        stage: ok
          ? "ready"
          : probe.reachable
            ? "proxy_takeover_not_active"
            : "ccs_routing_not_configured",
        configuredMode,
        mode: probe.reachable ? "proxy" : "unconfigured",
        autoStarted: false,
        target,
        probe,
        takeover,
        directProvider,
        process: processInfo,
        exeInfo,
        codexFiles,
      };
    }

    const ready = probe.reachable && (!this.config.ccs.requireProxyTakeover || takeover.active);
    let stage = "ready";
    if (!probe.reachable) stage = "proxy_unreachable";
    else if (this.config.ccs.requireProxyTakeover && !takeover.active) stage = "proxy_takeover_not_active";

    return {
      ok: ready,
      stage,
      configuredMode,
      mode: "proxy",
      autoStarted: false,
      target,
      probe,
      takeover,
      directProvider,
      process: processInfo,
      exeInfo,
      codexFiles,
    };
  }

  async ensureReady({ allowAutoStart = this.config.ccs.autoStart } = {}) {
    const configuredMode = this.config.ccs.mode || "auto";
    let codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
    const initialMode = this.resolveEffectiveMode(codexFiles);

    if (initialMode === "proxy") {
      return this._ensureProxyMode(codexFiles, {
        allowAutoStart,
        configuredMode,
        alreadyAutoStarted: false,
      });
    }

    if (initialMode === "direct") {
      return this._ensureDirectMode(codexFiles, {
        allowAutoStart,
        configuredMode,
        alreadyAutoStarted: false,
      });
    }

    // `auto` mode with neither loopback takeover nor third-party provider currently in config.toml
    const target = this.resolveProxyTarget(codexFiles);
    const proxyProbe = await this.probeFn({
      host: target.host,
      port: target.port,
      probePath: this.config.ccs.probePath,
      timeoutMs: this.config.ccs.probeTimeoutMs,
    });
    if (proxyProbe.reachable) {
      return this._ensureProxyMode(codexFiles, {
        allowAutoStart: false,
        configuredMode,
        alreadyAutoStarted: false,
        initialProbe: proxyProbe,
      });
    }

    const exeInfo = this.findExeFn(this.config);
    let processInfo = this.checkProcessFn(exeInfo);
    let autoStarted = false;

    if (!processInfo.running && allowAutoStart) {
      const startResult = await this._autoStartSingleFlight({
        kind: "auto",
        target,
        exeInfo,
      });
      if (!startResult.ok) {
        return {
          ...startResult,
          configuredMode,
          mode: "unconfigured",
          directProvider: this.evaluateDirectProvider(codexFiles),
          takeover: this.evaluateTakeover(codexFiles, target),
          codexFiles,
        };
      }
      autoStarted = true;
      processInfo = startResult.process;
      codexFiles = startResult.codexFiles || this.inspectFilesFn(this.config.codex.codexHome);

      const postMode = this.resolveEffectiveMode(codexFiles);
      if (postMode === "proxy" || startResult.probe?.reachable) {
        return this._ensureProxyMode(codexFiles, {
          allowAutoStart: false,
          configuredMode,
          alreadyAutoStarted: true,
          initialProbe: startResult.probe,
          exeInfo: startResult.exeInfo,
          processInfo,
        });
      }
      if (postMode === "direct") {
        return this._ensureDirectMode(codexFiles, {
          allowAutoStart: false,
          configuredMode,
          alreadyAutoStarted: true,
          exeInfo: startResult.exeInfo,
          processInfo,
        });
      }
    }

    return {
      ok: false,
      stage: "ccs_routing_not_configured",
      configuredMode,
      mode: "unconfigured",
      autoStarted,
      target,
      probe: proxyProbe,
      takeover: this.evaluateTakeover(codexFiles, target),
      directProvider: this.evaluateDirectProvider(codexFiles),
      process: processInfo,
      exeInfo,
      codexFiles,
      message:
        `Codex config (${codexFiles.configPath}) currently points to official OpenAI default, and no CC Switch local proxy is listening on http://${target.host}:${target.port}. ` +
        `Please open CC Switch and either enable "Local Proxy Takeover" (proxy mode) or activate a third-party provider (direct mode).`,
    };
  }

  async _ensureProxyMode(
    codexFiles,
    { allowAutoStart, configuredMode, alreadyAutoStarted = false, initialProbe = null, exeInfo = null, processInfo = null }
  ) {
    const target = this.resolveProxyTarget(codexFiles);
    let probe =
      initialProbe ||
      (await this.probeFn({
        host: target.host,
        port: target.port,
        probePath: this.config.ccs.probePath,
        timeoutMs: this.config.ccs.probeTimeoutMs,
      }));

    let autoStarted = alreadyAutoStarted;
    let resolvedExeInfo = exeInfo;
    let resolvedProcessInfo = processInfo;

    if (!probe.reachable) {
      if (!allowAutoStart) {
        return {
          ok: false,
          stage: "proxy_unreachable",
          configuredMode,
          mode: "proxy",
          autoStarted,
          target,
          probe,
          process: resolvedProcessInfo,
          exeInfo: resolvedExeInfo,
          takeover: this.evaluateTakeover(codexFiles, target),
          directProvider: this.evaluateDirectProvider(codexFiles),
          codexFiles,
          message:
            `CC Switch local proxy is not reachable at http://${target.host}:${target.port} (${probe.error}). ` +
            `Auto-start is disabled. Please start CC Switch and enable local proxy takeover for Codex.`,
        };
      }

      const startResult = await this._autoStartSingleFlight({
        kind: "proxy",
        target,
        exeInfo: resolvedExeInfo || this.findExeFn(this.config),
      });
      if (!startResult.ok) {
        return {
          ...startResult,
          configuredMode,
          mode: "proxy",
          takeover: this.evaluateTakeover(codexFiles, target),
          directProvider: this.evaluateDirectProvider(codexFiles),
          codexFiles,
        };
      }

      autoStarted = true;
      probe = startResult.probe;
      resolvedExeInfo = startResult.exeInfo;
      resolvedProcessInfo = startResult.process || resolvedProcessInfo;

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
    const directProvider = this.evaluateDirectProvider(codexFiles);
    if (this.config.ccs.requireProxyTakeover && !takeover.active) {
      return {
        ok: false,
        stage: "proxy_takeover_not_active",
        configuredMode,
        mode: "proxy",
        autoStarted,
        target,
        probe,
        takeover,
        directProvider,
        process: resolvedProcessInfo,
        exeInfo: resolvedExeInfo,
        codexFiles,
        message:
          `CC Switch proxy responded at http://${target.host}:${target.port}, but Codex local proxy takeover is not active: ${takeover.reason} ` +
          `Please enable "Local Proxy Takeover" for Codex inside CC Switch (or set ccs.mode="direct" / "auto" for direct third-party providers).`,
      };
    }

    return {
      ok: true,
      stage: "ready",
      configuredMode,
      mode: "proxy",
      autoStarted,
      target,
      probe,
      takeover,
      directProvider,
      process: resolvedProcessInfo,
      exeInfo: resolvedExeInfo,
      codexFiles,
      message: autoStarted
        ? `Auto-started CC Switch and verified local proxy at http://${target.host}:${target.port}.`
        : `CC Switch local proxy is healthy at http://${target.host}:${target.port}.`,
    };
  }

  async _ensureDirectMode(
    codexFiles,
    { allowAutoStart, configuredMode, alreadyAutoStarted = false, exeInfo = null, processInfo = null }
  ) {
    const resolvedExeInfo = exeInfo || this.findExeFn(this.config);
    let resolvedProcess = processInfo || this.checkProcessFn(resolvedExeInfo);
    let autoStarted = alreadyAutoStarted;

    if (!resolvedProcess.running) {
      if (!allowAutoStart) {
        const dp = this.evaluateDirectProvider(codexFiles);
        return {
          ok: false,
          stage: "ccs_process_not_running",
          configuredMode,
          mode: "direct",
          autoStarted,
          target: { url: dp.baseUrl, source: "codex_config_toml" },
          probe: null,
          process: resolvedProcess,
          exeInfo: resolvedExeInfo,
          directProvider: dp,
          takeover: this.evaluateTakeover(codexFiles, this.resolveProxyTarget(codexFiles)),
          codexFiles,
          message:
            `CC Switch desktop process is not running, and auto-start is disabled. ` +
            `Please start CC Switch before invoking Codex in direct mode.`,
        };
      }

      const startResult = await this._autoStartSingleFlight({
        kind: "direct",
        target: { url: this.evaluateDirectProvider(codexFiles).baseUrl, source: "codex_config_toml" },
        exeInfo: resolvedExeInfo,
      });
      if (!startResult.ok) {
        const dp = this.evaluateDirectProvider(codexFiles);
        return {
          ...startResult,
          configuredMode,
          mode: "direct",
          directProvider: dp,
          takeover: this.evaluateTakeover(codexFiles, this.resolveProxyTarget(codexFiles)),
          codexFiles,
        };
      }

      autoStarted = true;
      resolvedProcess = startResult.process;

      // Give CC Switch a short settle window after startup in case it updates ~/.codex/config.toml
      const settleDeadline = Date.now() + this.config.ccs.configSettleMs;
      codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
      while (
        !this.evaluateDirectProvider(codexFiles).configured &&
        !codexFiles.config.loopbackTarget &&
        Date.now() < settleDeadline
      ) {
        await this.sleepFn(250);
        codexFiles = this.inspectFilesFn(this.config.codex.codexHome);
      }

      // In auto mode, if CC Switch enabled local proxy takeover upon boot, seamlessly follow proxy mode
      if (configuredMode === "auto" && codexFiles.config.loopbackTarget) {
        return this._ensureProxyMode(codexFiles, {
          allowAutoStart: false,
          configuredMode,
          alreadyAutoStarted: true,
          exeInfo: resolvedExeInfo,
          processInfo: resolvedProcess,
        });
      }
    }

    const directProvider = this.evaluateDirectProvider(codexFiles);
    const targetProxy = this.resolveProxyTarget(codexFiles);
    const takeover = this.evaluateTakeover(codexFiles, targetProxy);

    if (this.config.ccs.requireThirdPartyProvider && !directProvider.configured) {
      return {
        ok: false,
        stage: "direct_provider_not_configured",
        configuredMode,
        mode: "direct",
        autoStarted,
        target: { url: directProvider.baseUrl, source: "codex_config_toml" },
        probe: null,
        process: resolvedProcess,
        exeInfo: resolvedExeInfo,
        directProvider,
        takeover,
        codexFiles,
        message:
          `CC Switch is running, but no third-party provider is configured for Codex: ${directProvider.reason} ` +
          `Please activate a third-party provider inside CC Switch (or set ccs.requireThirdPartyProvider=false if intentional).`,
      };
    }

    let remoteProbe = null;
    if (directProvider.baseUrl && isValidHttpUrl(directProvider.baseUrl)) {
      remoteProbe = await this.probeRemoteFn({
        url: directProvider.baseUrl,
        timeoutMs: this.config.ccs.directProbeTimeoutMs,
      });
      if (!remoteProbe.reachable) {
        return {
          ok: false,
          stage: "direct_endpoint_unreachable",
          configuredMode,
          mode: "direct",
          autoStarted,
          target: { url: directProvider.baseUrl, source: "codex_config_toml" },
          probe: remoteProbe,
          process: resolvedProcess,
          exeInfo: resolvedExeInfo,
          directProvider,
          takeover,
          codexFiles,
          message:
            `CC Switch is running and provider "${directProvider.provider}" is configured, but its endpoint ${directProvider.baseUrl} is unreachable ` +
            `(${remoteProbe.error || "connection failed"}). Please check your network or switch providers in CC Switch.`,
        };
      }
    }

    return {
      ok: true,
      stage: "ready",
      configuredMode,
      mode: "direct",
      autoStarted,
      target: { url: directProvider.baseUrl, source: "codex_config_toml" },
      probe: remoteProbe,
      process: resolvedProcess,
      exeInfo: resolvedExeInfo,
      directProvider,
      takeover,
      codexFiles,
      message: autoStarted
        ? `Auto-started CC Switch and verified direct third-party provider "${directProvider.provider}"${directProvider.baseUrl ? ` (${directProvider.baseUrl})` : ""}.`
        : `CC Switch is running and direct third-party provider "${directProvider.provider}"${directProvider.baseUrl ? ` (${directProvider.baseUrl})` : ""} is reachable.`,
    };
  }

  async _autoStartSingleFlight({ kind = "proxy", target, exeInfo: providedExeInfo = null }) {
    if (this.pendingStartPromise) {
      return this.pendingStartPromise;
    }

    this.pendingStartPromise = (async () => {
      const exeInfo = providedExeInfo || this.findExeFn(this.config);
      if (!exeInfo.found || !exeInfo.path) {
        return {
          ok: false,
          stage: "ccs_executable_not_found",
          autoStarted: false,
          target,
          exeInfo,
          message:
            `CC Switch is not running/ready, and cc-switch executable could not be auto-discovered. ` +
            `Please set CCSWITCH_EXE_PATH or "ccs.executablePath" in ~/.gemini/config/codex-bridge.json to your cc-switch.exe path (e.g. portable install folder).`,
        };
      }

      try {
        process.stderr.write(
          `[agy-codex-bridge] CC Switch not ready (${kind} mode); auto-launching ${exeInfo.path}...\n`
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
      let lastProcess = null;
      let settleEnd = null;

      while (Date.now() < deadline) {
        await this.sleepFn(this.config.ccs.pollIntervalMs);

        if (kind === "proxy") {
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
              process: this.checkProcessFn(exeInfo),
              exeInfo,
            };
          }
        } else if (kind === "direct") {
          lastProcess = this.checkProcessFn(exeInfo);
          if (lastProcess.running) {
            return {
              ok: true,
              stage: "started",
              autoStarted: true,
              target,
              probe: null,
              process: lastProcess,
              exeInfo,
            };
          }
        } else {
          // kind === "auto" with unconfigured config.toml: wait for proxy OR (process running + config settled)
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
              process: this.checkProcessFn(exeInfo),
              exeInfo,
              codexFiles: this.inspectFilesFn(this.config.codex.codexHome),
            };
          }
          lastProcess = this.checkProcessFn(exeInfo);
          if (lastProcess.running) {
            const freshFiles = this.inspectFilesFn(this.config.codex.codexHome);
            if (freshFiles.config.loopbackTarget || this.evaluateDirectProvider(freshFiles).configured) {
              return {
                ok: true,
                stage: "started",
                autoStarted: true,
                target,
                probe: lastProbe,
                process: lastProcess,
                exeInfo,
                codexFiles: freshFiles,
              };
            }
            if (settleEnd === null) {
              settleEnd = Date.now() + this.config.ccs.configSettleMs;
            }
            if (Date.now() >= settleEnd) {
              return {
                ok: true,
                stage: "started",
                autoStarted: true,
                target,
                probe: lastProbe,
                process: lastProcess,
                exeInfo,
                codexFiles: freshFiles,
              };
            }
          }
        }
      }

      const timeoutDetail =
        kind === "proxy"
          ? `local proxy http://${target.host}:${target.port} did not become ready within ${this.config.ccs.startTimeoutMs}ms (last error: ${lastProbe?.error || "unknown"}). Please check CC Switch Settings > Local Proxy and confirm the port and auto-start proxy toggle.`
          : `CC Switch process did not appear within ${this.config.ccs.startTimeoutMs}ms.`;

      return {
        ok: false,
        stage: "ccs_start_timeout",
        autoStarted: true,
        target,
        probe: lastProbe,
        process: lastProcess,
        exeInfo,
        message: `Launched CC Switch (${exeInfo.path}), but ${timeoutDetail}`,
      };
    })();

    try {
      return await this.pendingStartPromise;
    } finally {
      this.pendingStartPromise = null;
    }
  }
}
