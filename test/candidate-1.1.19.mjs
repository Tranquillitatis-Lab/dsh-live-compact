import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { Session } from "@deepseek-ai/dsh-session";
import { selectNewestChunk } from "../index.js";
import { buildCard, messageText } from "../plan.js";
import { readSettings } from "../settings.js";
import { DECISIONS_NAME, readCutStats } from "../shadow.js";
import { fixture, runtime } from "./helpers/runtime.mjs";

function makeSession(id) {
  const session = Session.create(id);
  const prices = new Map();
  const calls = new Map();
  const add = (type, data, tokens = 20) => {
    if (type === "assistant/message") data = { step: 0, stream: [], ...data };
    const event = session.append(type, data, { surfaceOp: "append" });
    prices.set(event.seq, tokens);
    return event.seq;
  };
  const addSystem = (tokens = 500) => add("system/message", { message: createSystemMessage("sys") }, tokens);
  const addUser = (text, tokens = 80) => add("user/message", createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: "user" },
  }), tokens);
  const addRound = (callId, {
    name = "shell",
    text = "INFO steady output\n".repeat(40),
    callTokens = 40,
    tokens = 4000,
    prose = "",
    isError = false,
    turn = 1,
    command = "echo ok",
  } = {}) => {
    const args = name === "read" ? { file_path: `${callId}.txt` } : { command };
    const callSeq = add("assistant/message", {
      turn,
      message: createAssistantMessage({
        content: [
          ...(prose ? [{ type: "text", text: prose }] : []),
          { type: "tool-call", id: callId, name, arguments: JSON.stringify(args) },
        ],
        source: { provider: "test", model: "no-network" },
      }),
    }, callTokens);
    calls.set(callId, { name, command, filePath: args.file_path || "", turn, callSeq });
    const resultSeq = add("tool/result", {
      turn,
      message: createToolResultMessage({
        callId,
        content: [{ type: "text", text }],
        isError,
      }),
    }, tokens);
    return [callSeq, resultSeq];
  };
  const addTail = (text = "本轮结束。", tokens = 20, turn = 1) => add("assistant/message", {
    turn,
    message: createAssistantMessage({
      content: [{ type: "text", text }],
      source: { provider: "test", model: "no-network" },
    }),
  }, tokens);
  const estimateMessage = (message) => Math.ceil(JSON.stringify(message.content || []).length / 4) + 8;
  const measure = () => {
    const nodes = session.surface.nodes.map((seq) => {
      const ev = session.eventAt(seq);
      const tok = prices.get(seq) ?? estimateMessage(ev.type === "user/message" ? ev.data : ev.data.message);
      return { seq, tokens: tok, heuristicTokens: tok };
    });
    const totalTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
    return { nodes, totalTokens, totalHeuristicTokens: totalTokens };
  };
  const summaries = () => session.snapshotEvents().filter((ev) => ev.type === "compaction/summary");
  const agent = () => ({ session, runMaintenance: (fn) => fn(new AbortController().signal) });
  return { session, prices, calls, add, addSystem, addUser, addRound, addTail, estimateMessage, measure, summaries, agent };
}

test("1.1.19: CSS/UI selector nouns do not trigger assistant-decision veto while real 选择 decisions still do", () => {
  for (const safeLine of [
    "我会提高激活状态选择器优先级，保证激活链接即使悬停也保持高亮。",
    "这里补齐下拉选择框、菜单选择项和 CSS 选择符样式。",
    "已检查时间选择列表与多选框交互。",
  ]) {
    const res = buildCard("", "", [{ role: "assistant", text: safeLine }]);
    assert.equal(res.ok, true, `expected safe UI noun line to pass: ${safeLine}`);
    assert.deepEqual(res.missing, []);
  }

  for (const decisionLine of [
    "我们选择 sqlite 作为本地存储层。",
    "对于选择器兼容问题，我们选择保留旧类名。",
    "我们决定采用方案 B，避免破坏前缀缓存。",
    "我们选择项目 A 作为入口。",
    "我们选择框架 Next.js。",
    "我们选择符合 RFC 9110 的解析方式。",
  ]) {
    const res = buildCard("", "", [{ role: "assistant", text: decisionLine }]);
    assert.equal(res.ok, false, `expected decision line to veto card: ${decisionLine}`);
    assert.ok(res.missing.includes(decisionLine));
  }
});

