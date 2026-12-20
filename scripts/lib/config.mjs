import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_CCS_MODES = ["auto", "proxy", "direct"];

export const DEFAULT_CONFIG = {
  ccs: {
    mode: "auto",
    host: "127.0.0.1",
    port: 15721,
    portExplicit: false,
    probePath: "/health",
    probeTimeoutMs: 2000,
    directProbeTimeoutMs: 10000,
    autoStart: true,
    startTimeoutMs: 25000,
    pollIntervalMs: 500,
    configSettleMs: 3000,
    requireProxyTakeover: true,
    requireThirdPartyProvider: true,
    executablePath: "",
    launchArgs: [],
  },
  codex: {
    executablePath: "",
    codexHome: path.join(os.homedir(), ".codex"),
    defaultSandbox: "workspace-write",
    defaultModel: "",
    maxConcurrency: 2,
    timeoutMs: 600000,
    skipGitRepoCheck: true,
    extraNoProxy: "127.0.0.1,localhost,::1",
  },
};

function parseBool(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(v)) return true;
    if (["0", "false", "no", "off"].includes(v)) return false;
  }
  return fallback;
}

function parseIntSafe(value, fallback, min = 1) {
  const n = Number.parseInt(String(value), 10);
  if (Number.isFinite(n) && n >= min) return n;
  return fallback;
}

function parseMode(value, fallback) {
  if (typeof value !== "string") return fallback;
  const v = value.trim().toLowerCase();
  return VALID_CCS_MODES.includes(v) ? v : fallback;
}

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    process.stderr.write(
      `[agy-codex-bridge] Warning: failed to parse config file ${filePath}: ${err.message}\n`
    );
    return null;
  }
}

export function getCandidateConfigPaths(env = process.env) {
  const paths = [];
  if (env.CODEX_BRIDGE_CONFIG) {
    paths.push(env.CODEX_BRIDGE_CONFIG);
  }
  paths.push(path.join(os.homedir(), ".gemini", "config", "codex-bridge.json"));
  if (env.CODEX_BRIDGE_DATA_DIR) {
    paths.push(path.join(env.CODEX_BRIDGE_DATA_DIR, "config.json"));
  }
  return paths;
}

