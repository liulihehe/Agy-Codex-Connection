import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { loadConfig } from "../scripts/lib/config.mjs";
import {
  CcsGuard,
  isOfficialOpenAiHost,
  parseCodexConfigToml,
  probeLocalProxy,
  probeRemoteEndpoint,
} from "../scripts/lib/ccs-guard.mjs";

test("loadConfig defaults to auto mode and parses mode/direct env overrides", () => {
  const def = loadConfig({});
  assert.equal(def.ccs.mode, "auto");
  assert.equal(def.ccs.directProbeTimeoutMs, 10000);
  assert.equal(def.ccs.requireThirdPartyProvider, true);

  const custom = loadConfig({
    CCSWITCH_MODE: "DIRECT",
    CCSWITCH_DIRECT_PROBE_TIMEOUT_MS: "8000",
    CCSWITCH_REQUIRE_THIRD_PARTY_PROVIDER: "false",
  });
  assert.equal(custom.ccs.mode, "direct");
  assert.equal(custom.ccs.directProbeTimeoutMs, 8000);
  assert.equal(custom.ccs.requireThirdPartyProvider, false);

  const invalid = loadConfig({ CCSWITCH_MODE: "bogus" });
  assert.equal(invalid.ccs.mode, "auto");
});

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

test("parseCodexConfigToml parses direct third-party provider without retaining secret tokens", () => {
  const secretToken = "sk-super-secret-value-never-expose";
  const toml = `
model = "gpt-6.1-sol"
model_provider = "custom"

[model_providers.custom]
name = "Sub2API"
base_url = "https://relay.example.com"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "${secretToken}"
`;
  const parsed = parseCodexConfigToml(toml);
  assert.equal(parsed.effectiveProvider, "custom");
  assert.equal(parsed.effectiveBaseUrl, "https://relay.example.com");
  assert.equal(parsed.loopbackTarget, null);
  assert.equal(parsed.providers.custom.name, "Sub2API");
  assert.equal(parsed.providers.custom.requiresOpenAiAuth, false);
  assert.equal(parsed.providers.custom.hasBearerToken, true);
  assert.ok(!JSON.stringify(parsed).includes(secretToken), "Secret bearer token must never be retained");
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
  assert.equal(isOfficialOpenAiHost("https://api.openai.com/v1"), true);
  assert.equal(isOfficialOpenAiHost("https://relay.example.com"), false);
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
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const probe = await probeLocalProxy({ host: "127.0.0.1", port, probePath: "/health", timeoutMs: 1000 });
  assert.equal(probe.reachable, false);
  assert.ok(probe.error);
});

