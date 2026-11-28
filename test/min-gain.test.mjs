import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DECISIONS_NAME } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

const run = async (t, config, totalTokens = 24000, fallback) => {
  const host = runtime(t);
  if (fallback !== undefined) process.env.SPINE_MIN_GAIN_RATIO = String(fallback);
  const { engine } = host.engine(config);
  const turn = host.use(fixture({ totalTokens }));
  host.capture(engine, turn);
  await engine.finishTurn(turn.agent());
  const rows = readFileSync(join(host.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(host.warnings.length, 0, host.warnings.join("\n"));
  return { cuts: turn.summaries().length, skipped: rows.find((row) => row.reason === "low-gain") };
};

test("first-cut gain gate stays off by default", async (t) => {
  assert.deepEqual(await run(t, {}), { cuts: 1, skipped: undefined });
});

test("opt-in gain gate skips a low-gain first cut and records its estimate", async (t) => {
  const { cuts, skipped } = await run(t, { minGainRatio: 20 });
  assert.equal(cuts, 0);
  assert.equal(skipped.phase, "cut-skip");
  assert.ok(skipped.saved > 0 && skipped.rewrite > 0 && skipped.saved / skipped.rewrite < 20);
});

test("urgent maintenance still cuts", async (t) => {
  assert.deepEqual(await run(t, { minGainRatio: 20 }, 50000), { cuts: 1, skipped: undefined });
});

test("an explicit config value overrides the environment", async (t) => {
  assert.deepEqual(await run(t, { minGainRatio: 0 }, 24000, 20), { cuts: 1, skipped: undefined });
});
