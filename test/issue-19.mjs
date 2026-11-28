import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Session } from "@deepseek-ai/dsh-session";
import { selectNewestChunk } from "../index.js";
import { DEFAULTS } from "../settings.js";
import { cutCrossesNewerCheckpoint, cutLongReadRound, indexToolCalls, keptToolRounds, selectCutIndexes } from "../plan.js";
import { DECISIONS_NAME, drainRewrite } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

const indexSource = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const user = (tokens = 100) => ({ type: "user", tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const round = (tokens) => ({ type: "tool", tokens, checkpoint: false, balancedAfter: true, balancedBefore: true });
const card = () => ({ type: "other", tokens: 200, checkpoint: true, balancedAfter: true, balancedBefore: true });

test("issue 19 constants stay on the published lines", () => {
  assert.equal(DEFAULTS.bigGate, 650000);
  assert.equal(DEFAULTS.chunkMin, 1000);
  assert.equal(DEFAULTS.keepRoundTokens, 32000);
  assert.match(indexSource, /const URGENT_TOKENS = 48000/);
  assert.match(indexSource, /const MAX_TAIL = 2200/);
  assert.equal(indexSource.includes("SPINE_MAX_TOKENS"), false);
});

test("a long read is not kept for three rounds", () => {
  const events = [
    { type: "other", toolCalls: 1 },
    { type: "tool", longRead: true },
    { type: "other", toolCalls: 1 },
    { type: "tool" },
  ];
  const kept = keptToolRounds(events, 3);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].end, 3);
});

test("a long read cut stays inside its round and still cuts an oversized round", () => {
  const kept = [
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 40, balancedBefore: false, balancedAfter: true },
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 40, balancedBefore: false, balancedAfter: true },
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 40, balancedBefore: false, balancedAfter: true },
  ];
  const old = [
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 1800, balancedBefore: false, balancedAfter: true },
  ];
  const longRead = [
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 1600, balancedBefore: false, balancedAfter: true },
  ];
  const items = [...old, ...kept, ...longRead];
  const start = old.length + kept.length;
  const picked = cutLongReadRound(items, start, items.length - 1, {
    engine: "cloud",
    chunkMin: 1000,
    chunkMax: 32000,
    pointerMax: 32000,
  });
  assert.equal(picked.start, start);
  assert.equal(picked.end, items.length - 1);
  assert.equal(picked.start > old.length + kept.length - 1, true);

  const huge = [
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 32000, balancedBefore: false, balancedAfter: false },
    { type: "tool", tokens: 32000, balancedBefore: false, balancedAfter: true },
  ];
  const oversized = cutLongReadRound(huge, 0, huge.length - 1, {
    engine: "cloud",
    chunkMin: 1000,
    chunkMax: 32000,
    pointerMax: 32000,
  });
  assert.equal(oversized.pointerOnly, true);
  assert.equal(oversized.start >= 1, true);
  assert.equal(oversized.end, oversized.start);
});

test("a long read inside a multi-tool round is not kept", () => {
  const events = [
    { type: "other", toolCalls: 2 },
    { type: "tool", longRead: true },
    { type: "tool" },
    { type: "other", toolCalls: 1 },
    { type: "tool" },
  ];
  const kept = keptToolRounds(events, 3);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].end, 4);
});

test("retained rounds restart after the newest checkpoint", () => {
  const events = [
    { type: "other", checkpoint: false, toolCalls: 1 }, { type: "tool" },
    { type: "other", checkpoint: true },
    { type: "other", checkpoint: false, toolCalls: 1 }, { type: "tool" },
    { type: "other", checkpoint: false, toolCalls: 1 }, { type: "tool" },
  ];
  assert.deepEqual(keptToolRounds(events, 3, 2), [{ start: 3, end: 4 }, { start: 5, end: 6 }]);
});

test("ordinary fallback is not rejected by the long-read bound", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.js", import.meta.url)), "utf8");
  assert.match(source, /const candidates = \[\]/);
  assert.match(source, /const evaluateCandidate =/);
  assert.match(source, /forceLongRead/);
  assert.equal(source.includes("return selectNewestChunk(session, measurement, key, { ...context, forceLongRead: true });"), false);
  const old = selectCutIndexes([
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 1800, balancedBefore: false, balancedAfter: true },
  ], { engine: "cloud", drain: true, chunkMin: 1000, chunkMax: 32000, maxEnd: 1 });
  assert.equal(old.start, 0);
  assert.equal(old.end, 1);
  const blocked = cutLongReadRound([
    { type: "assistant", tokens: 16, balancedBefore: true, balancedAfter: false },
    { type: "tool", tokens: 20000, balancedBefore: false, balancedAfter: false },
    { type: "tool", tokens: 20000, balancedBefore: false, balancedAfter: true },
  ], 0, 2, { engine: "cloud", chunkMin: 1000, chunkMax: 32000, pointerMax: 32000 });
  assert.equal(blocked, null);
});

