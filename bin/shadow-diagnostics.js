import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { CUTS_NAME, DECISIONS_NAME, MAINTENANCE_NAME, STATS_NAME, sanitizeSessionKey } from "../shadow.js";
import { searchShadow } from "../shadow-search.js";

const LOG_BYTES = 1024 * 1024;
const OUTCOMES = new Set(["started", "completed", "deferred", "cancelled", "failed", "committed", "rejected", "empty", "usable", "timeout"]);
const PHASES = new Set(["engine", "maintenance-skip", "cut-skip", "cut", "prestep", "official-compaction",
  "official-summary", "catalog-load-failed", "takeover", "shadow-access"]);
const REASONS = new Set(["below-min-tokens", "above-big-gate", "official-checkpoint", "cooldown", "no-legal-span",
  "tail-too-long", "low-gain", "capture-catchup", "output-recovery", "maintenance-aborted", "maintenance-failed", "cut-not-committed",
  "cut-failed", "no-reduction", "invalid-pressure-config", "activation-failed", "ESHADOWACCESS"]);
const ENGINES = new Set(["cloud", "local"]);
const SOURCES = new Set(["config", "env", "address", "provider", "invalid-address", "unknown"]);
const CUT_REJECTIONS = new Set(["empty-or-mismatch", "reaches-floor-card", "no-reserved-end",
  "below-chunk-min", "no-eligible-span", "candidate-rejected"]);
const NUMBERS = ["cut", "cuts", "before", "after", "saved", "rewrite", "tokens", "totalTokens",
  "prefix", "total", "rewriteTokens", "savedTokens", "drains", "elapsedMs", "timeoutMs", "turn", "turnEndSeq",
  "decisionWriteFailures"];

