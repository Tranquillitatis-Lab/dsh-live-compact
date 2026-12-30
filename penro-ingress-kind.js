// This classifies the size policy for a result, never the tool’s permissions.
// Older tools (including dsh-ops 0.5.11) do not publish a call kind.
const legacyReaders = new Set([
  "read", "read_file", "view", "fs_read",
  "ops_inspect_local_file", "ops_read_files", "ops_read_table", "ops_read_docx", "ops_read_pdf",
]);

export function weakToken(value) {
  return value != null && (typeof value === "object" ||
    (typeof value === "symbol" && Symbol.keyFor(value) === undefined));
}

// DSH 0.2 lacks exec.definition. Capture the scoped binding before execution,
// so re-registering a tool while it runs cannot relabel the result.
const captured = new WeakMap();
export function captureLegacyKind(tools, exec) {
  if (!weakToken(exec.token) || exec.name === "run_code") return;
  try {
    const definition = tools.get(exec.name, exec.agent);
    if (definition?.presentCall) captured.set(exec.token, declaredKind(definition, exec.arguments));
  } catch {
    captured.set(exec.token, false);
  }
}

function declaredKind(definition, args) {
  const view = definition?.presentCall?.(args);
  if (view == null) return;
  if (view.card !== "generic") return false;
  if (view.kind != null && view.kind !== "other") return view.kind === "read";
}

function ingressHint(meta) {
  const hint = meta?.liveCompact?.ingress;
  const op = meta?.toolOperation;
  if (hint !== undefined && hint !== "read") return false;
  if (op === undefined) return hint === "read" ? true : undefined;
  // Unknown revisions, incomplete records and non-content responses do not inherit a name fallback.
  return op !== null && typeof op === "object" && !Array.isArray(op) && op.version === 1 &&
    op.operation === "read" && op.mutates === false && op.resultKind === "content";
}

function operation(exec, result) {
  // Only the host-captured definition and its presentation metadata count.
  // Never infer read intent from the tool name pattern, raw value or arguments.
  try {
    const hint = ingressHint(result.meta);
    if (hint === false) return false;
    const kind = exec.definition ? declaredKind(exec.definition, exec.arguments) : captured.get(exec.token);
    if (kind !== undefined) return kind;
    if (hint === true) return true;
  } catch {
    return false;
  }
  return legacyReaders.has(exec.name) || (exec.name === "str_replace_editor" && exec.arguments?.command === "view");
}

// A program contains two log rows per child, but its captured definition is
// available only while the child executes. Scope the decision to that one
// execution, not the session or a reusable call ID. Retain no result bodies.
const programs = new WeakMap();

// Only the host can report an ordered list of original inspection identities.
// Equality checks below can invalidate that report, never establish it.
function displayedReads(exec, result, rows, calls, sources) {
  const logs = result.value?.logs;
  if (!calls || !Array.isArray(sources) || !sources.length || sources.length > calls.size ||
      !Array.isArray(logs) || logs.length !== sources.length || result.value.outputTruncated ||
      result.isError !== false || result.content?.length !== 1 || result.content[0].type !== "text") return false;
  const wanted = new Map(sources.map((id, i) => [id, i]));
  if (wanted.size !== sources.length || rows.length !== 2 * calls.size) return false;
  const started = new Set(), settled = new Set();
  for (const { type, data } of rows) {
    const id = data.subCallId, child = calls.get(id);
    if (!child || child.duplicate || child.name !== data.name || data.rootCallId !== exec.callId ||
        data.parentCallId !== exec.callId || typeof id !== "string" || !id) return false;
    if (type === "tool/ptc-dispatch-start") {
      if (started.has(id)) return false;
      started.add(id);
      continue;
    }
    if (type !== "tool/ptc-dispatch" || !started.has(id) || settled.has(id) || data.isError !== false || data.error) return false;
    settled.add(id);
    if (!wanted.has(id)) continue;
    if (!child.read || ingressHint(data.meta) === false || !Array.isArray(data.content) ||
        !data.content.every(b => b.type === "text" && typeof b.text === "string")) return false;
    const text = data.content.map(b => b.text).join("\n");
    if (!text || logs[wanted.get(id)] !== (text.endsWith("\n") ? text : text + "\n")) return false;
    wanted.delete(id);
  }
  return wanted.size === 0 && logs.join("") === result.content[0].text;
}

export function readIngress(exec, result, dispatches, sources) {
  if (exec.name !== "run_code") {
    const read = operation(exec, result);
    const parent = exec.parent?.token ?? exec.parent;
    if (weakToken(parent)) {
      let calls = programs.get(parent);
      if (!calls) programs.set(parent, calls = new Map());
      // A duplicate or ambiguous child ID cannot supersede an earlier write.
      const duplicate = calls.has(exec.callId);
      calls.set(exec.callId, { name: exec.name, read: read && !duplicate, duplicate });
    }
    return read;
  }
  const calls = programs.get(exec.token);
  programs.delete(exec.token);
  if (!dispatches.length) return false;
  // Additional evidence can rescue mixed programs only. A compacted copy of
  // an all-read child in the durable log must not lower its existing floor.
  if (calls) for (const call of calls.values()) {
    if (!call.read) return sources !== undefined && displayedReads(exec, result, dispatches, calls, sources);
  }
  // A start and its outcome describe one child. Only a settled event can
  // carry projected metadata. A known non-read always vetoes the whole batch.
  const children = new Map();
  for (const { type, data } of dispatches) {
    const { name, subCallId: id } = data;
    const hint = type === "tool/ptc-dispatch" ? ingressHint(data.meta) : undefined;
    if (typeof name !== "string" || !name.trim() || hint === false) return false;
    // A failed dispatch cannot substantiate a new positive result hint.
    if (hint === true && (data.isError || data.error)) return false;
    if (typeof id !== "string" || !id) {
      if (!legacyReaders.has(name)) return false;
      continue;
    }
    let child = children.get(id);
    if (!child) {
      const live = calls?.get(id);
      if (live && live.name !== name) return false;
      child = { name, read: live?.read ?? legacyReaders.has(name) };
      children.set(id, child);
    }
    if (child.name !== name) return false;
    if (type === "tool/ptc-dispatch-start") {
      if (child.started || child.settled) return false;
      child.started = true;
    } else if (type === "tool/ptc-dispatch") {
      if (child.settled) return false;
      child.settled = true;
      if (hint === true) child.read = true;
    }
  }
  for (const child of children.values()) if (!child.read) return false;
  return true;
}
