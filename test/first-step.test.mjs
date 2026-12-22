import assert from "node:assert/strict";
import test from "node:test";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { buildSessionHeader } from "@deepseek-ai/dsh-session";
import { hybridSettings, engineConfig } from "../settings.js";
import { setup } from "./helpers/hybrid.mjs";

test("first step: explicit opt-in, no new option passed to the stock engine", () => {
  const env = { SPINE_FIRST_STEP_PREFIX: "1" };
  assert.equal(hybridSettings({}, {}).firstStepPrefix, false);
  assert.equal(hybridSettings({}, env).firstStepPrefix, true);
  assert.equal(hybridSettings({ firstStepPrefix: { get: () => false } }, env).firstStepPrefix, false);
  assert.equal("firstStepPrefix" in engineConfig({ firstStepPrefix: true }), false);
});

const message = (kind, fields = {}, text = kind) => createUserMessage({
  source: { kind, ...fields }, content: [{ type: "text", text }],
});
const task = message("user");
const relay = message("agent-message", { form: "relay", senderSessionId: "parent" });
const rules = message("agent-instructions", {
  form: "instructions", baseline: true, baselineIdentity: "workspace",
  changes: [{ action: "set", scope: ".", path: "AGENTS.md", digest: "v1" }],
});
const skills = message("skill-catalog", { form: "catalog", entries: [{ name: "review", description: "Review" }] });
const runtime = message("runtime-context", { form: "snapshot", sections: [{ name: "id", text: "current" }] });
const time = message("time-context", { form: "snapshot", sections: [{ name: "time", text: "now" }] });
const enter = (...messages) => Object.freeze({ kind: "enter", startsRequestSeries: true, messages: Object.freeze(messages) });
const batch = enter(task, rules, runtime, skills, time);

function preStep(x, decision, patch = {}) {
  const event = { agent: x.agent, turn: 1, step: 1, signal: x.signal, modelSelection: x.agent.options, messages: [task], ...patch };
  let calls = 0;
  return x.ctx.waterfall("agent/pre-step", event, async () => {
    assert.equal(++calls, 1);
    return typeof decision === "function" ? decision() : decision;
  });
}

test("first step: opt-in moves only existing messages, including an independent relay", async (t) => {
  const x = await setup(t, { firstStepPrefix: true, localCut: false });
  assert.equal("firstStepPrefix" in x.engine.config, false);
  const before = x.session.seq;
  for (const input of [task, relay]) {
    const decision = enter(input, rules, runtime, skills, time);
    const result = await preStep(x, decision, { messages: [input] });
    assert.equal(result.startsRequestSeries, true);
    const expected = [rules, skills, input, runtime, time];
    assert.equal(result.messages.length, expected.length);
    expected.forEach((m, i) => assert.equal(result.messages[i], m));
    assert.equal(await preStep(x, result, { messages: [input] }), result);
  }
  const reversed = await preStep(x, enter(task, time, skills, runtime, rules));
  assert.deepEqual(reversed.messages, [rules, skills, task, time, runtime]);
  const early = await preStep(x, enter(task, rules, runtime, skills));
  assert.deepEqual([...early.messages, time], (await preStep(x, batch)).messages);
  assert.equal(x.session.seq, before);
});

test("first step: the default preserves DSH order, both stable blocks are optional", async (t) => {
  const previous = process.env.SPINE_FIRST_STEP_PREFIX;
  delete process.env.SPINE_FIRST_STEP_PREFIX;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_FIRST_STEP_PREFIX;
    else process.env.SPINE_FIRST_STEP_PREFIX = previous;
  });
  const x = await setup(t);
  assert.equal(await preStep(x, batch), batch);
  x.engine.liveConfig = { firstStepPrefix: true };
  for (const stable of [rules, skills]) {
    assert.deepEqual((await preStep(x, enter(task, stable))).messages, [stable, task]);
  }
  x.begin();
  assert.equal(await preStep(x, batch), batch);
});

test("first step: automatic mode honors seeded sessions, engine ownership and stand-down", async (t) => {
  const config = { auto: true, firstStepPrefix: true };
  const fork = await setup(t, config, {
    header: buildSessionHeader("fork", { isSeeded: true }), events: [], inheritedEventCount: 0,
  });
  fork.agent.status = "running";
  assert.equal(await preStep(fork, batch), batch);
  const x = await setup(t, config);
  x.agent.status = "running";
  assert.deepEqual((await preStep(x, batch)).messages, [rules, skills, task, runtime, time]);
  const foreign = { ...x.agent, ctx: fork.agent.ctx };
  assert.equal(await preStep(x, batch, { agent: foreign }), batch);
  x.engine.standDown = () => true;
  assert.equal(await preStep(x, batch), batch);
});

test("first step: leave ambiguous input, incomplete context and downstream decisions alone", async (t) => {
  const x = await setup(t, { firstStepPrefix: true });
  const change = (m, fields) => ({ ...m, source: { ...m.source, ...fields } });
  for (const decision of [
    { kind: "reject" }, enter(task, runtime, time), enter({ ...task }, rules),
    enter(task, rules, message("unknown")), enter(task, rules, message("skill-invocation")),
    enter(task, skills, change(rules, { changes: [{ action: "remove" }] })),
    enter(task, skills, change(rules, { baseline: false })),
    enter(task, rules, change(skills, { update: true })), enter(task, rules, change(skills, { incomplete: true })),
    enter(task, rules, { ...skills, content: [{ type: "image" }] }),
    enter(task, rules, { ...skills, id: rules.id }), enter(task, rules, { ...rules, id: "another" }),
  ]) assert.equal(await preStep(x, decision), decision);
  for (const patch of [
    { turn: 2 }, { step: 2 }, { messages: [task, relay] }, { signal: AbortSignal.abort() },
  ]) assert.equal(await preStep(x, batch, patch), batch);
  const error = new Error("downstream");
  await assert.rejects(preStep(x, () => { throw error; }), (e) => e === error);
});
