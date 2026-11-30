import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const cli = fileURLToPath(new URL("../bin/dsh-live-compact.js", import.meta.url));
const file = "raw-0000000000000001.txt";

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "spine-cli-search-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const shadow = join(temp, "shadow");
  const one = join(shadow, "session-one");
  const two = join(shadow, "session-two");
  const outside = join(temp, "outside");
  for (const dir of [one, two, outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(one, file), `# spine-session session-one\nneedle ${"a".repeat(450)}\nNeedle-42\n`);
  writeFileSync(join(two, file), "# spine-session session-two\nneedle three\n");
  writeFileSync(join(outside, file), "# spine-session private\nneedle UNSAFE\n");
  if (process.platform !== "win32") {
    symlinkSync(outside, join(shadow, "symlink-session"));
    symlinkSync(join(outside, file), join(one, "raw-0000000000000002.txt"));
  }
  return {
    one,
    run: (...args) => spawnSync(process.execPath, [cli, "search", ...args], {
      env: { ...process.env, SPINE_SHADOW_DIR: shadow }, encoding: "utf8",
    }),
  };
}

function found(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
}

test("search returns a file, session, line and clipped keyword match", (t) => {
  const f = fixture(t);
  const [one, two] = found(f.run("needle"));
  assert.equal(one.file, join(f.one, file));
  assert.equal(one.sessionKey, "session-one");
  assert.equal(one.line, 2);
  assert.equal(one.text.length, 401);
  assert.match(one.text, /…$/);
  assert.equal(two.sessionKey, "session-two");
  assert.equal(found(f.run("needle")).length, 2, "symlinks must never produce hits");
});

test("search supports regex, ignore-case, limit, session and no hits", (t) => {
  const f = fixture(t);
  const rows = found(f.run("^needle-\\d+$", "--regex", "--ignore-case", "--session", "session-one"));
  assert.deepEqual(rows.map(({ line, text }) => [line, text]), [[3, "Needle-42"]]);
  assert.equal(found(f.run("needle", "--limit", "1", "--ignore-case")).length, 1);
  assert.deepEqual(found(f.run("none")), []);
  assert.deepEqual(found(f.run("needle", "--session", "symlink-session")), []);
});

test("search rejects missing patterns and invalid options", (t) => {
  const f = fixture(t);
  for (const [args, message] of [[[], /pattern is required/], [["q", "--regex", "--limit", "0"], /positive integer/],
    [["q", "--session", "../outside"], /invalid session/], [["[", "--regex"], /regular expression/i]]) {
    const result = f.run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});
