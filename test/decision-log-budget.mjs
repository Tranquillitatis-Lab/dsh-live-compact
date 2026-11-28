import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import * as shadow from "../shadow.js";

const home = mkdtempSync(join(tmpdir(), "spine-decision-budget-"));
process.env.DSH_HOME = home;
delete process.env.SPINE_SHADOW_DIR;
delete process.env.SPINE_SHADOW_SINGLE_PROCESS;
delete process.env.SPINE_SHADOW_MAX_BYTES;
delete process.env.SPINE_SHADOW_MAX_MB;

try {
  const root = shadow.shadowDirectory();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 3000; i++) {
    const id = i.toString(16).padStart(16, "0");
    writeFileSync(join(root, `raw-${id}.txt`), "fixture\n", { mode: 0o600 });
  }
  assert.equal(typeof shadow.getRotationScanCount, "function", "capacity scan counter missing");
  const before = shadow.getRotationScanCount();
  let protections = 0;
  for (let i = 0; i < 50; i++) {
    assert.ok(shadow.appendDecision(root, { phase: "test", i }, {
      protectPaths: () => { protections++; return []; },
    }));
  }
  const scans = shadow.getRotationScanCount() - before;
  assert.ok(scans >= 1 && scans <= 2, `50 decisions triggered ${scans} full scans`);
  assert.equal(protections, 0, "a decision with free space must not resolve protected paths");
  console.log(`decision log budget passed (${scans} full scan for 50 writes and 3000 files)`);

  const cap = shadow.shadowMaxBytes() * 2;
  let count = shadow.getRotationScanCount();
  assert.ok(shadow.appendDecision(root, { phase: "cap-changed" }, { cap }));
  assert.equal(shadow.getRotationScanCount(), ++count);

  const large = "x".repeat(132 * 1024);
  assert.ok(shadow.appendDecision(root, { phase: "byte-budget", large }, { cap }));
  assert.equal(shadow.getRotationScanCount(), count);
  assert.ok(shadow.appendDecision(root, { phase: "byte-budget", large }, { cap }));
  assert.equal(shadow.getRotationScanCount(), ++count);

  const read = fs.readdirSync;
  const now = performance.now();
  try {
    Object.defineProperty(performance, "now", { configurable: true, value: () => now + 30_000 });
    fs.readdirSync = () => { throw new Error("fixture incomplete scan"); };
    syncBuiltinESMExports();
    assert.equal(shadow.appendDecision(root, { phase: "scan-incomplete" }, { cap }), false);
    assert.equal(shadow.getRotationScanCount(), ++count, "expired window must attempt a scan");
  } finally {
    delete performance.now;
    fs.readdirSync = read;
    syncBuiltinESMExports();
  }
  assert.ok(shadow.appendDecision(root, { phase: "retry" }, { cap }));
  assert.equal(shadow.getRotationScanCount(), ++count, "failed scan cannot warm the window");

  renameSync(root, join(home, "old-shadow"));
  mkdirSync(root, { mode: 0o700 });
  assert.ok(shadow.appendDecision(root, { phase: "root-changed" }, { cap }));
  assert.equal(shadow.getRotationScanCount(), ++count);

  const keep = join(root, "raw-0000000000000001.txt");
  const drop = join(root, "raw-0000000000000002.txt");
  writeFileSync(keep, "kept");
  writeFileSync(drop, "x".repeat(200));
  assert.ok(shadow.appendDecision(root, { phase: "protect-on-delete" }, {
    cap: 190,
    protectPaths: () => { protections++; return [keep]; },
  }));
  assert.equal(protections, 1);
  assert.ok(existsSync(keep));
  assert.ok(!existsSync(drop));
} finally {
  rmSync(home, { force: true, recursive: true });
}