test("probeRemoteEndpoint accepts 200/401/404 and rejects 502/503 gateway errors", async () => {
  let codeToReturn = 401;
  const server = http.createServer((_req, res) => {
    res.writeHead(codeToReturn);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1`;

  try {
    for (const okCode of [200, 401, 404]) {
      codeToReturn = okCode;
      const res = await probeRemoteEndpoint({ url, timeoutMs: 2000 });
      assert.equal(res.reachable, true, `Expected HTTP ${okCode} to be reachable`);
      assert.equal(res.statusCode, okCode);
    }
    for (const badCode of [502, 503, 504]) {
      codeToReturn = badCode;
      const res = await probeRemoteEndpoint({ url, timeoutMs: 2000 });
      assert.equal(res.reachable, false, `Expected HTTP ${badCode} to be unreachable`);
      assert.equal(res.statusCode, badCode);
      assert.equal(res.error, `HTTP ${badCode}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("CcsGuard proxy mode auto-starts CC Switch once across concurrent /swarm calls and settles config.toml", async () => {
  const config = loadConfig({});
  config.ccs.mode = "proxy";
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
    checkProcessFn: () => ({ running: proxyUp, pid: proxyUp ? 12345 : null, processName: "cc-switch.exe", error: null }),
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

  const results = await Promise.all([guard.ensureReady(), guard.ensureReady(), guard.ensureReady()]);

  assert.equal(launchedCount, 1, "CC Switch must only be launched once across parallel workers");
  for (const res of results) {
    assert.equal(res.ok, true);
    assert.equal(res.mode, "proxy");
    assert.equal(res.autoStarted, true);
    assert.equal(res.takeover.active, true);
  }
});

test("CcsGuard proxy mode blocks execution when proxy is alive but Codex takeover is inactive", async () => {
  const config = loadConfig({});
  config.ccs.mode = "proxy";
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
    checkProcessFn: () => ({ running: true, pid: 100, processName: "cc-switch.exe", error: null }),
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

test("CcsGuard auto mode detects direct third-party provider without probing 15721 and auto-starts process once", async () => {
  const config = loadConfig({});
  config.ccs.mode = "auto";
  config.ccs.pollIntervalMs = 20;
  config.ccs.startTimeoutMs = 2000;
  config.ccs.configSettleMs = 200;

  let localProxyProbed = false;
  let remoteProbed = false;
  let launchedCount = 0;
  let running = false;

  const guard = new CcsGuard(config, {
    probeFn: async () => {
      localProxyProbed = true;
      throw new Error("Should not probe local port 15721 in direct mode!");
    },
    probeRemoteFn: async ({ url }) => {
      remoteProbed = true;
      return { reachable: true, statusCode: 200, error: null, url, origin: url, latencyMs: 120 };
    },
    checkProcessFn: () => ({
      running,
      pid: running ? 9999 : null,
      processName: running ? "cc-switch.exe" : null,
      error: null,
    }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    launchFn: () => {
      launchedCount += 1;
      setTimeout(() => {
        running = true;
      }, 40);
      return { pid: 9999 };
    },
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(
        `model_provider = "custom"\n[model_providers.custom]\nname = "Sub2API"\nbase_url = "https://relay.example.com"\n`
      ),
      auth: { exists: false },
    }),
  });

  const results = await Promise.all([guard.ensureReady(), guard.ensureReady(), guard.ensureReady()]);

  assert.equal(localProxyProbed, false);
  assert.equal(remoteProbed, true);
  assert.equal(launchedCount, 1);
  for (const res of results) {
    assert.equal(res.ok, true);
    assert.equal(res.configuredMode, "auto");
    assert.equal(res.mode, "direct");
    assert.equal(res.autoStarted, true);
    assert.equal(res.directProvider.provider, "custom");
  }
});

test("CcsGuard direct mode blocks when official OpenAI default is configured", async () => {
  const config = loadConfig({});
  config.ccs.mode = "direct";
  config.ccs.requireThirdPartyProvider = true;

  const guard = new CcsGuard(config, {
    checkProcessFn: () => ({ running: true, pid: 100, processName: "cc-switch.exe", error: null }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(`model = "gpt-5.6-luna"\n`),
      auth: { exists: true, authMode: "chatgpt" },
    }),
  });

  const res = await guard.ensureReady();
  assert.equal(res.ok, false);
  assert.equal(res.stage, "direct_provider_not_configured");
});

test("CcsGuard direct mode blocks when endpoint is unreachable or process stopped with autoStart=false", async () => {
  const config = loadConfig({});
  config.ccs.mode = "direct";
  config.ccs.autoStart = false;

  const stoppedGuard = new CcsGuard(config, {
    checkProcessFn: () => ({ running: false, pid: null, processName: null, error: null }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(
        `model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://relay.example.com"\n`
      ),
      auth: { exists: false },
    }),
  });
  const stoppedRes = await stoppedGuard.ensureReady();
  assert.equal(stoppedRes.ok, false);
  assert.equal(stoppedRes.stage, "ccs_process_not_running");

  config.ccs.autoStart = true;
  const downEndpointGuard = new CcsGuard(config, {
    checkProcessFn: () => ({ running: true, pid: 100, processName: "cc-switch.exe", error: null }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    probeRemoteFn: async ({ url }) => ({
      reachable: false,
      statusCode: 502,
      error: "HTTP 502",
      url,
      origin: url,
      latencyMs: 50,
    }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(
        `model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://relay.example.com"\n`
      ),
      auth: { exists: false },
    }),
  });
  const downRes = await downEndpointGuard.ensureReady();
  assert.equal(downRes.ok, false);
  assert.equal(downRes.stage, "direct_endpoint_unreachable");
});

test("CcsGuard auto mode reports ccs_routing_not_configured when official OpenAI default and no proxy", async () => {
  const config = loadConfig({});
  config.ccs.mode = "auto";
  config.ccs.autoStart = false;

  const guard = new CcsGuard(config, {
    probeFn: async ({ host, port }) => ({
      reachable: false,
      statusCode: null,
      error: "ECONNREFUSED",
      host,
      port,
      latencyMs: 2,
    }),
    checkProcessFn: () => ({ running: true, pid: 100, processName: "cc-switch.exe", error: null }),
    findExeFn: () => ({ found: true, path: "C:\\Fake\\cc-switch.exe", source: "configured" }),
    inspectFilesFn: () => ({
      configPath: "C:\\Fake\\.codex\\config.toml",
      configExists: true,
      config: parseCodexConfigToml(`model = "gpt-5.6-luna"\n`),
      auth: { exists: true, authMode: "chatgpt" },
    }),
  });

  const res = await guard.ensureReady();
  assert.equal(res.ok, false);
  assert.equal(res.stage, "ccs_routing_not_configured");
});

test("CcsGuard reports clear stage when executable is missing", async () => {
  const config = loadConfig({});
  config.ccs.mode = "proxy";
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
