const assert = require("node:assert/strict");
const fs = require("node:fs");
const {join,resolve} = require("node:path");
const {createRequire} = require("node:module");
const {pathToFileURL} = require("node:url");
(async () => {
    const candidate = resolve(process.argv[2]);
    const resources = process.resourcesPath;
    assert.ok(resources, "Electron did not export resourcesPath");
    const host = createRequire(join(resources,"app.asar","dsh","package.json"));
    const stock = "@deepseek-ai/dsh-compaction-basic";
    const profile = createRequire(join(candidate, "package.json"));
    let bare;
    try { profile.resolve(stock); bare = "resolved"; } catch (error) { bare = error.code; }
    assert.equal(bare, "MODULE_NOT_FOUND");
    const adapter = await import(pathToFileURL(join(candidate,"adapter.js")).href);
    let base;
    try { base = await adapter.loadBase(); } catch (error) {
        console.log(JSON.stringify({bare, error:error.code, electron:process.versions.electron}));
        if(process.argv[3] === "old" && error.code === "ERR_MODULE_NOT_FOUND") return;
        throw error;
    }
    assert.equal(process.argv[3],"candidate");
    const sameIdentity = base.default === (await import(pathToFileURL(host.resolve(stock)).href)).default;
    assert.ok(sameIdentity);
    const {Context} = host("@deepseek-ai/cordis");
    const ctx = new Context();
    ctx.logger = {warn(){},info(){},debug(){}};
    const Engine=(await import(pathToFileURL(join(candidate,"index.js")).href)).default;
    const engine=new Engine(ctx.isolate("compaction"),{auto:false});
    await engine.catalogPromise;
    assert.ok(engine.catalogCache.length > 0);
    const report = {bare, sameIdentity, electron:process.versions.electron, providers:engine.catalogCache.length,
        models:engine.catalogCache.reduce((n,p)=>n+p.models.length,0)};
    await ctx.fiber.dispose();
    console.log(JSON.stringify(report));
})().catch(err=>{console.error(err.message);process.exitCode=1;});
