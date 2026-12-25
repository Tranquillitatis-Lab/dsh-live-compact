// The DSH pi-ai adapter owns its Models collection. Observe only the first
// pull of this prepared dispatch, never global fetch or other model calls.
import { AsyncLocalStorage } from "node:async_hooks";

const active = new AsyncLocalStorage();
const installed = new WeakMap();

function attach(models) {
  let tap = installed.get(models);
  if (!tap) {
    const descriptor = Object.getOwnPropertyDescriptor(models, "streamSimple");
    const original = models.streamSimple;
    if (typeof original !== "function" || (descriptor ? !descriptor.writable : !Object.isExtensible(models))) return;
    function streamSimple(model, context, options) {
      const owner = active.getStore();
      if (owner?.models === models && !owner.claimed && model?.provider === owner.provider &&
          model.id === owner.model && model.api === owner.api) {
        owner.claimed = true;
        if (!options?.onPayload && !options?.onProviderStreamEvent) {
          return Reflect.apply(original, this, [model, context, { ...options, ...owner.callbacks }]);
        }
      }
      return Reflect.apply(original, this, arguments);
    }
    Object.defineProperty(models, "streamSimple", { configurable: true, writable: true, ...descriptor, value: streamSimple });
    tap = { descriptor, streamSimple, count: 0 };
    installed.set(models, tap);
  }
  tap.count++;
  return () => {
    if (--tap.count) return;
    installed.delete(models);
    if (models.streamSimple !== tap.streamSimple) return;
    if (tap.descriptor) Object.defineProperty(models, "streamSimple", tap.descriptor);
    else delete models.streamSimple;
  };
}

async function* observe(source, owner, finish) {
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  try {
    let release;
    try { release = attach(owner.models); } catch { /* an immutable collection cannot issue proof */ }
    let step;
    try {
      step = await (release ? active.run(owner, () => iterator.next()) : iterator.next());
    } finally {
      owner.models = owner.callbacks = undefined;
      try { release?.(); } catch { /* an adapter may have replaced the method */ }
    }
    while (!step.done) {
      if (step.value?.type === "finish" && owner.claimed) {
        try { finish(step.value); } catch { /* a missing receipt only denies compaction */ }
      }
      yield step.value;
      step = await iterator.next();
    }
    done = true;
  } finally {
    if (!done) await iterator.return?.();
  }
}

// The prepared adapter call is single-use. Keep its routing, retry policy,
// projection and stream intact, including when no observation is possible.
export function observeResponses(prepared, route, callbacks, finish) {
  const models = prepared?.registration?.adapter?.snapshot?.models;
  if (!models || typeof prepared.dispatch !== "function" || prepared.registration.provider?.id !== route.provider ||
      prepared.config?.provider !== route.provider || prepared.config.model !== route.model) return prepared;
  return { ...prepared, dispatch(options) {
    const source = prepared.dispatch(options);
    if (options.sessionId !== route.sessionId || options.provider !== route.provider || options.model !== route.model) return source;
    return observe(source, { models, ...route, callbacks }, finish);
  } };
}
