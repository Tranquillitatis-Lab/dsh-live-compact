import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { loadBase, loadSchema, STOCK_ENGINE, usesWindowPressure } from "../adapter.js";
import { configSchema, engineConfig, normalizeRetryConfig, stockRetryKeys } from "../settings.js";
import Entry, { preflightConfig } from "../shell.js";
import Spine from "../index.js";
import { installPresetGate, PRESET_ENGINE_CONFIG, rewritePresetConfig } from "../gate.js";

const { BasicCompactionEngine: Stock } = await loadBase();
const { default: z } = await loadSchema();
const count = () => z.number().step(1).min(0);
const schemaFor = (...keys) => z.object(Object.fromEntries(keys.map((key) => [key, count()])));
const overflowOnly = schemaFor("maxOverflowRetries");
const pressureOnly = schemaFor("compactionRetries");
const both = schemaFor("compactionRetries", "maxOverflowRetries");

test("tighter switch range bypasses pressure re-entry and resets native state once", async (t) => {
  const signal = new AbortController().signal;
  const context = { target: { provider: "fixture", model: "next" } };
  const surface = { nodes: [1, 2], contentGeneration: 0, replaceGeneration: 0 };
  const events = Array.from({ length: 3 }, (_, seq) => ({
    seq, type: "user/message", data: { source: { kind: "user" } },
  }));
  const session = {
    id: "switch", seq: events.length, surface,
    eventAt: seq => events[seq],
    append(type, data, options = {}) {
      const event = { seq: this.seq++, type, data, ...options };
      events.push(event);
      return event;
    },
  };
  const native = t.mock.fn();
  const engine = Object.assign(Object.create(Spine.prototype), {
    ctx: {
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1000 } }) },
      tokenMeter: { measure: () => ({
        nodes: surface.nodes.map((seq) => ({ seq })), totalTokens: surface.contentGeneration ? 500 : 1500,
      }) },
    },
    pressureContexts: new WeakMap([[signal, context]]),
    sessionState: new Map([[session.id, { penro: { onNativeCompacted: native } }]]),
    officialSummaryFailures: new WeakSet(),
    stateFor() {}, recordDecision() {}, routedBudgets() { return {}; },
  });
  // Use the real 0.4 compactRegion delegation, mocking only the final host write.
  const method = typeof Stock.prototype.compactRange === "function" ? "compactRange" : "compactRegion";
  t.mock.method(Stock.prototype, method, async (start, end, agent, ...args) => {
    assert.deepEqual([start, end], [1, 1]);
    assert.equal(args.at(-1), signal);
    assert.equal(engine.pressureContexts.get(signal).target, context.target);
    assert.equal(context.retained, undefined, "must not select or guard the tighter span a second time");
    const compactionId = "tighter-switch";
    session.append("compaction/start", { compactionId });
    const summary = session.append("compaction/summary", {
      compactionId, shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: 1000,
      provider: "fixture", model: "next",
    });
    session.append("user/message", {
      source: { kind: "compact-checkpoint", compactionId }, content: [{ type: "text", text: "Summary" }],
    }, { surfaceOp: { op: "replace", startSeq: start, endSeq: end }, sourceEventSeqs: [summary.seq, start] });
    surface.contentGeneration++;
    surface.replaceGeneration++;
    session.append("compaction/end", { compactionId });
    return "committed";
  });
  const result = await engine.checkSwitchBudget({ session }, {}, signal, context, new Error("above threshold"));
  assert.equal(result, "committed");
  assert.equal(native.mock.callCount(), 1);
  assert.equal(native.mock.calls[0].arguments[0], session);
  assert.equal(context.tightening, undefined);
});

test("0.4 native schema selects overflow retries without injecting the removed pressure key", () => {
  const config = engineConfig({}, {}, overflowOnly);
  assert.deepEqual(stockRetryKeys(overflowOnly), ["maxOverflowRetries"]);
  assert.equal(Object.hasOwn(config, "compactionRetries"), false);
  assert.equal(config.maxOverflowRetries, 1, "preserve the stock overflow default");
});

