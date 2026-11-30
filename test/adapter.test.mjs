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

function writePackage(root, name, source) {
  const directory = join(root, "node_modules", "@deepseek-ai", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: `@deepseek-ai/${name}`,
    type: "module",
    exports: { ".": { default: "./index.js" } },
  }));
  writeFileSync(join(directory, "index.js"), source);
}

function desktopFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "spine-desktop-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profiles", "desktop");
  const plugin = join(profile, "node_modules", "dsh-live-compact");
  const adapter = join(plugin, "adapter.mjs");
  const resources = join(root, "resources");
  const bundled = join(resources, "app.asar", "dsh");
  mkdirSync(plugin, { recursive: true });
  copyFileSync(new URL("../adapter.js", import.meta.url), adapter);
  for (const name of ["dsh-compaction-basic", "dsh-compaction", "dsh-llm"]) {
    writePackage(bundled, name, `export const source = "host:${name}";`);
  }
  function probe(source, electron = true) {
    const electronVersion = electron
      ? 'Object.defineProperty(process.versions, "electron", { value: "44.7.0" });'
      : "";
    const script = `
      ${electronVersion}
      process.resourcesPath = ${JSON.stringify(resources)};
      const adapter = await import(${JSON.stringify(pathToFileURL(adapter).href)});
      process.stdout.write(JSON.stringify(await (async () => { ${source} })()));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script],
      { cwd: root, encoding: "utf8" }));
  }
  return { profile, probe };
}

test("Desktop can load the host's ESM packages when the profile has no peers", (t) => {
  const { probe } = desktopFixture(t);
  assert.deepEqual(probe(`
    const modules = await Promise.all([adapter.loadBase(), adapter.loadCompaction(), adapter.loadLlm()]);
    return modules.map((module) => module.source);
  `), ["host:dsh-compaction-basic", "host:dsh-compaction", "host:dsh-llm"]);
});

test("Desktop keeps ordinary peer resolution and surfaces missing transitive packages", (t) => {
  const { profile, probe } = desktopFixture(t);
  writePackage(profile, "dsh-llm", 'export const source = "profile";');
  writePackage(profile, "dsh-compaction", 'import "@deepseek-ai/spine-test-missing-child";');
  assert.equal(probe("return (await adapter.loadLlm()).source;"), "profile");
  assert.match(probe(`
    try { await adapter.loadCompaction(); } catch (error) { return error.message; }
    return "";
  `), /spine-test-missing-child/);
  assert.equal(probe(`
    try { await adapter.loadBase(); } catch (error) { return error.code; }
    return "";
  `, false), "ERR_MODULE_NOT_FOUND");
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
