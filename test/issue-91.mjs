import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { Session } from "@deepseek-ai/dsh-session";
import { selectNewestChunk } from "../index.js";
import { cutCrossesNewerCheckpoint, selectCutIndexes } from "../plan.js";
import { readSettings } from "../settings.js";
import { DECISIONS_NAME, MAINTENANCE_NAME } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

const user = (tokens = 80) => ({ type: "user", tokens, checkpoint: false, balancedBefore: true, balancedAfter: true });
const card = (tokens = 200) => ({ type: "other", tokens, checkpoint: true, balancedBefore: true, balancedAfter: true });
const call = (tokens) => ({ type: "assistant", tokens, checkpoint: false, balancedBefore: true, balancedAfter: false });
const res = (tokens, balancedAfter = true) => ({ type: "tool", tokens, checkpoint: false, balancedBefore: false, balancedAfter });

function buildSession(id) {
  const session = Session.create(id);
  const prices = new Map();
  const add = (type, data, tokens) => {
    if (type === "assistant/message") data = { step: 0, stream: [], ...data };
    const event = session.append(type, data, { surfaceOp: "append" });
    prices.set(event.seq, tokens);
    return event.seq;
  };
  const addUser = (text, tokens = 80) => add("user/message", createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }), tokens);
  const addCalls = (calls, callTokens, turn = 1) => add("assistant/message", {
    turn,
    message: createAssistantMessage({
      content: calls.map(({ id: callId, name = "shell", args = { command: "echo ok" } }) => ({
        type: "tool-call",
        id: callId,
        name,
        arguments: JSON.stringify(args),
      })),
      source: { provider: "test", model: "no-network" },
    }),
  }, callTokens);
  const addResult = (callId, text, tokens, { turn = 1, isError = false } = {}) => add("tool/result", {
    turn,
    message: createToolResultMessage({ callId, content: [{ type: "text", text }], isError }),
  }, tokens);
  const measure = () => {
    const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: prices.get(seq) ?? 20, heuristicTokens: prices.get(seq) ?? 20 }));
    const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
    return { nodes, totalTokens, totalHeuristicTokens: totalTokens };
  };
  return { session, add, addUser, addCalls, addResult, measure };
}

test("issue 91: cloud newest phase trims right past mid-pair chunkMax cut", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    call(1000),
    res(25000),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 3, end: 4, tokens: 26000, gain: 26000 });
});

test("issue 91: local branch trims right past mid-pair chunkMax cut", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    call(1000),
    res(25000),
  ];
  const cut = selectCutIndexes(items, { engine: "local", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 3, end: 4, tokens: 26000, gain: 26000 });
});

test("issue 91: cloud cross-user extended branch trims mid-pair boundary and leading older user", () => {
  const items = [
    user(100),
    call(6500),
    res(5500),
    user(100),
    call(1000),
    res(24000),
    user(100),
    call(100),
    res(200),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 60000, chunkMax: 32000 });
  assert.deepEqual(cut, { start: 4, end: 5, tokens: 25000, gain: 25000 });
});

test("issue 91: cloud phase falls back to pointer instead of bare null when untrimmed gain >= chunkMin", () => {
  const items = [
    user(100),
    call(500),
    res(35000, false),
    res(2500, true),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 2, end: 2, pointerOnly: true, gain: 0 });
});

test("issue 91: steps left past an indivisible >chunkMax tool pair without crossing checkpoints", () => {
  const recoverable = [
    user(100),
    call(1000),
    res(11000),
    call(25000),
    res(10000),
  ];
  const cut = selectCutIndexes(recoverable, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 1, end: 2, tokens: 12000, gain: 12000 });
  assert.equal(cutCrossesNewerCheckpoint(recoverable, cut.end), false);

  const fenced = [
    user(100),
    call(1000),
    res(11000),
    card(200),
    call(25000),
    res(10000),
  ];
  const diag = {};
  assert.equal(selectCutIndexes(fenced, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000, diagnostics: diag }), null);
  assert.equal(diag.subReason, "unbalanced-tool-pair");
});

