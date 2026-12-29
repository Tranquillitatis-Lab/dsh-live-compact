import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessage, createToolResultMessage, createUserMessage, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { changeControls } from "../penro-controls.js";
import * as compact from "dsh-live-compact/engine";
import { outerCall, setup } from "./helpers/hybrid.mjs";

const route = { provider: "openai-responses", model: "gpt-6.3" };
// Keep the synthetic history below the host handoff to official compaction.
const contextWindow = 80_000;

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
  x.append("request/context", { ...route, contextWindow });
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
    ...route, contextWindow, messages: x.session.deriveMessages(), ...extra,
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

// L2 hands off above the usable window; reach L3 pressure with fresh work
// instead of assuming the original, pre-cut token count is still current.
function refill(x) {
  for (let i = 0; i < 25; i++) {
    const room = contextWindow - x.meter.measure(x.session).totalTokens;
    if (room < 750) break;
    x.round("refill" + i, "log\n".repeat(Math.min(3200, room - 500)));
  }
  x.capture();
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
  refill(x);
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
  refill(x);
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

for (const extra of [{ store: true }, { conversation: "chain" }, { continuation_id: "prior" }]) {
  test(`a confirmed suffix cannot override a remembered ${Object.keys(extra)[0]}`, async t => {
    const x = await fixture(t);
    x.bind();
    x.send(extra);
    assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
    x.send();
    assert.equal(x.engine.historyEditScope(x.agent, undefined, "fold"), null);
    assert.equal(x.engine.stateFor(x.agent).guardReason, "continuation");
  });
}

test("a registered boundary that denies editing cannot use the local pressure fallback", async t => {
  const x = await setup(t, { billingMode: "local", stageFold: false });
  Object.assign(x.agent.options, { ...route, api: "responses" });
  x.begin();
  for (let i = 0; i < 14; i++) x.round("block" + i);
  x.end();
  x.capture();
  const total = x.meter.measure(x.session).totalTokens;
  x.engine.liveConfig = { ...x.engine.liveConfig, penroUsableWindow: total + 3000 };
  const remove = compact.registerReplayBoundary(x.agent, route, () => null);
  t.after(remove);
  x.notice({ messages: x.session.deriveMessages() });
  const finish = () => x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true });
  const state = x.engine.stateFor(x.agent);
  assert.equal(state.guardReason, "responses");
  await finish();
  assert.equal(state.localCutCount ?? 0, 0);
  remove();
  await finish();
  assert.equal(state.localCutCount, 1);
});

