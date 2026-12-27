// A successful HTTP response alone says nothing about reasoning replay.
// Require the terminal Responses transformation report for the exact input.
import { createHash } from "node:crypto";
import { paused } from "./penro-controls.js";
import { hybridSettings, routeSettings } from "./settings.js";
import { bindObservedRequest, preparedReplayMatches } from "./penro-replay-boundary.js";
import { observeResponses } from "./penro-pi-observer.js";
import { signedResponses } from "./penro-route.js";
import { nativeWindow } from "./penro-responses-window.js";

const receipts = new WeakMap();
const prefixes = new WeakMap();
export const noticeName = "live-compact-replay";
const digest = text => createHash("sha256").update(text).digest("hex");
const present = text => typeof text === "string" && text.length > 0;

function closeToolPair(session, start, balanced) {
  const { nodes } = session.surface;
  if (start < 0) return;
  while (start < nodes.length && !balanced(session, nodes[start])) start++;
  return nodes[start];
}

// Keep the entire assistant item and the results of its outstanding tools.
// Compare opaque replay items by identity on the wire; never parse signatures.
function protectedRange(session, request, balanced) {
  const signatures = [];
  const nodes = session.surface.nodes;
  let last = -1;
  for (let i = 0; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]);
    if (event.type !== "assistant/message") continue;
    const { source, content } = event.data.message;
    const replay = source?.replayState;
    if (!replay?.blocks?.some(b => b.type === "reasoning")) {
      // Responses also gives ordinary text a signed item ID. Leave the
      // complete reply fixed instead of treating its metadata as plain.
      if (replay?.blocks?.some(b => b.textSignature || b.thoughtSignature)) last = i;
      continue;
    }
    const r = replay.response;
    if (source.kind !== "model" || r?.kind !== "pi-ai" || r.version !== 2 || r.api !== "openai-responses" ||
        source.provider !== request.provider || source.model !== request.model || r.provider !== source.provider ||
        r.model !== source.model || replay.blocks.length !== content.length) return;
    for (const [j, block] of replay.blocks.entries()) {
      if (block.type !== content[j].type) return;
      if (block.type !== "reasoning") continue;
      if (!present(block.thinkingSignature) || block.redacted) return;
      signatures.push(digest(block.thinkingSignature));
      last = i;
    }
  }
  if (!signatures.length || last < 0) return;
  const through = closeToolPair(session, last, balanced);
  if (through != null) return { through, signatures };
}

function verifyInput(params, route, signatures, notice) {
  if (params?.model !== route.model || params.store !== false || params.stream !== true ||
      params.previous_response_id != null || params.conversation != null || params.context_management != null ||
      (params.truncation != null && params.truncation !== "disabled") || !Array.isArray(params.input)) return;
  let count = 0, last = -1;
  for (const [i, item] of params.input.entries()) {
    if (item?.type !== "reasoning") continue;
    if (!present(item.encrypted_content) || digest(JSON.stringify(item)) !== signatures[count++]) return;
    last = i;
  }
  if (!count || count !== signatures.length) return;
  const prefix = digest(JSON.stringify([params.model, params.instructions, params.input.slice(0, last + 1)]));
  const sent = notice && params.input.slice(last + 1).some(item => item?.role === "user" &&
    (typeof item.content === "string" ? item.content.includes(notice) :
      item.content?.some(b => b.type === "input_text" && b.text.includes(notice))));
  return { prefix, tools: digest(JSON.stringify([params.tools])), sent };
}

function confirmation(sessionRef, receipt) {
  return scope => {
    const session = sessionRef.deref();
    if (!receipt.accepted || !session || receipt.generation !== scope.generation) return null;
    if (scope.operation !== "request") {
      // A completion belongs to the assistant event DSH actually admitted.
      const seq = session.surface.nodes[receipt.start];
      const event = seq == null ? null : session.eventAt(seq);
      const r = event?.data?.message?.source?.replayState?.response;
      if (event?.type !== "assistant/message" || event.data.interrupted || r?.responseId !== receipt.id) return null;
    }
    return { scope, keepThroughSeq: receipt.through };
  };
}

