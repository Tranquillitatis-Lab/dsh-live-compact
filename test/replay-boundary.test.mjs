import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage } from "@deepseek-ai/dsh-llm";
import * as compact from "dsh-live-compact/engine";
import { outerCall, setup } from "./helpers/hybrid.mjs";

const route = { provider: "openai-responses", model: "gpt-6.3" };

// Synthetic opaque item, not credentials or a live model response.
function source(blocks) {
  return { ...route, replayState: {
    response: { kind: "pi-ai", version: 2, api: "openai-responses", ...route, stopReason: "stop" }, blocks,
  } };
}

async function fixture(t, config = {}) {
  const x = await setup(t, { appendOnlyReasoningGuard: "auto", ...config });
  Object.assign(x.agent.options, route);
  x.begin("original request");
  x.append("request/context", { ...route, contextWindow: 40000 });
  const old = x.round("earlier", "private prefix evidence\n".repeat(1300));
  const pair = x.nextStep();
  x.append("step/start", pair);
  const opaque = x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source: source([{ type: "reasoning", thinkingSignature: JSON.stringify({ type: "reasoning", encrypted_content: "fixture" }) }]),
    content: [{ type: "reasoning", text: "" }],
  }) }, { surfaceOp: "append" });
  x.append("step/end", pair);
  x.end();
  x.begin("start independent work");
  const keepThroughSeq = x.session.surface.nodes.at(-1);
  const prefix = structuredClone(x.session.deriveMessages());
  const send = (extra = {}) => x.notice({
    ...route, contextWindow: 40000, messages: x.session.deriveMessages(), ...extra,
  });
  const verify = () => {
    const sent = send();
    assert.deepEqual(sent.messages.slice(0, prefix.length), prefix);
    assert.equal(sent.messages.filter(m => m.source?.replayState?.blocks?.some(b => b.type === "reasoning")).length, 1);
    assert.ok(x.session.surface.nodes.includes(old.seq));
    assert.ok(x.session.surface.nodes.includes(opaque.seq));
  };
  const bind = (confirm = scope => ({ scope, keepThroughSeq, allowNotice: true })) => {
    const remove = compact.registerReplayBoundary(x.agent, route, confirm);
    t.after(remove);
    return remove;
  };
  return { ...x, keepThroughSeq, old, opaque, send, verify, bind };
}

function work(x) {
  for (let i = 0; i < 15; i++) x.round("recent" + i, "editable evidence " + i + "\n" + "healthy log\n".repeat(1300));
  x.end();
  x.capture();
}

test("encrypted prefix: no host confirmation means no L2 or L3", async t => {
  const x = await fixture(t);
  work(x);
  const before = x.session.seq;
  x.send();
  assert.equal(x.controller().grant, null);
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), false);
  assert.equal(x.session.seq, before);
  x.verify();
});

test("L2 selects only a confirmed suffix; the next request preserves the encrypted prefix", async t => {
  const x = await fixture(t);
  work(x);
  x.bind();
  assert.equal(x.engine.appendOnlyGuard(x.agent), true);
  x.send();
  const before = x.meter.measure(x.session).totalTokens;
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const cuts = x.session.snapshotEvents().filter(e => e.data?.source?.kind === "spine-checkpoint");
  assert.equal(cuts.length, 1);
  assert.ok(cuts[0].surfaceOp.startSeq > x.keepThroughSeq);
  assert.ok(x.meter.measure(x.session).totalTokens < before);
  const page = await x.context({ action: "read", target: "cut:" + cuts[0].data.source.compactionId });
  assert.ok(page.totalLines > 1);
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), false);
  x.verify();
});

async function foldCase(t, confirm) {
  const x = await fixture(t);
  work(x);
  x.begin("continue");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "ok");
  x.remove = x.bind(confirm && (scope => confirm(scope, x)));
  const sent = x.send();
  assert.equal(sent.messages.at(-1).source?.kind, "live-compact-notice");
  const ids = [...x.controller().grant.allowed];
  assert.ok(ids.length);
  const earlier = (await x.context({ action: "find", queries: ["private prefix evidence"] })).matches[0].id;
  assert.ok(!ids.includes(earlier));
  const args = { action: "fold", changes: [{ start_id: ids[0], text: "One build completed." }] };
  return { ...x, args, earlier };
}