test("only the active engine and matching prepared request can acquire a boundary", async t => {
  const x = await fixture(t);
  const y = await setup(t);
  x.bind();
  const current = () => x.engine.historyEditScope(x.agent, undefined, "cut");
  assert.equal(x.engine.historyEditScope(x.agent, { ...route, sessionId: x.session.id,
    messages: x.session.deriveMessages() }, "request"), null);
  x.send({ api: "anthropic-messages" });
  assert.equal(current(), null);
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

// Exercise the real dispatch wrapper. The adapter fixture models only the two
// public pi-ai callbacks and the finish envelope, never a hand-made grant.
async function dispatch(x, overrides = {}) {
  const responseId = "resp_" + x.session.seq;
  const messages = x.session.deriveMessages();
  const request = Object.freeze(markAgentLoopRequest({ ...route, messages, sessionId: x.session.id, contextWindow }));
  const state = source([{ type: "tool-call" }]).replayState;
  Object.assign(state.response, { responseId, stopReason: "toolUse" });
  const payload = { model: route.model, stream: true, store: false, input: [
    { role: "user", content: "original request" }, { type: "reasoning", encrypted_content: "fixture" },
    ...messages.filter(m => m.source?.kind === "runtime-context").map(m => ({ role: "user", content: m.content[0].text })),
  ], ...overrides.payload };
  const response = { id: responseId, input_transformations: [], status: "completed", output: [], ...overrides.response };
  const events = [];
  let projected;
  const models = overrides.models ?? {
    async *streamSimple(model, context, options) {
      const before = structuredClone(payload);
      projected = await options.onPayload?.(payload, model);
      assert.deepEqual(payload, before);
      if (overrides.failure) {
        if (overrides.failedEvent) options.onProviderStreamEvent?.({ type: "response.failed", response: { error: overrides.failedEvent } }, model);
        overrides.beforeFinish?.();
        yield { type: "finish", reason: overrides.failure };
      } else {
        options.onProviderStreamEvent?.({ type: "response.completed", response }, model);
        overrides.beforeFinish?.();
        yield { type: "finish", replayState: state, reason: { kind: "tool-calls" } };
      }
    },
  };
  const original = models.streamSimple;
  const prepared = {
    simulateDispatch: true,
    config: route, registration: { provider: { id: route.provider }, adapter: { snapshot: { models } } },
    async *dispatch(options) {
      assert.equal(options, request, "do not append a transient reminder");
      yield* models.streamSimple({ provider: route.provider, id: route.model, api: "openai-responses",
        baseUrl: overrides.endpoint ?? "https://fixture.invalid/v1" },
        { payload, response, state }, {});
    },
  };
  for await (const chunk of x.llm.streamWithRegistration(request, prepared)) events.push(chunk);
  if (!overrides.models) assert.equal(models.streamSimple, original);
  assert.deepEqual(events.map(chunk => chunk.type), ["finish"]);
  x.agent.options.replayState = state;
  return projected;
}

test("automatic Responses receipt: no registration, L2, durable L3, next request and archive reads", async t => {
  const x = await fixture(t);
  const audit = [];
  const record = x.engine.recordDecision.bind(x.engine);
  x.engine.recordDecision = (state, item) => {
    if (item.phase === "responses-replay") audit.push(item);
    return record(state, item);
  };
  for (let i = 0; i < 15; i++) x.round("auto" + i, "healthy log\n".repeat(1500));
  await dispatch(x);
  x.round("passed", "ok");
  x.end();
  x.capture();
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const cut = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  assert.ok(cut.surfaceOp.startSeq > x.opaque.seq);
  x.begin("continue");
  await dispatch(x);
  refill(x);
  x.round("after-cut", "ok");
  const prompt = x.contexts.get("live-compact-replay");
  const text = prompt.text({ session: x.session, scope: x.agent });
  assert.match(text, /live_compact_notice/);
  assert.equal(x.controller().grant, null);
  assert.equal(x.controller().l3SinceAttach.notices, 0, "creating a section does not send a notice");
  const reminder = createUserMessage({ source: { kind: "runtime-context", form: "snapshot",
    sections: [{ name: prompt.name, text }] }, content: [{ type: "text", text }] });
  const visible = x.append("user/message", reminder, { surfaceOp: "append" });
  await dispatch(x);
  assert.equal(x.controller().l3SinceAttach.notices, 1, "count the admitted durable notice once");
  const [start_id] = x.controller().grant.decision.authorizedWorkIds;
  const outer = outerCall(x);
  const result = await x.context({ action: "fold", changes: [{ start_id, text: "Test finished." }] }, outer.exec);
  outer.finish();
  await dispatch(x);
  assert.deepEqual(audit, [
    { phase: "responses-replay", after: "cut", result: "accepted" },
    { phase: "responses-replay", after: "fold", result: "accepted" },
  ]);
  assert.ok(x.session.surface.nodes.includes(visible.seq));
  assert.ok(x.session.surface.nodes.includes(x.opaque.seq));
  for (const target of ["cut:" + cut.data.source.compactionId, result.folded[0]]) {
    assert.ok((await x.context({ action: "read", target })).totalLines > 1);
  }
});

test("no automatic edits after missing or negative upstream evidence or a changed encrypted prefix", async t => {
  const x = await fixture(t);
  const scope = () => x.engine.historyEditScope(x.agent, undefined, "cut");
  let i = 0;
  for (const override of [
    { response: { input_transformations: undefined } },
    { response: { input_transformations: [{ type: "reasoning", action: "removed", reason: "prefix_mismatch" }] } },
    { response: { output: [{ type: "reasoning" }] } },
    { response: { id: "another" } }, { payload: { previous_response_id: "server-side" } },
    { payload: { input: [] } }, { payload: { store: true } },
  ]) {
    await dispatch(x, override);
    x.round("rejected" + i++, "ok");
    assert.equal(scope(), null);
  }
  await dispatch(x);
  x.round("allowed", "ok");
  assert.ok(scope()?.first);
  await dispatch(x, { payload: { instructions: "changed" } });
  x.round("changed", "ok");
  assert.equal(scope(), null);
});

test("a removal after the cut is reported without replay data and revokes subsequent edits", async t => {
  const x = await fixture(t);
  for (let i = 0; i < 15; i++) x.round("auto" + i, "healthy log\n".repeat(1500));
  await dispatch(x);
  x.round("ready", "complete");
  x.end();
  x.capture();
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const audit = [];
  x.engine.recordDecision = (state, record) => {
    if (record.phase === "responses-replay") audit.push(record);
    return true;
  };
  x.begin("check the next request");
  await dispatch(x, { response: { input_transformations: [
    { type: "reasoning", action: "removed", reason: "prefix_mismatch" },
  ] } });
  x.round("denied", "stop");
  assert.deepEqual(audit, [{ phase: "responses-replay", after: "cut", result: "prefix_mismatch" }]);
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  assert.equal(x.controller().grant, null);
});

test("simultaneous requests on one model collection cannot exchange replay evidence", async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  let started = 0;
  const both = Promise.withResolvers();
  const models = {
    async *streamSimple(model, { payload, response, state }, options) {
      if (++started === 2) both.resolve();
      await both.promise;
      options.onPayload?.(payload, model);
      options.onProviderStreamEvent?.({ type: "response.completed", response }, model);
      yield { type: "finish", replayState: state, reason: { kind: "tool-calls" } };
    },
  };
  const original = models.streamSimple;
  await Promise.all([dispatch(a, { models }), dispatch(b, { models, response: { input_transformations: undefined } })]);
  assert.equal(models.streamSimple, original);
  a.round("yes", "done");
  b.round("no", "done");
  assert.ok(a.engine.historyEditScope(a.agent, undefined, "cut")?.first);
  assert.equal(b.engine.historyEditScope(b.agent, undefined, "cut"), null);
});

test("an unobservable adapter and an unadmitted notice remain protected", async t => {
  const x = await fixture(t);
  const models = Object.freeze({
    async *streamSimple(model, { state }, options) {
      assert.equal(options.onPayload, undefined);
      yield { type: "finish", replayState: state, reason: { kind: "tool-calls" } };
    },
  });
  await dispatch(x, { models });
  x.round("unobserved", "done");
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  for (let i = 0; i < 15; i++) x.round("log" + i, "healthy log\n".repeat(1500));
  await dispatch(x);
  x.round("ready", "done");
  const p = x.contexts.get("live-compact-replay");
  assert.match(p.text({ session: x.session }), /live_compact_notice/);
  await dispatch(x);
  assert.equal(x.controller().grant, null);
});

test("a changed request series during streaming invalidates its late receipt", async t => {
  const x = await fixture(t);
  await dispatch(x, { beforeFinish() {
    x.append("request/header", { header: { config: { ...route } }, reason: "series" });
  } });
  x.round("late", "done");
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
});

const windowConfig = { responsesCompactionRoutes: [{ ...route, compactThreshold: 4096 }] };
const baseInput = [{ role: "user", content: "original request" }, { type: "reasoning", encrypted_content: "fixture" }];
const compacted = { type: "compaction", id: "cmp_1", encrypted_content: "opaque-one" };
const nativeCall = { type: "function_call", id: "fc_one", call_id: "call_one", name: "shell", arguments: "{}" };
const resultItem = { type: "function_call_output", call_id: "call_one", output: "ok" };
const checkpointCount = x => x.session.snapshotEvents().filter(e => e.type === "plugin:dsh-live-compact/responses-window").length;

async function nativeFixture(t, config = windowConfig) {
  const x = await fixture(t, config);
  if (x.engine.answeredRoute == null) return;
  return x;
}

async function dispatchCheckpoint(x, overrides, earlier) {
  const pair = x.nextStep();
  x.append("step/start", pair);
  const projected = await dispatch(x, overrides);
  const call = { type: "tool-call", id: "call_one|fc_one", name: nativeCall.name, arguments: "{}" };
  await overrides.beforeReply?.();
  const content = [call];
  if (earlier) {
    x.agent.options.replayState.blocks.unshift({ type: "reasoning", thinkingSignature: JSON.stringify(earlier) });
    content.unshift({ type: "reasoning", text: "" });
  }
  x.append("assistant/message", { ...pair, stream: [], message: createAssistantMessage({
    source: x.agent.options, content,
  }) }, { surfaceOp: "append" });
  x.append("tool/call", { ...pair, callId: call.id, name: call.name, arguments: call.arguments });
  x.append("tool/result", { ...pair, message: createToolResultMessage({
    callId: call.id, content: [{ type: "text", text: "ok" }], isError: false,
  }) }, { surfaceOp: "append" });
  x.append("step/end", pair);
  return projected;
}

test("native projection: multi-marker ordering, configuration restoration and exact route", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  const effort = { type: "configuration_update", reasoning: { effort: "low" } };
  const fresh = { ...effort, id: "cfg_latest" };
  const input = [...baseInput, effort];
  const latest = { ...compacted, id: "cmp_2", encrypted_content: "opaque-two" };
  const earlier = { type: "reasoning", id: "rs_done", encrypted_content: "in-checkpoint" };
  const first = await dispatchCheckpoint(x, { payload: { input }, response: {
    output: [compacted, effort, earlier, latest, fresh, nativeCall],
  } }, earlier);
  assert.deepEqual(first.context_management, [{ type: "compaction", compact_threshold: 4096 }]);
  assert.equal(checkpointCount(x), 1);
  const replay = { input: [...input, earlier, nativeCall, resultItem] };
  const next = await dispatch(x, { payload: replay });
  assert.deepEqual(next.input, [latest, fresh, nativeCall, resultItem]);
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  assert.equal(await dispatch(x, { payload: replay, endpoint: "https://other.invalid/v1" }), undefined);
  const changed = await dispatch(x, { payload: { ...replay, tools: [{ name: "changed" }] } });
  assert.deepEqual(changed.input, replay.input, "renew from full history after changing tools");
  assert.deepEqual(changed.context_management, first.context_management);
  assert.equal(await dispatch(x, { payload: { input: [...input, earlier, { ...nativeCall, id: "fc_other" }, resultItem] } }), undefined);
});

