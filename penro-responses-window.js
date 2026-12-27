// Native Responses windows are a transport projection, never a Session surface
// rewrite. A V4 record holds the opaque checkpoint and binds it to the exact
// original prefix; it is not a model-visible message or a local edit grant.
import { createHash } from "node:crypto";
import { paused } from "./penro-controls.js";
import { loadSessionStore } from "./adapter.js";
import { responsesCompactThreshold, routeSettings } from "./settings.js";

const type = "plugin:dsh-live-compact/responses-window";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const present = value => typeof value === "string" && !!value.trim();
const index = new WeakMap();
let records;

function latest(session, api) {
  const start = session.inheritedEventCount ?? 0;
  let cursor = index.get(session);
  if (!cursor || cursor.next > session.seq) cursor = { next: start };
  for (let i = session.seq - 1; i >= cursor.next; i--) {
    const event = session.eventAt(i);
    if (event?.type !== type) continue;
    cursor.record = api.pluginRecordOf(event);
    break;
  }
  cursor.next = session.seq;
  index.set(session, cursor);
  const record = cursor.record;
  if (!record) return;
  if (record.data?.retired === true) return;
  // Only non-surface plugin records may intervene before DSH admits the reply.
  // Do not search past a step boundary, a retry or another assistant.
  for (let seq = record.seq + 1; seq < session.seq; seq++) {
    const event = session.eventAt(seq);
    if (event && !event.surfaceOp && api.pluginRecordOf(event)) continue;
    if (event?.type === "assistant/message" && session.surface.nodes.includes(seq)) return { ...record, replySeq: seq };
    return;
  }
}

function marker(item) {
  return item?.type === "compaction" && present(item.id) && present(item.encrypted_content) &&
    Object.keys(item).every(k => ["type", "id", "encrypted_content", "created_by"].includes(k)) &&
    (item.created_by === undefined || typeof item.created_by === "string");
}

// Compare the provider identities of replayable outputs. The adapter may
// re-encode function arguments and text annotations on the next request.
function identities(items) {
  const keys = [];
  for (const item of items) {
    if (!present(item?.id)) return;
    if (item.type === "reasoning" && present(item.encrypted_content)) keys.push([item.type, item.id, item.encrypted_content]);
    else if (item.type === "message" && item.role === "assistant") keys.push([item.type, item.id]);
    else if (["function_call", "custom_tool_call"].includes(item.type) && present(item.call_id))
      keys.push([item.type, item.id, item.call_id, item.name]);
    else return;
  }
  if (keys.length) return digest(keys);
}


// DSH pi-ai currently issues only effort updates. Accept a fresh update
// from the service only if it restores the exact declared effort.
function effortOf(item) {
  if (item?.type === "configuration_update" && present(item.reasoning?.effort) &&
      Object.keys(item.reasoning).length === 1 && (item.id == null || present(item.id)) &&
      Object.keys(item).every(k => ["id", "type", "reasoning"].includes(k))) return item.reasoning.effort;
}

function prefixOf(payload, endpoint, size, tools) {
  return digest([endpoint, payload.model, payload.instructions, tools, payload.reasoning, payload.text,
    payload.input.slice(0, size)]);
}

function checkpoint(output, effort) {
  const last = output.findLastIndex(o => o?.type === "compaction");
  if (last < 0 || !marker(output[last])) return;
  // Keep the last checkpoint in output order. Reject any split tool pair,
  // missing configuration restoration or unrecognized output instead of
  // guessing which local item the server meant to replace.
  const preceding = [];
  for (const o of output.slice(0, last)) {
    if (marker(o) || effortOf(o)) continue;
    if (o?.type !== "reasoning" && o?.type !== "message") return;
    preceding.push(o);
  }
  const update = output[last + 1]?.type === "configuration_update" ? output[last + 1] : null;
  if ((update && !effort) || effortOf(update) !== effort) return;
  const ordinary = [...preceding, ...output.slice(last + (update ? 2 : 1))];
  const outputs = identities(ordinary);
  if (!outputs) return;
  return { item: output[last], update, skip: preceding.length, count: ordinary.length, outputs };
}

