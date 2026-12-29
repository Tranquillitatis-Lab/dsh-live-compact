// Run against a built DSH checkout, with the same dsh-llm peer version.
// The SDK and adapter are real. Only fetch is replaced; no key, network or saved profile is used.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createAssistantMessage, createToolResultMessage, LlmRuntime, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { renderContextSections } from "@deepseek-ai/dsh-system-prompt";
import { persist, setup } from "./helpers/hybrid.mjs";

const checkout = process.argv[2];
if (!checkout) throw Error("Usage: node test/ci-responses.mjs <built DSH checkout>");
const load = path => import(pathToFileURL(resolve(checkout, "packages", path)));
const { PiAiAdapter } = await load("llm/llm-pi-ai/lib/types/adapter.js");
const { resolveProfiles } = await load("llm/llm-pi-ai/lib/types/config.js");
const { RuntimeContextProjection } = await load("core/agent-loop/lib/types/runtime-context.js");
const route = { provider: "local-proof", model: "gpt-6.3" };
const contextWindow = 80_000;
const url = "http://127.0.0.1:1/v1";

async function installLlm(ctx) {
  await ctx.plugin(LlmRuntime);
  const profiles = resolveProfiles({ [route.provider]: {
    baseURL: url, api: "openai-responses", models: [{ id: route.model, contextWindow, reasoning: true }],
  } });
  ctx.llm.registerAdapter([route.provider], new PiAiAdapter({
    profiles: () => profiles,
    auth: {
      credentials: { read: async () => undefined, list: async () => [] },
      authContext: { env: async () => undefined, fileExists: async () => false },
    },
    resolveApiKey: async () => "offline-fixture",
    onReplayDegrade: () => assert.fail("unexpected replay degradation"),
  }));
  return ctx.llm;
}

function reply(id, output, negative) {
  const events = [{ type: "response.created", response: { id, model: route.model } }];
  for (const [output_index, item] of output.entries()) {
    const partial = { ...item, status: "in_progress" };
    if (item.type === "function_call") partial.arguments = "";
    events.push({ type: "response.output_item.added", item: partial, output_index });
    events.push({ type: "response.output_item.done", item, output_index });
  }
  events.push({ type: "response.completed", response: {
    id, model: route.model, status: "completed", output,
    input_transformations: negative ? [{ type: "reasoning", action: "removed", id: "rs_1", reason: "prefix_mismatch" }] : [],
  } });
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    status: 200, headers: { "content-type": "text/event-stream" },
  });
}

async function dispatch(x, prepared) {
  const req = Object.freeze(markAgentLoopRequest({
    ...prepared.config, messages: Object.freeze(x.session.deriveMessages()), sessionId: x.session.id, signal: x.signal,
  }));
  const content = [];
  let finish;
  for await (const chunk of prepared.stream(req)) {
    if (chunk.type === "block-end") content[chunk.index] = chunk.block;
    if (chunk.type === "finish") finish = chunk;
  }
  return { content, finish };
}

async function toolStep(x, text, checks, projection, fold = false) {
  const pair = x.nextStep();
  x.append("step/start", pair);
  const prepared = await x.llm.prepareCall(route);
  if (projection) {
    const p = x.contexts.get("live-compact-replay");
    const sections = renderContextSections({ contexts: [{ ...p, text: p.text({ session: x.session, scope: x.agent }) }] });
    const reminder = projection.project(sections);
    if (reminder) x.append("user/message", reminder, { surfaceOp: "append" });
  }
  const { content, finish } = await dispatch(x, prepared);
  assert.equal(finish.reason.kind, "tool-calls");
  const message = createAssistantMessage({ source: { ...route, replayState: finish.replayState }, content });
  x.append("assistant/message", { ...pair, stream: [], message }, { surfaceOp: "append" });
  const call = content.at(-1), callId = call.id;
  x.append("tool/call", { ...pair, name: call.name, arguments: call.arguments, callId });
  checks.push(!!x.engine.historyEditScope(x.agent, undefined, "cut")?.first);
  const result = fold ? await x.context(JSON.parse(call.arguments), { callId, rootCallId: callId }) : undefined;
  x.append("tool/result", { ...pair, message: createToolResultMessage({
    callId, content: [{ type: "text", text }], isError: false,
  }) }, { surfaceOp: "append" });
  x.append("step/end", pair);
  return result;
}

test("DSH + pi-ai: replay a Responses tool trajectory through L2 and L3", t => exerciseSuffix(t, false));
test("L2 and L3 resume after a native checkpoint when safe work accumulates", t => exerciseSuffix(t, true));