const encryptedFailure = { code: "invalid_encrypted_content", param: "input[0]", type: "invalid_request_error" };
const windowInput = [...baseInput, nativeCall, resultItem];
const httpError = (error, status = 400) => ({ kind: "error", failure: { code: "INVALID_REQUEST", status,
  message: `${route.provider} API error (${status}): ${JSON.stringify(error)}` } });

for (const [label, failure, failedEvent, retired] of [
  ["HTTP rejection", httpError(encryptedFailure), null, true],
  ["SSE rejection", { kind: "error" }, encryptedFailure, true],
  ["wrapped field rejection", httpError({ error: { ...encryptedFailure, param: "input[0].encrypted_content" } }), null, true],
  ["unstructured error", { kind: "error", failure: { status: 400, message: "invalid_encrypted_content: input[0]" } }, null, false],
  ["different input", httpError({ ...encryptedFailure, param: "input[1]" }), null, false],
  ["no item location", httpError({ code: encryptedFailure.code }), null, false],
  ["rate limit", httpError(encryptedFailure, 429), null, false],
  ["cancelled", { kind: "aborted" }, encryptedFailure, false],
  ["failed stream elsewhere", { kind: "error" }, { ...encryptedFailure, param: "input[2]" }, false],
]) test(`native window: ${label} only retires an explicitly rejected marker`, async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] } });
  const payload = { input: windowInput };
  const sent = await dispatch(x, { payload, failure, failedEvent });
  assert.deepEqual(sent.input[0], compacted);
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  assert.equal(checkpointCount(x), retired ? 2 : 1);
  const next = await dispatch(x, { payload });
  assert.deepEqual(next.input, retired ? windowInput : [compacted, nativeCall, resultItem]);
});

