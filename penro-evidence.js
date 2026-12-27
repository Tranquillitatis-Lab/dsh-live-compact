import { validArchiveId } from "./penro-ids.js";
import { loadBoundIngress } from "./penro-vault.js";

function checkpointKey(event) {
  if (event?.type !== "user/message" || event.surfaceOp?.op !== "replace") return;
  const source = event.data.source;
  if (source?.kind === "spine-fold" && !source.isDeleted && source.foldId === source.compactionId)
    return "fold:" + source.foldId;
  if (source?.kind === "spine-checkpoint" && source.backupName) return "cut:" + source.compactionId;
}

// Follow only host-recorded replacements. A directory line, assistant text,
// or quoted shadow pointer cannot authorize another archive read.
function soleIngress(session, target) {
  let root;
  if (session.surface.nodes.length > 4096) return;
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.seq !== seq) return;
    if (checkpointKey(event) !== target) continue;
    if (root) return;
    root = event;
  }
  if (!root) return;
  const pending = [root];
  let remaining = 256, candidate;
  while (pending.length) {
    const card = pending.pop();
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
        pending.push(event);
      }
      if (event.type !== "tool/result") continue;
      const { toolCallId, content } = event.data.message;
      if (!validArchiveId("ingress", toolCallId) || !content.some(block => block.type === "text" &&
          block.text.includes(`[shadow:ingress:${toolCallId}]\n[Live Compact ingress preview:`))) continue;
      if (candidate) return;
      candidate = event;
    }
  }
  return candidate;
}

// An explicit query miss may include a separate historical source excerpt.
// Never rewrite the current page or assume the excerpt is current project state.
export function linkedEvidence(session, args, page, estimate) {
  const { target, query } = args;
  if (page.lines.length || !query?.trim() || !query.isWellFormed() || query.includes("\n") ||
      args.offset != null || args.column != null || args.limit != null ||
      !/^(cut|fold):[^:#]+$/.test(target) || session.inheritedEventCount || session.header?.isSeeded ||
      session.header?.origin === "subagent") return;
  try {
    const event = soleIngress(session, target);
    if (!event) return;
    const raw = loadBoundIngress(session, event);
    const at = raw.indexOf(query);
    if (at < 0 || raw.indexOf(query, at + 1) !== -1) return;
    const lineStart = raw.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = raw.indexOf("\n", at);
    let start = Math.max(lineStart, at - 96);
    let end = Math.min(lineEnd < 0 ? raw.length : lineEnd, at + query.length + 160);
    if (start && /[\uDC00-\uDFFF]/.test(raw[start])) start--;
    if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end++;
    let line = 1;
    for (let i = 0; i < lineStart; i++) if (raw[i] === "\n") line++;
    const evidence = { target: "ingress:" + event.data.message.toolCallId, seq: event.seq, line,
      column: start - lineStart, matchColumn: at - lineStart, text: raw.slice(start, end) };
    if (estimate(JSON.stringify({ ...page, evidence })) <= 3900) return evidence;
  } catch { /* A missing or unverifiable source must leave the original miss intact. */ }
}
