import assert from "node:assert/strict";
import test from "node:test";
import Spine from "../index.js";

test("engineMode=cloud overrides a local reverse-proxy address", () => {
  const engine = Object.create(Spine.prototype);
  engine.liveConfig = { engineMode: "cloud" };
  engine.providerRoute = () => ({ provider: "magpie-responses", model: "gpt-6.3-astra", baseURL: "http://127.0.0.1:8080" });
  assert.deepEqual(engine.engineFor({}), { engine: "cloud", source: "config" });
});

test("engineMode=auto preserves the existing address classification", () => {
  const engine = Object.create(Spine.prototype);
  engine.liveConfig = { engineMode: "auto" };
  engine.providerRoute = () => ({ provider: "magpie-responses", model: "gpt-6.3-astra", baseURL: "http://127.0.0.1:8080" });
  assert.equal(engine.engineFor({}).engine, "local");
});