test("native window: a late error cannot retire a newer record", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  const { appendPluginRecord } = await import("@deepseek-ai/dsh-session-store");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] } });
  const record = x.session.snapshotEvents().find(e => e.type === "plugin:dsh-live-compact/responses-window");
  const sent = await dispatch(x, { payload: { input: windowInput }, failure: httpError(encryptedFailure), beforeFinish() {
    appendPluginRecord(x.session, record.type, { ...record.data, id: "newer" });
  } });
  assert.deepEqual(sent.input[0], compacted);
  assert.equal(checkpointCount(x), 2);
});

test("native window: refresh a changed tool list from full input, then reuse only the new checkpoint", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] } });
  const tools = [{ name: "new-tool" }], updated = { ...compacted, id: "cmp_2" };
  const full = await dispatchCheckpoint(x, { payload: { input: windowInput, tools }, response: { output: [updated, nativeCall] } });
  assert.deepEqual(full.input, windowInput);
  const next = await dispatch(x, { payload: { input: [...windowInput, nativeCall, resultItem], tools } });
  assert.deepEqual(next.input, [updated, nativeCall, resultItem]);
});

test("native window: skip only ignorable plugin records before the matching assistant", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  const { appendPluginRecord } = await import("@deepseek-ai/dsh-session-store");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] }, beforeReply() {
    appendPluginRecord(x.session, "plugin:fixture/observation", { version: 1 });
  } });
  const replay = await dispatch(x, { payload: { input: windowInput } });
  assert.deepEqual(replay.input, [compacted, nativeCall, resultItem]);
});

