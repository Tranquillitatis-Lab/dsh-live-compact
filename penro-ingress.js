// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { paused } from "./penro-controls.js";
import { archiveIngress } from "./penro-vault.js";
import { numericTable, tableBudget, incomplete, terminalStatus } from "./penro-tables.js";
import { validArchiveId } from "./penro-ids.js";
import { jsonArrayEdges, jsonSample, tablePreview } from "./penro-structure-view.js";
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

// Keep the paper preset's original formatting, clipping and offload economics.
function paperStructured(text, lines) {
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

function structured(text, lines, estimate, highlight) {
  if (!/^\s*[[{]/.test(text)) return;
  const keys = (v) => Object.keys(v).slice(0, 32).join(", ").slice(0, 500).toWellFormed();
  try {
    const obj = JSON.parse(text);
    const table = highlight && tablePreview(text, obj);
    if (table && table.length <= 1000 && estimate(table) <= POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS / 2) return table;
    if (Array.isArray(obj))
      return jsonArrayEdges(text, obj.length);
    return `JSON object keys: ${keys(obj)}\nSample: ${jsonSample(text.trimStart(), 1000)}`;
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
    return `NDJSON (${records.length} records) keys: ${keys(first)}\nFirst: ${jsonSample(records[0], 700)}\nLast: ${jsonSample(records.at(-1), 700)}`;
  } catch {}
}

// Locate the diagnostic once. A narrower excerpt keeps the match itself
// while giving up both context around it and bytes at the log edges.
function logExcerpt(lines) {
  const head = lines.slice(0, 30).join("\n").slice(0, 1500);
  const tail = lines.slice(-35).join("\n").slice(-1750);
  const error = lines.findIndex(line => diagnostic.test(line));
  const at = error >= 0 ? lines[error].search(diagnostic) : -1;
  const omitted = lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]";
  return (width = 1500) => {
    const parts = [head.slice(0, width)];
    if (error >= 0) {
      const before = Math.min(150, Math.floor(width / 3));
      const after = Math.min(450, Math.max(48, width));
      parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - before), at + after)}`);
    }
    return [...parts, omitted, tail.slice(-Math.ceil(width * 7 / 6))].join("\n");
  };
}

function shellInterrupted(result) {
  const { value } = result;
  return result.isError || result.error || value?.error || value?.timedOut || value?.stopped != null ||
    value?.aborted || value?.signal || value?.sandbox?.denied;
}

// The host retains isError when content is replaced, but successful tool dispatch
// can still carry a non-zero shell exit code. Its value is not in the session log.
function shellExitMarker(name, result, text) {
  if (result.isError || !["bash", "pwsh", "shell"].includes(name)) return "";
  const value = result.value;
  if (value?.kind && value.kind !== "foreground") return "";
  const code = value?.kind === "foreground" ? value.exitCode : exitCodeOf(text);
  if (!Number.isSafeInteger(code)) return "";
  if (code === 0 && shellInterrupted(result)) return "";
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
  const pending = new Map(), seen = new Set();
  for (const { type, data } of dispatches) {
    const { name, subCallId } = data;
    if (!searches.has(name) || typeof subCallId !== "string" || !subCallId.trim()) return false;
    if (type === "tool/ptc-dispatch-start") {
      if (seen.has(subCallId)) return false;
      seen.add(subCallId);
      pending.set(subCallId, name);
    } else {
      if (type !== "tool/ptc-dispatch" || data.isError !== false || data.error || pending.get(subCallId) !== name) return false;
      pending.delete(subCallId);
    }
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

export function prepareOffload(engine, exec, result, controller, settings, revisionNotice, previousRead) {
  if (paused(controller.state)) return;
  const { name, callId, agent } = exec;
  const dispatches = name === "run_code" ? ptcDispatches(agent?.session, callId) : [];
  const read = previousRead ?? readIngress(exec, result, dispatches);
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
  const trial = controller.readTrial && read && result.isError === false && !large && !exec.parent &&
    (!exec.rootCallId || exec.rootCallId === callId) &&
    !dispatches.some(event => event.data.isError || event.data.error) ? controller.readTrial : undefined;
  const base = read
    ? trial?.floor(controller, agent.session) ?? readCap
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
  const modern = policy.settings.preset !== "paper-v1";
  const priceBlocks = content => {
    if (content.length === 1 && content[0].type === "text") return controller.estimate(content[0].text);
    const cost = engine.ctx.tokenMeter.estimateMessage({ role: "user", content });
    if (!Number.isSafeInteger(cost) || cost < 1) throw Error("Invalid content price");
    return cost;
  };
  const total = modern ? priceBlocks(result.content) : controller.estimate(text);
  if (!large && total <= floor) {
    if (trial && total > Math.max(readCap, settings.ingressMinTokens || 0)) trial.retainedStep = controller.steps;
    return;
  }
  const lines = text.split("\n");
  const receipt = !result.isError && (!result.value?.kind || result.value.kind === "promoted")
    ? backgroundJobReceipt(text, name) : undefined;
  const shell = ["bash", "pwsh", "shell"].includes(name);
  const interrupted = shell && shellInterrupted(result);
  const terminal = modern && shell && !receipt && (!result.value?.kind || result.value.kind === "foreground") &&
    terminalStatus(text);
  // Strip even an untrusted printed success from the sample. A timeout or
  // error must never turn into a successful footer or numeric evidence.
  const marker = receipt ? "\n" + receipt.marker : shellExitMarker(name, result, text) ||
    (terminal && (!interrupted || terminal.code !== 0) ? "\n" + terminal.marker : "");
  // Lexical sampling is safe for an unsuccessful command. Only a successful
  // observation may supply numeric evidence or a revision comparison.
  const successful = !marker || marker === "\n[exit code: 0]" ||
    (terminal?.code === 0 && marker === "\n" + terminal.marker);
  const eligible = modern && !result.isError && !interrupted && successful && (!terminal || terminal.code === 0);
  const raw = terminal ? terminal.body : text;
  const rawLines = raw === text ? lines : raw.split("\n");
  const sample = modern
    ? structured(raw, rawLines, controller.estimate, eligible)
    : !result.isError && paperStructured(text, lines);
  const withoutStatus = text => marker && text.trimEnd().endsWith(marker)
    ? text.trimEnd().slice(0, -marker.length).replace(/\r$/, "") : text;
  const excerpt = !sample && logExcerpt(rawLines);
  let body = withoutStatus(sample || excerpt());
  const notice = eligible && revisionNotice?.text;
  // A verified comparison stands alone. An unverified predecessor warning
  // belongs with the current snapshot, never a value from a previous call.
  if (notice) body = revisionNotice.compared ? notice : notice + "\n" + body;
  // Price what will actually enter history, including the pointer, status,
  // and savings digits. Optional samples yield to complete coverage.
  const target = "ingress:" + callId;
  const other = result.content.filter(b => b.type !== "text");
  const price = (summary, rows = "") => {
    if (marker && rows) {
      summary += "\n" + rows;
      rows = "";
    }
    const frame = saved =>
      `${summary}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines / ~${total} tokens (${saved} saved). Verbatim output archived as ${target} — call live_compact_context {"action":"read","target":"${target}","offset":1,"limit":120} or {"action":"read","target":"${target}","query":"..."} for omitted lines.]${marker}`;
    const blocksFor = text => [{ type: "text", text }, ...(rows ? [{ type: "text", text: rows }] : []), ...other];
    const measure = text => modern ? priceBlocks(blocksFor(text)) : controller.estimate(text);
    // The displayed savings can change the price of the frame itself.
    // Preserve paper's original two measurements. Modern frames must agree
    // with their emitted block cost, including across a digit boundary.
    let saved = total - measure(frame(total));
    for (let pass = 0; pass < 2; pass++) {
      const preview = frame(saved);
      const content = blocksFor(preview);
      const cost = modern ? priceBlocks(content) : controller.estimate(preview);
      if (!modern || saved === total - cost) {
        const rendered = rows ? preview + "\n" + rows : preview;
        return { content, cost, rendered, bodyTokens: () => measure(summary + marker) };
      }
      saved = total - cost;
    }
    return { cost: Infinity }; // Unstable price: try the next smaller preview.
  };
  const budget = POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS;
  let selected, gap;
  if (eligible && !large) {
    const table = numericTable(raw);
    if (table?.complete) {
      // Try the full combination first, then shed redundant samples before
      // sacrificing the comparison. Never truncate a range or a literal.
      const summaries = [];
      if (sample && sample.includes(table.first) && sample.includes(table.last))
        summaries.push(notice ? notice + "\n" + sample : sample);
      // Provenance is mandatory even when the optional sample is dropped.
      summaries.push(notice || "Structured tool result");
      for (const summary of summaries) {
        const full = price(summary, table.text);
        if (full.cost <= budget) { selected = full; break; }
      }
    }
    if (table && !selected) {
      // A bare original would also discard the warning on a large window.
      if (!notice && !candidate && total <= tableBudget(controller.contextWindow) &&
          engine.tableFits?.(agent, controller, total)) return;
      gap = incomplete;
      if (!table.complete && revisionNotice?.compared && notice && sample) {
        const combined = price([notice, sample, gap].join("\n"));
        if (combined.cost <= budget) selected = combined;
      }
    }
  } else if (eligible && large && sample) {
    gap = "[incomplete large result: read the original before using omitted rows]";
  }
  selected ??= price(gap ? body + "\n" + gap : body);
  if (modern && selected.cost > budget) {
    // Keep the first diagnostic and terminal status when clipping log edges.
    // Never cut a structured literal or drop a mandatory provenance warning.
    if (excerpt && !notice && !gap) {
      // The ID occurs four times and the block overhead is meter-specific.
      // Try the usual compact size first, then fit the full emitted frame.
      const clipped = width => price(withoutStatus(excerpt(width)).toWellFormed());
      selected = clipped(480);
      if (selected.cost > budget) {
        let lo = 1, hi = 479;
        while (lo <= hi) {
          const width = Math.floor((lo + hi) / 2);
          const trial = clipped(width);
          if (trial.cost <= budget) {
            selected = trial;
            lo = width + 1;
          } else hi = width - 1;
        }
      }
    } else {
      selected = price([notice, gap || "[partial result: read the original]"].filter(Boolean).join("\n"));
    }
    if (selected.cost > budget) return;
  }
  const { content, cost, rendered } = selected;
  const bodyTokens = selected.bodyTokens();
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
    details, current, read,
    publish(record) {
      if (!current()) return;
      controller.pending.set(target, policy.settings.preset === "experimental" ? policy.registerOffload() : controller.steps);
      if (trial && controller.readTrial === trial) trial.track(target);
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
        content,
      };
    },
  };
}
