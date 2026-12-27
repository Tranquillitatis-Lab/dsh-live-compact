import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { exitCodeOf } from "./plan.js";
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

// All start offsets refer to the original array. Walk it once so inserts
// cannot shift the coordinates of later replacements.
function splice(values, changes) {
  const output = [];
  let cursor = 0;
  for (const { start, remove, insert } of changes) {
    output.push(...values.slice(cursor, start), ...insert);
    cursor = start + remove;
  }
  return output.concat(values.slice(cursor));
}

export function applyDelta(text, changes) {
  return "[" + splice(rows(text), changes).join(",") + "]";
}

// A unique literal row is a resynchronization point, not an object ID.
// Repeated rows can still match in place. The final reconstruction check
// is mandatory even when a single alignment looks obvious.
function differences(a, b) {
  const positions = new Map();
  let endA = a.length, endB = b.length;
  while (endA && endB && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  for (let j = 0; j < endB; j++) positions.set(b[j], positions.has(b[j]) ? -1 : j);
  const changes = [];
  let i = 0, j = 0;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) { i++; j++; continue; }
    const start = i, current = j;
    while (i < endA) {
      const match = positions.get(a[i]);
      if (match >= current) { j = match; break; }
      const parallel = current + i - start;
      if (parallel < endB && a[i] === b[parallel]) { j = parallel; break; }
      i++;
    }
    if (i === endA) j = endB;
    changes.push({ start, current, remove: i - start, insert: b.slice(current, j) });
  }
  return changes;
}

export function tableDelta(before, after) {
  const a = rows(before), b = rows(after);
  if (!a || !b) return;
  const changes = differences(a, b);
  if ("[" + splice(a, changes).join(",") + "]" === after) return changes;
}

function predecessor(event, session, callId) {
  const start = event.sourceEventSeqs?.[0];
  if (event.type !== "tool/result" || event.surfaceOp !== "append" || event.data.message.isError ||
      event.sourceEventSeqs?.length !== 1 || !Number.isSafeInteger(start) || start < 0 || start >= event.seq ||
      !session.surface.nodes.includes(event.seq)) return;
  const call = session.eventAt(start);
  if (call?.type === "tool/call" && call.seq === start && call.data.callId === callId &&
      call.data.turn === event.data.turn && call.data.step === event.data.step) return call;
}

// A PTC program is comparable only when both executions have one and the
// same successfully settled child. Its output is still only an observation.
function childOf(session, call, end) {
  if (end - call.seq > 512) return;
  const id = call.data.callId;
  let start, child;
  for (let i = call.seq + 1; i < end; i++) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (event.type !== "tool/ptc-dispatch-start" && event.type !== "tool/ptc-dispatch") continue;
    const data = event.data;
    if (data.rootCallId !== id || data.parentCallId !== id || !data.name || !data.subCallId) return;
    if (event.type === "tool/ptc-dispatch-start") {
      if (start) return;
      start = data;
    } else {
      if (!start || child || data.isError !== false || data.error || start.subCallId !== data.subCallId ||
          data.name !== start.name || !isDeepStrictEqual(start.arguments, data.arguments)) return;
      child = data;
    }
  }
  return child;
}

function sameChild(session, current, previous, previousEnd) {
  const a = childOf(session, current, session.seq), b = childOf(session, previous, previousEnd);
  return a && b && a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments) &&
    (a.name !== "read" || sameWindow(a.meta, b.meta));
}

