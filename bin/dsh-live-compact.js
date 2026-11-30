#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readCutStats, shadowDirectory } from "../shadow.js";
import { readDiagnostics, searchDirectories } from "./shadow-diagnostics.js";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));
const arg = process.argv[2];
if (arg === "stats") {
  const stats = readCutStats(shadowDirectory());
  const usd = (stats.savedTokens * 0.15) / 1e6;
  console.log(`cuts ${stats.cuts}`);
  console.log(`saved ${stats.savedTokens}`);
  console.log(`rewrite ${stats.rewriteTokens}`);
  console.log(`估算 $${usd.toFixed(2)}，saved × $0.15/M，未扣除重写未命中成本`);
} else if (["status", "report", "search"].includes(arg)) {
  try {
    const args = process.argv.slice(3);
    const dir = shadowDirectory();
    if (arg === "status") {
      parseArgs({ args });
      const status = readDiagnostics(dir);
      for (const [key, value] of Object.entries(status)) {
        if (value != null && key !== "shadowMode") console.log(`${key} ${value}`);
      }
      if (status.catalogReady === null) console.log("catalogReady unknown");
      if (status.shadowMode) console.log(`shadow directory ESHADOWACCESS dir-mode ${status.shadowMode}, expected 0700`);
    } else if (arg === "report") {
      parseArgs({ args, options: { redact: { type: "boolean" } } });
      console.log(JSON.stringify(readDiagnostics(dir, true), null, 2));
    } else {
      const { positionals, values } = parseArgs({
        args, allowPositionals: true,
        options: { regex: { type: "boolean" }, "ignore-case": { type: "boolean" },
          limit: { type: "string" }, session: { type: "string" } },
      });
      const [pattern] = positionals;
      const limit = values.limit === undefined ? 50 : Number(values.limit);
      if (positionals.length !== 1 || !pattern) throw new TypeError("search: exactly one pattern is required");
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError("search: limit must be a positive integer");
      if (values.regex) new RegExp(pattern, values["ignore-case"] ? "i" : "");
      for (const match of searchDirectories(dir, {
        pattern, regex: values.regex, ignoreCase: values["ignore-case"], session: values.session, limit,
      })) console.log(JSON.stringify(match));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (arg === "--version" || arg === "-v") {
  console.log(pkg.version);
} else {
  console.log(`${pkg.name} ${pkg.version}`);
  console.log(`dsh plugin --profile headless add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
  console.log(`dsh plugin --profile web add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
  console.log("dsh-live-compact stats | status | report --redact | search <pattern> [--regex] [--ignore-case] [--limit N] [--session key]");
}
