import { validArchiveId } from "./penro-ids.js";
import { ingressProof, loadBoundIngress } from "./penro-vault.js";

// A name-only mention may be precisely what is missing its source. A different
// measurement alongside that name makes automatic reuse unsafe.
function hasValues(text, id) {
  return text.includes(id) && /[0-9]/.test(text.replaceAll(id, "").replace(/(?<![0-9])[23]D(?![0-9])/gi, ""));
}

// Automatic context is more restrictive than an explicit archive read. Only
// a single identifier in a genuine user message may select a numeric record.
export function requestedId(message) {
  if (message?.role !== "user" || message.source?.kind !== "user" || !Array.isArray(message.content)) return;
  const ids = new Set();
  for (const part of message.content) {
    if (part.type !== "text" || typeof part.text !== "string" || part.text.length > 8192) return;
    for (const match of part.text.matchAll(/[`"「“]([\p{L}][\p{L}\p{N}_-]{1,95})[`"」”]/gu)) ids.add(match[1]);
    for (const [id] of part.text.matchAll(/[A-Za-z0-9_-]+/g)) {
      if (id.length >= 4 && id.length <= 96 && /^[A-Za-z][A-Za-z0-9]*[-_][A-Za-z0-9_-]+$/.test(id)) ids.add(id);
      if (ids.size > 1) return;
    }
  }
  if (ids.size !== 1) return;
  const [id] = ids;
  if (!message.content.some(part => hasValues(part.text, id))) return id;
}

// Short numeric vectors and matrices are common coordinate representations.
// Do not accept a string or an object inside a numeric array.
function numeric(value, depth = 0) {
  return typeof value === "number" || (depth < 2 && Array.isArray(value) && value.length > 0 &&
    value.length <= 16 && value.every(v => numeric(v, depth + 1)));
}

// Select a complete, flat, single-line source object. Reject free-form text,
// escaped/duplicate keys and ambiguous names instead of promoting arbitrary tool
// output into a user-facing message. JSON.parse is never used to print a value.
function numericRecord(raw, id, at) {
  if (raw[at - 1] !== '"' || raw[at + id.length] !== '"') return;
  const start = raw.lastIndexOf("{", at), end = raw.indexOf("}", at);
  if (start < 0 || end < 0 || end - start >= 384) return;
  const text = raw.slice(start, end + 1);
  if (/[{}\\\r\n<>]/.test(text.slice(1, -1))) return;
  try {
    const data = JSON.parse(text);
    const keys = Object.keys(data);
    if (keys.length !== (text.match(/:/g) ?? []).length || !keys.every(k => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k))) return;
    if (!Object.values(data).some(v => numeric(v))) return;
    if (!keys.some(k => data[k] === id && /^(?:part|name|id|key|label|code|ref|object|component|identifier)$/i.test(k))) return;
    if (keys.every(k => {
      const v = data[k];
      return numeric(v) || typeof v === "boolean" || v === null || v === id ||
        (/^units?$/i.test(k) && typeof v === "string" && /^[a-zA-Zµ°%]{1,6}$/.test(v));
    })) return { start, text };
  } catch { /* Not a complete record. */ }
}

function activeId(session) {
  const nodes = session.surface.nodes;
  for (let i = nodes.length - 1; i >= Math.max(0, nodes.length - 128); i--) {
    const event = session.eventAt(nodes[i]);
    if (event?.type === "user/message" && event.data.source?.kind === "user") return requestedId(event.data);
  }
}

const structured = text => /^(JSON array|JSON object keys|NDJSON) /.test(text);

export function activeSample(session, raw, preview) {
  if (raw.length > 200000 || !structured(preview) || session.header?.origin === "subagent" || session.header?.isSeeded) return;
  const id = activeId(session);
  if (!id) return;
  const at = raw.indexOf(id);
  if (at < 0 || raw.indexOf(id, at + 1) >= 0) return;
  const sample = numericRecord(raw, id, at);
  if (sample && !preview.includes(sample.text)) return sample.text;
}

function checkpointKey(event) {
  if (event?.type !== "user/message" || event.surfaceOp?.op !== "replace") return;
  const source = event.data.source;
  if (source?.kind === "spine-fold" && !source.isDeleted && source.foldId === source.compactionId)
    return "fold:" + source.foldId;
  if (source?.kind === "spine-checkpoint" && source.backupName) return "cut:" + source.compactionId;
}

// Follow only host-recorded replacements. A directory line, assistant text,
// or quoted shadow pointer cannot authorize another archive read.
export function evidenceBindings(session, query, target, automatic) {
  if (session.inheritedEventCount || session.header?.isSeeded || session.header?.origin === "subagent" ||
      session.surface.nodes.length > 4096) return;
  const proofs = [], pending = [];
  let remaining = 256, roots = 0;
  function include(event, selected) {
    const { toolCallId, content, isError } = event.data.message;
    const preview = validArchiveId("ingress", toolCallId) && content.some(block => block.type === "text" &&
      block.text.includes(`[shadow:ingress:${toolCallId}]\n[Live Compact ingress preview:`));
    if (!preview) {
      return !automatic || !content.some(block => block.type === "text" && hasValues(block.text, query));
    }
    if (automatic && !structured(content[0]?.text)) return !content.some(b => b.type === "text" && hasValues(b.text, query));
    if (isError || proofs.length >= 4) return false;
    proofs.push({ ...ingressProof(session, event, automatic), selected });
    return true;
  }
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.seq !== seq) return;
    const key = checkpointKey(event);
    if (key && (automatic || key === target)) {
      const selected = !target || key === target;
      if (target && selected) roots++;
      pending.push({ card: event, selected });
    }
    if (automatic && event.type === "user/message" && !key && event.data.content?.some(
      block => block.type === "text" && hasValues(block.text, query))) return;
    if (automatic && event.type === "tool/result" && !include(event, !target)) return;
  }
  if (target && roots !== 1) return;
  while (pending.length) {
    const { card, selected } = pending.pop();
    const price = session.eventAt(card.seq - 1);
    const refs = card.sourceEventSeqs, seqs = price?.data?.shadowedSeqs;
    const range = price?.data?.shadowedRange;
    if (price?.seq !== card.seq - 1 || !Array.isArray(seqs) || !seqs.length || seqs.length > remaining ||
        !Array.isArray(refs) || range?.start !== card.surfaceOp.startSeq || range?.end !== card.surfaceOp.endSeq ||
        seqs[0] !== range.start || seqs.at(-1) !== range.end) return;
    // DSH 0.2 local cuts use a start/summary pair. Neither a summary alone
    // nor a different compaction with a matching span proves this edge.
    let header = 1;
    if (price.type === "compaction/summary" && card.data.source.kind === "spine-checkpoint") {
      const start = session.eventAt(price.seq - 1);
      if (start?.type !== "compaction/start" || start.seq !== price.seq - 1 || refs[0] !== start.seq ||
          !price.data.compactionId || start.data.compactionId !== price.data.compactionId ||
          price.data.compactionId !== card.data.source.compactionId) return;
      header = 2;
    } else if (price.type !== "compaction/prune") return;
    if (refs.length !== seqs.length + header || refs[header - 1] !== price.seq) return;
    remaining -= seqs.length;
    for (const [i, seq] of seqs.entries()) {
      if (!Number.isSafeInteger(seq) || seq < 0 || seq >= card.seq - header || refs[i + header] !== seq ||
          (i && seq <= seqs[i - 1])) return;
      const event = session.eventAt(seq);
      if (event?.seq !== seq) return;
      if (event.type === "user/message") {
        if (!checkpointKey(event)) return;
        pending.push({ card: event, selected });
      }
      if (event.type === "tool/result" && !include(event, selected)) return;
    }
  }
  if (proofs.length) return proofs;
}