function admittedNotice(session, pending) {
  if (!pending || pending.generation !== session.surface.contentGeneration) return;
  for (let i = pending.revision; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (!event || ["turn/start", "request/header", "request/context", "model/selection"].includes(event.type)) return;
  }
  const seq = session.surface.nodes.at(-1);
  if (seq == null || seq < pending.revision) return;
  const event = session.eventAt(seq);
  const source = event?.data?.source;
  if (event?.type !== "user/message" || source?.kind !== "runtime-context" || source.form !== "snapshot") return;
  if (source.sections?.some(s => s.name === noticeName && s.text === pending.grant.notice)) return pending.grant;
}

// Publish only the outcome of the next replay after one local replacement.
// No message content, signatures, IDs, provider data or digests enter the log.
function reportReplay(engine, controller, session, previous, outcome) {
  if (!previous || previous.generation === session.surface.contentGeneration || previous.reported) return;
  previous.reported = true;
  let after;
  for (let i = previous.revision; i < session.seq; i++) {
    const event = session.eventAt(i);
    if (event?.surfaceOp?.op !== "replace") continue;
    if (after) return;
    const kind = event.data?.source?.kind;
    after = kind === "spine-checkpoint" ? "cut" : kind === "spine-fold" ? "fold" : null;
    if (!after) return;
  }
  if (!after) return;
  try {
    engine.recordDecision(controller.state, { phase: "responses-replay", after, result: outcome });
  } catch { /* Do not affect replay or authorization when diagnostics are unavailable. */ }
}

function rejectedMarker(error) {
  return error?.code === "invalid_encrypted_content" &&
    (error.param === "input[0]" || error.param === "input[0].encrypted_content");
}

// pi-ai renders a non-streaming HTTP error as a status and a JSON object.
// Free-form error text cannot identify which encrypted item was rejected.
function rejectedHttpMarker(failure, provider) {
  const prefix = `${provider} API error (400): `;
  if (failure?.status !== 400 || typeof failure.message !== "string" || !failure.message.startsWith(prefix)) return false;
  try {
    const detail = JSON.parse(failure.message.slice(prefix.length));
    return rejectedMarker(detail?.error ?? detail);
  } catch { return false; }
}

