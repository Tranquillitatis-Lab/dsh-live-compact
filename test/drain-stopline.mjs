import assert from "node:assert/strict";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cutCrossesNewerCheckpoint, selectCutIndexes } from "../plan.js";
import { appendDecision, DECISIONS_NAME, drainRewrite, flushDrainStats, isPluginShadowName, readCutStats } from "../shadow.js";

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

test("decision append keeps complete UTF-8 records within its own budget", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-cap-"));
  const file = join(dir, DECISIONS_NAME);
  try {
    const detail = "寸".repeat(200000);
    assert.equal(appendDecision(dir, { phase: "first", detail }), true);
    const bytes = readFileSync(file);
    assert.equal(appendDecision(dir, { phase: "oversize", detail: detail + detail }), false);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(appendDecision(dir, { phase: "second", detail }), true);
    const log = readFileSync(file, "utf8");
    assert.ok(Buffer.byteLength(log) <= 1024 * 1024);
    const lines = log.trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(lines.map((row) => row.phase), ["second"]);
    assert.equal(lines[0].detail, detail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision logging requires exclusive ownership of its root transaction", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-exclusive-"));
  const log = join(dir, DECISIONS_NAME);
  try {
    const mock = t.mock.method(fs, "linkSync", () => {
      throw Object.assign(new Error("fixture without hardlink support"), { code: "ENOTSUP" });
    });
    syncBuiltinESMExports();
    try {
      assert.equal(appendDecision(dir, { phase: "linkless" }), false);
      assert.equal(existsSync(log), false);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal(appendDecision(dir, { phase: "owned-on-shared-root" }), true);
    const original = readFileSync(log);
    const lock = join(dir, ".spine-rotation.lock");
    const dead = JSON.stringify({ v: 1, pid: 99999999, id: "b".repeat(48) }) + "\n";
    writeFileSync(lock, dead, { mode: 0o600 });
    assert.equal(appendDecision(dir, { phase: "dead-holder-fence" }), false);
    assert.deepEqual(readFileSync(log), original);
    assert.equal(readFileSync(lock, "utf8"), dead);
    assert.equal(JSON.parse(original).phase, "owned-on-shared-root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotating a full decision log leaves headroom for subsequent appends", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-headroom-"));
  const log = join(dir, DECISIONS_NAME);
  try {
    const entry = JSON.stringify({ phase: "saved", detail: "a".repeat(8192) }) + "\n";
    const limit = 1024 * 1024;
    const count = Math.floor(limit / Buffer.byteLength(entry));
    writeFileSync(log, entry.repeat(count), { mode: 0o600 });
    const detail = "b".repeat(9000);
    assert.equal(appendDecision(dir, { phase: "first", detail }), true);
    const afterRotation = fs.statSync(log);
    assert.ok(afterRotation.size <= 768 * 1024);
    for (let n = 0; n < 24; ++n) {
      assert.equal(appendDecision(dir, { phase: "later", detail, n }), true);
      assert.equal(fs.statSync(log).ino, afterRotation.ino, "appended without another log replacement");
    }
    const rows = readFileSync(log, "utf8").trimEnd().split("\n").map(JSON.parse);
    assert.equal(rows.at(-1).n, 23);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision logs leave active and sibling backups untouched even above the backup budget", () => {
  const dir = mkdtempSync(join(tmpdir(), "spine-decision-backup-protect-"));
  const sibling = join(dir, "other-session");
  const previous = process.env.SPINE_SHADOW_MAX_BYTES;
  const paths = [
    [join(dir, "raw-0123456789abcdef.txt"), "r".repeat(150)],
    [join(dir, "cut-1-12345678.txt"), "c".repeat(150)],
    [join(sibling, "raw-fedcba9876543210.txt"), "s".repeat(150)],
  ];
  try {
    process.env.SPINE_SHADOW_MAX_BYTES = "200";
    mkdirSync(sibling);
    for (const [file, body] of paths) writeFileSync(file, body);
    for (let n = 0; n < 3; ++n) {
      assert.equal(appendDecision(dir, { phase: "probe", n }), true);
    }
    for (const [file, body] of paths) assert.equal(readFileSync(file, "utf8"), body);
    const rows = readFileSync(join(dir, DECISIONS_NAME), "utf8").trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(rows.map((row) => row.n), [0, 1, 2]);
  } finally {
    if (previous === undefined) delete process.env.SPINE_SHADOW_MAX_BYTES;
    else process.env.SPINE_SHADOW_MAX_BYTES = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stats recovers a dead-PID lock and decisions are excluded from backup rotation", () => {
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

test("decision append is coordinated with the shadow root transaction", () => {
  const source = readFileSync(new URL("../shadow.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export function appendDecision"), source.indexOf("export function readCutStats"));
  assert.match(body, /withShadowRoot\(dir/);
  assert.match(body, /appendBoundedLog\(/);
  const append = source.slice(source.indexOf("function appendBoundedLog("), source.indexOf("export function appendMaintenanceStatus("));
  assert.match(append, /O_NOFOLLOW/);
  assert.match(append, /fstatSync\(fd/);
  assert.match(append, /verifyLogFile/);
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
