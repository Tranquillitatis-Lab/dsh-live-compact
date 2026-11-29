import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { appendDecision, appendMaintenanceStatus, CUTS_NAME, DECISIONS_NAME, getDecisionWriteFailureCount, MAINTENANCE_NAME, STATS_NAME } from "../shadow.js";

const cli = fileURLToPath(new URL("../bin/dsh-live-compact.js", import.meta.url));
const timestamp = "2026-11-28T00:00:00.000Z";
const session = "fixture-private-session";
const operation = "fixture-private-operation";

function fixture(t, { result, cuts = 0, reason, mode = 0o700 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "spine-cli-status-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "compaction-spine", "shadow");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const start = { ts: timestamp, sid: session, operation, result: "started", cuts: 0 };
  const log = (name, values) => writeFileSync(join(dir, name), values.map((value) => JSON.stringify(value)).join("\n") + "\n");
  log(MAINTENANCE_NAME, [start, ...(result ? [{ ...start, result, cuts, reason,
    engine: "cloud", engineSource: "config", catalogReady: false }] : [])]);
  const privateTool = "PRIVATE_TOOL_RESULT_fadee1";
  const privateFields = ["provider-secret", "private-model", "private-detail"];
  log(DECISIONS_NAME, [{ ts: timestamp, sid: session, operation, phase: "engine", engine: "cloud",
    source: "config", catalogReady: false, provider: privateFields[0], model: privateFields[1],
    detail: privateFields[2], body: privateTool }, { phase: "shadow-access", code: "ESHADOWACCESS" },
    { phase: "cut-skip", reason: "no-legal-span", detail: "reaches-floor-card" },
    { phase: "catalog-load-failed", codes: ["esm:ERR_MODULE_NOT_FOUND", "package-entry:EMPTY_CATALOG", privateFields[2]] }]);
  log(CUTS_NAME, [{ sid: session, saved: 41, rewrite: 72, content: privateTool }]);
  writeFileSync(join(dir, STATS_NAME), JSON.stringify({ cuts, savedTokens: 41, rewriteTokens: 72 }));
  writeFileSync(join(dir, "raw-0000000000000001.txt"), privateTool);
  chmodSync(dir, mode);
  const env = { ...process.env, DSH_HOME: home };
  delete env.SPINE_SHADOW_DIR;
  return {
    dir, privateTool, privateFields,
    run: (...args) => {
      const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    },
  };
}

test("status shows running maintenance and the current engine", (t) => {
  const f = fixture(t);
  const out = f.run("status");
  assert.match(out, /^maintenance running$/m);
  assert.match(out, /^cuts 0$/m);
  assert.match(out, /^engine cloud$/m);
  assert.match(out, /^engineSource config$/m);
  assert.match(out, /^catalogReady false$/m);
  assert.match(out, /^ESHADOWACCESS 1$/m);
});

for (const [result, reason] of [["completed", "below-min-tokens"], ["deferred", "capture-catchup"], ["cancelled", "maintenance-aborted"]]) {
  test(`status shows ${result} with zero cuts and its reason`, (t) => {
    const out = fixture(t, { result, reason }).run("status");
    assert.match(out, new RegExp(`^maintenance ${result}$`, "m"));
    assert.match(out, /^cuts 0$/m);
    assert.match(out, new RegExp(`^reason ${reason}$`, "m"));
  });
}

test("status shows completed cuts and the observed POSIX mount mode", { skip: process.platform === "win32" }, (t) => {
  const out = fixture(t, { result: "completed", cuts: 2, mode: 0o777 }).run("status");
  assert.match(out, /^maintenance completed$/m);
  assert.match(out, /^cuts 2$/m);
  assert.match(out, /^shadow directory ESHADOWACCESS dir-mode 0777, expected 0700$/m);
});

test("report exports only redacted diagnostics and no raw backup text", (t) => {
  const f = fixture(t, { result: "completed", cuts: 2 });
  const out = f.run("report", "--redact");
  const report = JSON.parse(out);
  assert.equal(report.status.cuts, 2);
  assert.equal(report.stats.rewriteTokens, 72);
  assert.match(report.maintenance[0].session, /^sha256:[a-f0-9]{16}$/);
  assert.equal(report.maintenance[0].session, report.decisions[0].session);
  for (const key of ["provider", "model", "detail"]) assert.match(report.decisions[0][key], /^sha256:[a-f0-9]{16}$/);
  assert.equal(report.decisions[2].detail, "reaches-floor-card");
  assert.deepEqual(report.decisions[3].codes.slice(0, 2), ["esm:ERR_MODULE_NOT_FOUND", "package-entry:EMPTY_CATALOG"]);
  assert.match(report.decisions[3].codes[2], /^sha256:[a-f0-9]{16}$/);
  for (const secret of [f.privateTool, session, operation, ...f.privateFields]) assert.ok(!out.includes(secret), secret);
});

test("status reads the writer's failure count after contention for the stats lock", (t) => {
  const f = fixture(t);
  const lock = join(f.dir, "spine-stats.lock");
  const before = getDecisionWriteFailureCount();
  writeFileSync(lock, String(process.pid));
  assert.equal(appendDecision(f.dir, { phase: "busy" }), false);
  assert.equal(getDecisionWriteFailureCount(), before + 1);
  rmSync(lock);
  assert.equal(appendMaintenanceStatus(f.dir, { sid: session, operation, result: "completed", cuts: 0 }), true);
  assert.match(f.run("status"), new RegExp(`^decisionWriteFailures ${before + 1}$`, "m"));
});
