import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDecision, DECISIONS_NAME, getRotationScanCount, shadowDirectory } from "../shadow.js";

const home = mkdtempSync(join(tmpdir(), "spine-decision-budget-"));
process.env.DSH_HOME = home;
delete process.env.SPINE_SHADOW_DIR;
delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
delete process.env.SPINE_SHADOW_MAX_BYTES;
delete process.env.SPINE_SHADOW_MAX_MB;

try {
  const root = shadowDirectory();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 3000; i++) {
    const id = i.toString(16).padStart(16, "0");
    writeFileSync(join(root, `raw-${id}.txt`), "fixture\n", { mode: 0o600 });
  }
  const before = getRotationScanCount();
  for (let i = 0; i < 50; i++) assert.ok(appendDecision(root, { phase: "test", i }));
  const scans = getRotationScanCount() - before;
  assert.equal(scans, 0, `50 decisions triggered ${scans} full scans`);
  const retained = readFileSync(join(root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(retained.map((row) => row.i), Array.from({ length: 50 }, (_, i) => i));
  console.log("decision log budget passed (0 full scans for 50 writes and 3000 files)");
} finally {
  rmSync(home, { force: true, recursive: true });
}