// The caller supplies only the agent-loop request and its prepared dispatch.
// A route name, a locally started series and store:false are never receipts.
export function observePrepared(engine, agent, controller, request, prepared, pairing, owns) {
  const previous = receipts.get(agent);
  const pending = previous?.current() && previous.engine.deref() === engine ? previous.pending : undefined;
  receipts.delete(agent);
  if (paused(controller.state) || routeSettings(engine.liveConfig).appendOnlyReasoningGuard !== "auto" ||
      !request.messages.some(signedResponses)) {
    bindObservedRequest(agent, request);
    return prepared;
  }
  const { session } = agent;
  const receipt = { generation: session.surface.contentGeneration, start: session.surface.nodes.length, revision: session.seq };
  const current = bindObservedRequest(agent, request, confirmation(new WeakRef(session), receipt));
  if (!current || !prepared) return prepared;
  const range = protectedRange(session, request, pairing.after);
  if (!range) return prepared;
  receipt.through = range.through;
  const grant = admittedNotice(session, pending);
  const route = { sessionId: session.id, provider: request.provider, model: request.model, api: "openai-responses" };
  const key = range.signatures.at(-1);
  const previousPrefix = prefixes.get(session);
  const window = nativeWindow(engine, agent, controller, route, () => current() && owns(engine, agent) &&
    !request.signal?.aborted && session.seq === receipt.revision && session.surface.contentGeneration === receipt.generation &&
    preparedReplayMatches(agent, request, route));
  let wire, completed, newReasoning, rejection, failedMarker;
  const callbacks = {
    onPayload(payload, model) {
      try {
        if (wire || completed) rejection = "ambiguous";
        wire = verifyInput(payload, route, range.signatures, grant?.notice);
        if (!rejection && wire?.sent) controller.l3SinceAttach.notices++;
        if (!wire || (previousPrefix?.key === key && previousPrefix.prefix !== wire.prefix)) rejection = "changed";
        if (!rejection) return window?.project(payload, model);
      } catch { rejection = "unknown"; }
    },
    onProviderStreamEvent(event) {
      if (event?.type === "response.failed") {
        if (failedMarker != null || completed) rejection = "ambiguous";
        failedMarker = rejectedMarker(event.response?.error);
        return;
      }
      if (event?.type !== "response.completed") return;
      const response = event.response;
      if (completed || failedMarker != null || !wire || response?.status !== "completed" || !present(response.id) ||
          response.previous_response_id != null || response.conversation != null || !Array.isArray(response.output)) {
        rejection = "unknown";
        return;
      }
      const changes = response.input_transformations;
      if (!Array.isArray(changes)) rejection = "unreported";
      else if (changes.length) rejection = changes.some(c => c?.reason === "prefix_mismatch") ? "prefix_mismatch" : "transformed";
      newReasoning = response.output.some(item => item?.type === "reasoning");
      completed = response.id;
      if (!rejection) window?.completed(response.output);
    },
  };
  return observeResponses(prepared, route, callbacks, chunk => {
    if (chunk.reason?.kind === "error") {
      if (!completed && wire && !rejection && (failedMarker || rejectedHttpMarker(chunk.reason.failure, route.provider)))
        window?.rejected();
      return;
    }
    const r = chunk.replayState?.response;
    if (!completed || !current() || request.signal?.aborted || agent.session !== session ||
        receipt.revision !== session.seq || receipt.generation !== session.surface.contentGeneration ||
        receipt.start !== session.surface.nodes.length ||
        r?.responseId !== completed || r.kind !== "pi-ai" || r.version !== 2 || r.api !== route.api ||
        r.provider !== route.provider || r.model !== route.model || !["stop", "toolUse"].includes(r.stopReason)) return;
    if (window?.stale) rejection = "changed";
    // A tool change may obtain fresh native proof, never a local edit grant
    // against the old tool set. The protected input itself must still match.
    const toolsChanged = previousPrefix?.key === key && previousPrefix.tools !== wire?.tools;
    if (previousPrefix?.key === key) reportReplay(engine, controller, session, previousPrefix,
      rejection ?? (toolsChanged ? "changed" : "accepted"));
    if (window?.finish(completed, rejection) || toolsChanged) return;
    if (window?.anchor != null) {
      // Native coverage can extend past the last reasoning block. Never
      // change the original input or the reply that proves this checkpoint.
      const { nodes } = session.surface;
      const start = Math.max(nodes.indexOf(receipt.through), nodes.indexOf(window.anchor));
      receipt.through = closeToolPair(session, start, pairing.after);
      if (receipt.through == null) return;
    }
    if (rejection || !wire || newReasoning ||
        !chunk.replayState.blocks?.every(b => b.type === "text" || b.type === "tool-call")) return;
    receipt.id = completed;
    receipt.accepted = true;
    const scope = engine.historyEditScope(agent, request, "request");
    if (!scope?.first || !current()) return;
    prefixes.set(session, { key, prefix: wire.prefix, tools: wire.tools, generation: receipt.generation, revision: session.seq });
    receipt.engine = new WeakRef(engine);
    receipt.current = current;
    receipts.set(agent, receipt);
    if (!paused(controller.state) && grant && wire.sent && previous.through === receipt.through && scope.first === grant.editScope.first &&
        hybridSettings(engine.liveConfig).stageFold && !controller.foldPaused()) {
      controller.grant = { ...grant, editScope: scope };
    }
  });
}

// Emit only through DSH’s durable runtime-context projection. A transient
// reminder disappearing on the following request could itself break replay.
export function replayContext(engine, agent, controller) {
  const receipt = receipts.get(agent);
  if (paused(controller.state) || !receipt?.current() || receipt.engine.deref() !== engine || !hybridSettings(engine.liveConfig).stageFold) return "";
  const session = agent.session;
  const scope = engine.historyEditScope(agent, undefined, "fold");
  if (!scope?.first || controller.grant) return "";
  if (receipt.pending?.revision === session.seq) return receipt.pending.grant.notice;
  const header = session.requestHeader();
  const text = controller.notice(agent, { ...header.config, tools: header.tools }, scope);
  if (!text || !controller.grant) return "";
  receipt.pending = { revision: session.seq, generation: receipt.generation, grant: controller.grant };
  controller.invalidateGrant();
  return text;
}