test("L3 authorizes only complete suffix groups and leaves old replay state on the next request", async t => {
  const x = await foldCase(t);
  const outer = outerCall(x);
  const result = await x.context(x.args, outer.exec);
  outer.finish();
  const card = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-fold");
  assert.ok(card.surfaceOp.startSeq > x.keepThroughSeq);
  const page = await x.context({ action: "read", target: result.folded[0], query: "editable evidence" });
  assert.ok(page.lines.length);
  x.verify();
});

test("an arbitrary tool argument cannot reach across the boundary", async t => {
  const x = await foldCase(t);
  const outer = outerCall(x);
  const before = x.session.seq;
  await assert.rejects(x.context({ action: "fold", changes: [{ start_id: x.earlier, text: "forbidden" }] }, outer.exec),
    /Protected or stale range/);
  assert.equal(x.session.seq, before);
  outer.finish();
});

test("new reasoning on the fold call itself protects the preceding work", async t => {
  const x = await foldCase(t);
  const pair = x.nextStep(), callId = "do-fold";
  const call = { name: "live_compact_context", arguments: JSON.stringify(x.args) };
  x.append("step/start", pair);
  x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source: source([{ type: "reasoning", thinkingSignature: "new-opaque-item" }, { type: "tool-call" }]),
    content: [{ type: "reasoning", text: "" }, { type: "tool-call", id: callId, ...call }],
  }) }, { surfaceOp: "append" });
  x.append("tool/call", { ...pair, callId, ...call });
  const before = x.session.seq;
  await assert.rejects(x.context(x.args, { callId }), /Append-only/);
  assert.equal(x.controller().grant, null);
  assert.equal(x.session.seq, before);
});

test("the host can withdraw a boundary during L2 preparation", async t => {
  const x = await fixture(t);
  work(x);
  const remove = x.bind();
  x.send();
  const summarize = x.engine.summarize.bind(x.engine);
  let reached = false;
  x.engine.summarize = async (...args) => {
    const result = await summarize(...args);
    reached = true;
    remove();
    return result;
  };
  const before = x.session.seq;
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), false);
  assert.equal(reached, true);
  assert.equal(x.session.seq, before);
});

test("a narrower or withdrawn boundary at final L3 verification cancels the entire batch", async t => {
  let checks = 0;
  const x = await foldCase(t, (scope, item) => {
    if (scope.operation === "fold" && ++checks === 2) return null;
    return { scope, keepThroughSeq: item.keepThroughSeq, allowNotice: true };
  });
  const outer = outerCall(x);
  const before = x.session.seq;
  await assert.rejects(x.context(x.args, outer.exec), /Inactive engine|Append-only/);
  assert.equal(checks, 2);
  assert.equal(x.session.seq, before);
  assert.equal(x.controller().grant, null);
  outer.finish();
});

test("stale, malformed and misaligned confirmations never allow an edit", async t => {
  const x = await fixture(t);
  const result = x.round("open", "suffix");
  const nodes = x.session.surface.nodes;
  const assistantSeq = nodes[nodes.indexOf(result.seq) - 1];
  const blocked = () => x.engine.historyEditScope(x.agent, undefined, "cut") === null;
  for (const callback of [
    () => null, () => { throw Error("unavailable"); },
    async () => { throw Error("not synchronous"); },
    scope => ({ scope: { ...scope }, keepThroughSeq: x.keepThroughSeq }),
    scope => ({ scope, keepThroughSeq: -1 }),
    scope => ({ scope, keepThroughSeq: x.old.seq }), // would move the reasoning item
    scope => ({ scope, keepThroughSeq: assistantSeq }), // splits a tool pair
  ]) {
    x.bind(callback);
    x.send();
    assert.ok(blocked());
  }
  const stale = x.bind();
  const current = x.bind();
  stale();
  x.send();
  assert.ok(!blocked());
  x.send({ messages: x.session.deriveMessages().slice(1) });
  assert.ok(blocked());
  x.send({ previous_response_id: "chained" });
  assert.ok(blocked());
  x.send();
  x.agent.model = { current: () => ({ provider: "other", model: route.model }) };
  assert.ok(blocked());
  delete x.agent.model;
  assert.ok(blocked());
  x.send();
  x.engine.liveConfig = { appendOnlyReasoningGuard: "on" };
  assert.ok(blocked());
  current();
});

test("an L2-only confirmation does not opt into temporary L3 notices", async t => {
  const x = await fixture(t);
  work(x);
  x.bind(scope => ({ scope, keepThroughSeq: x.keepThroughSeq }));
  const sent = x.send();
  assert.notEqual(sent.messages.at(-1)?.source?.kind, "live-compact-notice");
  assert.equal(x.controller().grant, null);
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  x.verify();
});

