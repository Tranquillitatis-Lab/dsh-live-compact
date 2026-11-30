/**
 * 把所有对上游 DSH 的依赖收敛到此处，以减轻未来版本变更的适配压力。
 * 后续新增的上游依赖也都集中在这里，其它文件不出现 DSH 包名。
 * Every upstream DSH dependency belongs in this file, including future ones.
 */

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const STOCK_ENGINE = "@deepseek-ai/dsh-compaction-basic";

const ROOT = Symbol.for("cordis.root");
const ENTRY = Symbol.for("cordis.entry");

export function contextProperty(ctx, key) {
  try { return ctx?.[key]; } catch { return undefined; }
}

export function rootContext(ctx) {
  const root = contextProperty(ctx, ROOT) ?? contextProperty(ctx, "root") ?? ctx;
  return root && (typeof root === "object" || typeof root === "function") ? root : undefined;
}

export function entryOf(fiber, ctx = contextProperty(fiber, "ctx")) {
  return contextProperty(fiber, "entry") ?? contextProperty(ctx, ENTRY) ??
    contextProperty(contextProperty(fiber, "parent"), ENTRY);
}

export function desktopRuntimeManifest() {
  const resources = process.versions.electron && process.resourcesPath;
  return typeof resources === "string" && isAbsolute(resources)
    ? join(resources, "app.asar", "dsh", "package.json") : undefined;
}

function loadFromDesktop(name, error) {
  const manifest = desktopRuntimeManifest();
  if (!manifest || error?.code !== "ERR_MODULE_NOT_FOUND" ||
      !String(error.message).startsWith(`Cannot find package '${name}' imported from `)) throw error;
  // Keep plugins on the same DSH service identities as the Desktop runtime.
  let entry;
  let modules;
  try {
    modules = realpathSync(join(dirname(manifest), "node_modules"));
    entry = createRequire(manifest).resolve(name);
  } catch {
    throw error;
  }
  const path = relative(modules, entry);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) throw error;
  return import(pathToFileURL(entry).href);
}

export const loadBase = () => import("@deepseek-ai/dsh-compaction-basic")
  .catch((error) => loadFromDesktop(STOCK_ENGINE, error));

export const loadCompaction = () => import("@deepseek-ai/dsh-compaction")
  .catch((error) => loadFromDesktop("@deepseek-ai/dsh-compaction", error));

export const loadLlm = () => import("@deepseek-ai/dsh-llm")
  .catch((error) => loadFromDesktop("@deepseek-ai/dsh-llm", error));

// 官方设置界面读的是 schemastery schema，构造器同样从这里取。
export const loadSchema = () => import("@deepseek-ai/schemastery")
  .catch((error) => loadFromDesktop("@deepseek-ai/schemastery", error));