test("legacy retry alias translates with native precedence including explicit zero", () => {
  for (const value of [0, 1, 4]) {
    const config = engineConfig({ compactionRetries: value }, {}, overflowOnly);
    assert.equal(config.maxOverflowRetries, value);
    assert.equal(Object.hasOwn(config, "compactionRetries"), false);
  }
  const config = engineConfig({ compactionRetries: 4, maxOverflowRetries: 0 }, {}, overflowOnly);
  assert.equal(config.maxOverflowRetries, 0);
  assert.equal(Object.hasOwn(config, "compactionRetries"), false);
});

test("overflow alias translates on a pressure-only host without overriding its native setting", () => {
  assert.equal(engineConfig({ maxOverflowRetries: 3 }, {}, pressureOnly).compactionRetries, 3);
  const config = engineConfig({ compactionRetries: 0, maxOverflowRetries: 3 }, {}, pressureOnly);
  assert.equal(config.compactionRetries, 0);
  assert.equal(Object.hasOwn(config, "maxOverflowRetries"), false);
});

test("0.2 and 0.3 native retry budgets remain independent", () => {
  const config = engineConfig({ compactionRetries: 2, maxOverflowRetries: 5 }, {}, both);
  assert.equal(config.compactionRetries, 2);
  assert.equal(config.maxOverflowRetries, 5);
  const defaults = engineConfig({}, {}, both);
  assert.equal(defaults.compactionRetries, 0, "preserve the plugin pressure-attempt policy");
  assert.equal(defaults.maxOverflowRetries, 1, "preserve the separate stock recovery budget");
});

test("nested model policies translate aliases without mutation or losing unknown validation", () => {
  const policies = Object.freeze([
    Object.freeze({ provider: "fixture", model: "alias", compactionRetries: 3 }),
    Object.freeze({ provider: "fixture", model: "native", compactionRetries: 9, maxOverflowRetries: 0 }),
    Object.freeze({ provider: "fixture", model: "unknown", invalidPolicyKey: true }),
  ]);
  const input = Object.freeze({ compactionRetries: 2, modelPolicies: policies, invalidStockKey: true });
  const config = engineConfig(input, {}, overflowOnly);
  assert.equal(config.maxOverflowRetries, 2);
  assert.equal(config.modelPolicies[0].maxOverflowRetries, 3);
  assert.equal(config.modelPolicies[1].maxOverflowRetries, 0);
  assert.equal(config.modelPolicies.every((policy) => !Object.hasOwn(policy, "compactionRetries")), true);
  assert.equal(config.modelPolicies[2].invalidPolicyKey, true);
  assert.equal(config.invalidStockKey, true);
  assert.equal(input.modelPolicies, policies);
  assert.equal(input.modelPolicies[0].compactionRetries, 3);
  const separate = normalizeRetryConfig(input, both);
  assert.equal(separate.modelPolicies[1].compactionRetries, 9);
  assert.equal(separate.modelPolicies[1].maxOverflowRetries, 0);
});

test("volatile aliases resolve before native precedence and plugin options stay local", () => {
  const input = {
    compactionRetries: { get: () => 4 }, maxOverflowRetries: { get: () => 0 },
    engineMode: "cloud", appendOnlyReasoningGuard: "on", localCut: false,
  };
  const config = engineConfig(input, {}, overflowOnly);
  assert.equal(config.maxOverflowRetries, 0);
  for (const key of ["compactionRetries", "engineMode", "appendOnlyReasoningGuard", "localCut"]) {
    assert.equal(Object.hasOwn(config, key), false, key);
  }
  assert.equal(engineConfig({ ...input, maxOverflowRetries: { get: () => undefined } }, {}, overflowOnly).maxOverflowRetries, 4);
});

