#!/usr/bin/env node
import { loadConfig } from "./lib/config.mjs";
import { CcsGuard } from "./lib/ccs-guard.mjs";
import { resolveCodexBinary } from "./lib/codex-locator.mjs";

const args = new Set(process.argv.slice(2));
const wantAutoStart = args.has("--auto-start");
const wantJson = args.has("--json");

async function main() {
  const config = loadConfig(process.env);
  const guard = new CcsGuard(config);

  const ccsResult = wantAutoStart
    ? await guard.ensureReady({ allowAutoStart: true })
    : await guard.checkOnly();
  const codexInfo = resolveCodexBinary(config, { bypassCache: true });

  const overallReady = Boolean(ccsResult.ok && codexInfo.found);
  const payload = {
    overallReady,
    mode: wantAutoStart ? "ensureReady(autoStart=true)" : "checkOnly",
    loadedConfigFiles: config.loadedConfigFiles,
    ccSwitch: {
      ok: ccsResult.ok,
      stage: ccsResult.stage || (ccsResult.ok ? "ready" : "not_ready"),
      autoStarted: Boolean(ccsResult.autoStarted),
      target: ccsResult.target,
      probe: ccsResult.probe,
      takeover: ccsResult.takeover,
      executable: ccsResult.exeInfo || null,
      requireProxyTakeover: config.ccs.requireProxyTakeover,
      message: ccsResult.message || null,
    },
    codex: {
      found: codexInfo.found,
      path: codexInfo.path,
      source: codexInfo.source,
      version: codexInfo.version,
      error: codexInfo.error || null,
      configPath: ccsResult.codexFiles?.configPath || null,
      effectiveProvider: ccsResult.codexFiles?.config?.effectiveProvider || null,
      effectiveBaseUrl: ccsResult.codexFiles?.config?.effectiveBaseUrl || null,
      model: ccsResult.codexFiles?.config?.model || null,
      authMode: ccsResult.codexFiles?.auth?.authMode || null,
      isProxyManagedKey: ccsResult.codexFiles?.auth?.isProxyManaged || false,
    },
  };

  if (wantJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = overallReady ? 0 : 1;
    return;
  }

  const okTag = (v) => (v ? "[OK]  " : "[FAIL]");
  console.log("=== Agy-Codex-Bridge Doctor ===");
  console.log(
    `${okTag(ccsResult.probe?.reachable)} CC Switch Local Proxy: http://${ccsResult.target.host}:${ccsResult.target.port} (${
      ccsResult.probe?.reachable
        ? `HTTP ${ccsResult.probe.statusCode}, ${ccsResult.probe.latencyMs}ms`
        : ccsResult.probe?.error || "not reachable"
    })`
  );
  console.log(
    `${okTag(ccsResult.takeover?.active)} Codex Proxy Takeover : ${
      ccsResult.takeover?.active
        ? `Active (${payload.codex.effectiveProvider} -> ${payload.codex.effectiveBaseUrl})`
        : ccsResult.takeover?.reason || "Inactive"
    }`
  );
  console.log(
    `${okTag(Boolean(ccsResult.exeInfo?.found))} CC Switch Executable : ${
      ccsResult.exeInfo?.found
        ? `${ccsResult.exeInfo.path} (${ccsResult.exeInfo.source})`
        : "Not auto-discovered (set ccs.executablePath in ~/.gemini/config/codex-bridge.json)"
    }`
  );
  console.log(
    `${okTag(codexInfo.found)} Codex CLI Binary     : ${
      codexInfo.found ? `${codexInfo.version} at ${codexInfo.path} (${codexInfo.source})` : codexInfo.error
    }`
  );
  console.log(
    `       Loaded Config Files  : ${
      config.loadedConfigFiles.length > 0 ? config.loadedConfigFiles.join(", ") : "(using built-in defaults)"
    }`
  );

  if (!overallReady) {
    console.log("\nNext steps:");
    if (!ccsResult.exeInfo?.found) {
      console.log(
        '  1. If CC Switch is installed in a custom/portable folder, configure it via:\n     node scripts/install.mjs --ccs-exe "C:\\path\\to\\cc-switch.exe"'
      );
    }
    if (!ccsResult.probe?.reachable) {
      console.log("  2. Start CC Switch (or run `node scripts/doctor.mjs --auto-start` to test auto-launch).");
    }
    if (!ccsResult.takeover?.active) {
      console.log("  3. Enable Local Proxy Takeover for Codex inside CC Switch so ~/.codex/config.toml routes to 127.0.0.1.");
    }
    if (!codexInfo.found) {
      console.log("  4. Install OpenAI Codex Desktop App or `@openai/codex`, or set `codex.executablePath`.");
    }
    process.exitCode = 1;
  } else {
    console.log("\nAll checks passed! Antigravity (normal chat & /swarm) is ready to summon Codex.");
  }
}

main().catch((err) => {
  console.error("Doctor failed:", err);
  process.exitCode = 1;
});