async function exerciseSuffix(t, native) {
  const config = native ? { responsesCompactionRoutes: [{ ...route, compactThreshold: 4096 }] } : {};
  const x = await setup(t, config, undefined, undefined, undefined, undefined, installLlm);
  const checkpoint = { type: "compaction", id: "cmp_mixed", encrypted_content: "mixed-window" };
  Object.assign(x.agent.options, route);
  x.begin("initial job");
  x.append("request/context", { ...route, contextWindow });
  const projection = new RuntimeContextProjection(x.ctx, x.session);
  let n = 0, prefix, fold = false, negative = false, seen = 0;
  const checks = [];
  const audit = [];
  const record = x.engine.recordDecision.bind(x.engine);
  x.engine.recordDecision = (state, item) => {
    if (item.phase === "responses-replay") audit.push([item.after, item.result]);
    return record(state, item);
  };
  t.mock.method(globalThis, "fetch", async (address, init) => {
    assert.equal(String(address), url + "/responses");
    const { input } = JSON.parse(init.body);
    const id = "resp_" + (++n);
    if (native && n > 2) {
      assert.deepEqual(input[0], checkpoint);
      assert.equal(input[1].call_id, "call_2");
      assert.equal(input[2].call_id, "call_2");
      assert.equal(input[2].type, "function_call_output");
      seen++;
    } else if (n > 1) {
      assert.equal(input.filter(i => i.type === "reasoning").length, 1);
      assert.equal(input[1].encrypted_content, "synthetic-opaque");
      // The preceding user request, reasoning, co-issued call and its result.
      prefix ??= structuredClone(input.slice(0, 4));
      assert.deepEqual(input.slice(0, 4), prefix);
      seen++;
    }
    const notice = JSON.stringify(input).match(/<live_compact_notice>Completed ranges: ([a-z0-9_-]+)/i);
    if (fold) assert.ok(notice);
    const output = [];
    if (n === 1) output.push({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "synthetic-opaque" });
    if (native && n === 2) output.push(checkpoint);
    output.push({
      type: "function_call", status: "completed", id: "fc_" + n, call_id: "call_" + n,
      name: fold ? "live_compact_context" : "shell",
      arguments: JSON.stringify(fold ? { action: "fold", changes: [
        { start_id: notice[1], text: "Build succeeded." },
      ] } : { command: "pwd" }),
    });
    return reply(id, output, negative);
  });

  const step = (text, refresh) => toolStep(x, text, checks, refresh && projection, fold);

  await step("protected tool result");
  if (native) await step("also protected by the native checkpoint");
  for (let i = 0; i < 15; i++) await step("healthy log\n".repeat(1500));
  x.end();
  x.capture();
  const measure = () => x.meter.measure(x.session).totalTokens;
  const beforeCut = measure();
  assert.ok(beforeCut < contextWindow);
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const afterCut = measure();
  assert.ok(afterCut < beforeCut);
  const cut = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  x.begin("continue");
  // Rebuild pressure with new exchanges after the local cut and its cooldown.
  let additional = 0;
  while (measure() < contextWindow - 750 && additional < 25) {
    await step("log\n".repeat(Math.min(3200, contextWindow - measure() - 500)));
    additional++;
  }
  assert.ok(additional > 0 && measure() < contextWindow);
  const beforeFold = measure();
  fold = true;
  const result = await step("folded", true);
  fold = false;
  const afterFold = measure();
  assert.ok(afterFold < beforeFold);
  await step("tail after L3", true);
  assert.deepEqual(audit, [["cut", "accepted"], ["fold", "accepted"]]);
  negative = true;
  await step("do not allow", true);
  assert.equal(checks.at(-1), false);
  if (native) assert.equal(checks[1], false);
  assert.ok(checks.slice(native ? 2 : 1, -1).every(Boolean));
  assert.equal(seen, (native ? 19 : 18) + additional);
  const archives = [];
  for (const target of ["cut:" + cut.data.source.compactionId, result.folded[0]]) {
    const page = await x.context({ action: "read", target });
    assert.ok(page.totalLines > 1);
    archives.push(page.totalLines);
  }
  t.diagnostic(JSON.stringify({ requests: n, replays: seen, beforeCut, afterCut, beforeFold, afterFold, archives }));
}

async function reopen(t, x, config) {
  const saved = await persist(x);
  await saved.reopen();
  const read = await saved.backend().open(x.session.id, "read");
  try {
    const stored = { header: read.header, inheritedEventCount: 0, ...await read.read() };
    x = await setup(t, config, stored, undefined, undefined, undefined, installLlm);
  } finally { await read.close(); }
  Object.assign(x.agent.options, route);
  return x;
}

