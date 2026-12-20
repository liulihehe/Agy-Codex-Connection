import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "..", "scripts", "codex-mcp-server.mjs");

function createRpcClient(child) {
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 10000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    close() {
      rl.close();
      child.stdin.end();
    },
  };
}

test("MCP stdio server end-to-end: initialize, tools/list, codex_health, and CCS-guarded codex_run", async () => {
  // 1. Start mock CC Switch proxy server on an ephemeral loopback port
  const mockProxy = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise((resolve) => mockProxy.listen(0, "127.0.0.1", resolve));
  const { port } = mockProxy.address();

  // 2. Create temp CODEX_HOME pointing to the mock CC Switch proxy + fake codex binary
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-e2e-"));
  const codexHome = path.join(tmpDir, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    `model = "gpt-5.4"\nmodel_provider = "cc-switch"\n\n[model_providers."cc-switch"]\nbase_url = "http://127.0.0.1:${port}/v1"\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "PROXY_MANAGED" }),
    "utf8"
  );

  const fakeScript = path.join(tmpDir, "fake-codex.mjs");
  fs.writeFileSync(
    fakeScript,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.999.0-test");
  process.exit(0);
}
const outIdx = args.indexOf("-o");
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
console.log(JSON.stringify({ type: "thread.started", thread_id: "e2e-session-42" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done: " + prompt.trim() } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 25 } }));
if (outFile) fs.writeFileSync(outFile, "MockCodexResult: " + prompt.trim(), "utf8");
`,
    "utf8"
  );

  const fakeBin =
    process.platform === "win32"
      ? path.join(tmpDir, "fake-codex.cmd")
      : path.join(tmpDir, "fake-codex.sh");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_BIN: fakeBin,
      CCSWITCH_PORT: String(port),
      CCSWITCH_AUTO_START: "false",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rpc = createRpcClient(child);

  try {
    // initialize
    const initRes = await rpc.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");
    assert.equal(initRes.result.serverInfo.name, "agy-codex-bridge");
    rpc.notify("notifications/initialized", {});

    // ping
    const pingRes = await rpc.request("ping", {});
    assert.deepEqual(pingRes.result, {});

    // tools/list
    const listRes = await rpc.request("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["codex_health", "codex_resume", "codex_review", "codex_run"]);

    // codex_health
    const healthRes = await rpc.request("tools/call", {
      name: "codex_health",
      arguments: { autoStart: false },
    });
    assert.equal(healthRes.result.isError, false);
    assert.match(healthRes.result.content[0].text, /Overall Ready\*\*: YES/);

    // codex_run (happy path through mock CCS proxy)
    const runRes = await rpc.request("tools/call", {
      name: "codex_run",
      arguments: {
        prompt: "Implement hello world",
        cwd: tmpDir,
        sandbox: "read-only",
      },
    });
    assert.equal(runRes.result.isError, false);
    assert.match(runRes.result.content[0].text, /e2e-session-42/);
    assert.match(runRes.result.content[0].text, /MockCodexResult: Implement hello world/);

    // codex_resume (multi-turn continuation)
    const resumeRes = await rpc.request("tools/call", {
      name: "codex_resume",
      arguments: {
        sessionId: "e2e-session-42",
        prompt: "Add unit test",
        cwd: tmpDir,
      },
    });
    assert.equal(resumeRes.result.isError, false);
    assert.match(resumeRes.result.content[0].text, /MockCodexResult: Add unit test/);

    // codex_review (cross-model review)
    const reviewRes = await rpc.request("tools/call", {
      name: "codex_review",
      arguments: {
        cwd: tmpDir,
        mode: "uncommitted",
        prompt: "Check for race conditions",
      },
    });
    assert.equal(reviewRes.result.isError, false);
    assert.match(reviewRes.result.content[0].text, /MockCodexResult: Check for race conditions/);

    // Now stop mock CCS proxy and verify codex_run is strictly blocked by pre-flight gate!
    await new Promise((resolve) => mockProxy.close(resolve));

    const blockedRes = await rpc.request("tools/call", {
      name: "codex_run",
      arguments: {
        prompt: "Should be blocked",
        cwd: tmpDir,
      },
    });
    assert.equal(blockedRes.result.isError, true);
    assert.match(blockedRes.result.content[0].text, /CC Switch Pre-flight Gate Blocked/i);
  } finally {
    rpc.close();
    child.kill();
    try {
      await new Promise((resolve) => mockProxy.close(resolve));
    } catch {
      // Already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP server in auto/direct mode checks CC Switch process and remote endpoint without needing 15721", async () => {
  const mockRemote = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => mockRemote.listen(0, "127.0.0.1", resolve));
  const { port } = mockRemote.address();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-direct-"));
  const codexHome = path.join(tmpDir, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    `model = "gpt-6.1-sol"\nmodel_provider = "custom"\n\n[model_providers.custom]\nname = "Sub2API"\nbase_url = "https://relay.example.com"\n`,
    "utf8"
  );

  // Import createBridgeServer without launching stdio loop
  process.env.AGY_CODEX_BRIDGE_NO_AUTOSTART_SERVER = "1";
  const { createBridgeServer } = await import("../scripts/codex-mcp-server.mjs");

  const { server } = createBridgeServer({
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      CCSWITCH_MODE: "direct",
      CCSWITCH_AUTO_START: "false",
    },
    deps: {
      ccsDeps: {
        checkProcessFn: () => ({ running: true, pid: 4321, processName: "cc-switch.exe", error: null }),
        findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
        probeRemoteFn: async () => ({
          reachable: true,
          statusCode: 200,
          error: null,
          url: `http://127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          latencyMs: 12,
        }),
      },
      resolveCodexFn: () => ({
        found: true,
        path: "C:\\Fake\\codex.exe",
        source: "mock",
        version: "codex-cli 0.999.0-mock",
      }),
      runnerDeps: {
        spawnFn: () => {
          throw new Error("Should not spawn in health check");
        },
      },
    },
  });

  try {
    const healthHandler = server.tools.get("codex_health").handler;
    const res = await healthHandler({ autoStart: false });
    assert.equal(res.isError, false);
    assert.match(res.content[0].text, /Overall Ready\*\*: YES/);
    assert.match(res.content[0].text, /effective=`direct`/);
    assert.match(res.content[0].text, /RUNNING \(cc-switch\.exe, PID 4321\)/);
    assert.match(res.content[0].text, /REACHABLE \(HTTP 200, 12ms\)/);
  } finally {
    delete process.env.AGY_CODEX_BRIDGE_NO_AUTOSTART_SERVER;
    await new Promise((resolve) => mockRemote.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
