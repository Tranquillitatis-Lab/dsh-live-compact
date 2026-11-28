import assert from "node:assert/strict";
import { test } from "node:test";
import { entryOf, rootContext } from "../adapter.js";

const entryKey = Symbol.for("cordis.entry");
const rootKey = Symbol.for("cordis.root");
const deny = (fields) => new Proxy(fields, {
  get(target, key, receiver) {
    if (typeof key === "string" && !(key in target)) throw new Error(`unavailable Cordis string property ${key}`);
    return Reflect.get(target, key, receiver);
  },
});

test("entry lookup prefers the legacy location", () => {
  const legacy = {};
  assert.equal(entryOf({ entry: legacy, ctx: { [entryKey]: {} } }), legacy);
});

test("entry lookup uses the loader symbol when the string property throws", () => {
  const entry = {};
  const root = {};
  const ctx = deny({ [entryKey]: entry, [rootKey]: root });
  const fiber = deny({ ctx });
  assert.throws(() => fiber.entry, /unavailable Cordis/);
  assert.equal(entryOf(fiber), entry);
  assert.equal(entryOf(deny({ parent: ctx })), entry);
  assert.equal(rootContext(ctx), root);
});

test("entry lookup returns undefined when no loader entry can be identified", () => {
  assert.equal(entryOf(deny({ ctx: deny({}), parent: deny({}) })), undefined);
});