// Worker only. Every candidate must be readable; a missing archive cannot
// turn an ambiguous name into a unique match. Never return a whole archive.
export function findEvidence({ sessionKey, proofs, query, automatic }) {
  let remaining = 256 * 1024, found;
  for (const proof of proofs) {
    const { text: raw, bytes } = loadBoundIngress(sessionKey, proof, remaining);
    remaining -= bytes;
    const at = raw.indexOf(query);
    if (at < 0) continue;
    if (!proof.selected || found || raw.indexOf(query, at + 1) >= 0) return;
    const record = numericRecord(raw, query, at);
    if (automatic && !record) return;
    const lineStart = raw.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = raw.indexOf("\n", at);
    let start = record?.start ?? Math.max(lineStart, at - 96);
    let end = record ? start + record.text.length : Math.min(lineEnd < 0 ? raw.length : lineEnd, at + query.length + 160);
    if (start && /[\uDC00-\uDFFF]/.test(raw[start])) start--;
    if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end++;
    let line = 1;
    for (let i = 0; i < lineStart; i++) if (raw[i] === "\n") line++;
    found = { target: proof.target, seq: proof.seq, line, historical: true,
      column: start - lineStart, matchColumn: at - lineStart, text: raw.slice(start, end) };
  }
  return found;
}

export async function linkedEvidence(engine, agent, args, page, estimate, signal) {
  const { target } = args;
  if (signal?.aborted || (args.offset ?? 1) !== 1 || (args.column ?? 0) !== 0 || !/^(cut|fold):[^:#]+$/.test(target)) return;
  const session = agent.session, revision = session.seq;
  const implicit = args.query === undefined;
  const query = implicit ? activeId(session) : args.query;
  if (!query?.trim() || !query.isWellFormed() || query.includes("\n")) return;
  const evidence = await engine.lookupEvidence(agent, query, target, signal, implicit);
  if (!evidence || session !== agent.session || session.seq !== revision ||
      page.lines.some(row => row.text.includes(evidence.text)) || page.hit?.text.includes(evidence.text)) return;
  if (estimate(JSON.stringify({ ...page, evidence })) <= 3900) return evidence;
}
