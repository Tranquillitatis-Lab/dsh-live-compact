/**
 * 把所有对上游 DSH 的依赖收敛到此处，以减轻未来版本变更的适配压力。
 * 后续新增的上游依赖也都集中在这里，其它文件不出现 DSH 包名。
 * Every upstream DSH dependency belongs in this file, including future ones.
 */

import { realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

function isRegularFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function desktopRuntimeManifest() {
  const resources = process.versions.electron && process.resourcesPath;
  if (typeof resources !== "string" || !isAbsolute(resources)) return undefined;
  const asar = join(resources, "app.asar");
  const official = join(asar, "dsh", "package.json");
  if (isRegularFile(official)) return official;
  const packaged = join(asar, "package.json");
  const stockManifest = join(asar, "node_modules", ...STOCK_ENGINE.split("/"), "package.json");
  return isRegularFile(packaged) && isRegularFile(stockManifest) ? packaged : undefined;
}

function resolveFromDesktop(name, manifest) {
  const modules = realpathSync(join(dirname(manifest), "node_modules"));
  const parentURL = pathToFileURL(manifest).href;
  // Apply the host's ESM export conditions with its runtime as the parent.
  // The hook is synchronous and scoped to this one resolution.
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier !== name || context.parentURL !== import.meta.url) return nextResolve(specifier, context);
    return nextResolve(specifier, { ...context, parentURL });
  } });
  let resolved;
  try {
    resolved = import.meta.resolve(name);
  } finally {
    hook.deregister();
  }
  const entry = realpathSync(fileURLToPath(resolved));
  const path = relative(modules, entry);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`Desktop dependency resolves outside the bundled DSH runtime: ${name}`);
  }
  return resolved;
}

async function loadHostDependency(name, loadProfileDependency) {
  const manifest = desktopRuntimeManifest();
  return manifest ? import(resolveFromDesktop(name, manifest)) : loadProfileDependency();
}

export const loadBase = () => loadHostDependency(STOCK_ENGINE, () => import("@deepseek-ai/dsh-compaction-basic"));

export const loadCompaction = () => loadHostDependency("@deepseek-ai/dsh-compaction", () => import("@deepseek-ai/dsh-compaction"));

export const loadLlm = () => loadHostDependency("@deepseek-ai/dsh-llm", () => import("@deepseek-ai/dsh-llm"));

// 官方设置界面读的是 schemastery schema，构造器同样从这里取。
export const loadSchema = () => loadHostDependency("@deepseek-ai/schemastery", () => import("@deepseek-ai/schemastery"));
