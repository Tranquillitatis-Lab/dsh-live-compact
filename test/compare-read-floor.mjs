// Run explicitly with node --test test/compare-read-floor.mjs. No live model or provider calls.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers/hybrid.mjs";

// Use equal-sized files. Probe a single interior line, the complete body, or no further evidence.
const line = "header ".repeat(28) + "abc";
const document = Array.from({ length: 260 }, (_, i) => i === 119 ? "PIN" + line.slice(3) : line).join("\n").slice(0, -31);
const targetLine = 120;

async function replay(t, window, training, need, enabled) {
  if (enabled) process.env.SPINE_ADAPTIVE_READ_FLOOR = "1";
  else delete process.env.SPINE_ADAPTIVE_READ_FLOOR;
  const x = await setup(t, { penroPreset: "latest", billingMode: "auto", localCut: false, stageFold: false });
  const opts = { provider: "fixture", model: "gpt-5.4", contextWindow: window, maxTokens: 0 };
  Object.assign(x.agent.options, opts);
  x.begin("row\n".repeat(90000 - 8));
  x.notice(opts);
  const c = x.controller();
  const used = () => x.meter.measure(x.session).totalTokens;
  const tick = () => c.observe({ type: "assistant/message", data: {
    usage: { inputTokens: used(), outputTokens: 100, cacheReadTokens: 0 },
    message: { source: opts, content: [] },
  } }, x.session);
  const stats = { kept: 0, rereads: 0, verified: 0 };
  assert.equal(Boolean(c.readTrial), enabled);
  assert.equal(c.estimate(document), 13000);
  for (let i = 0; i < 12; i++) {
    if (i === 8) {
      x.end();
      x.begin("Check the next four documents.");
      c.observe({ type: "turn/start", data: { turn: 2 } }, x.session);
      if (enabled) assert.equal(c.readTrial.outcomes.length, 8);
      stats.start = used();
    }
    tick();
    const id = "book-" + i;
    const args = { path: id + ".txt" };
    const exec = { agent: x.agent, name: "read", callId: id, arguments: args, signal: x.signal };
    const content = [{ type: "text", text: document }];
    const result = await x.tools.ctx.waterfall("tools/post-execute", exec,
      { content, isError: false }, async () => ({ kind: "accept" }));
    const shown = (result.content ?? content).map(b => b.text).join("\n");
    x.round(id, shown, "read", args);
    const inline = shown === document;
    if (i < 8) assert.equal(inline, false);
    else if (inline) stats.kept++;
    const request = i < 8 ? training : need;
    if (request === "none") continue;
    const full = request === "full";
    const parts = [];
    if (!inline) {
      const target = "ingress:" + id + (full ? "" : `#L${targetLine}-L${targetLine}`);
      let offset = full ? 1 : targetLine;
      while (offset != null) {
        tick();
        const call = { action: "read", target, offset, limit: 500 };
        const page = await x.context(call);
        assert.ok(page.lines.length && !page.nextColumn);
        assert.ok(page.nextOffset == null || page.nextOffset > offset);
        for (const row of page.lines) parts.push(row.text);
        x.round(`recall-${i}-${offset}`, JSON.stringify(page), "live_compact_context", call);
        offset = page.nextOffset;
        if (i >= 8) stats.rereads++;
      }
    }
    if (full) assert.equal((inline ? shown : parts.join("\n")) === document, true);
    else assert.ok((inline ? shown : parts[0]).includes("PIN"));
    if (i >= 8) stats.verified++;
  }
  stats.growth = used() - stats.start;
  assert.ok(used() < c.policy.cfg.usableWindow - c.brakingMargin);
  return stats;
}

for (const window of [275000, 1000000]) {
  for (const [training, need] of [["line", "line"], ["line", "none"], ["none", "line"], ["line", "full"]]) {
    test(`read protection: ${window}, train=${training}, need=${need}`, async t => {
      const old = process.env.SPINE_ADAPTIVE_READ_FLOOR;
      t.after(() => {
        if (old === undefined) delete process.env.SPINE_ADAPTIVE_READ_FLOOR;
        else process.env.SPINE_ADAPTIVE_READ_FLOOR = old;
      });
      const control = await replay(t, window, training, need, false);
      const trial = await replay(t, window, training, need, true);
      assert.equal(control.start, trial.start);
      assert.equal(control.verified, trial.verified);
      assert.equal(control.kept, 0);
      if (training === "none") assert.equal(trial.kept, 0);
      console.log("PAIRED", JSON.stringify({ window, training, need, control, trial }));
    });
  }
}
