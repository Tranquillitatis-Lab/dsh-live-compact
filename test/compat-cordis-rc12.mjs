import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { rootContext } from "../adapter.js";

const require = createRequire(import.meta.url);
const { version } = JSON.parse(readFileSync(require.resolve("cordis/package.json"), "utf8"));
assert.equal(version, "4.0.0-rc.12", "compat gate requires the community Cordis rc.12 core");
const { Context } = await import("cordis");
const ctx = new Context();
assert.equal(rootContext(ctx), ctx);
await ctx.plugin((child) => {
  assert.throws(() => child.root, /root/);
  assert.equal(rootContext(child), ctx);
}).await();
const check = spawnSync(process.execPath, ["--test", "test/adapter.test.mjs", "test/issue-74.mjs"], {
  cwd: fileURLToPath(new URL("../", import.meta.url)),
  env: { ...process.env, SPINE_TEST_CORDIS_RC12: "1" }, stdio: "inherit",
});
if (check.error) throw check.error;
assert.equal(check.status, 0, "rc.12 proxy lifecycle fixtures failed");
console.log("Cordis 4.0.0-rc.12 proxy compatibility gate passed");