test("1.1.19: right-trims past an older over-budget failed tool when clean suffix finishes the drain", () => {
  const s = makeSession("trim-right-single");
  s.addSystem(18000);
  s.addUser("修复构建错误并跑通测试。");
  const hugeFailText = [
    "Error: build failed",
    ...Array.from({ length: 20 }, (_, i) => `Error: trace ${i} ${"x".repeat(160)}`),
    "ROOT_CAUSE=missing env",
  ].join("\n");
  const failRound = s.addRound("old-fail", { text: hugeFailText, tokens: 4000, isError: true });
  const clean1 = s.addRound("clean-1", { tokens: 11000 });
  const clean2 = s.addRound("clean-2", { tokens: 12000 });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 600 });
  s.addTail();

  const measurement = s.measure();
  // Total ~47.7K; cutting clean-1 + clean-2 (23K) drops below 32K in one cut.
  const chunk = selectNewestChunk(s.session, measurement, s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: s.calls,
    totalTokens: measurement.totalTokens,
    drain: true,
  });
  assert.ok(chunk, "expected clean suffix cut after old over-budget failure");
  assert.equal(chunk.start, clean1[0]);
  assert.equal(chunk.end, clean2[1]);
  assert.equal(chunk.card.ok, true);
  assert.ok(chunk.start > failRound[1], "failed round must stay untouched in prefix");
  assert.equal(toolPairingBalancedBefore(s.session, chunk.start), true);
  assert.equal(toolPairingBalancedAfter(s.session, chunk.end), true);
});

test("1.1.19: steps left before a near-tail uncompactable failure and preserves it verbatim on surface", async (t) => {
  const h = runtime(t);
  const s = makeSession("step-before-tail-blocker");
  s.addSystem(12000);
  s.addUser("排查并修复页面交互。");
  const oldClean1 = s.addRound("old-clean-1", { tokens: 14000 });
  const oldClean2 = s.addRound("old-clean-2", { tokens: 14000 });
  const hugeFailText = [
    "Error: browser assertion failed",
    ...Array.from({ length: 18 }, (_, i) => `Error: frame ${i} ${"y".repeat(170)}`),
  ].join("\n");
  const tailFail = s.addRound("tail-fail", { text: hugeFailText, tokens: 3500, isError: true });
  // Tiny 400-token clean round after tail-fail (< chunkMin = 1000)
  s.addRound("tiny-after", { tokens: 400 });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 1500 });
  s.addTail();

  const f = h.use({
    session: s.session,
    measure: s.measure,
    agent: s.agent,
    summaries: s.summaries,
  });
  const { engine, ctx } = h.engine({}, "cloud");
  ctx.tokenMeter.estimateMessage = s.estimateMessage;
  h.capture(engine, f);
  f.add = () => {};
  s.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});

  assert.ok(s.measure().totalTokens >= 48000);
  await engine.finishTurn(s.agent(), s.session.snapshotEvents(), { skipCapture: true });

  assert.equal(s.summaries().length, 1);
  assert.deepEqual(s.summaries()[0].data.shadowedRange, { start: oldClean1[0], end: oldClean2[1] });
  assert.ok(s.session.surface.nodes.includes(tailFail[0]));
  assert.ok(s.session.surface.nodes.includes(tailFail[1]));
  assert.equal(messageText(s.session.eventAt(tailFail[1]).data.message), hugeFailText);
  assert.ok(s.measure().totalTokens <= 32000);
});

test("1.1.19: tail longRead fallback cannot fence off 70K+ history when ordinary window has a blocker", async (t) => {
  const h = runtime(t);
  const s = makeSession("no-tail-longread-fence");
  s.addSystem(2000);
  s.addUser("完成复杂多步重构任务。");
  for (let i = 0; i < 5; i += 1) {
    s.addRound(`hist-${i}`, { tokens: 12000, text: `INFO hist-${i}\n` + "steady output line\n".repeat(60) });
  }
  const hugeFailText = [
    "Error: typecheck failed",
    ...Array.from({ length: 18 }, (_, i) => `Error: line ${i} ${"z".repeat(160)}`),
  ].join("\n");
  const midFail = s.addRound("mid-fail", { text: hugeFailText, tokens: 3000, isError: true });
  s.addRound("post-clean-1", { tokens: 11000 });
  s.addRound("post-clean-2", { tokens: 11000 });
  // Small longRead near the very tail (inside newest rounds, skipped by keptToolRounds!)
  s.addRound("tail-long-read", { name: "read", tokens: 1800, text: "read line\n".repeat(80) });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 1200 });
  s.addTail();
  s.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});

  const f = h.use({ session: s.session, measure: s.measure, agent: s.agent, summaries: s.summaries });
  const { engine, ctx } = h.engine({}, "cloud");
  ctx.tokenMeter.estimateMessage = s.estimateMessage;
  h.capture(engine, f);

  const before = s.measure().totalTokens;
  assert.ok(before > 85000, `expected >85K pre-drain tokens, got ${before}`);
  await engine.finishTurn(s.agent(), s.session.snapshotEvents(), { skipCapture: true });

  const after = s.measure().totalTokens;
  assert.ok(after <= 32000, `expected multi-pass drain <= 32000, got ${after}`);
  assert.ok(s.session.surface.nodes.includes(midFail[1]), "over-budget failure stays verbatim on surface");
  const decisions = readFileSync(join(h.root, DECISIONS_NAME), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(decisions.some((d) => d.subReason === "card-rejected"), false);
});