test("schema preserves native fields and validates both optional retry spellings", () => {
  const schema = configSchema(z, overflowOnly);
  for (const key of ["compactionRetries", "maxOverflowRetries", "engineMode", "appendOnlyReasoningGuard"]) {
    assert.equal(schema.dict[key].meta.volatile, true, key);
    assert.equal(schema({})[key].get(), undefined, `${key} must preserve omission`);
  }
  assert.notEqual(overflowOnly.dict.maxOverflowRetries.meta.volatile, true, "do not mutate the stock schema");
  assert.equal(schema({ compactionRetries: 2 }).compactionRetries.get(), 2);
  assert.equal(schema({ maxOverflowRetries: 0 }).maxOverflowRetries.get(), 0);
  for (const key of ["compactionRetries", "maxOverflowRetries"]) {
    for (const value of [-1, 0.5]) assert.throws(() => schema({ [key]: value }), new RegExp(key));
  }
  for (const [key, value] of [["engineMode", "remote"], ["appendOnlyReasoningGuard", "yes"], ["minTokens", 0]]) {
    assert.throws(() => schema({ [key]: value }), new RegExp(key));
  }
  for (const mode of ["auto", "cloud", "local"]) assert.equal(schema({ engineMode: mode }).engineMode.get(), mode);
  for (const mode of ["auto", "on", "off"]) assert.equal(schema({ appendOnlyReasoningGuard: mode }).appendOnlyReasoningGuard.get(), mode);
});

test("real host preflight and preset forwarding contain only native retry keys", () => {
  const supported = stockRetryKeys(Stock.Config);
  const raw = { compactionRetries: 3, maxOverflowRetries: 0 };
  const preset = rewritePresetConfig({ id: "standard", plugins: [{ name: STOCK_ENGINE, config: raw }] }, true);
  for (const config of [preflightConfig(raw), preset.plugins[0].config, PRESET_ENGINE_CONFIG]) {
    for (const key of ["compactionRetries", "maxOverflowRetries"]) {
      assert.equal(Object.hasOwn(config, key), supported.includes(key), key);
    }
  }
  assert.equal(preflightConfig(raw).maxOverflowRetries, 0);
  for (const [key, field] of Object.entries(Stock.Config.dict)) {
    assert.equal(Entry.Config.dict[key].meta.volatile, true, key);
    assert.notEqual(field.meta.volatile, true, key);
  }
});

function host(t) {
  const ctx = new Context();
  const logs = [];
  ctx.logger = { info: (line) => logs.push(line), warn() {}, error() {}, debug() {} };
  ctx.provide("sessions", { flush: async () => {}, prune() {} });
  ctx.provide("tokenMeter", { measure: () => ({ nodes: [], totalTokens: 0 }), estimateMessage: () => 0 });
  ctx.provide("llm", new Proxy({}, { get: () => () => { throw new Error("fixture forbids model calls"); } }));
  ctx.provide("sessionProjections", { register: () => Promise.resolve({ stateOf: () => null }) });
  t.after(() => ctx.fiber.dispose());
  return { ctx, logs };
}

test("real stock constructor accepts resolved defaults and native-preferred aliases", (t) => {
  const { ctx } = host(t);
  const config = engineConfig({ auto: false, compactionRetries: 5, maxOverflowRetries: 0 }, {}, Stock.Config);
  const engine = new Stock(ctx.isolate("compaction"), config);
  assert.equal(engine.config.maxOverflowRetries, 0);
  assert.equal(engine.config.compactionRetries, stockRetryKeys(Stock.Config).includes("compactionRetries") ? 5 : undefined);
});