test("issue 91: cloud retreats before lastUser when newest phase is only an indivisible >chunkMax pair", () => {
  const items = [
    user(100),
    call(800),
    res(9200),
    user(100),
    call(25000),
    res(10000),
  ];
  const cut = selectCutIndexes(items, { engine: "cloud", drain: true, totalTokens: 80000, chunkMax: 32000, pointerMax: 32000 });
  assert.deepEqual(cut, { start: 1, end: 2, tokens: 10000, gain: 10000 });
});

test("issue 91: selectCutIndexes reports accurate diagnostic subReason values", () => {
  const cases = [
    { items: [], opts: {}, expected: "empty" },
    { items: [user(), call(100), res(5000)], opts: { engine: "cloud", drain: false, totalTokens: 20000 }, expected: "not-draining" },
    { items: [user(), call(100), res(5000), user()], opts: { engine: "local" }, expected: "before-last-user" },
    { items: [user(), { type: "other", tokens: 40000, checkpoint: false }], opts: { engine: "local" }, expected: "above-chunk-max" },
    { items: [user(), call(100), res(300)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "below-chunk-min" },
    { items: [user(), call(100), res(5000), card(), user(), call(100), res(200)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "newer-checkpoint" },
    { items: [user(), call(25000), res(10000)], opts: { engine: "cloud", drain: true, totalTokens: 60000 }, expected: "unbalanced-tool-pair" },
  ];
  for (const { items, opts, expected } of cases) {
    const diagnostics = {};
    assert.equal(selectCutIndexes(items, { ...opts, diagnostics }), null);
    assert.equal(diagnostics.subReason, expected);
  }
});

test("issue 91: selectNewestChunk cuts balanced suffix when 32K cap splits a real session tool pair", () => {
  const s = buildSession("issue-91-real-pair");
  s.add("system/message", { message: createSystemMessage("sys") }, 1000);
  s.addUser("请排查长会话小切停摆。");
  s.addCalls([{ id: "big-call", args: { command: "x".repeat(200) } }], 8000, 1);
  s.addResult("big-call", "INFO big-call done", 6000, { turn: 1 });
  const expectedStart = s.addCalls([{ id: "cut-call" }], 1000, 1);
  const expectedEnd = s.addResult("cut-call", "INFO cut-call line\n".repeat(40), 24000, { turn: 1 });
  for (let i = 0; i < 3; i += 1) {
    s.addCalls([{ id: `keep-${i}` }], 40, 1);
    s.addResult(`keep-${i}`, "INFO kept", 60, { turn: 1 });
  }
  const measurement = s.measure();
  const diagnostics = {};
  const chunk = selectNewestChunk(s.session, measurement, s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: measurement.totalTokens,
    drain: true,
    diagnostics,
  });
  assert.ok(chunk, `expected balanced chunk, got null (${diagnostics.subReason})`);
  assert.equal(chunk.start, expectedStart);
  assert.equal(chunk.end, expectedEnd);
  assert.equal(toolPairingBalancedBefore(s.session, chunk.start), true);
  assert.equal(toolPairingBalancedAfter(s.session, chunk.end), true);
});

test("issue 91: parallel pointerOnly round expands end rightward to stay balanced and still rejects errors", () => {
  const makeParallel = (id, secondIsError) => {
    const s = buildSession(id);
    s.add("system/message", { message: createSystemMessage("sys") }, 1000);
    s.addUser("并行执行两个工具。");
    const callSeq = s.addCalls([{ id: "p1" }, { id: "p2" }], 100, 1);
    s.addResult("p1", "INFO huge payload", 40000, { turn: 1 });
    const secondSeq = s.addResult("p2", secondIsError ? "Error: sibling failed" : "INFO small ok", 400, { turn: 1, isError: secondIsError });
    for (let i = 0; i < 3; i += 1) {
      s.addCalls([{ id: `keep-${i}` }], 40, 1);
      s.addResult(`keep-${i}`, "INFO kept", 60, { turn: 1 });
    }
    return { s, callSeq, secondSeq };
  };

  const okCase = makeParallel("issue-91-parallel-ok", false);
  const okDiag = {};
  const okChunk = selectNewestChunk(okCase.s.session, okCase.s.measure(), okCase.s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: okCase.s.measure().totalTokens,
    drain: true,
    diagnostics: okDiag,
  });
  assert.ok(okChunk, `expected balanced parallel pointer cut, got null (${okDiag.subReason})`);
  assert.equal(okChunk.start, okCase.callSeq);
  assert.equal(okChunk.end, okCase.secondSeq);
  assert.equal(toolPairingBalancedBefore(okCase.s.session, okChunk.start), true);
  assert.equal(toolPairingBalancedAfter(okCase.s.session, okChunk.end), true);

  const errCase = makeParallel("issue-91-parallel-err", true);
  const errDiag = {};
  const errChunk = selectNewestChunk(errCase.s.session, errCase.s.measure(), errCase.s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: new Map(),
    totalTokens: errCase.s.measure().totalTokens,
    drain: true,
    diagnostics: errDiag,
  });
  assert.equal(errChunk, null);
  assert.equal(errDiag.subReason, "pointer-tool-error");
});

