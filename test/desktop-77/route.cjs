const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const app = path.join(path.dirname(process.execPath), "resources", "app.asar");
const pick = (file) => fs.readFileSync(path.join(app, file), "utf8");
const version = JSON.parse(pick("package.json")).version;
if (version !== "0.2.2-rc.5") throw new Error("Incorrect packaged version " + version);
const files = [
  "lib/main.js",
  "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js",
];
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const references = /child\.stderr|child\.stdout|this\.stderr|process\.stderr|console\.error\s*=|host-boot|host-runtime|desktop-next(?:\.log|[-.]\$)|failure-\$|writeFailureLog|logHost|writeHost|appendToLog/i;
for (const file of files) {
  const source = pick(file);
  const lines = source.split(/\r?\n/);
  const found = [];
  for (const [i, line] of lines.entries()) {
    if (references.test(line)) found.push(i);
  }
  console.log("ROUTE_SOURCE", JSON.stringify({version, file, sha256: sha(source), lines: lines.length,
    matched: found.length, visible: Math.min(55, found.length)}));
  for (const i of found.slice(0, 55)) {
    console.log("ROUTE_REF", JSON.stringify({file,line:i+1,text:lines.slice(Math.max(0,i-1),i+3).map(x=>x.trim()).join(" ").slice(0,550)}));
  }
  if (file === "lib/main.js" && !found.length) throw new Error("No desktop host routing matches");
}