test("main constructor and thin entry accept compatibility settings on the installed host", async (t) => {
  const shadow = mkdtempSync(join(tmpdir(), "compact-issue141-"));
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = shadow;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
    rmSync(shadow, { recursive: true, force: true });
  });
  const { ctx } = host(t);
  for (const Engine of [Spine, Entry]) {
    const engine = new Engine(ctx.isolate("compaction"), Entry.Config({
      auto: false, compactionRetries: 5, maxOverflowRetries: 0, engineMode: "cloud", appendOnlyReasoningGuard: "off",
    }));
    if (engine._initTask) await engine._initTask;
    assert.equal(engine instanceof Spine, true);
    assert.equal(engine.config.maxOverflowRetries, 0);
    assert.equal(engine.config.compactionRetries, stockRetryKeys(Stock.Config).includes("compactionRetries") ? 5 : undefined);
  }
});

test("preset takeover log reports the host native retry budgets", () => {
  const logs = [];
  const disposers = [];
  let listener;
  const ctx = {
    root: {}, logger: { info: (line) => logs.push(line) },
    effect: (run) => disposers.push(run()),
    on: (event, fn) => { assert.equal(event, "internal/config"); listener = fn; },
  };
  try {
    installPresetGate(ctx);
    listener(null, () => ({ id: "standard", plugins: [{ name: STOCK_ENGINE }] }));
    const line = logs.find((value) => value.includes("thresholdRatio="));
    assert.equal(typeof line, "string");
    for (const key of ["compactionRetries", "maxOverflowRetries"]) {
      assert.equal(line.includes(`${key}=`), stockRetryKeys(Stock.Config).includes(key), key);
    }
    assert.equal(line.includes("undefined"), false);
  } finally { for (const dispose of disposers.reverse()) dispose?.(); }
});