// Consult the nearest completed observation by the same tool only. A changed
// request, an interrupted read or an explicit table declaration is a boundary,
// not a reason to keep searching for a more convenient match.
function observed(exec, result, text) {
  const session = exec.agent.session;
  const file = exec.name === "read";
  if (!file && !/^\s*[[{]/.test(text)) return;
  const shell = ["bash", "pwsh", "shell"].includes(exec.name);
  if (shell && (result.value?.exitCode || result.value?.timedOut || result.value?.aborted || result.value?.stopped != null ||
      result.value?.signal || result.value?.sandbox?.denied || exitCodeOf(text))) return;
  const floor = Math.max(0, session.seq - 512);
  let active;
  for (let i = session.seq - 1; i >= floor; i--) {
    const event = session.eventAt(i);
    if (event?.seq !== i) return;
    if (!active) {
      if (event.type === "tool/result" || event.type === "step/start") return;
      if (event.type === "tool/call" && event.data.callId === exec.callId && event.data.name === exec.name)
        active = event;
      continue;
    }
    if (event.type !== "tool/result") continue;
    const { meta, message } = event.data;
    const id = message.toolCallId;
    if (!validArchiveId("ingress", id) || id === exec.callId) return;
    const call = predecessor(event, session, id);
    if (!call) return;
    if (call.data.name !== exec.name) continue;
    if (call.data.turn === active.data.turn && call.data.step === active.data.step) return;
    if (shell && message.content.some(b => b.type === "text" && exitCodeOf(b.text))) return;
    if (meta?.liveCompact?.table !== undefined || !sameArguments(active, call)) return;
    if (file && !sameWindow(meta, result.meta)) return;
    if (exec.name === "run_code" && !sameChild(session, active, call, event.seq)) return;
    const request = sourceRequest(event, call.seq, { callId: id });
    if (request) return { request: { ...request, observation: true, file: file ? {
      path: meta.path, offset: meta.offset, count: meta.lines.length, total: meta.totalLines,
    } : undefined } };
    return;
  }
}

function sameArguments(current, previous) {
  const a = current.data.arguments, b = previous.data.arguments;
  if (typeof a !== "string" || typeof b !== "string" || a.length > 8192 || b.length > 8192) return false;
  if (a === b) return true;
  try {
    const first = JSON.parse(a), second = JSON.parse(b);
    // If parsing rounds an ID or merges duplicate keys, do not use the
    // parsed arguments to authorize even a weak comparison.
    return JSON.stringify(first) === a && JSON.stringify(second) === b && isDeepStrictEqual(first, second);
  } catch { return false; }
}

function sameWindow(a, b) {
  return typeof a?.path === "string" && /^(?:[A-Za-z]:[\\/]|[\\/])/.test(a.path) && a.path.length <= 4096 && a.path === b?.path &&
    Number.isSafeInteger(a.offset) && a.offset > 0 && a.offset === b.offset && a.totalLines === b.totalLines &&
    Number.isSafeInteger(a.totalLines) && Array.isArray(a.lines) && Array.isArray(b.lines) &&
    a.lines.length > 0 && a.lines.length <= 8192 && a.lines.length === b.lines.length &&
    a.offset + a.lines.length - 1 <= a.totalLines;
}

function sourceRequest(event, start, base) {
  const content = event.data.message.content;
  if (!content.length || !content.every(b => b.type === "text")) return;
  const visible = content.map(b => b.text).join("\n");
  if (visible.length > maxChars) return;
  const archived = visible.includes(`[shadow:ingress:${base.callId}]\n[Live Compact ingress preview:`);
  return { base, start, seq: event.seq,
    ...(archived ? { preview: createHash("sha256").update(visible).digest("hex") } : { inline: visible }) };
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
    const call = predecessor(event, session, message.toolCallId);
    if (!call || call.data.name !== name || message.toolCallId !== ref.callId ||
        declared?.version !== 1 || declared.id !== ref.id || declared.revision !== ref.revision) return;
    return { event, declared, start: call.seq };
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
  if (result.isError || result.content?.length !== 1 || result.content[0].type !== "text" ||
      exec.host || exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId) || session.inheritedEventCount || session.header?.isSeeded ||
      session.header?.origin === "subagent" || exec.signal?.aborted) return;
  const text = result.content[0].text;
  if (text.length > maxChars || !text.isWellFormed()) return;
  if (table === undefined) return observed(exec, result, text);
  if (exec.name === "run_code" || table?.version !== 1 || !token(table.id) || !revision(table.revision) || !table.base ||
      text[0] !== "[" || !text.endsWith("]")) return;
  const label = `${table.id}@${table.revision}`;
  const fallback = `Table ${label}: predecessor unverified; use this snapshot only.`;
  const base = { id: table.id, revision: table.base.revision, callId: table.base.callId };
  const prior = resolve(session, exec.name, base);
  if (!prior || base.revision >= table.revision || exec.callId === base.callId) return { fallback };
  if (!currentInputs(session, exec.name, table, prior))
    return { fallback: `Table ${label}: dependency changed or unverified; do not reuse earlier derived values.` };
  const request = sourceRequest(prior.event, prior.start, base);
  return request ? { fallback, request: { ...request, label } } : { fallback };
}

// Read only the authenticated original or current output, never a file on
// disk identified by the arguments. File columns are relative to the same
// canonical read window. A truncated, unnumbered or mismatched window fails.
function fileRows(raw, file) {
  const lines = raw.split("\n"), end = file.offset + file.count - 1;
  if (lines.length !== file.count + 6 || lines[0] !== `<path>${file.path}</path>` ||
      lines[1] !== "<type>file</type>" || lines[2] !== "<content>" || lines.at(-3) !== "" ||
      lines.at(-1) !== "</content>" || lines.at(-2) !== (end < file.total
        ? `(Showing lines ${file.offset}-${end} of ${file.total}. Use offset=${end + 1} to continue.)`
        : `(End of file - total ${file.total} lines)`)) return;
  const values = [];
  for (let i = 0; i < file.count; i++) {
    const prefix = `${file.offset + i}: `, line = lines[i + 3];
    if (!line.startsWith(prefix) || line.includes("(line truncated to ")) return;
    values.push(line.slice(prefix.length));
  }
  return values;
}

function observedRows(raw) {
  const text = raw.trim().replace(/\r?\n\[exit code: 0\]$/, "").trimEnd();
  if (text.startsWith("[")) return rows(text);
  if (!text.startsWith("{")) return;
  const lines = text.split("\n");
  if (lines.length > 8192 || lines.length < 2) return;
  try {
    if (lines.every(line => line.trimStart().startsWith("{") && JSON.parse(line))) return lines;
  } catch { /* Mixed logs are not a table. */ }
}

// Return bounded candidates to the host. The host prices them with its real
// meter and can drop whole lines, never a suffix of a number or a record.
function currentRows(changes, offset) {
  const lines = [];
  let size = 0, count = 0;
  for (const { current, insert } of changes) {
    count += insert.length;
    for (const [i, literal] of insert.entries()) {
      if (literal.length > 1024 || size + literal.length > 4096 || lines.length >= 24) continue;
      const place = offset ? `line ${offset + current + i}` : `[${current + i}]`;
      lines.push(`${place} ${literal}`);
      size += literal.length;
    }
  }
  return { lines, count };
}

function observedText(before, after, file) {
  const extract = raw => file ? fileRows(raw, file) : observedRows(raw);
  const a = extract(before), b = extract(after);
  if (!a || !b || !a.length || !b.length) return;
  const edits = differences(a, b);
  if (!edits.length) return;
  const rebuilt = splice(a, edits);
  if (rebuilt.length !== b.length || !rebuilt.every((s, i) => s === b[i])) return;
  const changed = edits.reduce((sum, edit) => sum + Math.max(edit.insert.length, edit.remove), 0);
  if (changed > Math.min(a.length, b.length) / 4) return;
  const header = "Current rows vs previous observation (not a version claim)." +
    (b.length < a.length ? ` ${a.length - b.length} fewer rows.` : "");
  return { header, ...currentRows(edits, file?.offset) };
}

function declaredText(request, changes) {
  const { base, label, seq } = request;
  const header = `Table ${label} compared with ${base.id}@${base.revision}.`;
  const summary = { declared: true, header, ...currentRows(changes) };
  if (changes.length > 24 || summary.lines.length !== summary.count) return summary;
  const edits = changes.map(({ start, remove, insert }) =>
    `start ${start}, delete ${remove}, insert [${insert.join(",")}]`);
  const title = `Table delta ${label} from ${base.id}@${base.revision} (tool ${base.callId}, event ${seq}).`;
  return { ...summary, full: `${title} Original zero-based positions, apply last first: ${edits.join("; ") || "unchanged"}.` };
}

export function priceNotice(candidate, estimate, fallback) {
  if (!candidate) return fallback;
  const { header, lines, count, full } = candidate;
  if (full && estimate(full) <= 256) return full;
  const shown = [];
  for (const line of lines) {
    const proposal = [...shown, line];
    if (estimate([header, "Partial; read the current archive for omitted changes.", ...proposal].join("\n")) <= 256)
      shown.push(line);
  }
  const partial = candidate.declared || shown.length !== count;
  const text = [header, ...(partial ? ["Partial; read the current archive for omitted changes."] : []), ...shown].join("\n");
  if (estimate(text) <= 256) return text;
  return fallback;
}

// Executed by the managed worker. The complete new body is always stored as
// an ordinary, independently readable archive, never as a chain of patches.
export function revisionText(sessionKey, request, text) {
  const { base, seq, start, preview } = request;
  let before = request.inline;
  if (preview) {
    const { record, text: raw } = loadArchive({ id: sessionKey }, "ingress:" + base.callId, 256 * 1024);
    if (!Number.isSafeInteger(record.resultFrom) || record.resultFrom <= start || record.resultFrom > seq ||
        record.previewSha256 !== preview) return;
    before = raw;
  }
  if (request.observation) return observedText(before, text, request.file);
  const edits = tableDelta(before, text);
  if (edits) return declaredText(request, edits);
}
