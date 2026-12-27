// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { paused } from "./penro-controls.js";
import { archiveIngress } from "./penro-vault.js";
import { numericTable, tableBudget, incomplete } from "./penro-tables.js";
import { validArchiveId } from "./penro-ids.js";
import { shadowDirectory } from "./shadow.js";
import { backgroundJobReceipt, exitCodeOf } from "./plan.js";
import {
  POLICY_PRIORS, computeBashIngressThreshold, measuredPreviewFloorBase, shouldOffloadMeasuredIngress,
} from "./penro-policy.js";
import { collectReadTargets, readTargets, ptcDispatches } from "./penro-read-targets.js";
import { readIngress } from "./penro-ingress-kind.js";

const excluded = new Set([
  "live_compact_context", "edit", "write", "todo_write", "subagent_run", "job_kill", "job_list",
]);
const MAX_TRACKED_OFFLOADS = 256;
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;

function touchesVault(name, args) {
  const root = resolve(shadowDirectory());
  if (readTargets(name, args, root).length) return true;
  for (const path of collectReadTargets(name, args, root)) {
    let full = resolve(path);
    try {
      full = realpathSync(full);
    } catch {}
    if (full === root || full.startsWith(root + sep)) return true;
  }
  return false;
}

function structured(text, lines) {
  if (!/^\s*[[{]/.test(text)) return;
  const sample = (v) => JSON.stringify(v).slice(0, 500);
  const keys = (v) => Object.keys(v).slice(0, 32).join(", ").slice(0, 500);
  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj))
      return `JSON array (${obj.length})\nFirst: ${sample(obj[0])}\nLast: ${sample(obj.at(-1))}`;
    return `JSON object keys: ${keys(obj)}\nSample: ${text.trimStart().slice(0, 1000)}`;
  } catch {}
  const records = lines.filter((s) => s.trim());
  if (records.length < 2) return;
  try {
    const first = JSON.parse(records[0]);
    if (
      ![...records.slice(0, 16), ...records.slice(-16)].every(
        (s) => s.trimStart().startsWith("{") && JSON.parse(s),
      )
    )
      return;
    return `NDJSON (${records.length} records) keys: ${keys(first)}\nFirst: ${records[0].slice(0, 700)}\nLast: ${records.at(-1).slice(0, 700)}`;
  } catch {}
}

function excerpt(lines) {
  const head = lines.slice(0, 30).join("\n").slice(0, 1500);
  const tail = lines.slice(-35).join("\n").slice(-1750);
  const error = lines.findIndex((line) => diagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(diagnostic);
    parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - 150), at + 450)}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

// The host retains isError when content is replaced, but successful tool dispatch
// can still carry a non-zero shell exit code. Its value is not in the session log.
function shellExitMarker(name, result, text) {
  if (result.isError || !["bash", "pwsh", "shell"].includes(name)) return "";
  const value = result.value;
  if (value?.kind && value.kind !== "foreground") return "";
  const code = value?.kind === "foreground" ? value.exitCode : exitCodeOf(text);
  if (!Number.isSafeInteger(code)) return "";
  if (code === 0 && (value?.timedOut || value?.stopped != null || value?.aborted || value?.signal || value?.sandbox?.denied))
    return "";
  return `\n[exit code: ${code}]`;
}

const searches = new Set(["grep", "glob", "fs_search", "ls"]);

// A pressure exception may only shorten a new, successful text result. For
// PTC use the outer result and require evidence of completed searches only.
function pressureCandidate(exec, result, text, dispatches) {
  if (exec.parent || (exec.rootCallId && exec.rootCallId !== exec.callId) ||
      result.isError !== false || result.content.length !== 1) return false;
  if (exec.name !== "run_code") {
    return searches.has(exec.name) || shellExitMarker(exec.name, result, text) === "\n[exit code: 0]";
  }
  if (!dispatches.length) return false;
  const pending = new Set();
  for (const { type, data } of dispatches) {
    if (!searches.has(data.name) || !data.subCallId) return false;
    if (type === "tool/ptc-dispatch-start") pending.add(data.subCallId);
    else if (data.isError !== false || data.error || !pending.delete(data.subCallId)) return false;
  }
  return pending.size === 0;
}

// The managed FIFO is shared by all sessions using the same shadow root.
// Its latest write also fences all earlier writes on that worker.
const metricsByRoot = new Map();
export function pendingIngressMetrics() {
  return metricsByRoot.get(shadowDirectory());
}

// Direct callers retain the synchronous contract. The tools hook dispatches the same plan to its worker.
export function offload(engine, exec, result, controller, settings) {
  if (pendingIngressMetrics()) return; // A synchronous caller cannot wait for root rotation.
  const plan = prepareOffload(engine, exec, result, controller, settings);
  if (!plan) return;
  const { agent } = exec;
  if (archiveIngress(agent.session, plan.archive, () => engine.shadowProtection(controller.state, agent.session)))
    return plan.publish();
}

