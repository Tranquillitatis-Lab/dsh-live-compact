import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { DECISIONS_NAME } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

const rows = (root) => readFileSync(join(root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);

test("pressure diagnostic recognizes a renamed error and limits failed writes to three", async (t) => {
  const h = runtime(t);
  const { engine } = h.engine();
  const f = h.use(fixture());
  const error = Object.assign(new Error("fixture pressure detail"), { name: "TargetPressureConfigError" });
  const superMethod = t.mock.method(BasicCompactionEngine.prototype, "compactIfNeeded", async () => { throw error; });
  const agent = f.agent();
  const check = () => engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  const blocked = join(h.root, "blocked");
  writeFileSync(blocked, "");
  process.env.SPINE_SHADOW_DIR = blocked;
  const mkdir = fs.mkdirSync;
  const attempts = t.mock.method(fs, "mkdirSync", (...args) => mkdir(...args));
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 200; i++) await assert.rejects(check, (failure) => failure === error);
    assert.equal(attempts.mock.calls.filter((call) => call.arguments[0] === blocked).length, 3);
    process.env.SPINE_SHADOW_DIR = h.root;
    await assert.rejects(check, (failure) => failure === error);
    assert.equal(existsSync(join(h.root, DECISIONS_NAME)), false, "the cap lasts for the session");

    error.message = "fixture different pressure detail";
    await assert.rejects(check, (failure) => failure === error);
    await assert.rejects(check, (failure) => failure === error);
    assert.equal(rows(h.root).length, 1);
    assert.equal(rows(h.root)[0].detail, error.message);
  } finally {
    attempts.mock.restore();
    superMethod.mock.restore();
    syncBuiltinESMExports();
  }
});

test("unavailable catalog is logged once, with timed and per-session retry limits", async (t) => {
  const h = runtime(t);
  let probes = 0;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.includes("@earendil-works/pi-ai/") && !specifier.endsWith("package.json")) {
        probes++;
        throw Object.assign(new Error("fixture sensitive path"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { engine } = h.engine();
  const state = engine.stateFor(h.use(fixture()).agent());
  await engine.catalogPromise;
  assert.ok(probes > 0);
  const first = probes;
  for (let i = 0; i < 60; i++) assert.deepEqual(engine.catalogProviders(state), []);
  assert.equal(probes, first);
  const log = rows(h.root).filter((row) => row.phase === "catalog-load-failed");
  assert.equal(log.length, 1);
  assert.ok(log[0].codes.some((code) => code.endsWith(":ERR_MODULE_NOT_FOUND")));
  assert.ok(!JSON.stringify(log).includes("sensitive path"));
  for (let i = 0; i < 6; i++) {
    now += 60_000;
    engine.catalogProviders(state);
    assert.ok(engine.catalogPromise);
    await engine.catalogPromise;
  }
  assert.equal(engine.catalogFailures, 7, "initial load, five retries and the session's final probe");
  now += 60_000;
  engine.catalogProviders(state);
  assert.equal(engine.catalogPromise, null);
  const next = engine.stateFor(h.use(fixture()).agent());
  engine.catalogProviders(next);
  assert.ok(engine.catalogPromise);
  await engine.catalogPromise;
  assert.equal(rows(h.root).filter((row) => row.phase === "catalog-load-failed").length, 1);
});