function directoryInfo(dir) {
  try {
    const info = lstatSync(dir);
    if (info.isDirectory()) return info;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function readTail(dir, name, maxBytes) {
  const path = join(dir, name);
  let fd;
  try {
    const named = lstatSync(path);
    if (!named.isFile() || named.nlink !== 1) return "";
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino) return "";
    const start = Math.max(0, opened.size - maxBytes);
    const data = Buffer.alloc(opened.size - start);
    let end = 0;
    while (end < data.length) {
      const bytes = readSync(fd, data, end, data.length - end, start + end);
      if (!bytes) break;
      end += bytes;
    }
    const firstLine = start ? data.subarray(0, end).indexOf(0x0a) + 1 : 0;
    if (start && !firstLine) return "";
    return data.toString("utf8", firstLine, end);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) return "";
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseRecord(text) {
  try {
    const record = JSON.parse(text);
    if (record && typeof record === "object" && !Array.isArray(record)) return record;
  } catch {}
}

function readLog(dir, name, size = LOG_BYTES) {
  const text = readTail(dir, name, size);
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").map(parseRecord).filter(Boolean);
}

function hash(value) {
  if (typeof value === "string" && value) return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}

function safeValue(value, allowed) {
  return allowed.has(value) ? value : hash(value);
}

const CATALOG_SOURCES = new Set(["esm", "esm-resolve", "anchor", "package-manifest", "package-entry", "require"]);
const CATALOG_CODES = new Set(["ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND",
  "ERR_REQUIRE_ESM", "ERR_INVALID_PACKAGE_CONFIG", "ENOENT", "EACCES", "EPERM", "EMPTY_CATALOG", "LOAD_FAILED"]);

function redactCatalogCode(value) {
  if (typeof value === "string") {
    const [source, code] = value.split(":");
    if (CATALOG_SOURCES.has(source) && CATALOG_CODES.has(code) && value === source + ":" + code) return value;
  }
  return hash(value);
}

function redact(record) {
  const row = {};
  for (const key of NUMBERS) {
    if (Number.isSafeInteger(record[key]) && record[key] >= 0) row[key] = record[key];
  }
  for (const key of ["drain", "catalogReady"]) {
    if (typeof record[key] === "boolean") row[key] = record[key];
  }
  if (typeof record.ts === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.ts)) row.ts = record.ts;
  for (const [key, values] of [
    ["phase", PHASES], ["result", OUTCOMES], ["reason", REASONS], ["engine", ENGINES],
    ["source", SOURCES], ["engineSource", SOURCES],
  ]) row[key] = safeValue(record[key], values);
  row.session = hash(record.sid ?? record.sessionId);
  row.operation = hash(record.operation);
  for (const key of ["provider", "model"]) row[key] = hash(record[key]);
  row.detail = record.phase === "cut-skip" && record.reason === "no-legal-span"
    ? safeValue(record.detail, CUT_REJECTIONS) : hash(record.detail);
  if (record.code === "ESHADOWACCESS") row.code = "ESHADOWACCESS";
  if (Array.isArray(record.codes)) row.codes = record.codes.map(redactCatalogCode).filter(Boolean);
  return row;
}

function summarize(maintenance, decisions, mode) {
  const operations = maintenance.filter((event) => typeof event.operation === "string");
  const start = operations.findLast((event) => event.result === "started");
  const last = start ? operations.findLast((event) => event.operation === start.operation && event.sid === start.sid) : operations.at(-1);
  const sameSession = (event) => !last || event.sid === last.sid;
  const current = (event) => sameSession(event) && (event.operation
    ? event.operation === last?.operation
    : last && (!start?.ts || (event.ts >= start.ts && (last.result === "started" || event.ts <= last.ts))));
  const engine = decisions.findLast((event) => sameSession(event) && event.phase === "engine");
  const reason = last?.reason ?? decisions.findLast((event) =>
    current(event) && (event.phase === "cut-skip" || event.phase === "maintenance-skip" || event.result === "failed"))?.reason;
  const decisionCuts = decisions.filter((event) => current(event) && event.phase === "cut" && event.result === "committed").length;
  const access = [...maintenance, ...decisions].filter((event) => event.code === "ESHADOWACCESS" || event.reason === "ESHADOWACCESS");
  const decisionCounter = [...maintenance, ...decisions].reduce((latest, event) => {
    if (!Number.isSafeInteger(event.decisionWriteFailures) || event.decisionWriteFailures < 0 || typeof event.ts !== "string") return latest;
    return !latest || event.ts >= latest.ts ? event : latest;
  }, undefined);
  return {
    maintenance: last?.result === "started" ? "running" : safeValue(last?.result, OUTCOMES) ?? "unknown",
    session: hash(last?.sid),
    cuts: Math.max(Number.isSafeInteger(last?.cuts) ? last.cuts : 0, decisionCuts),
    reason: safeValue(reason, REASONS),
    engine: safeValue(last?.engine ?? engine?.engine, ENGINES) ?? "unknown",
    engineSource: safeValue(last?.engineSource ?? engine?.source, SOURCES) ?? "unknown",
    catalogReady: typeof last?.catalogReady === "boolean" ? last.catalogReady
      : typeof engine?.catalogReady === "boolean" ? engine.catalogReady : null,
    ESHADOWACCESS: new Set(access.map((event) => event.operation || event)).size,
    decisionWriteFailures: decisionCounter?.decisionWriteFailures ?? "unknown",
    ...(mode != null && mode !== 0o700 && { shadowMode: mode.toString(8).padStart(4, "0") }),
  };
}

export function readDiagnostics(dir, report = false) {
  const info = directoryInfo(dir);
  const maintenance = info ? readLog(dir, MAINTENANCE_NAME, 256 * 1024) : [];
  const decisions = info ? readLog(dir, DECISIONS_NAME) : [];
  const mode = info && process.platform !== "win32" ? info.mode & 0o777 : null;
  const status = summarize(maintenance, decisions, mode);
  if (!report) return status;
  const cuts = info ? readLog(dir, CUTS_NAME) : [];
  const stats = info ? parseRecord(readTail(dir, STATS_NAME, 4096)) : undefined;
  return {
    version: 1, status, stats: stats ? redact(stats) : {},
    maintenance: maintenance.slice(-200).map(redact),
    decisions: decisions.slice(-200).map(redact),
    cuts: cuts.slice(-200).map(redact),
  };
}

export function searchDirectories(root, options) {
  const { session, limit = 50, ...search } = options;
  if (session !== undefined && (!session || sanitizeSessionKey(session) !== session)) {
    throw new TypeError("search: invalid session key");
  }
  if (!directoryInfo(root)) return [];
  const dirs = session === undefined ? [
    root,
    ...readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name)).sort(),
  ] : [join(root, session)];
  const matches = [];
  for (const dir of dirs) {
    if (!directoryInfo(dir)) continue;
    matches.push(...searchShadow({ dir, limit: limit - matches.length, ...search }).matches);
    if (matches.length >= limit) break;
  }
  return matches;
}