test("issue 91: decision log includes subReason and maintenance status distinguishes cancel, stand-down, and error reason", async (t) => {
  const h = runtime(t);
  const f = h.use(fixture({ totalTokens: 60000, long: { tokens: 200, name: "shell", text: "INFO tiny" } }));
  const { engine, ctx } = h.engine({ minTokens: 20000 }, "cloud");
  const warnings = [];
  ctx.logger = { info() {}, debug() {}, warn: (msg) => warnings.push(String(msg)) };
  h.capture(engine, f);
  f.add("turn/end", { turn: 1, reason: { kind: "completed" } }, 0, {});

  const baseAgent = f.agent();
  await engine.finishTurn(baseAgent, f.session.snapshotEvents(), { skipCapture: true });
  const decisions = readFileSync(join(h.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
  const skipRow = decisions.findLast((row) => row.phase === "cut-skip");
  assert.equal(skipRow.reason, "no-legal-span");
  assert.equal(skipRow.subReason, "below-chunk-min");
  assert.equal(warnings.some((msg) => msg.includes("no legal span (below-chunk-min)")), true);

  // Non-disposed host agentSignal abort must record "cancelled" instead of "failed".
  const cancelAgent = {
    session: f.session,
    runMaintenance: async (fn) => {
      const ac = new AbortController();
      ac.abort({ kind: "user-cancel" });
      await fn(ac.signal);
    },
  };
  await engine.finishTurn(cancelAgent, f.session.snapshotEvents(), { skipCapture: true });

  // Flush failure must record "failed" with the failure reason.
  const origFlush = ctx.sessions?.flush;
  ctx.sessions = { ...(ctx.sessions || {}), flush: async () => { throw new Error("synthetic-flush-error"); } };
  await engine.finishTurn(baseAgent, f.session.snapshotEvents(), { skipCapture: true });
  if (origFlush) ctx.sessions.flush = origFlush;
  else delete ctx.sessions.flush;

  // Late standDown inside runMaintenance must record "deferred" with reason "stand-down".
  let flipStandDown = false;
  engine.standDown = () => flipStandDown;
  const standDownAgent = {
    session: f.session,
    runMaintenance: async (fn) => {
      flipStandDown = true;
      await fn(new AbortController().signal);
    },
  };
  await engine.finishTurn(standDownAgent, f.session.snapshotEvents(), { skipCapture: true });

  const maintRows = readFileSync(join(h.root, MAINTENANCE_NAME), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((row) => row.result !== "started");
  assert.equal(maintRows.at(-4).result, "completed");
  assert.equal(maintRows.at(-4).reason, undefined);
  assert.deepEqual({ result: maintRows.at(-3).result, reason: maintRows.at(-3).reason }, { result: "cancelled", reason: "agent-aborted" });
  assert.deepEqual({ result: maintRows.at(-2).result, reason: maintRows.at(-2).reason }, { result: "failed", reason: "synthetic-flush-error" });
  assert.deepEqual({ result: maintRows.at(-1).result, reason: maintRows.at(-1).reason }, { result: "deferred", reason: "stand-down" });
});