test("dense reasoning: replay the last native checkpoint and keep the tool pair across reopen", async t => {
  const config = { responsesCompactionRoutes: [{ ...route, compactThreshold: 4096 }] };
  let x = await setup(t, config, undefined, undefined, undefined, undefined, installLlm);
  Object.assign(x.agent.options, route);
  x.begin("Keep every original on disk");
  x.append("request/context", { ...route, contextWindow });
  const sent = [], audit = [];
  const observe = () => {
    const record = x.engine.recordDecision.bind(x.engine);
    x.engine.recordDecision = (state, entry) => {
      if (entry.phase === "responses-window") audit.push(entry.result);
      return record(state, entry);
    };
  };
  observe();
  const marker = n => ({ type: "compaction", id: "cmp_" + n, encrypted_content: "native-opaque-" + n });
  const reasoning = n => ({ type: "reasoning", id: "rs_" + n, encrypted_content: "opaque-" + n, summary: [] });
  t.mock.method(globalThis, "fetch", async (address, init) => {
    assert.equal(String(address), url + "/responses");
    const n = sent.push(JSON.parse(init.body));
    const output = [];
    if (n === 4 || n === 7) output.push(marker(n));
    output.push(reasoning(n));
    output.push({ type: "function_call", status: "completed", id: "fc_" + n, call_id: "call_" + n,
      name: "shell", arguments: JSON.stringify({ command: "pwd" }) });
    return reply("resp_" + n, output, false);
  });
  const permissions = [];
  const step = i => toolStep(x, "output " + i + "\n" + "healthy log\n".repeat(950), permissions);
  for (let i = 1; i <= 4; i++) await step(i);
  const original = structuredClone(x.session.deriveMessages());
  assert.deepEqual(sent[3].context_management, [{ type: "compaction", compact_threshold: 4096 }]);
  assert.equal(sent[3].input.filter(i => i.type === "reasoning").length, 3);
  x = await reopen(t, x, config);
  observe();
  x.begin("continue");
  for (let i = 5; i <= 8; i++) await step(i);
  const bytes = sent.map(p => Buffer.byteLength(JSON.stringify(p.input)));
  for (const n of [4, 7]) {
    const next = sent[n].input;
    assert.deepEqual(next[0], marker(n));
    assert.deepEqual(next[1], reasoning(n));
    assert.equal(next[2].call_id, "call_" + n);
    assert.equal(next[3].call_id, "call_" + n);
    assert.equal(next[3].type, "function_call_output");
    assert.equal(next.filter(i => i.type === "compaction").length, 1);
    assert.ok(next.length < sent[n - 1].input.length);
    assert.ok(bytes[n] < bytes[n - 1]);
  }
  assert.deepEqual(sent[5].input.slice(0, sent[4].input.length), sent[4].input);
  assert.deepEqual(x.session.deriveMessages().slice(0, original.length), original);
  assert.ok(permissions.every(value => !value));
  assert.equal(audit.filter(r => r === "checkpoint").length, 2);
  assert.ok(audit.includes("replayed"));
  t.diagnostic(JSON.stringify({ requests: sent.length, bytes, sentItems: sent.map(p => p.input.length),
    localMessages: x.session.deriveMessages().length, replayedAfterReopen: true }));
});

for (const transport of ["HTTP 400", "response.failed"]) {
  test(`${transport}: an invalid marker stays retired across V4 reopen without a retry`, async t => {
    const config = { responsesCompactionRoutes: [{ ...route, compactThreshold: 4096 }] };
    let x = await setup(t, config, undefined, undefined, undefined, undefined, installLlm);
    Object.assign(x.agent.options, route);
    x.begin("Reject only the first checkpoint");
    x.append("request/context", { ...route, contextWindow });
    const sent = [];
    const marker = n => ({ type: "compaction", id: "cmp_" + n, encrypted_content: "synthetic-" + n });
    t.mock.method(globalThis, "fetch", async (address, init) => {
      assert.equal(String(address), url + "/responses");
      const n = sent.push(JSON.parse(init.body));
      if (sent.at(-1).input[0]?.id === "cmp_2") {
        const error = { type: "invalid_request_error", code: "invalid_encrypted_content",
          param: "input[0]", message: "Synthetic checkpoint rejected" };
        if (transport === "HTTP 400") return Response.json({ error }, { status: 400 });
        const response = { id: "resp_" + n, model: route.model, status: "failed", error };
        return new Response(`event: response.failed\ndata: ${JSON.stringify({ type: transport, response })}\n\n`,
          { headers: { "content-type": "text/event-stream" } });
      }
      const output = n === 2 || n === 4 ? [marker(n)] : [];
      output.push({ type: "reasoning", id: "rs_" + n, encrypted_content: "opaque-" + n, summary: [] },
        { type: "function_call", status: "completed", id: "fc_" + n, call_id: "call_" + n, name: "shell", arguments: "{}" });
      return reply("resp_" + n, output, false);
    });
    const checks = [];
    await toolStep(x, "first", checks);
    await toolStep(x, "second", checks);
    const pair = x.nextStep();
    x.append("step/start", pair);
    const { finish } = await dispatch(x, await x.llm.prepareCall(route));
    assert.equal(finish.reason.kind, "error");
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2].input[0], marker(2));
    x.append("step/end", pair);
    x.end();
    x = await reopen(t, x, config);
    x.begin("A new message");
    await toolStep(x, "fourth", checks);
    await toolStep(x, "fifth", checks);
    assert.equal(sent.length, 5);
    assert.ok(sent[3].context_management);
    assert.ok(!sent[3].input.some(item => item.type === "compaction"));
    assert.equal(sent[3].input.filter(item => item.type === "function_call_output").length, 2);
    assert.deepEqual(sent[4].input[0], marker(4));
    assert.ok(checks.every(value => !value));
  });
}
