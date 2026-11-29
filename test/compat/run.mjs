import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2];
assert.ok(["41", "42", "rc12"].includes(mode), "expected compat mode 41, 42 or rc12");
const npm = process.env.npm_execpath;
assert.ok(npm, "run the fixture with the package.json test:compat script");
const project = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(project, "test", "compat", mode === "rc12" ? "41" : mode);
const host = mkdtempSync(join(tmpdir(), "dsh-compat-" + mode + "-"));
try {
  for (const file of ["package.json", "package-lock.json"]) cpSync(join(fixture, file), join(host, file));
  execFileSync(process.execPath, [npm, "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: host, stdio: "inherit" });
  const plugin = join(host, "plugin");
  mkdirSync(plugin);
  const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  for (const file of [...manifest.files, "package.json", "test"]) {
    cpSync(join(project, file), join(plugin, file), {
      recursive: true,
      filter: (path) => !["node_modules", ".tmp", "work"].includes(basename(path)),
    });
  }
  const gate = mode === "rc12" ? "compat-cordis-rc12.mjs" : "compat-cordis" + mode + ".mjs";
  execFileSync(process.execPath, [join(plugin, "test", gate)], { cwd: plugin, stdio: "inherit" });
} finally {
  rmSync(host, { recursive: true, force: true });
}