test("issue 19 drain does not cut left of a newer checkpoint", () => {
  const items = [user(), round(200000), card(), user(), round(8000), user(), round(100), round(100), round(100)];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 240000, maxEnd: 4 });
  assert.equal(cut.start > 2, true);
  assert.equal(cutCrossesNewerCheckpoint(items, cut.end), false);
  assert.equal(selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 240000, maxEnd: 1 }), null);
});

function selection(f, options = {}, measurement = f.measure()) {
  const rejected = [];
  const chunk = selectNewestChunk(f.session, measurement, f.session.id, {
    engine: "local", totalTokens: measurement.totalTokens, calls: indexToolCalls(f.session.snapshotEvents()),
    ...options, onReject: (code) => rejected.push(code),
  });
  return { chunk, rejected };
}

test("#19 a checkpoint defers a long read until the retained rounds move right", () => {
  const f = fixture({ long: { name: "shell", tokens: 30 } });
  const checkpoint = f.user("Spine extract. Prior card.", { kind: "spine-checkpoint", compactionId: "prior-card" });
  f.round("early-normal", { tokens: 30 });
  const [call, result] = f.round("deferred-read", { name: "read", tokens: 3500, text: "INFO file rows\n".repeat(200) });
  f.round("normal-1", { tokens: 30 });
  assert.deepEqual(selection(f), { chunk: null, rejected: ["reaches-floor-card"] });

  f.round("normal-2", { tokens: 30 });
  f.round("normal-3", { tokens: 30 });
  const { chunk, rejected } = selection(f);
  assert.ok(chunk && chunk.start > checkpoint && chunk.start <= call && chunk.end >= result);
  assert.deepEqual(rejected, []);
});

test("selection diagnostics identify mismatch, token budget, eligibility and rejected candidates", () => {
  const ordinary = fixture({ long: { name: "shell", tokens: 3000 } });
  const short = fixture({ long: { name: "shell", tokens: 250 } });
  const failed = fixture({ long: { name: "shell", tokens: 40000, isError: true } });
  assert.deepEqual(selection(ordinary, {}, { nodes: [] }), { chunk: null, rejected: ["empty-or-mismatch"] });
  assert.deepEqual(selection(short), { chunk: null, rejected: ["below-chunk-min"] });
  assert.deepEqual(selection(ordinary, { engine: "cloud" }), { chunk: null, rejected: ["no-eligible-span"] });
  assert.deepEqual(selection(failed), { chunk: null, rejected: ["candidate-rejected"] });
});

test("selection reports that the kept rounds leave no reserved cut end", () => {
  const source = fixture({ long: { name: "shell", tokens: 30 } });
  const session = Session.create("fixture-no-reserved-end");
  const nodes = source.rounds[0].map((seq) => {
    const event = source.session.eventAt(seq);
    return { seq: session.append(event.type, event.data, { surfaceOp: "append" }).seq, tokens: source.prices.get(seq) };
  });
  assert.deepEqual(selection({ session, measure: () => ({ nodes, totalTokens: 50 }) }),
    { chunk: null, rejected: ["no-reserved-end"] });
});

test("maintenance adds the selection subreason to its single existing cut-skip decision", async (t) => {
  const h = runtime(t);
  const { engine } = h.engine();
  const f = h.use(fixture({ totalTokens: 31000, long: { name: "shell", tokens: 250 } }));
  assert.equal(await engine.finishTurn(f.agent()), true);
  const skip = readFileSync(join(h.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse)
    .filter((row) => row.phase === "cut-skip");
  assert.equal(skip.length, 1);
  assert.equal(skip[0].reason, "no-legal-span");
  assert.equal(skip[0].detail, "below-chunk-min");
});

test("issue 19 four drain cuts charge rewrite once, not four tails", () => {
  const notes = [0, 1, 2, 3].map((index) => ({
    kind: "cut",
    saved: 7800,
    afterPrefix: 210000 - index * 7800,
  }));
  const once = drainRewrite(notes);
  const inflated = notes.reduce((sum, note) => sum + note.afterPrefix, 0);
  assert.equal(once, 210000 - 7800 * 3);
  assert.equal(once < inflated / 2, true);
});

test("issue 19 drain loop does not rescan the log or remeasure at the top", () => {
  const loop = indexSource.slice(indexSource.indexOf("for (let pass = 0; pass < 8; pass += 1)"));
  const body = loop.slice(0, loop.indexOf("state.turnBase"));
  assert.equal(body.includes("snapshotEvents"), false);
  assert.equal(body.includes("collectJobs(agent.session"), false);
  assert.equal(body.includes("this.ctx.tokenMeter.measure(agent.session);\n          if (drain"), false);
});