test("native window: a step boundary cannot be skipped to find an assistant", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] }, beforeReply() {
    x.append("step/end", { turn: 2, step: 1 });
    x.append("step/start", x.nextStep());
  } });
  const full = await dispatch(x, { payload: { input: windowInput } });
  assert.deepEqual(full.input, windowInput);
});

test("native projection: refusal retires the checkpoint and no local edit is granted", async t => {
  const x = await nativeFixture(t);
  if (!x) return t.skip("requires V4 session records");
  await dispatchCheckpoint(x, { response: { output: [compacted, nativeCall] } });
  const payload = { input: [...baseInput, nativeCall, resultItem] };
  const rejected = await dispatch(x, { payload, response: {
    input_transformations: [{ type: "reasoning", action: "removed", reason: "prefix_mismatch" }],
  } });
  assert.deepEqual(rejected.input, [compacted, nativeCall, resultItem]);
  assert.equal(x.engine.historyEditScope(x.agent, undefined, "cut"), null);
  // Re-arm from the complete local input, never the rejected marker.
  const fresh = await dispatch(x, { payload });
  assert.deepEqual(fresh.input, payload.input);
  assert.equal(fresh.input.some(i => i.type === "compaction"), false);
});

test("native projection: unsafe, ambiguous or missing evidence leaves no checkpoint", async t => {
  const x = await fixture(t, windowConfig);
  for (const response of [
    { output: [nativeCall, compacted] },
    { output: [compacted, { type: "unknown" }] },
    { output: [compacted, nativeCall], input_transformations: undefined },
    { output: [{ ...compacted, encrypted_content: "" }, nativeCall] },
    { output: [compacted, nativeCall], id: "wrong-response" },
    { output: [compacted, { type: "configuration_update", text: {} }, nativeCall] },
  ]) {
    await dispatch(x, { response });
    assert.equal(checkpointCount(x), 0);
  }
  for (const payload of [{ store: true }, { previous_response_id: "chain" }, { context_management: [] }]) {
    assert.equal(await dispatch(x, { payload }), undefined);
  }
  for (const config of [{}, { ...windowConfig, appendOnlyReasoningGuard: "on" },
    { responsesCompactionRoutes: [{ ...route, model: "other", compactThreshold: 4096 }] },
    { responsesCompactionRoutes: [{ ...route, compactThreshold: 1 }] },
    { responsesCompactionRoutes: [...windowConfig.responsesCompactionRoutes, ...windowConfig.responsesCompactionRoutes] },
  ]) {
    x.engine.liveConfig = config;
    assert.equal(await dispatch(x, { response: { output: [compacted, nativeCall] } }), undefined);
  }
  assert.equal(checkpointCount(x), 0);
});

test("session disable revokes both an admitted replay scope and an in-flight confirmation", async t => {
  const x = await fixture(t);
  const state = x.engine.stateFor(x.agent);
  const current = () => x.engine.historyEditScope(x.agent, undefined, "cut");
  const toggle = () => {
    changeControls(state, x.agent, "disable");
    changeControls(state, x.agent, "enable");
  };
  await dispatch(x);
  x.round("permitted", "ok");
  assert.ok(current()?.first);
  toggle();
  assert.equal(current(), null);
  await dispatch(x, { beforeFinish: toggle });
  x.round("stale", "ok");
  assert.equal(current(), null);
  await dispatch(x);
  x.round("fresh", "ok");
  assert.ok(current()?.first);
});

test("disabled sessions never opt into native windows or emit durable fold prompts", async t => {
  const x = await fixture(t, windowConfig);
  changeControls(x.engine.stateFor(x.agent), x.agent, "disable");
  const projected = await dispatch(x, { response: { output: [compacted, nativeCall] } });
  assert.equal(projected, undefined);
  assert.equal(checkpointCount(x), 0);
  assert.equal(x.contexts.get("live-compact-replay").text({ session: x.session }), "");
  assert.equal(x.controller().grant, null);
});
