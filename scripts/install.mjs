#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const PLUGIN_DIR_NAME = "agy-codex-bridge";
const GLOBAL_CONFIG_DIR = path.join(os.homedir(), ".gemini", "config");
const TARGET_PLUGIN_DIR = path.join(GLOBAL_CONFIG_DIR, "plugins", PLUGIN_DIR_NAME);
const USER_BRIDGE_CONFIG_PATH = path.join(GLOBAL_CONFIG_DIR, "codex-bridge.json");

const VALID_MODES = new Set(["auto", "proxy", "direct"]);

const FILES_TO_COPY = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "LICENSE",
  "assets",
  "scripts",
  "skills",
  "rules",
  "agents",
];

function parseCliArgs(argv) {
  const opts = {
    uninstall: false,
    mode: null,
    ccsExe: null,
    ccsPort: null,
    codexBin: null,
    maxConcurrency: null,
    requireProxyTakeover: null,
    requireThirdPartyProvider: null,
    autoStart: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i].trim().toLowerCase();
    else if (arg === "--ccs-exe" && argv[i + 1]) opts.ccsExe = argv[++i];
    else if (arg === "--port" && argv[i + 1]) opts.ccsPort = Number.parseInt(argv[++i], 10);
    else if (arg === "--codex-bin" && argv[i + 1]) opts.codexBin = argv[++i];
    else if (arg === "--max-concurrency" && argv[i + 1]) opts.maxConcurrency = Number.parseInt(argv[++i], 10);
    else if (arg === "--no-require-takeover") opts.requireProxyTakeover = false;
    else if (arg === "--require-takeover") opts.requireProxyTakeover = true;
    else if (arg === "--no-require-third-party") opts.requireThirdPartyProvider = false;
    else if (arg === "--require-third-party") opts.requireThirdPartyProvider = true;
    else if (arg === "--no-auto-start") opts.autoStart = false;
    else if (arg === "--auto-start") opts.autoStart = true;
  }
  return opts;
}

function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === ".git" || entry === "node_modules") continue;
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function updateUserBridgeConfig(opts) {
  const hasConfigUpdates =
    opts.mode !== null ||
    opts.ccsExe !== null ||
    opts.ccsPort !== null ||
    opts.codexBin !== null ||
    opts.maxConcurrency !== null ||
    opts.requireProxyTakeover !== null ||
    opts.requireThirdPartyProvider !== null ||
    opts.autoStart !== null;

  if (!hasConfigUpdates) return false;

  let current = {};
  if (fs.existsSync(USER_BRIDGE_CONFIG_PATH)) {
    try {
      current = JSON.parse(fs.readFileSync(USER_BRIDGE_CONFIG_PATH, "utf8"));
    } catch {
      current = {};
    }
  }

  current.ccs = { ...(current.ccs || {}) };
  current.codex = { ...(current.codex || {}) };

  if (opts.mode !== null) current.ccs.mode = opts.mode;
  if (opts.ccsExe !== null) current.ccs.executablePath = opts.ccsExe;
  if (opts.ccsPort !== null && Number.isFinite(opts.ccsPort)) current.ccs.port = opts.ccsPort;
  if (opts.requireProxyTakeover !== null) current.ccs.requireProxyTakeover = opts.requireProxyTakeover;
  if (opts.requireThirdPartyProvider !== null) {
    current.ccs.requireThirdPartyProvider = opts.requireThirdPartyProvider;
  }
  if (opts.autoStart !== null) current.ccs.autoStart = opts.autoStart;
  if (opts.codexBin !== null) current.codex.executablePath = opts.codexBin;
  if (opts.maxConcurrency !== null && Number.isFinite(opts.maxConcurrency)) {
    current.codex.maxConcurrency = opts.maxConcurrency;
  }

  fs.mkdirSync(path.dirname(USER_BRIDGE_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(USER_BRIDGE_CONFIG_PATH, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  return true;
}

function printHelp() {
  console.log(`Usage: node scripts/install.mjs [options]

Installs the agy-codex-bridge Antigravity global plugin to:
  ${TARGET_PLUGIN_DIR}

Options:
  --mode <auto|proxy|direct>  Set CC Switch guard mode (default: auto)
                              auto:   detect loopback proxy vs direct third-party provider from config.toml
                              proxy:  require local CC Switch proxy (e.g. 127.0.0.1:15721) + takeover
                              direct: require CC Switch process + third-party provider + endpoint probe
  --ccs-exe <path>            Save custom CC Switch executable path to ~/.gemini/config/codex-bridge.json
  --port <number>             Save custom CC Switch local proxy port (default: auto from config.toml or 15721)
  --codex-bin <path>          Save custom Codex CLI executable path
  --max-concurrency <n>       Set max parallel Codex tasks for /swarm (default: 2)
  --no-auto-start             Disable automatic CC Switch launching
  --no-require-takeover       In proxy mode, allow Codex even if config.toml does not point to 127.0.0.1
  --no-require-third-party    In direct mode, allow official OpenAI default in config.toml
  --uninstall                 Remove the installed global plugin directory
  -h, --help                  Show this help message`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.mode !== null && !VALID_MODES.has(opts.mode)) {
    console.error(`Invalid --mode "${opts.mode}". Expected one of: auto, proxy, direct.`);
    process.exitCode = 1;
    return;
  }

  if (opts.uninstall) {
    if (fs.existsSync(TARGET_PLUGIN_DIR)) {
      try {
        fs.rmSync(TARGET_PLUGIN_DIR, { recursive: true, force: true });
        console.log(`Uninstalled plugin from: ${TARGET_PLUGIN_DIR}`);
      } catch (err) {
        console.error(
          `Could not remove ${TARGET_PLUGIN_DIR} (${err.code || err.message}). ` +
            `Disable the plugin in Antigravity or close Antigravity first, then re-run --uninstall.`
        );
        process.exitCode = 1;
      }
    } else {
      console.log(`Plugin directory not found (nothing to uninstall): ${TARGET_PLUGIN_DIR}`);
    }
    return;
  }

  // Install/update files in place so upgrading while Antigravity has the MCP server running works cleanly on Windows
  fs.mkdirSync(TARGET_PLUGIN_DIR, { recursive: true });

  for (const rel of FILES_TO_COPY) {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    copyRecursive(src, path.join(TARGET_PLUGIN_DIR, rel));
  }

  console.log(`Installed Antigravity plugin to:\n  ${TARGET_PLUGIN_DIR}`);

  if (updateUserBridgeConfig(opts)) {
    console.log(`Updated bridge user config at:\n  ${USER_BRIDGE_CONFIG_PATH}`);
  }

  console.log("\nNext steps:");
  console.log("  1. Run `node scripts/doctor.mjs` to verify CC Switch + Codex status.");
  console.log("  2. Open Antigravity Plugins > Installed to confirm `Codex Bridge (CC Switch)` is active.");
  console.log("  3. Try `/codex` in normal chat or summon Codex workers inside `/swarm`!");
}

main();