export function prepareOffload(engine, exec, result, controller, settings) {
  if (paused(controller.state)) return;
  const { name, callId, agent } = exec;
  const dispatches = name === "run_code" ? ptcDispatches(agent?.session, callId) : [];
  const read = readIngress(exec, result, dispatches);
  if (
    controller.sealed(exec) ||
    !settings.ingressOffload ||
    !validArchiveId("ingress", callId) ||
    excluded.has(name) ||
    (name === "str_replace_editor" && exec.arguments?.command !== "view") ||
    touchesVault(name, exec.arguments) ||
    dispatches.some((event) => touchesVault(event.data.name, event.data.arguments)) ||
    exec.signal?.aborted
  )
    return;
  const blocks = result.content?.filter((b) => b.type === "text");
  if (!blocks?.length) return;
  const text = blocks.map((b) => b.text).join("\n");
  const policy = controller.policy;
  const cw = controller.cacheWriteMultiplier ?? 1;
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  const large = text.length > 200000;
  const request = controller.state?.guardedRequest;
  // The prepared route can lead the logged tool call. When its usage
  // anchor was reset, price the guarded result against the actual session
  // without feeding the logged route's cost back into fold pressure.
  const latest = controller.latest || (request && !read && !large
    ? engine.ctx.tokenMeter.measure(agent.session).totalTokens : 0);
  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates, cw, latest, policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, policy.getOffloadPrior(), readCap,
      );
  const dynamicThreshold = result.isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const threshold = settings.ingressMinTokens > 0 ? Math.max(dynamicThreshold, settings.ingressMinTokens) : dynamicThreshold;
  const candidate = request && !large && !read && policy.settings.preset === "latest" &&
    pressureCandidate(exec, result, text, dispatches);
  const floor = candidate
    ? Math.min(threshold, Math.max(settings.ingressMinTokens || 0, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS))
    : threshold;
  if (!large && Buffer.byteLength(text) * 2 < floor) return;
  const total = controller.estimate(text);
  if (!large && total <= floor) return;
  const lines = text.split("\n");
  const receipt = !result.isError && (!result.value?.kind || result.value.kind === "promoted")
    ? backgroundJobReceipt(text, name) : undefined;
  const marker = receipt ? "\n" + receipt.marker : shellExitMarker(name, result, text);
  let body = (!result.isError && structured(text, lines)) || excerpt(lines);
  // Keep the terminal status last, even when the tail was clipped or summarized.
  if (marker) {
    const trimmed = body.trimEnd();
    if (trimmed.endsWith(marker)) body = trimmed.slice(0, -marker.length).replace(/\r$/, "");
  }
  // Price what will actually enter history, including the pointer, status,
  // and savings digits. Optional samples yield to complete coverage.
  const target = "ingress:" + callId;
  const price = (summary, rows = "") => {
    if (marker && rows) {
      summary += "\n" + rows;
      rows = "";
    }
    const frame = saved =>
      `${summary}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — call live_compact_context {"action":"read","target":"${target}","offset":1,"limit":120} or {"action":"read","target":"${target}","query":"..."} for omitted lines.]${marker}`;
    const joined = text => rows ? text + "\n" + rows : text;
    const preview = frame(total - controller.estimate(joined(frame(total))));
    const cost = controller.estimate(joined(preview));
    return { preview, rows, cost, rendered: joined(preview), body: joined(summary + marker) };
  };
  let selected;
  const eligible = !result.isError && (!marker || marker === "\n[exit code: 0]") && policy.settings.preset !== "paper-v1";
  if (eligible && !large) {
    const raw = marker && text.trimEnd().endsWith(marker) ? text.trimEnd().slice(0, -marker.length).trimEnd() : text;
    const table = numericTable(raw);
    if (table?.complete) {
      const label = "Structured tool result";
      const samples = body.includes(table.first) && body.includes(table.last) ? body : label;
      let full = price(samples, table.text);
      if (full.cost > POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS && samples !== label) full = price(label, table.text);
      if (full.cost <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS) selected = full;
    }
    if (table && !selected) {
      const window = controller.contextWindow;
      if (!candidate && total <= tableBudget(window) && engine.tableFits?.(agent, controller, total)) return;
      body += "\n" + incomplete;
    }
  } else if (eligible && large && /^(JSON array|JSON object keys|NDJSON) /.test(body)) {
    body += "\n[incomplete large result: read the original before using omitted rows]";
  }
  selected ??= price(body);
  const { preview, rows, cost, rendered } = selected;
  const bodyTokens = controller.estimate(selected.body);
  if (cost >= total) return;
  const priced = large || read || (total > threshold && shouldOffloadMeasuredIngress(
    controller.rates, cw, latest, policy.getCarrySteps(), total, cost, policy.getOffloadPrior(), readCap, bodyTokens,
  ));
  if (!priced && (!candidate || total < 2 * measuredPreviewFloorBase(cost, bodyTokens) ||
      !engine.avoidsGuardedPressure(agent, request, total, cost))) return;
  // Check before a possible UTF-8 transfer replaces unpaired surrogates.
  if (!text.isWellFormed()) return;
  const extra = {
    lengths: blocks.map((b) => b.text.length),
    resultFrom: agent.session.seq,
    previewSha256: createHash("sha256").update(rendered).digest("hex"),
  };
  const details = {
    target, ingressSavedTokens: total - cost, ...(!priced ? { reason: "append-only-pressure" } : {}),
  };
  const current = () => !exec.signal?.aborted && !paused(controller.state) &&
    controller.policy === policy && !controller.sealed(exec);
  return {
    archive: { target, body: text, extra },
    details, current,
    publish(record) {
      if (!current()) return;
      controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
      // Eviction drops only the reference; its recorded trial remains unchanged.
      if (policy.settings.preset === "experimental")
        while (controller.pending.size > MAX_TRACKED_OFFLOADS)
          controller.pending.delete(controller.pending.keys().next().value);
      const metrics = controller.log("ingress-offload", details, record);
      if (metrics) {
        const root = shadowDirectory();
        metricsByRoot.set(root, metrics);
        const clear = () => {
          if (metricsByRoot.get(root) === metrics) metricsByRoot.delete(root);
        };
        metrics.then(clear, clear);
      }
      return {
        kind: "accept",
        content: [{ type: "text", text: preview }, ...(rows ? [{ type: "text", text: rows }] : []),
          ...result.content.filter((b) => b.type !== "text")],
      };
    },
  };
}