test("a changed request header cancels the scope even on the same model", async t => {
  const x = await fixture(t);
  x.bind();
  x.send();
  assert.ok(x.engine.historyEditScope(x.agent, undefined, "cut"));
  x.append("request/header", { header: { config: { ...route, maxTokens: 4096 } }, reason: "change" });
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
});

test("a new registration or request cannot reuse a prior L3 grant", async t => {
  const x = await foldCase(t);
  x.bind();
  const outer = outerCall(x);
  await assert.rejects(x.context(x.args, outer.exec), /Append-only/);
  assert.equal(x.controller().grant, null);
  outer.finish();
});

test("only aligned Responses metadata without later reasoning is eligible in the suffix", async t => {
  const x = await fixture(t);
  x.bind();
  x.agent.options.replayState = source([{ type: "tool-call" }]).replayState;
  x.round("ordinary", "ok");
  x.send();
  assert.ok(x.engine.historyEditScope(x.agent, undefined, "cut"));
  x.agent.options.replayState = source([{ type: "tool-call", thoughtSignature: "opaque" }]).replayState;
  x.round("private", "ok");
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
});

test("one session can cut, reauthorize, then fold without touching replay", async t => {
  const x = await fixture(t);
  x.bind();
  x.agent.options.replayState = source([{ type: "tool-call" }]).replayState;
  for (let i = 0; i < 15; i++) x.round("call_" + i + "|fc_" + i, "healthy log\n".repeat(1500));
  x.end();
  x.capture();
  x.verify();
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  x.begin("continue after the local cut");
  for (let i = 0; i < 3; i++) x.round("tail" + i, "ok");
  x.verify();
  const [start_id] = x.controller().grant.decision.authorizedWorkIds;
  assert.ok(start_id);
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", changes: [{ start_id, text: "Tests passed." }] }, outer.exec);
  outer.finish();
  x.verify();
  const cut = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  for (const target of ["cut:" + cut.data.source.compactionId, result.folded[0]]) {
    assert.ok((await x.context({ action: "read", target })).totalLines > 1);
  }
});

test("a confirmed suffix cannot authorize a forged L2 span or survive a freeze", async t => {
  const x = await fixture(t);
  x.bind();
  x.send();
  const current = () => x.engine.historyEditScope(x.agent, undefined, "cut");
  const editScope = current();
  assert.ok(Object.isFrozen(editScope));
  const before = x.session.seq;
  assert.equal(await x.engine.commitSelectedSpan(x.agent, { start: x.old.seq, end: x.opaque.seq }, x.signal, { editScope }), false);
  assert.equal(x.session.seq, before);
  x.engine.stateFor(x.agent).frozen = true;
  assert.equal(current(), null);
  x.engine.stateFor(x.agent).frozen = false;
  assert.equal(current(), null);
});

test("only the active engine and matching prepared request can acquire a boundary", async t => {
  const x = await fixture(t);
  const y = await setup(t);
  x.bind();
  const current = () => x.engine.historyEditScope(x.agent, undefined, "cut");
  assert.equal(x.engine.historyEditScope(x.agent, { ...route, sessionId: x.session.id,
    messages: x.session.deriveMessages() }, "request"), null);
  for (const extra of [{ store: true }, { conversation: "continuation" }, { api: "anthropic-messages" }]) {
    x.send(extra);
    assert.equal(current(), null);
  }
  x.send();
  assert.ok(current());
  const ctx = x.agent.ctx;
  x.agent.ctx = y.agent.ctx;
  y.engine.stateFor(x.agent);
  assert.equal(y.engine.historyEditScope(x.agent, undefined, "cut"), null);
  x.agent.ctx = ctx;
  assert.equal(current(), null);
  x.bind(scope => {
    x.agent.model = { current: () => ({ ...route, model: "changed" }) };
    return { scope, keepThroughSeq: x.keepThroughSeq };
  });
  x.send();
  delete x.agent.model;
  assert.equal(current(), null);
});

for (const mode of ["batch", "correction", "override"]) {
  test(`a restricted L3 grant refuses ${mode}`, async t => {
    const x = await foldCase(t);
    const [change] = x.args.changes;
    const outer = outerCall(x);
    const before = x.session.seq;
    const changes = mode === "batch" ? [change, change] : [{ ...change, [mode]: true }];
    await assert.rejects(x.context({ action: "fold", changes }, outer.exec), /one ordinary suffix change/);
    assert.equal(x.session.seq, before);
    outer.finish();
  });
}
