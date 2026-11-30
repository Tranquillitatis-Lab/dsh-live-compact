import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import Spine from "../index.js";
import { DECISIONS_NAME, MAINTENANCE_NAME } from "../shadow.js";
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

test("a linked headless launcher can use its installed host catalog", async (t) => {
  const h = runtime(t);
  const host = join(h.root, "installed-host");
  const bin = join(h.root, "bin");
  const entry = join(host, "lib", "bin.js");
  const catalog = join(host, "node_modules", "@earendil-works", "pi-ai");
  fs.mkdirSync(join(host, "lib"), { recursive: true });
  fs.mkdirSync(catalog, { recursive: true });
  fs.mkdirSync(bin);
  writeFileSync(entry, "");
  writeFileSync(join(catalog, "package.json"), JSON.stringify({
    type: "module", exports: { "./providers/*": { import: "./*.js" } },
  }));
  writeFileSync(join(catalog, "all.js"),
    'export function builtinProviders() { return [{ id: "linked-host", models: [{ id: "linked-model", baseUrl: "https://fixture.invalid" }] }]; }');
  const previous = process.argv[1];
  t.after(() => { process.argv[1] = previous; });
  if (process.platform === "win32") {
    fs.symlinkSync(join(host, "lib"), join(bin, "host-lib"), "junction");
    process.argv[1] = join(bin, "host-lib", "bin.js");
  } else {
    fs.symlinkSync(entry, join(bin, "dsh"));
    process.argv[1] = join(bin, "dsh");
  }
  const catalogSpecifier = "@earendil-works/pi-ai/providers/all";
  const linkedModule = pathToFileURL(fs.realpathSync(join(catalog, "all.js"))).href;
  const installedModule = "data:text/javascript," + encodeURIComponent(
    'export function builtinProviders() { return [{ id: "already-installed", baseURL: "https://installed.invalid" }]; }');
  let installed = false;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === catalogSpecifier) {
        if (installed) return { url: installedModule, shortCircuit: true };
        throw Object.assign(new Error("fixture catalog unavailable"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      // Isolate absolute fallback imports as well as the bare specifier.
      if (specifier.startsWith("file:") && specifier.includes("/node_modules/@earendil-works/pi-ai/") && specifier !== linkedModule) {
        throw Object.assign(new Error("outside fixture catalog"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { engine } = h.engine();
  await engine.catalogPromise;
  assert.deepEqual(engine.catalogCache, [{
    id: "linked-host", baseURL: "", models: [{ id: "linked-model", baseURL: "https://fixture.invalid" }],
  }]);
  installed = true;
  const preferred = h.engine().engine;
  await preferred.catalogPromise;
  assert.deepEqual(preferred.catalogCache, [{ id: "already-installed", baseURL: "https://installed.invalid", models: [] }]);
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

test("a successful catalog retry is awaited before choosing the engine in that turn", async (t) => {
  const h = runtime(t);
  let available = false;
  const moduleSource = 'export function builtinProviders() { return [{ id: "fixture-catalog", baseURL: "https://catalog.example.com" }]; }';
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@earendil-works/pi-ai/providers/all") {
        if (available) return { url: `data:text/javascript,${encodeURIComponent(moduleSource)}`, shortCircuit: true };
        throw Object.assign(new Error("fixture unavailable"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { engine } = h.engine();
  const f = h.use(fixture());
  f.session.requestHeader = () => ({ config: { provider: "fixture-catalog", model: "fixture-model" } });
  f.add("turn/end", { turn: 1, reason: { kind: "completed" } }, 0, {});
  const agent = f.agent();
  const observed = [];
  engine.listedProviders = () => [];
  engine.providerLayers = () => [];
  engine.profilePatchText = () => "";
  engine.engineFor = (agent, state) => {
    assert.equal(engine.catalogPromise, null);
    const resolved = Spine.prototype.engineFor.call(engine, agent, state);
    observed.push(resolved);
    return resolved;
  };
  await engine.catalogPromise;
  assert.equal(engine.catalogFailures, 1);
  await engine.finishTurn(agent, undefined, { skipCapture: true });
  assert.ok(observed.length > 0);
  for (const resolved of observed.splice(0)) assert.deepEqual(resolved, { engine: "local", source: "unknown" });
  available = true;
  now += 60_000;
  await engine.finishTurn(agent, undefined, { skipCapture: true });
  assert.ok(observed.length > 0);
  for (const resolved of observed) assert.deepEqual(resolved, { engine: "cloud", source: "address" });
  const maintenance = readFileSync(join(h.root, MAINTENANCE_NAME), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(maintenance.at(-1).catalogReady, true);
  assert.equal(maintenance.at(-1).engine, "cloud");
});
