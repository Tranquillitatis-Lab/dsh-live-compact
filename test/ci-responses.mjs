// Run against a built DSH checkout, with the same dsh-llm peer version.
// The SDK and adapter are real. Only fetch is replaced; no key, network or saved profile is used.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createAssistantMessage, createToolResultMessage, LlmRuntime, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { renderContextSections } from "@deepseek-ai/dsh-system-prompt";
import { setup } from "./helpers/hybrid.mjs";

const checkout = process.argv[2];
if (!checkout) throw Error("Usage: node test/ci-responses.mjs <built DSH checkout>");
const load = path => import(pathToFileURL(resolve(checkout, "packages", path)));
const { PiAiAdapter } = await load("llm/llm-pi-ai/lib/types/adapter.js");
const { resolveProfiles } = await load("llm/llm-pi-ai/lib/types/config.js");
const { RuntimeContextProjection } = await load("core/agent-loop/lib/types/runtime-context.js");
const route = { provider: "local-proof", model: "gpt-6.3" };
const url = "http://127.0.0.1:1/v1";

async function installLlm(ctx) {
  await ctx.plugin(LlmRuntime);
  const profiles = resolveProfiles({ [route.provider]: {
    baseURL: url, api: "openai-responses", models: [{ id: route.model, contextWindow: 40000, reasoning: true }],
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

test("DSH + pi-ai: replay a Responses tool trajectory through L2 and L3", async t => {
  const x = await setup(t, {}, undefined, undefined, undefined, installLlm);
  Object.assign(x.agent.options, route);
  x.begin("initial job");
  x.append("request/context", { ...route, contextWindow: 40000 });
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
    if (n > 1) {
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
    output.push({
      type: "function_call", status: "completed", id: "fc_" + n, call_id: "call_" + n,
      name: fold ? "live_compact_context" : "shell",
      arguments: JSON.stringify(fold ? { action: "fold", changes: [
        { start_id: notice[1], text: "Build succeeded." },
      ] } : { command: "pwd" }),
    });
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
  });

  async function step(text, refresh = false) {
    const pair = x.nextStep();
    x.append("step/start", pair);
    const prepared = await x.llm.prepareCall(route);
    if (refresh) {
      const p = x.contexts.get("live-compact-replay");
      const sections = renderContextSections({ contexts: [{ ...p, text: p.text({ session: x.session, scope: x.agent }) }] });
      const reminder = projection.project(sections);
      if (reminder) x.append("user/message", reminder, { surfaceOp: "append" });
    }
    const req = Object.freeze(markAgentLoopRequest({
      ...prepared.config, messages: Object.freeze(x.session.deriveMessages()), sessionId: x.session.id, signal: x.signal,
    }));
    const content = [];
    let finish;
    for await (const chunk of prepared.stream(req)) {
      if (chunk.type === "block-end") content[chunk.index] = chunk.block;
      if (chunk.type === "finish") finish = chunk;
    }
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

  await step("protected tool result");
  for (let i = 0; i < 15; i++) await step("healthy log\n".repeat(1500));
  x.end();
  x.capture();
  const measure = () => x.meter.measure(x.session).totalTokens;
  const beforeCut = measure();
  assert.equal(await x.engine.finishTurn(x.agent, x.session.snapshotEvents(), { skipCapture: true }), true);
  const afterCut = measure();
  assert.ok(afterCut < beforeCut);
  const cut = x.session.snapshotEvents().find(e => e.data?.source?.kind === "spine-checkpoint");
  x.begin("continue");
  await step("tail after L2");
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
  assert.ok(checks.slice(1, -1).every(Boolean));
  assert.equal(seen, 19);
  const archives = [];
  for (const target of ["cut:" + cut.data.source.compactionId, result.folded[0]]) {
    const page = await x.context({ action: "read", target });
    assert.ok(page.totalLines > 1);
    archives.push(page.totalLines);
  }
  t.diagnostic(JSON.stringify({ requests: n, replays: seen, beforeCut, afterCut, beforeFold, afterFold, archives }));
});