test("routePressureLimit falls back when requestHeader omits maxTokens on DSH 0.4 routes", async (t) => {
  const shadow = mkdtempSync(join(tmpdir(), "compact-rpl-fallback-"));
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = shadow;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
    rmSync(shadow, { recursive: true, force: true });
  });

  const windowPressure = await usesWindowPressure();
  const makeFixture = ({
    routeConfig = { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" },
    contextWindow = 1000000,
    liveConfig = { penroUsableWindow: 450000, bigGate: 750000 },
    preparedMaxTokens = 65536,
    totalTokens = 235000,
    firstCutTokens = 2000,
    tailTokens = 54000,
    appendOnly = false,
  } = {}) => {
    const decisions = [];
    const cuts = [];
    const events = [];
    const surfaceNodes = [];
    const tokenBySeq = new Map();
    const appendEv = (type, data, tok = 0) => {
      const seq = events.length;
      const ev = { type, seq, data, time: Date.now() };
      events.push(ev);
      surfaceNodes.push(seq);
      if (tok > 0) tokenBySeq.set(seq, tok);
      return ev;
    };
    const fixedOverhead = 10000 + 500 + 200 + 300;
    const prefixTokens = Math.max(1000, totalTokens - fixedOverhead - firstCutTokens - tailTokens);
    appendEv("system/message", { message: { role: "system", content: [{ type: "text", text: "sys" }] } }, 10000);
    appendEv("user/message", { message: { role: "user", content: [{ type: "text", text: "turn 1" }], source: { kind: "user" } } }, 500);
    appendEv("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "early work" }] } }, prefixTokens);
    appendEv("user/message", { message: { role: "user", content: [{ type: "text", text: "turn 2" }], source: { kind: "user" } } }, 200);
    const c1CallTok = Math.floor(firstCutTokens * 0.2);
    appendEv("assistant/message", {
      message: { role: "assistant", content: [{ type: "tool-call", id: "call_cut_1", name: "ops_bash", arguments: '{"command":"ls"}' }] },
    }, c1CallTok);
    appendEv("tool/result", {
      message: { role: "tool", toolCallId: "call_cut_1", source: { kind: "tool", callId: "call_cut_1" }, content: [{ type: "text", text: "line\n".repeat(20) }] },
    }, firstCutTokens - c1CallTok);
    const perTail = Math.floor(tailTokens / 3);
    const remTail = tailTokens - perTail * 3;
    for (let i = 0; i < 3; i++) {
      const cid = `call_tail_${i}`;
      const thisTail = perTail + (i === 0 ? remTail : 0);
      appendEv("assistant/message", {
        message: { role: "assistant", content: [{ type: "tool-call", id: cid, name: "ops_bash", arguments: `{"command":"step ${i}"}` }] },
      }, 300);
      appendEv("tool/result", {
        message: { role: "tool", toolCallId: cid, source: { kind: "tool", callId: cid }, content: [{ type: "text", text: `tail ${i}` }] },
      }, thisTail - 300);
    }
    appendEv("assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, 300);

    const session = {
      id: `rpl-${Math.random().toString(36).slice(2, 8)}`,
      inheritedEventCount: 0,
      get seq() { return events.length; },
      surface: { get nodes() { return surfaceNodes; }, contentGeneration: 1, replaceGeneration: 1 },
      eventAt: (seq) => events[seq],
      snapshotEvents: () => events.slice(),
      deriveEventMessage: (ev) => ev?.data?.message,
      requestHeader: () => ({ config: routeConfig }),
      requestContext: () => ({ provider: routeConfig.provider, model: routeConfig.model, contextWindow }),
      append(type, data, opts = {}) {
        const seq = events.length;
        const ev = { type, seq, data, surfaceOp: opts.surfaceOp };
        events.push(ev);
        if (opts.surfaceOp === "append") surfaceNodes.push(seq);
        else if (opts.surfaceOp?.op === "replace") {
          const sIdx = surfaceNodes.indexOf(opts.surfaceOp.startSeq);
          const eIdx = surfaceNodes.indexOf(opts.surfaceOp.endSeq);
          surfaceNodes.splice(sIdx, eIdx - sIdx + 1, seq);
        }
        return ev;
      },
    };
    const agent = {
      session,
      model: { current: () => ({ provider: routeConfig.provider, model: routeConfig.model }) },
      runMaintenance: async (job) => job(new AbortController().signal),
    };
    const engine = Object.create(Spine.prototype);
    engine.config = { auto: true, thresholdRatio: 0.8, headroomTokens: 65536, retainTokens: 8192, maxTokens: 65536, minSummaryTokens: 16384 };
    engine.liveConfig = { ...liveConfig };
    engine.disposed = false;
    engine.catalogCache = [{ id: routeConfig.provider, baseUrl: "https://api.example.com/v1" }];
    engine.rawSeen = new Map();
    engine.permanentRawRefusals = new Set();
    engine.pendingCuts = new Set();
    engine.sessionState = new Map();
    engine.hostService = () => null;
    engine.standDown = () => false;
    engine.appendOnlyGuard = () => appendOnly;
    engine.recordDecision = (_st, entry) => { decisions.push(entry); return true; };
    engine.recordCut = (_st, entry) => { cuts.push(entry); };
    engine.providerRoute = () => ({ provider: routeConfig.provider, model: routeConfig.model, baseURL: "https://api.example.com/v1" });
    engine.accountLaunchURL = () => "";
    engine.catalogProviders = () => engine.catalogCache;
    engine.ctx = {
      compaction: engine,
      logger: { warn() {}, info() {}, debug() {} },
      sessions: { flush: async () => {} },
      tokenMeter: {
        estimateMessage: (m) => Math.max(10, Math.ceil(JSON.stringify(m?.content ?? m ?? "").length / 4)),
        measure(s) {
          const nodes = s.surface.nodes.map((seq) => ({ seq, tokens: tokenBySeq.get(seq) ?? 100 }));
          return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
        },
      },
    };
    engine.stateFor = () => {
      let st = engine.sessionState.get(session.id);
      if (!st) {
        st = {
          key: session.id, enabled: true, frozen: false,
          turnBase: totalTokens - 10000, maxTurnGrowth: 10000,
          penro: preparedMaxTokens != null
            ? { configureOptions: { provider: routeConfig.provider, model: routeConfig.model, maxTokens: preparedMaxTokens }, defersLocalCut: false, foldPaused: () => false }
            : undefined,
        };
        engine.sessionState.set(session.id, st);
      }
      return st;
    };
    if (preparedMaxTokens != null) engine.stateFor();
    return { engine, agent, decisions, cuts };
  };

  // 1) Guarded ingress (request != null) stays strictly fail-closed when route omits maxTokens
  {
    const { engine, agent } = makeFixture({ appendOnly: true, totalTokens: 799999, preparedMaxTokens: 65536 });
    const req = { provider: "opencode-go", model: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 65536 };
    assert.equal(engine.avoidsGuardedPressure(agent, req, 1, 0), false);
  }

  // 2) Explicit route.maxTokens mismatch with request.maxTokens still fails closed
  {
    const { engine, agent } = makeFixture({
      routeConfig: { provider: "opencode-go", model: "deepseek-v4.1-flash", maxTokens: 8192 },
      appendOnly: true,
      totalTokens: 795000,
    });
    const mismatch = { provider: "opencode-go", model: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 65536 };
    assert.equal(engine.avoidsGuardedPressure(agent, mismatch, 10000, 1000), false);
  }

  // 3) Turn-end maintenance (request == null) with omitted route.maxTokens:
  //    - with prepared reserve (all DSH versions) restores maxRewriteRatio=8 & blocks 36:1 low-gain cut
  //    - bare (no prepared reserve) restores maxRewriteRatio=8 on DSH 0.4 and stays fail-closed on 0.2/0.3
  {
    const withPrepared = makeFixture({ totalTokens: 235000, firstCutTokens: 2000, tailTokens: 54000, preparedMaxTokens: 65536 });
    await withPrepared.engine.finishTurn(withPrepared.agent, undefined, { skipCapture: true, stoppingTurn: 1 });
    const engP = withPrepared.decisions.find((d) => d.phase === "engine" && d.trigger === "turn-end");
    assert.equal(engP?.maxRewriteRatio, 8);
    assert.equal(engP?.gainGuardReason, "cache-rewrite");
    assert.equal(withPrepared.cuts.length, 0);

    const bare = makeFixture({ totalTokens: 235000, firstCutTokens: 2000, tailTokens: 54000, preparedMaxTokens: null });
    await bare.engine.finishTurn(bare.agent, undefined, { skipCapture: true, stoppingTurn: 1 });
    const engB = bare.decisions.find((d) => d.phase === "engine" && d.trigger === "turn-end");
    assert.equal(engB?.maxRewriteRatio, windowPressure ? 8 : 0);
    assert.equal(engB?.gainGuardReason, windowPressure ? "cache-rewrite" : "disabled");
  }

  // 4) Turn-end explicit turnEndMinGain & near-bigGate emergency lift
  {
    const explicitGain = makeFixture({
      totalTokens: 235000, firstCutTokens: 4000, tailTokens: 54000, preparedMaxTokens: 65536,
      liveConfig: { penroUsableWindow: 450000, bigGate: 750000, turnEndMinGain: 12000 },
    });
    await explicitGain.engine.finishTurn(explicitGain.agent, undefined, { skipCapture: true, stoppingTurn: 1 });
    const eng2 = explicitGain.decisions.find((d) => d.phase === "engine" && d.trigger === "turn-end");
    assert.equal(eng2?.effectiveTurnEndMinGain, 12000);
    assert.equal(eng2?.gainGuardReason, "cloud");

    const nearGate = makeFixture({ totalTokens: 700000, firstCutTokens: 2000, tailTokens: 54000, preparedMaxTokens: 65536 });
    await nearGate.engine.finishTurn(nearGate.agent, undefined, { skipCapture: true, stoppingTurn: 1 });
    const eng3 = nearGate.decisions.find((d) => d.phase === "engine" && d.trigger === "turn-end");
    assert.equal(eng3?.maxRewriteRatio, 0);
  }
});