function resume(session, record, route, endpoint, payload) {
  const data = record.data;
  if (![1, 2].includes(data?.version) || data.session !== session.id || data.provider !== route.provider || data.model !== route.model ||
      !marker(data.item) || !present(data.id) || !Number.isSafeInteger(data.size) || data.size < 1 ||
      !Number.isSafeInteger(data.count) || data.count < 1 || data.size + data.count > payload.input.length ||
      !Number.isSafeInteger(data.skip) || data.skip < 0 || data.skip > data.count || !present(data.outputs)) return;
  // The async stream terminates just before the host admits the assistant.
  // An abandoned or retried stream never owns a replacement window.
  const next = session.eventAt(record.replySeq);
  const response = next?.data?.message?.source?.replayState?.response;
  if (next?.type !== "assistant/message" || next.data.interrupted ||
      response?.responseId !== data.id || response.provider !== route.provider || response.model !== route.model ||
      response.api !== route.api) return;
  const effort = payload.input.slice(0, data.size).findLast(i => i?.type === "configuration_update");
  if ((data.update !== null && !effortOf(data.update)) || effortOf(effort) !== effortOf(data.update)) return;
  const ordinary = payload.input.slice(data.size, data.size + data.count);
  if (ordinary.slice(0, data.skip).some(i => !["reasoning", "message"].includes(i?.type)) ||
      identities(ordinary) !== data.outputs) return;
  // V1 hashed tools together with the prefix. Keep its exact-match rule.
  const legacy = data.version === 1;
  if (data.prefix !== prefixOf(payload, endpoint, data.size, legacy ? payload.tools : undefined)) return;
  if (!legacy) {
    if (!present(data.tools)) return;
    // Renew on a tool-only change, without sending the old marker.
    if (data.tools !== digest([payload.tools])) return payload.input;
  }
  const head = data.update === null ? [data.item] : [data.item, data.update];
  return [...head, ...payload.input.slice(data.size + data.skip)];
}

// Use the documented inline context_management protocol on the selected
// adapter only. No extra model call, credential lookup or retry.
export function nativeWindow(engine, agent, controller, route, live) {
  const threshold = responsesCompactThreshold(engine.liveConfig, route);
  if (!threshold) return;
  const { session } = agent;
  let api, sent, pending, blocked = false, anchor;
  function valid() {
    const selected = agent.model?.current?.() ?? agent.options;
    return live() && !paused(controller.state) && agent.session === session && !engine.disposed &&
      routeSettings(engine.liveConfig).appendOnlyReasoningGuard === "auto" &&
      responsesCompactThreshold(engine.liveConfig, route) === threshold &&
      [selected, session.requestHeader()?.config, session.requestContext()].every(r =>
        r?.provider === route.provider && r.model === route.model);
  }
  function log(result) {
    try { engine.recordDecision(controller.state, { phase: "responses-window", result }); } catch {}
  }
  function retire() {
    if (sent?.replaySeq == null || !valid() || latest(session, api)?.seq !== sent.replaySeq) return;
    api.appendPluginRecord(session, type, { version: 1, retired: true });
    return true;
  }
  return {
    get anchor() { return anchor; },
    get stale() { return blocked && !sent; },
    async project(payload, model) {
      try {
        if (model?.api !== route.api || model.provider !== route.provider || model.id !== route.model ||
            !present(model.baseUrl) || payload.input.some(i => ["compaction", "compaction_trigger"].includes(i.type))) return;
        const updates = payload.input.filter(i => i.type === "configuration_update");
        if (updates.some(i => !effortOf(i))) return;
        api = await (records ??= loadSessionStore().catch(() => null));
        if (!api?.appendPluginRecord || !api.pluginRecordOf || !valid()) return;
        const prior = latest(session, api);
        blocked = !!prior;
        const input = prior ? resume(session, prior, route, model.baseUrl, payload) : payload.input;
        if (!input) { log("stale"); return; }
        const replayed = prior && input !== payload.input;
        if (replayed) anchor = prior.replySeq;
        const size = payload.input.length;
        sent = { size, prefix: prefixOf(payload, model.baseUrl, size), tools: digest([payload.tools]),
          replaySeq: replayed ? prior.seq : undefined, effort: effortOf(updates.at(-1)) };
        blocked = !!prior && !replayed;
        if (blocked) log("refresh");
        return { ...payload, input, context_management: [{ type: "compaction", compact_threshold: threshold }] };
      } catch { sent = undefined; }
    },
    rejected() {
      if (retire()) log("rejected");
    },
    completed(output) {
      if (!sent || !output.some(i => i?.type === "compaction")) return;
      blocked = true;
      pending = checkpoint(output, sent.effort);
    },
    finish(id, rejection) {
      if (!sent) return blocked;
      if (!valid()) return true;
      if (rejection) {
        log(rejection);
        if (["transformed", "prefix_mismatch"].includes(rejection)) retire();
        return true;
      }
      if (sent.replaySeq != null) log("replayed");
      // Replaying a previous checkpoint need not exclude safe work after it.
      // A newly produced checkpoint, however, still has to be admitted.
      if (!pending) return blocked;
      try {
        api.appendPluginRecord(session, type, { version: 2, session: session.id, provider: route.provider,
          model: route.model, id, size: sent.size, prefix: sent.prefix, tools: sent.tools, ...pending });
        log("checkpoint");
      } catch { log("unavailable"); }
      return true;
    },
  };
}
