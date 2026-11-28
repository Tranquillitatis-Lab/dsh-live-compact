import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const versions = {
  "@deepseek-ai/cordis": "4.2.0-alpha.1",
  "@deepseek-ai/cordis-plugin-loader": "1.2.0-alpha.1",
  "@deepseek-ai/dsh-app-boot": "0.2.3-alpha.2",
  "@deepseek-ai/dsh-agent": "0.2.3-alpha.2",
  "@deepseek-ai/dsh-session-projection": "0.2.3-alpha.2",
  "@deepseek-ai/dsh-compaction": "0.2.3-alpha.2",
  "@deepseek-ai/dsh-compaction-basic": "0.2.3-alpha.2",
  "@deepseek-ai/dsh-llm": "0.2.3-alpha.2",
};
const mismatches = [];
for (const [name, expected] of Object.entries(versions)) {
  try {
    const { version } = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), "utf8"));
    if (version !== expected) mismatches.push(`${name}@${expected} (found ${version})`);
  } catch (error) {
    if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code)) throw error;
    mismatches.push(`${name}@${expected} (${error.code})`);
  }
}
if (mismatches.length) {
  console.log(`SKIP Cordis 4.2 / DSH alpha fixture unavailable: ${mismatches.join(", ")}`);
} else {
  const boot = "@deepseek-ai/dsh-app-boot";
  const { evaluatePluginCompatibility } = await import(boot);
  const semver = createRequire(require.resolve(boot))("semver");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const range = manifest.engines.dsh;
  for (const [name, dependency] of Object.entries(manifest.peerDependencies)) {
    if (name.startsWith("@deepseek-ai/dsh-")) assert.equal(dependency, range, name);
  }
  for (const [version, expected] of [
    ["0.2.0-rc.2", true], ["0.2.2-rc.5", true], ["0.2.3-alpha.2", true], ["0.2.3", true],
    ["0.3.0-alpha.1", false], ["0.3.0", false],
  ]) {
    assert.equal(semver.satisfies(version, range), expected, version);
    assert.equal(evaluatePluginCompatibility(manifest, {}, version) === undefined, expected, version);
    console.log(`${version} npm=${expected} dsh=${expected}`);
  }
  const result = spawnSync(process.execPath, ["--test", "test/adapter.test.mjs", "test/issue-74.mjs", "test/preset-group.test.mjs"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: "inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "alpha host activation, preset and lifecycle tests failed");
  console.log("Cordis 4.2.0-alpha.1 / DSH 0.2.3-alpha.2 compatibility gate passed");
}