export function loadConfig(env = process.env) {
  const config = {
    ccs: { ...DEFAULT_CONFIG.ccs, launchArgs: [...DEFAULT_CONFIG.ccs.launchArgs] },
    codex: { ...DEFAULT_CONFIG.codex },
    loadedConfigFiles: [],
  };

  if (env.CODEX_HOME) {
    config.codex.codexHome = env.CODEX_HOME;
  }

  // Merge JSON config files (later files have lower priority, so iterate in reverse)
  const candidates = getCandidateConfigPaths(env).reverse();
  for (const filePath of candidates) {
    const fileCfg = readJsonFileSafe(filePath);
    if (!fileCfg) continue;
    config.loadedConfigFiles.push(filePath);

    if (fileCfg.ccs && typeof fileCfg.ccs === "object") {
      if (fileCfg.ccs.mode !== undefined) {
        config.ccs.mode = parseMode(fileCfg.ccs.mode, config.ccs.mode);
      }
      if (typeof fileCfg.ccs.host === "string" && fileCfg.ccs.host.trim()) {
        config.ccs.host = fileCfg.ccs.host.trim();
      }
      if (fileCfg.ccs.port !== undefined) {
        config.ccs.port = parseIntSafe(fileCfg.ccs.port, config.ccs.port, 1);
        config.ccs.portExplicit = true;
      }
      if (typeof fileCfg.ccs.probePath === "string" && fileCfg.ccs.probePath.trim()) {
        config.ccs.probePath = fileCfg.ccs.probePath.trim();
      }
      if (fileCfg.ccs.probeTimeoutMs !== undefined) {
        config.ccs.probeTimeoutMs = parseIntSafe(fileCfg.ccs.probeTimeoutMs, config.ccs.probeTimeoutMs, 200);
      }
      if (fileCfg.ccs.directProbeTimeoutMs !== undefined) {
        config.ccs.directProbeTimeoutMs = parseIntSafe(
          fileCfg.ccs.directProbeTimeoutMs,
          config.ccs.directProbeTimeoutMs,
          200
        );
      }
      if (fileCfg.ccs.autoStart !== undefined) {
        config.ccs.autoStart = parseBool(fileCfg.ccs.autoStart, config.ccs.autoStart);
      }
      if (fileCfg.ccs.startTimeoutMs !== undefined) {
        config.ccs.startTimeoutMs = parseIntSafe(fileCfg.ccs.startTimeoutMs, config.ccs.startTimeoutMs, 1000);
      }
      if (fileCfg.ccs.pollIntervalMs !== undefined) {
        config.ccs.pollIntervalMs = parseIntSafe(fileCfg.ccs.pollIntervalMs, config.ccs.pollIntervalMs, 100);
      }
      if (fileCfg.ccs.configSettleMs !== undefined) {
        config.ccs.configSettleMs = parseIntSafe(fileCfg.ccs.configSettleMs, config.ccs.configSettleMs, 0);
      }
      if (fileCfg.ccs.requireProxyTakeover !== undefined) {
        config.ccs.requireProxyTakeover = parseBool(
          fileCfg.ccs.requireProxyTakeover,
          config.ccs.requireProxyTakeover
        );
      }
      if (fileCfg.ccs.requireThirdPartyProvider !== undefined) {
        config.ccs.requireThirdPartyProvider = parseBool(
          fileCfg.ccs.requireThirdPartyProvider,
          config.ccs.requireThirdPartyProvider
        );
      }
      if (typeof fileCfg.ccs.executablePath === "string") {
        config.ccs.executablePath = fileCfg.ccs.executablePath.trim();
      }
      if (Array.isArray(fileCfg.ccs.launchArgs)) {
        config.ccs.launchArgs = fileCfg.ccs.launchArgs.map(String);
      }
    }

    if (fileCfg.codex && typeof fileCfg.codex === "object") {
      if (typeof fileCfg.codex.executablePath === "string") {
        config.codex.executablePath = fileCfg.codex.executablePath.trim();
      }
      if (typeof fileCfg.codex.codexHome === "string" && fileCfg.codex.codexHome.trim()) {
        config.codex.codexHome = fileCfg.codex.codexHome.trim();
      }
      if (
        typeof fileCfg.codex.defaultSandbox === "string" &&
        ["read-only", "workspace-write", "danger-full-access"].includes(fileCfg.codex.defaultSandbox)
      ) {
        config.codex.defaultSandbox = fileCfg.codex.defaultSandbox;
      }
      if (typeof fileCfg.codex.defaultModel === "string") {
        config.codex.defaultModel = fileCfg.codex.defaultModel.trim();
      }
      if (fileCfg.codex.maxConcurrency !== undefined) {
        config.codex.maxConcurrency = parseIntSafe(fileCfg.codex.maxConcurrency, config.codex.maxConcurrency, 1);
      }
      if (fileCfg.codex.timeoutMs !== undefined) {
        config.codex.timeoutMs = parseIntSafe(fileCfg.codex.timeoutMs, config.codex.timeoutMs, 5000);
      }
      if (fileCfg.codex.skipGitRepoCheck !== undefined) {
        config.codex.skipGitRepoCheck = parseBool(
          fileCfg.codex.skipGitRepoCheck,
          config.codex.skipGitRepoCheck
        );
      }
      if (typeof fileCfg.codex.extraNoProxy === "string") {
        config.codex.extraNoProxy = fileCfg.codex.extraNoProxy.trim();
      }
    }
  }

  // Environment variable overrides (highest precedence)
  if (env.CCSWITCH_MODE) {
    config.ccs.mode = parseMode(env.CCSWITCH_MODE, config.ccs.mode);
  }
  if (env.CCSWITCH_HOST) config.ccs.host = env.CCSWITCH_HOST.trim();
  if (env.CCSWITCH_PORT) {
    config.ccs.port = parseIntSafe(env.CCSWITCH_PORT, config.ccs.port, 1);
    config.ccs.portExplicit = true;
  }
  if (env.CCSWITCH_PROBE_PATH) config.ccs.probePath = env.CCSWITCH_PROBE_PATH.trim();
  if (env.CCSWITCH_DIRECT_PROBE_TIMEOUT_MS) {
    config.ccs.directProbeTimeoutMs = parseIntSafe(
      env.CCSWITCH_DIRECT_PROBE_TIMEOUT_MS,
      config.ccs.directProbeTimeoutMs,
      200
    );
  }
  if (env.CCSWITCH_AUTO_START !== undefined) {
    config.ccs.autoStart = parseBool(env.CCSWITCH_AUTO_START, config.ccs.autoStart);
  }
  if (env.CCSWITCH_START_TIMEOUT_MS) {
    config.ccs.startTimeoutMs = parseIntSafe(env.CCSWITCH_START_TIMEOUT_MS, config.ccs.startTimeoutMs, 1000);
  }
  if (env.CCSWITCH_REQUIRE_PROXY_TAKEOVER !== undefined) {
    config.ccs.requireProxyTakeover = parseBool(
      env.CCSWITCH_REQUIRE_PROXY_TAKEOVER,
      config.ccs.requireProxyTakeover
    );
  }
  if (env.CCSWITCH_REQUIRE_THIRD_PARTY_PROVIDER !== undefined) {
    config.ccs.requireThirdPartyProvider = parseBool(
      env.CCSWITCH_REQUIRE_THIRD_PARTY_PROVIDER,
      config.ccs.requireThirdPartyProvider
    );
  }
  if (env.CCSWITCH_EXE_PATH) config.ccs.executablePath = env.CCSWITCH_EXE_PATH.trim();

  if (env.CODEX_BIN) config.codex.executablePath = env.CODEX_BIN.trim();
  if (env.CODEX_HOME) config.codex.codexHome = env.CODEX_HOME.trim();
  if (
    env.CODEX_DEFAULT_SANDBOX &&
    ["read-only", "workspace-write", "danger-full-access"].includes(env.CODEX_DEFAULT_SANDBOX)
  ) {
    config.codex.defaultSandbox = env.CODEX_DEFAULT_SANDBOX;
  }
  if (env.CODEX_DEFAULT_MODEL) config.codex.defaultModel = env.CODEX_DEFAULT_MODEL.trim();
  if (env.CODEX_MAX_CONCURRENCY) {
    config.codex.maxConcurrency = parseIntSafe(env.CODEX_MAX_CONCURRENCY, config.codex.maxConcurrency, 1);
  }
  if (env.CODEX_TIMEOUT_MS) {
    config.codex.timeoutMs = parseIntSafe(env.CODEX_TIMEOUT_MS, config.codex.timeoutMs, 5000);
  }

  return config;
}
