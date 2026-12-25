// This classifies the size policy for a result, never the tool’s permissions.
// Older tools (including dsh-ops 0.5.11) do not publish a call kind.
const legacyReaders = new Set([
  "read", "read_file", "view", "fs_read",
  "ops_inspect_local_file", "ops_read_files", "ops_read_table", "ops_read_docx", "ops_read_pdf",
]);

function weakToken(value) {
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

function operation(exec, result) {
  // Only the host-captured definition and its presentation metadata count.
  // Never infer read intent from the tool name pattern, raw value or arguments.
  try {
    const hint = result.meta?.liveCompact?.ingress;
    if (hint !== undefined && hint !== "read") return false;
    const kind = exec.definition ? declaredKind(exec.definition, exec.arguments) : captured.get(exec.token);
    if (kind !== undefined) return kind;
    if (hint === "read") return true;
  } catch {
    return false;
  }
  return legacyReaders.has(exec.name) || (exec.name === "str_replace_editor" && exec.arguments?.command === "view");
}

// A program contains two log rows per child, but its captured definition is
// available only while the child executes. Scope the decision to that one
// execution, not the session or a reusable call ID. Retain no result bodies.
const programs = new WeakMap();

export function readIngress(exec, result, dispatches) {
  if (exec.name !== "run_code") {
    const read = operation(exec, result);
    const parent = exec.parent?.token ?? exec.parent;
    if (weakToken(parent)) {
      let calls = programs.get(parent);
      if (!calls) programs.set(parent, calls = new Map());
      // A duplicate or ambiguous child ID cannot supersede an earlier write.
      calls.set(exec.callId, { name: exec.name, read: read && !calls.has(exec.callId) });
    }
    return read;
  }
  const calls = programs.get(exec.token);
  programs.delete(exec.token);
  if (!dispatches.length) return false;
  // Even a child missing from the log must not hide a command in a batch.
  if (calls) for (const call of calls.values()) if (!call.read) return false;
  return dispatches.every(({ data }) => {
    const call = calls?.get(data.subCallId);
    return call ? call.name === data.name && call.read : legacyReaders.has(data.name);
  });
}
