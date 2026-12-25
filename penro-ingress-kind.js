// This classifies the size policy for a result, never the tool’s permissions.
// Older tools (including dsh-ops 0.5.11) do not publish a call kind.
const legacyReaders = new Set([
  "read", "read_file", "view", "fs_read",
  "ops_inspect_local_file", "ops_read_files", "ops_read_table", "ops_read_docx", "ops_read_pdf",
]);

// DSH 0.2 does not expose exec.definition. Capture just the call kind
// before execution, so a later registration cannot relabel a running call.
const captured = new WeakMap();
export function captureLegacyKind(tools, exec) {
  if (exec.definition || !exec.token || exec.name === "run_code") return;
  try {
    const definition = tools.get(exec.name, exec.agent);
    if (definition?.presentCall) captured.set(exec.token, declaredKind(definition, exec.arguments));
  } catch { /* Missing intent is not an execution veto. */ }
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
    if (parent && (typeof parent === "object" || (typeof parent === "symbol" && Symbol.keyFor(parent) === undefined))) {
      let calls = programs.get(parent);
      if (!calls) programs.set(parent, calls = new Map());
      calls.set(exec.callId, { name: exec.name, read });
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
