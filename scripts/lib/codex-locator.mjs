import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cachedCodexInfo = null;

function findOnPath(names) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    try {
      const out = execFileSync(finder, [name], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const hit = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((p) => p && fs.existsSync(p));
      if (hit) return hit;
    } catch {
      // Not found on PATH
    }
  }
  return null;
}

function findWindowsAppxCodex() {
  if (process.platform !== "win32") return null;
  try {
    const ps =
      "$pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1; " +
      "if ($pkg -and $pkg.InstallLocation) { Join-Path $pkg.InstallLocation 'app\\resources\\codex.exe' }";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {
    // Appx package not installed or inaccessible
  }
  return null;
}

function findVsCodeExtensionCodex() {
  const extDir = path.join(os.homedir(), ".vscode", "extensions");
  if (!fs.existsSync(extDir)) return null;

  let entries;
  try {
    entries = fs.readdirSync(extDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const relBin =
    process.platform === "win32"
      ? path.join("bin", "windows-x86_64", "codex.exe")
      : process.platform === "darwin"
        ? path.join("bin", process.arch === "arm64" ? "macos-aarch64" : "macos-x86_64", "codex")
        : path.join("bin", process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64", "codex");

  const matches = entries
    .filter((d) => d.isDirectory() && /^openai\.(chatgpt|codex)/i.test(d.name))
    .map((d) => path.join(extDir, d.name, relBin))
    .filter((p) => fs.existsSync(p))
    .map((p) => ({ path: p, mtimeMs: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  return matches[0]?.path || null;
}

function probeCodexVersion(executablePath) {
  try {
    let cmd = executablePath;
    let args = ["--version"];
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executablePath)) {
      cmd = "cmd.exe";
      args = ["/d", "/s", "/c", executablePath, "--version"];
    }
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    return { ok: true, version: out || "unknown", error: null };
  } catch (err) {
    return { ok: false, version: null, error: err.message };
  }
}

export function resolveCodexBinary(config, { bypassCache = false, env = process.env } = {}) {
  if (!bypassCache && cachedCodexInfo && cachedCodexInfo.found && fs.existsSync(cachedCodexInfo.path)) {
    return cachedCodexInfo;
  }

  const attempts = [];

  const tryCandidate = (candidatePath, source) => {
    if (!candidatePath) return null;
    attempts.push({ path: candidatePath, source });
    if (!fs.existsSync(candidatePath)) return null;
    const probe = probeCodexVersion(candidatePath);
    if (!probe.ok) return null;
    return {
      found: true,
      path: candidatePath,
      source,
      version: probe.version,
      attempts,
    };
  };

  // 1. Explicit override
  if (config.codex.executablePath) {
    const hit = tryCandidate(config.codex.executablePath, "configured");
    if (hit) {
      cachedCodexInfo = hit;
      return hit;
    }
    return {
      found: false,
      path: null,
      source: "configured_invalid",
      version: null,
      attempts,
      error: `Configured CODEX_BIN (${config.codex.executablePath}) does not exist or failed --version check.`,
    };
  }

  // 2. System PATH
  const onPath = findOnPath(process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"]);
  const pathHit = tryCandidate(onPath, "path");
  if (pathHit) {
    cachedCodexInfo = pathHit;
    return pathHit;
  }

  // 3. Platform-specific well-known install locations
  if (process.platform === "win32") {
    const appxHit = tryCandidate(findWindowsAppxCodex(), "windows_store_appx");
    if (appxHit) {
      cachedCodexInfo = appxHit;
      return appxHit;
    }

    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const winCandidates = [
      { p: path.join(appData, "npm", "codex.cmd"), s: "npm_global" },
      { p: path.join(appData, "npm", "codex.exe"), s: "npm_global" },
      { p: path.join(os.homedir(), ".cargo", "bin", "codex.exe"), s: "cargo" },
      { p: path.join(os.homedir(), ".bun", "bin", "codex.exe"), s: "bun" },
    ];
    for (const c of winCandidates) {
      const hit = tryCandidate(c.p, c.s);
      if (hit) {
        cachedCodexInfo = hit;
        return hit;
      }
    }
  } else if (process.platform === "darwin") {
    const macCandidates = [
      { p: "/opt/homebrew/bin/codex", s: "homebrew" },
      { p: "/usr/local/bin/codex", s: "usr_local" },
      { p: "/Applications/Codex.app/Contents/Resources/codex", s: "macos_app" },
      { p: path.join(os.homedir(), ".local", "bin", "codex"), s: "local_bin" },
    ];
    for (const c of macCandidates) {
      const hit = tryCandidate(c.p, c.s);
      if (hit) {
        cachedCodexInfo = hit;
        return hit;
      }
    }
  } else {
    const linuxCandidates = [
      { p: "/usr/local/bin/codex", s: "usr_local" },
      { p: "/usr/bin/codex", s: "usr_bin" },
      { p: path.join(os.homedir(), ".local", "bin", "codex"), s: "local_bin" },
      { p: path.join(os.homedir(), ".npm-global", "bin", "codex"), s: "npm_global" },
    ];
    for (const c of linuxCandidates) {
      const hit = tryCandidate(c.p, c.s);
      if (hit) {
        cachedCodexInfo = hit;
        return hit;
      }
    }
  }

  // 4. VS Code OpenAI Codex extension fallback
  const vscodeHit = tryCandidate(findVsCodeExtensionCodex(), "vscode_extension");
  if (vscodeHit) {
    cachedCodexInfo = vscodeHit;
    return vscodeHit;
  }

  return {
    found: false,
    path: null,
    source: "not_found",
    version: null,
    attempts,
    error:
      "Could not locate OpenAI Codex CLI binary. Install Codex Desktop App, `@openai/codex`, or set CODEX_BIN / codex.executablePath.",
  };
}

export function clearCodexLocatorCache() {
  cachedCodexInfo = null;
}
