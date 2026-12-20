import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../scripts/lib/config.mjs";
import {
  AsyncSemaphore,
  CodexRunner,
  buildExecArgs,
  buildResumeArgs,
  buildReviewArgs,
  mergeNoProxy,
  parseCodexJsonl,
} from "../scripts/lib/codex-runner.mjs";

test("mergeNoProxy preserves existing entries and deduplicates loopback hosts", () => {
  assert.equal(mergeNoProxy("example.com,localhost", "127.0.0.1,localhost,::1"), "example.com,localhost,127.0.0.1,::1");
  assert.equal(mergeNoProxy("", "127.0.0.1,localhost"), "127.0.0.1,localhost");
});

test("CLI arg builders place -a never before exec and use stdin (-)", () => {
  const execArgs = buildExecArgs({
    cwd: "D:\\work",
    sandbox: "read-only",
    model: "gpt-5.4",
    addDirs: ["D:\\extra"],
    ephemeral: true,
    outputFile: "out.txt",
  });
  assert.deepEqual(execArgs, [
    "-a",
    "never",
    "exec",
    "-s",
    "read-only",
    "-C",
    "D:\\work",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "-m",
    "gpt-5.4",
    "--add-dir",
    "D:\\extra",
    "-o",
    "out.txt",
    "-",
  ]);

  const resumeArgs = buildResumeArgs({ sessionId: "019a-thread", outputFile: "out.txt" });
  assert.deepEqual(resumeArgs, [
    "-a",
    "never",
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "-o",
    "out.txt",
    "019a-thread",
    "-",
  ]);

  const reviewArgs = buildReviewArgs({ mode: "base", baseBranch: "main", hasPrompt: true, outputFile: "r.txt" });
  assert.deepEqual(reviewArgs, [
    "-a",
    "never",
    "exec",
    "review",
    "--json",
    "--base",
    "main",
    "--skip-git-repo-check",
    "-o",
    "r.txt",
    "-",
  ]);
});

test("parseCodexJsonl parses thread_id, agent_message, file_change, commands, and usage", () => {
  const jsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "019c-abc-123" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "npm test", exit_code: 0, status: "completed" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: "src/app.js", kind: "update" }] },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "All tests pass." },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 300 },
    }),
  ].join("\n");

  const parsed = parseCodexJsonl(jsonl);
  assert.equal(parsed.sessionId, "019c-abc-123");
  assert.deepEqual(parsed.agentMessages, ["All tests pass."]);
  assert.deepEqual(parsed.modifiedFiles, ["update: src/app.js"]);
  assert.equal(parsed.commands.length, 1);
  assert.equal(parsed.usage.output_tokens, 300);
  assert.equal(parsed.errors.length, 0);
});

test("AsyncSemaphore enforces max concurrency and supports queued cancellation", async () => {
  const sem = new AsyncSemaphore(2);
  let activePeak = 0;

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  activePeak = Math.max(activePeak, sem.getStats().active);
  assert.equal(activePeak, 2);

  const ac = new AbortController();
  const cancelledPromise = sem.acquire(ac.signal);
  assert.equal(sem.getStats().queued, 1);
  ac.abort();
  await assert.rejects(cancelledPromise, /cancelled/i);
  assert.equal(sem.getStats().queued, 0);

  let thirdAcquired = false;
  const p3 = sem.acquire().then((rel) => {
    thirdAcquired = true;
    return rel;
  });
  assert.equal(thirdAcquired, false);
  r1();
  const r3 = await p3;
  assert.equal(thirdAcquired, true);
  r2();
  r3();
  assert.equal(sem.getStats().active, 0);
});

test("CodexRunner executes a mock codex binary via stdin, injects NO_PROXY, and reads -o output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-runner-test-"));
  const fakeScript = path.join(tmpDir, "fake-codex.mjs");
  fs.writeFileSync(
    fakeScript,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
let stdinData = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinData += chunk;
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-mock-99" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Echo: " + stdinData.trim() } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 20 } }));
if (outFile) {
  fs.writeFileSync(outFile, "FinalFromFile | NO_PROXY=" + (process.env.NO_PROXY || "") + " | Prompt=" + stdinData.trim(), "utf8");
}
`,
    "utf8"
  );

  const wrapperBat =
    process.platform === "win32"
      ? path.join(tmpDir, "fake-codex.cmd")
      : path.join(tmpDir, "fake-codex.sh");

  if (process.platform === "win32") {
    fs.writeFileSync(wrapperBat, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(wrapperBat, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }

  try {
    const config = loadConfig({});
    const runner = new CodexRunner(config);
    const res = await runner.runTask({
      codexBin: wrapperBat,
      prompt: "你好 Codex!\nFix \"quotes\" cleanly.",
      cwd: tmpDir,
      sandbox: "read-only",
    });

    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderr}`);
    assert.equal(res.sessionId, "thread-mock-99");
    assert.match(res.finalMessage, /NO_PROXY=.*127\.0\.0\.1/);
    assert.match(res.finalMessage, /你好 Codex!/);
    assert.match(res.finalMessage, /Fix "quotes" cleanly\./);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