test("1.1.19: multi-window drain compacts >90K clean single-turn growth and trims oldest window to deficit", async (t) => {
  const h = runtime(t);
  const s = makeSession("multi-window-deficit-trim");
  s.addSystem(2000);
  s.addUser("执行多步构建与检查。");
  // 12 clean rounds * 5,000 = 60,000 cuttable tokens + 8,000 kept + 2,000 sys = ~70,500 tokens.
  // Needed to reach 32,000 is ~38,500 tokens (not all 60,000!), so oldest rounds should stay untouched in prefix.
  const cleanRounds = [];
  for (let i = 0; i < 12; i += 1) {
    cleanRounds.push(s.addRound(`r-${i}`, { tokens: 5000, text: `INFO round-${i}\n` + "log line\n".repeat(40) }));
  }
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 2500 });
  s.addTail();
  s.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});

  const f = h.use({ session: s.session, measure: s.measure, agent: s.agent, summaries: s.summaries });
  const { engine, ctx } = h.engine({}, "cloud");
  ctx.tokenMeter.estimateMessage = s.estimateMessage;
  h.capture(engine, f);

  const before = s.measure().totalTokens;
  assert.ok(before > 68000, `expected >68K tokens, got ${before}`);
  await engine.finishTurn(s.agent(), s.session.snapshotEvents(), { skipCapture: true });

  const after = s.measure().totalTokens;
  assert.ok(after <= 32000, `expected drain to reach <= 32000, got ${after}`);
  assert.ok(after >= 22000, `expected deficit trim to avoid over-draining prefix, got ${after}`);
  assert.ok(s.session.surface.nodes.includes(cleanRounds[0][0]), "oldest prefix round should remain cached and untouched");
  assert.equal(s.summaries().length, 2);
  const stats = readCutStats(h.root);
  assert.equal(stats.cuts, 2);
});

test("1.1.19: two separate budget-fitting failed tools split across two drain cards with 100% diagnostics retained", async (t) => {
  const h = runtime(t);
  const s = makeSession("two-budget-failures");
  s.addSystem(4000);
  s.addUser("依次修复两个模块的报错。");
  const fail1 = `Error: MODULE_A_FAIL ${"a".repeat(1350)} END_A`;
  const fail2 = `Error: MODULE_B_FAIL ${"b".repeat(1350)} END_B`;
  s.addRound("pre-a", { tokens: 12000 });
  s.addRound("fail-a", { text: fail1, tokens: 6000, isError: true });
  s.addRound("mid-clean", { tokens: 12000 });
  s.addRound("fail-b", { text: fail2, tokens: 6000, isError: true });
  s.addRound("post-b", { tokens: 10000 });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 1500 });
  s.addTail();
  s.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});

  const f = h.use({ session: s.session, measure: s.measure, agent: s.agent, summaries: s.summaries });
  const { engine, ctx } = h.engine({}, "cloud");
  ctx.tokenMeter.estimateMessage = s.estimateMessage;
  h.capture(engine, f);

  await engine.finishTurn(s.agent(), s.session.snapshotEvents(), { skipCapture: true });
  assert.ok(s.measure().totalTokens <= 32000);
  const combinedVisible = s.session.surface.nodes
    .map((seq) => {
      const ev = s.session.eventAt(seq);
      return messageText(ev.type === "user/message" ? ev.data : ev.data?.message);
    })
    .join("\n");
  assert.ok(combinedVisible.includes("MODULE_A_FAIL") && combinedVisible.includes("END_A"));
  assert.ok(combinedVisible.includes("MODULE_B_FAIL") && combinedVisible.includes("END_B"));
});

