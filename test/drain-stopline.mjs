import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cutCrossesNewerCheckpoint, selectCutIndexes } from "../plan.js";
import { appendDecision, DECISIONS_NAME, drainRewrite, flushDrainStats, getRotationScanCount, isPluginShadowName, readCutStats } from "../shadow.js";

const user = (tokens = 100) => ({ type: "user", tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const round = (tokens, type = "tool") => ({ type, tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const card = (tokens = 200) => ({ type: "other", tokens, checkpoint: true, balancedAfter: true, balancedBefore: true });

test("walkOffTail stops at a checkpoint and does not cut older history", () => {
  const items = [
    user(),
    round(20000),
    card(),
    user(),
    round(8000),
    user(),
    round(100),
    round(100),
    round(100),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 200000, maxEnd: 4 });
  assert.equal(cut.start > 2, true);
  assert.equal(cut.end, 4);
  assert.equal(cutCrossesNewerCheckpoint(items, cut.end), false);
});

test("a maxEnd left of a newer checkpoint is not a cut", () => {
  const items = [
    user(),
    round(20000),
    card(),
    user(),
    round(8000),
  ];
  assert.equal(selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 200000, maxEnd: 1 }), null);
});

test("drain batch charges rewrite once", () => {
  const notes = [
    { kind: "cut", saved: 8000, afterPrefix: 200000 },
    { kind: "cut", saved: 7000, afterPrefix: 190000 },
    { kind: "cut", saved: 6000, afterPrefix: 180000 },
    { kind: "cut", saved: 5000, afterPrefix: 170000 },
  ];
  assert.equal(drainRewrite(notes), 200000 - 18000);
  const dir = mkdtempSync(join(tmpdir(), "spine-drain-"));
  try {
    flushDrainStats(dir, notes, { sid: "s", drain: true });
    const stats = readCutStats(dir);
    assert.equal(stats.cuts, 4);
    assert.equal(stats.drains, 1);
    assert.equal(stats.savedTokens, 26000);
    assert.equal(stats.rewriteTokens, 182000);
    const lines = readFileSync(join(dir, "spine-cuts.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 4);
    const parsed = lines.map((line) => JSON.parse(line));
    assert.equal(parsed.filter((line) => line.rewriteCharged > 0).length, 1);
    assert.equal(parsed.some((line) => JSON.stringify(line).includes("必须")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maintenance decisions append only inside an existing shadow directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decisions-"));
  const missing = join(dir, "missing");
  try {
    assert.equal(appendDecision(missing, { phase: "engine", engine: "cloud" }), false);
    assert.equal(appendDecision(dir, { sid: "s", phase: "cut-skip", reason: "no-legal-span" }), true);
    const line = JSON.parse(readFileSync(join(dir, "spine-decisions.jsonl"), "utf8"));
    assert.equal(line.v, 1);
    assert.equal(line.sid, "s");
    assert.equal(line.reason, "no-legal-span");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision log retains only complete recent rows at its independent 1 MiB limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-cap-"));
  const file = join(dir, DECISIONS_NAME);
  const detail = "终".repeat(70_000);
  try {
    for (let i = 0; i < 6; i++) assert.equal(appendDecision(dir, { phase: "cap", i, detail }), true);
    const info = statSync(file);
    assert.ok(info.size <= 1024 * 1024);
    if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o600);
    const rows = readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(rows.map((row) => row.i), [2, 3, 4, 5]);
    assert.ok(rows.every((row) => row.detail === detail));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [type, filename] of [["raw", "raw-0123456789abcdef.txt"], ["card", "cut-1-12345678.txt"]]) {
  test(`decision append never deletes ${type} files when the body quota is full`, () => {
    const dir = mkdtempSync(join(tmpdir(), "spine-decision-body-protect-"));
    const file = join(dir, filename);
    const previous = process.env.SPINE_SHADOW_MAX_BYTES;
    try {
      process.env.SPINE_SHADOW_MAX_BYTES = "200";
      const body = "r".repeat(201);
      writeFileSync(file, body);
      assert.equal(appendDecision(dir, { phase: `keep-${type}` }), true);
      assert.equal(existsSync(file), true);
      assert.equal(readFileSync(file, "utf8"), body);
    } finally {
      if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
      else process.env.SPINE_SHADOW_MAX_BYTES = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("shared decision appends never scan the body capacity", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-decision-shared-cap-"));
  const sibling = join(root, "sibling");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  try {
    mkdirSync(sibling);
    writeFileSync(join(sibling, "owner"), String(process.pid));
    process.env.SPINE_SHADOW_MAX_BYTES = "256";
    const scans = getRotationScanCount();
    assert.equal(appendDecision(root, { sid: "first", phase: "before-sibling" }), true);
    const body = join(sibling, "raw-0123456789abcdef.txt");
    writeFileSync(body, "r".repeat(400));
    assert.equal(appendDecision(root, { sid: "first", phase: "after-sibling" }), true);
    assert.equal(getRotationScanCount(), scans);
    assert.equal(readFileSync(body, "utf8"), "r".repeat(400));
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stats recovers a dead-PID lock and decision logs are outside body quota", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-stats-lock-"));
  try {
    writeFileSync(join(dir, "spine-stats.lock"), "99999999");
    flushDrainStats(dir, [{ kind: "cut", saved: 4200, afterPrefix: 10000 }], { sid: "s1", drain: true });
    assert.equal(readCutStats(dir).cuts, 1);
    assert.equal(isPluginShadowName(DECISIONS_NAME), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stats recovers a stale empty legacy lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-stats-empty-lock-"));
  const lock = join(dir, "spine-stats.lock");
  try {
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 5000);
    utimesSync(lock, old, old);
    flushDrainStats(dir, [{ kind: "cut", saved: 1800, afterPrefix: 9000 }], { sid: "s2", drain: true });
    assert.equal(readCutStats(dir).cuts, 1);
    assert.equal(existsSync(lock), false, "legacy lock is removed after recovery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision append uses the stats lock and verifies the log descriptor", () => {
  const source = readFileSync(new URL("../shadow.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export function appendDecision"), source.indexOf("export function readCutStats"));
  const bounded = source.slice(source.indexOf("function appendBoundedLog"), source.indexOf("export function appendMaintenanceStatus"));
  assert.match(body, /withCutStatsLock\(dir/);
  assert.match(body, /appendBoundedLog\(/);
  assert.doesNotMatch(body, /withShadowRoot|rotateShadowLocked/);
  assert.match(bounded, /O_NOFOLLOW/);
  assert.match(bounded, /fstatSync\(fd/);
});

test("decision append rejects symlink and hardlink targets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-links-"));
  const outside = join(dir, "outside.jsonl");
  const target = join(dir, DECISIONS_NAME);
  try {
    writeFileSync(outside, "outside\n");
    if (process.platform !== "win32") {
      symlinkSync(outside, target);
      assert.equal(appendDecision(dir, { phase: "symlink" }), false);
      rmSync(target);
    }
    linkSync(outside, target);
    assert.equal(appendDecision(dir, { phase: "hardlink" }), false);
    assert.equal(readFileSync(outside, "utf8"), "outside\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
