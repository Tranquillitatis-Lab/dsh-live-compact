const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createRequire} = require("node:module");
const {pathToFileURL} = require("node:url");
let stage = "preparing-profile";
function mark(name) { stage=name; console.error("PROBE_STAGE "+name); }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-77-"));
const profileDir = path.join(root, "profiles", "desktop");
const plugin = path.join(profileDir, "node_modules", "dsh-live-compact");
const source = path.resolve(process.argv[2]);
const report = path.resolve(process.argv[3]);
const expectedVersion = process.argv[4];
const baselinePath = process.argv[5] && path.resolve(process.argv[5]);
const resources = process.resourcesPath;
const runtime = path.join(resources, "app.asar", "dsh");
const anchor = path.join(runtime, "node_modules", "@deepseek-ai", "dsh", "package.json");
process.env.DSH_HOME = root;
process.env.DSH_TELEMETRY_DISABLED = "1";
process.env.DSH_CLIENT_VERSION = expectedVersion;
process.env.SPINE_SHADOW_DIR = path.join(root, "shadow");
process.env.DSH_PRIMARY_RUNTIME = path.join(resources, "runtime", "primary-runtime");
process.env.XDG_DATA_HOME = path.join(root, "data");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.XDG_CACHE_HOME = path.join(root, "cache");
const bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-live-compact"];
const control = process.argv[5] === "control";
if (control) bundles.pop();
fs.mkdirSync(plugin, {recursive:true});
for (const file of fs.readdirSync(source)) {
    if (/\.js$/.test(file) || ["package.json","cordis.patch.yml"].includes(file))
        fs.copyFileSync(path.join(source,file),path.join(plugin,file));
}
fs.cpSync(path.join(source, "bin"), path.join(plugin, "bin"), {recursive:true});
fs.writeFileSync(path.join(profileDir,"package.json"), JSON.stringify({name:"issue-77-desktop",private:true,dsh:{profile:{bundles}}}));
fs.writeFileSync(path.join(profileDir,"cordis.yml"),"[]\n");
fs.writeFileSync(path.join(profileDir,"cordis.patch.yml"),"[]\n");
process.chdir(profileDir);
const host = createRequire(anchor);
function failure(error) {
    console.error(error.stack || error.message);
    process.exit(1);
}
async function main() {
    const version = JSON.parse(fs.readFileSync(anchor, "utf8")).version;
    assert.equal(version, expectedVersion);
    const boot = host("@deepseek-ai/dsh-app-boot");
    const {runProfile} = host("@deepseek-ai/dsh/profile-boot");
    const profile = boot.loadProfileDirectory("dsh", profileDir, anchor);
    assert.deepEqual(profile.layers.map(layer=>layer.packageName), bundles);
    mark("starting-desktop-profile");
    const app = await runProfile({profile:"desktop", environment:boot.loadLayeredEnv("dsh"),
        resolvedProfile:{profile,installAnchor:anchor},patchFiles:[],args:["--no-open","--host","127.0.0.1","--port","0"]});
    mark("profile-started");
    const {ctx} = app;
    const Engine = (await import(pathToFileURL(path.join(plugin,"index.js")).href)).default;
    const stockEntry = host.resolve("@deepseek-ai/dsh-compaction-basic");
    const Stock = (await import(pathToFileURL(stockEntry).href)).default;
    const describe = () => ({
        root:ctx.get("compaction")?.constructor?.name ?? null,
        rows:[...ctx.get("loader").entries()].filter(r=>r.options?.id==="compaction-basic").map(r=>({id:r.options.id,
            disabled:!!r.disabled, state:r.fiber?.state ?? null})),
    });
    if (control) {
        fs.writeFileSync(report,JSON.stringify({version, baseline:describe()}));
        mark("control-state-recorded");
        await ctx.fiber.dispose();
        process.exit(0);
    }
    const engine = ctx.get("compaction");
    assert.ok(engine instanceof Engine, "Live Compact did not own the active compaction service");
    assert.ok(engine instanceof Stock, "stock service identity mismatch");
    await engine.catalogPromise;
    assert.ok(engine.catalogCache.length > 0);
    const providers = engine.catalogCache.length;
    const models = engine.catalogCache.reduce((n,p)=>n+p.models.length,0);
    const rows = [...ctx.get("loader").entries()];
    const entry = rows.find(row=>row.options?.id === "compaction-spine" && row.options?.name === "dsh-live-compact");
    assert.ok(entry, "desktop loader missing compaction-spine");
    assert.equal(entry.options.name, "dsh-live-compact");
    const manager = ctx.get("pluginManager");
    assert.ok(manager);
    mark("disabling-bundle");
    const disable = await manager.setBundleEnabled("dsh-live-compact", false);
    console.error("BUNDLE_DISABLE", JSON.stringify({keys:Object.keys(disable || {}), enabled:disable?.enabled,changed:disable?.changed,application:disable?.application}));

    assert.equal(disable.changed,true);
    assert.equal(disable.enabled,false);
    const baseline = JSON.parse(fs.readFileSync(baselinePath,"utf8"));
    assert.equal(baseline.version,version);
    assert.deepEqual(describe(),baseline.baseline);
    assert.ok(![...ctx.get("loader").entries()].some(r=>r.options?.id === "compaction-spine"));
    fs.writeFileSync(report,JSON.stringify({version,platform:process.platform,electron:process.versions.electron,
        bundles,active:true,stockIdentity:true,restored:describe(),providers,models},null,2));
    mark("verified-disposing");
    await ctx.fiber.dispose();
    process.exit(0);
}
const timeout = setTimeout(()=>failure(new Error("Desktop profile timed out at " + stage)),120000);
main().catch(failure);
