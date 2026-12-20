import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { loadConfig } from "../scripts/lib/config.mjs";
import { CcsGuard, parseCodexConfigToml, probeLocalProxy } from "../scripts/lib/ccs-guard.mjs";

test("parseCodexConfigToml extracts CC Switch local proxy takeover settings", () => {
  const toml = `
model = "gpt-5.4"
model_provider = "cc-switch" # managed by CC Switch

[model_providers."cc-switch"]
name = "CC Switch Proxy"
base_url = "http://127.0.0.1:15721/v1"
wire_api = "responses"
`;
  const parsed = parseCodexConfigToml(toml);
  assert.equal(parsed.model, "gpt-5.4");
  assert.equal(parsed.effectiveProvider, "cc-switch");
  assert.equal(parsed.effectiveBaseUrl, "http://127.0.0.1:15721/v1");
  assert.deepEqual(parsed.loopbackTarget, {
    host: "127.0.0.1",
    port: 15721,
    origin: "http://127.0.0.1:15721",
    url: "http://127.0.0.1:15721/v1",
  });
});

test("parseCodexConfigToml detects official OpenAI default (no takeover)", () => {
  const toml = `
model = "gpt-5.6-luna"
model_reasoning_effort = "max"
`;
  const parsed = parseCodexConfigToml(toml);
  assert.equal(parsed.effectiveProvider, "openai");
  assert.equal(parsed.effectiveBaseUrl, null);
  assert.equal(parsed.loopbackTarget, null);
});

test("probeLocalProxy succeeds against a real local HTTP server even on 404/405", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const probe = await probeLocalProxy({ host: "127.0.0.1", port, probePath: "/health", timeoutMs: 2000 });
    assert.equal(probe.reachable, true);
    assert.equal(probe.statusCode, 404);
    assert.equal(probe.error, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("probeLocalProxy fails cleanly when port is closed", async () => {
  // Bind and immediately close an ephemeral port to get an unused port number
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const probe = await probeLocalProxy({ host: "127.0.0.1", port, probePath: "/health", timeoutMs: 1000 });
  assert.equal(probe.reachable, false);
  assert.ok(probe.error);
});

test("CcsGuard auto-starts CC Switch once across concurrent /swarm calls and settles config.toml", async () => {
  const config = loadConfig({});
  config.ccs.pollIntervalMs = 20;
  config.ccs.startTimeoutMs = 2000;
  config.ccs.configSettleMs = 500;
  config.ccs.port = 15721;
  config.ccs.portExplicit = true;

  let launchedCount = 0;
  let proxyUp = false;
  let takeoverWritten = false;

  const guard = new CcsGuard(config, {
    probeFn: async ({ host, port }) => ({
      reachable: proxyUp,
      statusCode: proxyUp ? 200 : null,
      error: proxyUp ? null : "ECONNREFUSED",
      host,
      port,
      latencyMs: 5,
    }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    launchFn: () => {
      launchedCount += 1;
      setTimeout(() => {
        proxyUp = true;
      }, 40);
      setTimeout(() => {
        takeoverWritten = true;
      }, 120);
      return { pid: 12345 };
    },
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(
        takeoverWritten
          ? `model_provider = "ccs"\n[model_providers.ccs]\nbase_url = "http://127.0.0.1:15721/v1"\n`
          : `model = "gpt-5.4"\n`
      ),
      auth: { exists: true, isProxyManaged: takeoverWritten },
    }),
  });

  // Simulate 3 parallel /swarm workers calling ensureReady() simultaneously
  const results = await Promise.all([
    guard.ensureReady(),
    guard.ensureReady(),
    guard.ensureReady(),
  ]);

  assert.equal(launchedCount, 1, "CC Switch must only be launched once across parallel workers");
  for (const res of results) {
    assert.equal(res.ok, true);
    assert.equal(res.autoStarted, true);
    assert.equal(res.takeover.active, true);
  }
});

test("CcsGuard blocks execution when proxy is alive but Codex takeover is inactive", async () => {
  const config = loadConfig({});
  config.ccs.requireProxyTakeover = true;

  const guard = new CcsGuard(config, {
    probeFn: async ({ host, port }) => ({
      reachable: true,
      statusCode: 200,
      error: null,
      host,
      port,
      latencyMs: 2,
    }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(`model = "gpt-5.6-luna"\n`),
      auth: { exists: true, authMode: "chatgpt", isProxyManaged: false },
    }),
  });

  const res = await guard.ensureReady();
  assert.equal(res.ok, false);
  assert.equal(res.stage, "proxy_takeover_not_active");
  assert.match(res.message, /takeover is not active/i);
});

test("CcsGuard reports clear stage when executable is missing", async () => {
  const config = loadConfig({});
  config.ccs.autoStart = true;

  const guard = new CcsGuard(config, {
    probeFn: async ({ host, port }) => ({
      reachable: false,
      statusCode: null,
      error: "ECONNREFUSED",
      host,
      port,
      latencyMs: 2,
    }),
    findExeFn: () => ({ found: false, path: null, source: "not_found", checkedPaths: [] }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(`model_provider = "ccs"\n[model_providers.ccs]\nbase_url = "http://127.0.0.1:15721"\n`),
      auth: { exists: true, isProxyManaged: true },
    }),
  });

  const res = await guard.ensureReady();
  assert.equal(res.ok, false);
  assert.equal(res.stage, "ccs_executable_not_found");
});