test("1.1.19: rejects unviable trimmed suffix whose framed card is not smaller and steps to older clean span", () => {
  const s = makeSession("card-size-guard");
  s.addSystem(20000);
  s.addUser("继续排查。");
  const olderClean = s.addRound("older-clean", { tokens: 18000 });
  const decision = "我们决定采用方案 C，保持接口向后兼容。";
  s.addRound("blocker-decision", { tokens: 2000, prose: decision });
  // Suffix is 1,100 tokens (>= chunkMin 1000), but estimateMessage prices cards at 1,500 tokens.
  s.addRound("small-suffix", { tokens: 1100 });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 500 });
  s.addTail();

  const measurement = s.measure();
  const chunk = selectNewestChunk(s.session, measurement, s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: s.calls,
    estimateMessage: () => 1500,
    totalTokens: measurement.totalTokens,
    drain: true,
  });
  assert.ok(chunk, "expected fallback to older clean span when trimmed suffix card >= 1100 tokens");
  assert.equal(chunk.start, olderClean[0]);
  assert.equal(chunk.end, olderClean[1]);
});

test("1.1.19: right-trim skips a non-shrinking widest ok suffix and recovers a narrower shrinking suffix", () => {
  const s = makeSession("narrower-shrinking-suffix");
  s.addSystem(15000);
  s.addUser("修复并验证。");
  s.addRound("blocker", { tokens: 3000, prose: "我们决定采用方案 D。" });
  // Dense CJK facts in mid-heavy fit KEEP_BUDGET (card.ok === true), while custom meter prices them high.
  const heavyFact = "必须保留关键审计字段 MARKER_HEAVY_FACT。";
  s.addRound("mid-heavy", { tokens: 1200, text: `${heavyFact}\n` + "info\n".repeat(20) });
  const cleanTail = s.addRound("clean-tail", { tokens: 8000, text: "steady clean output\n".repeat(50) });
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 500 });
  s.addTail();

  const measurement = s.measure();
  const chunk = selectNewestChunk(s.session, measurement, s.session.id, {
    settings: readSettings(),
    engine: "cloud",
    jobs: [],
    calls: s.calls,
    estimateMessage: (msg) => {
      const txt = JSON.stringify(msg.content || []);
      return txt.includes("MARKER_HEAVY_FACT") ? 20000 : 800;
    },
    totalTokens: measurement.totalTokens,
    drain: true,
  });
  assert.ok(chunk, "expected narrower shrinking suffix to be selected");
  assert.equal(chunk.start, cleanTail[0]);
  assert.equal(chunk.end, cleanTail[1]);
});

test("1.1.19: scan step budget recovers 60K+ clean history behind >8 alternating blocker and tiny rounds", async (t) => {
  const h = runtime(t);
  const s = makeSession("many-tail-blockers");
  s.addSystem(2000);
  s.addUser("处理长链路修复。");
  for (let i = 0; i < 6; i += 1) {
    s.addRound(`deep-clean-${i}`, { tokens: 11000 });
  }
  // 10 alternating (decision blocker, tiny 200-token round) pairs = 20 scan steps before deep-clean.
  for (let i = 0; i < 10; i += 1) {
    s.addRound(`blk-${i}`, { tokens: 600, prose: `我们决定采用方案 B${i}。` });
    s.addRound(`tiny-${i}`, { tokens: 200 });
  }
  for (let i = 0; i < 3; i += 1) s.addRound(`keep-${i}`, { tokens: 600 });
  s.addTail();
  s.session.append("turn/end", { turn: 1, reason: { kind: "completed" } }, {});

  const f = h.use({ session: s.session, measure: s.measure, agent: s.agent, summaries: s.summaries });
  const { engine, ctx } = h.engine({}, "cloud");
  ctx.tokenMeter.estimateMessage = s.estimateMessage;
  h.capture(engine, f);

  const before = s.measure().totalTokens;
  assert.ok(before > 75000);
  await engine.finishTurn(s.agent(), s.session.snapshotEvents(), { skipCapture: true });
  assert.ok(s.measure().totalTokens <= 32000, `expected deep clean history drained <= 32000, got ${s.measure().totalTokens}`);
  assert.ok(s.summaries().length >= 2);
});

