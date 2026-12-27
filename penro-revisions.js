import { createHash } from "node:crypto";
import { validArchiveId, validId } from "./penro-ids.js";
import { loadArchive } from "./penro-vault.js";

const maxChars = 200000;
const token = id => validId(id) && id.length <= 80;
const revision = n => Number.isSafeInteger(n) && n >= 0;

// Preserve all bytes between outer separators. JSON.parse validates only;
// numeric spellings, duplicate fields and whitespace come from the source.
function rows(text) {
  if (typeof text !== "string" || text.length > maxChars || !text.isWellFormed() ||
      text[0] !== "[" || !text.endsWith("]")) return;
  let length;
  try { length = JSON.parse(text).length; } catch { return; }
  if (!length) return text === "[]" ? [] : undefined;
  if (length > 8192) return;
  const values = [];
  let depth = 0, quoted = false, start = 1;
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
      else if (!depth && c === ",") {
        values.push(text.slice(start, i));
        start = i + 1;
      }
    }
  }
  values.push(text.slice(start, -1));
  if (values.length === length) return values;
}

function splice(values, { start, remove, insert }) {
  return "[" + [...values.slice(0, start), ...insert, ...values.slice(start + remove)].join(",") + "]";
}

export function applyDelta(text, delta) {
  return splice(rows(text), delta);
}

// One contiguous edit is enough for a changed record, insert or deletion.
// Distant or expensive edits fall back to the ordinary self-contained preview.
export function tableDelta(before, after) {
  const a = rows(before), b = rows(after);
  if (!a || !b) return;
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (endB - start > 1024) return;
  const insert = b.slice(start, endB);
  if (insert.join(",").length > 1024) return;
  const delta = { start, remove: endA - start, insert };
  if (splice(a, delta) === after) return delta;
}

// Resolve the latest declaration by the same direct tool in this Session.
// Never grant access based on a path, a printed pointer or a guessed key.
function resolve(session, name, ref) {
  if (!ref || !token(ref.id) || !revision(ref.revision) || !validArchiveId("ingress", ref.callId)) return;
  const floor = Math.max(0, session.seq - 512);
  for (let i = session.seq - 1; i >= floor; i--) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (event.type !== "tool/result") continue;
    const { message, meta } = event.data;
    const declared = meta?.liveCompact?.table;
    if (declared?.id !== ref.id && message.toolCallId !== ref.callId) continue;
    const seq = event.sourceEventSeqs?.[0];
    if (event.sourceEventSeqs?.length !== 1 || !Number.isSafeInteger(seq) || seq < 0 || seq >= i) return;
    const call = session.eventAt(seq);
    if (call?.type !== "tool/call" || call.seq !== seq || call.data.callId !== message.toolCallId ||
        call.data.turn !== event.data.turn || call.data.step !== event.data.step) return;
    if (call.data.name !== name) return;
    if (event.surfaceOp !== "append" || message.isError || message.toolCallId !== ref.callId ||
        declared?.version !== 1 || declared.id !== ref.id || declared.revision !== ref.revision ||
        !session.surface.nodes.includes(i)) return;
    return { event, declared, start: seq };
  }
}

// Dependency declarations are event links, not instructions to read files.
// Each edge must point backward to the current revision of that object.
function currentInputs(session, name, table, prior) {
  const pending = [[table, session.seq], [prior.declared, prior.start]];
  const resolved = new Map();
  let left = 16;
  while (pending.length) {
    const [node, before] = pending.pop();
    const refs = node.dependsOn;
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || refs.length > 8) return false;
    const seen = new Set();
    for (const ref of refs) {
      if (--left < 0 || !ref || ref.id === table.id || seen.has(ref.id)) return false;
      seen.add(ref.id);
      const input = resolve(session, name, ref);
      if (!input || input.event.seq >= before) return false;
      if (resolved.get(ref.id) === input.event.seq) continue;
      resolved.set(ref.id, input.event.seq);
      pending.push([input.declared, input.start]);
    }
  }
  return true;
}

export function revisionPlan(exec, result) {
  const { session } = exec.agent;
  const table = result.meta?.liveCompact?.table;
  if (table?.version !== 1 || !token(table.id) || !revision(table.revision) || !table.base ||
      result.isError || result.content?.length !== 1 || result.content[0].type !== "text" ||
      exec.parent || exec.name === "run_code" || session.inheritedEventCount || session.header?.isSeeded ||
      session.header?.origin === "subagent" || exec.signal?.aborted) return;
  const text = result.content[0].text;
  if (text.length > maxChars || text[0] !== "[" || !text.endsWith("]")) return;
  const label = `${table.id}@${table.revision}`;
  const fallback = `Table ${label}: predecessor unverified; use this snapshot only.`;
  const base = { id: table.id, revision: table.base.revision, callId: table.base.callId };
  const prior = resolve(session, exec.name, base);
  if (!prior || base.revision >= table.revision || exec.callId === base.callId) return { fallback };
  if (!currentInputs(session, exec.name, table, prior))
    return { fallback: `Table ${label}: dependency changed or unverified; do not reuse earlier derived values.` };
  const { event, start } = prior;
  const content = event.data.message.content;
  if (!content.length || !content.every(b => b.type === "text")) return { fallback };
  const visible = content.map(b => b.text).join("\n");
  if (visible.length > maxChars) return { fallback };
  const archived = visible.includes(`[shadow:ingress:${base.callId}]\n[Live Compact ingress preview:`);
  return { fallback, request: { label, base, start, seq: event.seq,
    ...(archived ? { preview: createHash("sha256").update(visible).digest("hex") } : { inline: visible }) } };
}

// Executed by the managed worker. The complete new body is always stored as
// an ordinary, independently readable archive, never as a chain of patches.
export function revisionText(sessionKey, request, text) {
  const { base, label, seq, start, preview } = request;
  let before = request.inline;
  if (preview) {
    const { record, text: raw } = loadArchive({ id: sessionKey }, "ingress:" + base.callId, 256 * 1024);
    if (!Number.isSafeInteger(record.resultFrom) || record.resultFrom <= start || record.resultFrom > seq ||
        record.previewSha256 !== preview) return;
    before = raw;
  }
  const delta = tableDelta(before, text);
  if (!delta) return;
  const header = `Table delta ${label} from ${base.id}@${base.revision} (tool ${base.callId}, event ${seq}).`;
  return `${header} Zero-based splice: start ${delta.start}, delete ${delta.remove}, insert [${delta.insert.join(",")}]. Use the current archive for the full table.`;
}
