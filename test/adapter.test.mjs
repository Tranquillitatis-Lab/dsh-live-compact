import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { entryOf, rootContext } from "../adapter.js";

const entryKey = Symbol.for("cordis.entry");
const rootKey = Symbol.for("cordis.root");
const deny = (fields) => new Proxy(fields, {
  get(target, key, receiver) {
    if (typeof key === "string" && !(key in target)) throw new Error(`unavailable Cordis string property ${key}`);
    return Reflect.get(target, key, receiver);
  },
});

test("entry lookup prefers the legacy location", () => {
  const legacy = {};
  assert.equal(entryOf({ entry: legacy, ctx: { [entryKey]: {} } }), legacy);
});

test("entry lookup uses the loader symbol when the string property throws", () => {
  const entry = {};
  const root = {};
  const ctx = deny({ [entryKey]: entry, [rootKey]: root });
  const fiber = deny({ ctx });
  assert.throws(() => fiber.entry, /unavailable Cordis/);
  assert.equal(entryOf(fiber), entry);
  assert.equal(entryOf(deny({ parent: ctx })), entry);
  assert.equal(rootContext(ctx), root);
});

test("entry lookup returns undefined when no loader entry can be identified", () => {
  assert.equal(entryOf(deny({ ctx: deny({}), parent: deny({}) })), undefined);
});

function writePackage(root, name, source, dual = false) {
  const directory = join(root, "node_modules", "@deepseek-ai", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: `@deepseek-ai/${name}`,
    type: "module",
    exports: { ".": dual ? { import: "./index.js", require: "./require.cjs" } : { import: "./index.js" } },
  }));
  writeFileSync(join(directory, "index.js"), source);
  if (dual) writeFileSync(join(directory, "require.cjs"), 'exports.source = "wrong-require-export";');
}

function desktopFixture(t, layout = "official") {
  const root = mkdtempSync(join(tmpdir(), "spine-desktop-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profiles", "desktop");
  const plugin = join(profile, "node_modules", "dsh-live-compact");
  const adapter = join(plugin, "adapter.mjs");
  const resources = join(root, "resources");
  const bundled = layout === "flat"
    ? join(resources, "app.asar")
    : join(resources, "app.asar", "dsh");
  mkdirSync(plugin, { recursive: true });
  copyFileSync(new URL("../adapter.js", import.meta.url), adapter);
  const names = ["dsh-compaction-basic", "dsh-compaction", "dsh-llm", "schemastery"];
  if (layout !== "empty") {
    for (const name of names) writePackage(bundled, name, `export const source = "host:${name}";`, name !== "dsh-compaction");
    writeFileSync(join(bundled, "package.json"), "{}");
  }
  const host = join(bundled, "host.mjs");
  if (layout !== "empty") {
    writeFileSync(host, `export const modules = await Promise.all(${JSON.stringify(names.map(name => "@deepseek-ai/" + name))}.map(name => import(name)));`);
  }
  function probe(source, electron = true) {
    const electronVersion = electron
      ? 'Object.defineProperty(process.versions, "electron", { value: "44.7.0" });'
      : "";
    const script = `
      ${electronVersion}
      process.resourcesPath = ${JSON.stringify(resources)};
      const adapter = await import(${JSON.stringify(pathToFileURL(adapter).href)});
      const host = () => import(${JSON.stringify(pathToFileURL(host).href)});
      process.stdout.write(JSON.stringify(await (async () => { ${source} })()));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script],
      { cwd: root, encoding: "utf8" }));
  }
  return { root, resources, profile, bundled, probe };
}

test("Desktop can load the host's ESM packages when the profile has no peers", (t) => {
  const { probe } = desktopFixture(t);
  assert.deepEqual(probe(`
    const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
    const expected = (await host()).modules;
    return modules.map((module,index) => module === expected[index] && module.source);
  `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm", "host:schemastery"]);
});

test("Desktop retains host identity with profile peers present and surfaces host child errors", (t) => {
  const { profile, bundled, probe } = desktopFixture(t);
  writePackage(profile, "dsh-llm", 'export const source = "profile";');
  assert.ok(probe("return (await adapter.loadLlm()) === (await host()).modules[2];"));
  assert.equal(probe("return (await adapter.loadLlm()).source;", false), "profile");
  writePackage(profile, "dsh-compaction", 'export const source = "profile";');
  writePackage(bundled, "dsh-compaction", 'import "@deepseek-ai/spine-test-missing-child";');
  assert.match(probe(`
    try { await adapter.loadCompaction(); } catch (error) { return error.message; }
    return "";
  `), /spine-test-missing-child/);
  assert.equal(probe(`
    try { await adapter.loadBase(); } catch (error) { return error.code; }
    return "";
  `, false), "ERR_MODULE_NOT_FOUND");
});

test("Desktop falls back to flat app.asar root manifest when dsh/ is absent and stock engine is bundled (#83)", (t) => {
  const { resources, profile, probe } = desktopFixture(t, "flat");
  writePackage(profile, "dsh-llm", 'export const source = "profile";');
  assert.equal(probe("return adapter.desktopRuntimeManifest();"), join(resources, "app.asar", "package.json"));
  assert.deepEqual(probe(`
    const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm(), adapter.loadSchema()]);
    const expected = (await host()).modules;
    return modules.map((module, index) => module === expected[index] && module.source);
  `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm", "host:schemastery"]);
});

test("Desktop prefers official app.asar/dsh/package.json when both layouts exist (#83)", (t) => {
  const { resources, probe } = desktopFixture(t, "official");
  const asar = join(resources, "app.asar");
  writeFileSync(join(asar, "package.json"), "{}");
  writePackage(asar, "dsh-compaction-basic", 'export const source = "flat:wrong";', true);
  assert.equal(probe("return adapter.desktopRuntimeManifest();"), join(asar, "dsh", "package.json"));
  assert.equal(probe("return (await adapter.loadBase()).source;"), "host:dsh-compaction-basic");
});

test("Desktop ignores flat app.asar without bundled stock engine and non-file manifests, falling back to profile (#83)", (t) => {
  const { resources, profile, probe } = desktopFixture(t, "empty");
  const asar = join(resources, "app.asar");
  mkdirSync(join(asar, "dsh", "package.json"), { recursive: true });
  writeFileSync(join(asar, "package.json"), "{}");
  writePackage(profile, "dsh-compaction-basic", 'export const source = "profile:fallback";', true);
  assert.equal(probe("return adapter.desktopRuntimeManifest() ?? null;"), null);
  assert.equal(probe("return (await adapter.loadBase()).source;"), "profile:fallback");
  rmSync(join(profile, "node_modules", "@deepseek-ai", "dsh-compaction-basic"), { recursive: true, force: true });
  assert.equal(probe(`
    try { await adapter.loadBase(); return ""; } catch (error) { return error.code; }
  `), "ERR_MODULE_NOT_FOUND");
});

test("a failed engine import is visible before the loader constructs the shell", () => {
  const shell = new URL("../shell.js", import.meta.url);
  const source = `const result = await import(${JSON.stringify(shell.href)}); console.log(typeof result.default)`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    env: { ...process.env, SPINE_ENGINE_FAIL: "import" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
  assert.match(result.stderr, /spine: 引擎模块加载失败。.*engine import refused/);
});
