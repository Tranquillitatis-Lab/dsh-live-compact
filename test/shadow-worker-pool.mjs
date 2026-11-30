import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Context } from "@deepseek-ai/cordis";
import { activeCompactionPeers } from "../gate.js";

const cloneFailure = process.argv.includes("--clone-failure");
if (!cloneFailure) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--clone-failure"], {
    encoding: "utf8", timeout: 5000, windowsHide: true,
  });
  assert.equal(child.error, undefined, "rejected payload must not strand a worker");
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /pass shadow worker clone failure/);
  const lifecycle = spawnSync(process.execPath, [join(fileURLToPath(new URL(".", import.meta.url)), "fixtures/shadow-pool-lifecycle.mjs")], {
    encoding: "utf8", timeout: 5000, windowsHide: true,
  });
  assert.equal(lifecycle.error, undefined, "worker lifecycle must settle");
  assert.equal(lifecycle.status, 0, lifecycle.stderr);
  assert.match(lifecycle.stdout, /pass shadow pool lifecycle/);
}

const root = mkdtempSync(join(tmpdir(), "spine-worker-pool-"));
const previous = new Map([
  ["SPINE_SHADOW_DIR", process.env.SPINE_SHADOW_DIR],
  ["SPINE_SHADOW_MAX_BYTES", process.env.SPINE_SHADOW_MAX_BYTES],
]);
process.env.SPINE_SHADOW_DIR = root;
process.env.SPINE_SHADOW_MAX_BYTES = String(16 * 1024 * 1024);

try {
  const { default: SpineCompactionEngine } = await import("../index.js");
  const saveShadowAsync = SpineCompactionEngine.prototype.saveShadowAsync;
  const logs = [];
  const host = {
    ctx: { logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) } },
    warnShadowFull: (...args) => logs.push(args),
    warnShadowOversize: (...args) => logs.push(args),
  };
  const messages = [{ role: "user", content: "pooled worker regression" }];
  if (cloneFailure) {
    await assert.rejects(saveShadowAsync.call(
      host, messages, true, join(root, "pool-session", "cut-invalid-aaaaaaaa.txt"),
      "pool-session", [], { invalid: Symbol("uncloneable") },
    ), { name: "DataCloneError" });
    console.log("pass shadow worker clone failure");
  } else {
  const files = Array.from({ length: 4 }, (_, index) =>
    join(root, "pool-session", `cut-${index + 1}-aaaaaaaa.txt`));

  const results = await Promise.all(files.map((file) => saveShadowAsync.call(
    host,
    messages,
    true,
    file,
    "pool-session",
  )));
  assert.equal(results.length, files.length);
  for (const [index, result] of results.entries()) {
    assert.equal(result.ok, true, `pooled request ${index + 1} completed`);
    assert.equal(result.file, files[index]);
    assert.equal(existsSync(files[index]), true);
    assert.match(readFileSync(files[index], "utf8"), /pooled worker regression/);
  }

  await new Promise((resolve) => setTimeout(resolve, 700));
  const reusedFile = join(root, "pool-session", "cut-reused-bbbbbbbb.txt");
  const reused = await saveShadowAsync.call(host, messages, true, reusedFile, "pool-session");
  assert.equal(reused.ok, true, "idle worker can be recreated and reused");
  assert.equal(existsSync(reusedFile), true);
  assert.match(readFileSync(reusedFile, "utf8"), /pooled worker regression/);
  for (const [session, unloading, handoff] of [
    ["hot-reload", false, true], ["dispose-handoff", true, true], ["ordinary-disposal", true, false],
  ]) {
    const ctx = new Context();
    ctx.logger = { info() {}, warn() {}, debug() {} };
    let engine;
    const owner = ctx.plugin({
      name: "shadow-test-owner",
      apply(scope) { engine = new SpineCompactionEngine(scope.isolate("compaction"), { auto: false }); },
    });
    await owner.await();
    const dir = join(root, session);
    const file = join(dir, "cut-paused-aaaaaaaa.txt");
    const post = Worker.prototype.postMessage;
    let deliver;
    try {
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message.payload?.file !== file) return post.call(this, message, ...rest);
        deliver = () => post.call(this, message, ...rest);
      };
      const pending = engine.saveShadowAsync(messages, true, file, session);
      engine.pendingCuts.add(pending);
      assert.equal(typeof deliver, "function");
      const disposal = unloading ? owner.dispose() : null;
      if (unloading) await new Promise(resolve => setImmediate(resolve));
      if (handoff) {
        const peer = ctx.plugin({ name: "bili-native", apply() {} });
        await peer.await();
        assert.ok(activeCompactionPeers(ctx).includes("bili-native"));
        await peer.dispose();
        assert.deepEqual(activeCompactionPeers(ctx), []);
      }
      Worker.prototype.postMessage = post;
      deliver();
      deliver = undefined;
      const receipt = await pending;
      await disposal;
      assert.equal(receipt.ok, !handoff);
      assert.equal(existsSync(dir), !handoff);
      if (handoff) assert.equal(receipt.reason, "stand-down");
      else assert.match(readFileSync(file, "utf8"), /pooled worker regression/);
      if (!unloading) assert.equal((await engine.saveShadowAsync(messages, true, file, session)).ok, true);
      assert.match(readFileSync(reusedFile, "utf8"), /pooled worker regression/);
    } finally {
      Worker.prototype.postMessage = post;
      deliver?.();
      await ctx.fiber.dispose();
    }
  }
  console.log(`pass shadow worker pool concurrent=${files.length} idle-reuse=true`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
