// Adapter-owned permission for one immutable prefix and one editable suffix.
// This opt-in is a host API, never a prompt, tool argument or session setting.
const bindings = new WeakMap();
export const unrestricted = Object.freeze({ first: 0, allowNotice: true });
const present = value => typeof value === "string" && value.trim().length > 0;

export function registerReplayBoundary(agent, { provider, model }, confirm) {
  if (!present(agent?.session?.id) || !present(provider) || !present(model) || typeof confirm !== "function")
    throw new TypeError("A live agent, exact route and synchronous boundary provider are required");
  const binding = { session: new WeakRef(agent.session), provider, model, confirm };
  bindings.set(agent, binding);
  return () => {
    if (bindings.get(agent) === binding) bindings.delete(agent);
  };
}

// Disable/freeze may be followed immediately by enable, including while
// a response is still in flight. Do not resurrect the previous permission.
export function revokeReplayPermission(agent) {
  const binding = bindings.get(agent);
  if (!binding) return;
  if (binding.observed) bindings.delete(agent);
  binding.current = null;
  binding.epoch = (binding.epoch ?? 0) + 1;
}

// An explicit host registration always takes precedence over observation.
// Starting another dispatch makes late completions from the prior one inert.
export function bindObservedRequest(agent, options, confirm) {
  const previous = bindings.get(agent);
  if (previous && !previous.observed) return;
  bindings.delete(agent);
  if (!confirm) return;
  const binding = { session: new WeakRef(agent.session), provider: options.provider, model: options.model,
    observed: true, confirm };
  bindings.set(agent, binding);
  return () => bindings.get(agent) === binding;
}

function noContinuation(route) {
  return (route?.store == null || route.store === false) && route?.previous_response_id == null &&
    route?.previousResponseId == null && route?.conversation == null && route?.conversationId == null &&
    route?.conversation_id == null;
}

function matches(binding, route) {
  const api = route?.api ?? route?.adapter?.id ?? route?.adapter ?? route?.apiType;
  return route?.provider === binding.provider && route.model === binding.model &&
    (api == null || responses.has(api)) && noContinuation(route);
}

const only = (value, fields) => Object.keys(value).every(key => fields.includes(key));
const responses = new Set(["openai-responses", "openai-codex-responses", "azure-openai-responses", "magpie-responses", "responses"]);

// Never move a reasoning item. A pi-ai tool reply can have an envelope even
// when it carries no reasoning: only accept type-only, aligned block metadata.
function plainReply(message, binding) {
  if (message?.role !== "assistant" || message.source?.kind !== "model" || !matches(binding, message.source) ||
      !only(message, ["id", "role", "source", "content"]) || !only(message.source, ["kind", "provider", "model", "api", "replayState"]) ||
      !Array.isArray(message.content) || !message.content.length) return false;
  const replay = message.source.replayState;
  if (replay !== undefined) {
    const r = replay?.response;
    if (r?.kind !== "pi-ai" || r.version !== 2 || !responses.has(r.api) || !matches(binding, r) ||
        (message.source.api != null && message.source.api !== r.api) ||
        [r.responseId, r.responseModel, r.providerThinkingLevel].some(value => value !== undefined && !present(value)) ||
        !only(replay, ["response", "blocks"]) || !only(r, ["kind", "version", "api", "provider", "model",
          "stopReason", "responseId", "responseModel", "providerThinkingLevel"]) ||
        !["stop", "toolUse"].includes(r.stopReason) || !Array.isArray(replay.blocks) ||
        replay.blocks.length !== message.content.length || !replay.blocks.every((b, i) =>
          b?.type === message.content[i]?.type && only(b, ["type"]))) return false;
  }
  return message.content.every(block => {
    if (block?.type === "text") return typeof block.text === "string" && only(block, ["type", "text"]);
    return block?.type === "tool-call" && present(block.id) && present(block.name) && typeof block.arguments === "string" &&
      only(block, ["type", "id", "name", "arguments"]);
  });
}

export function preparedReplayMatches(agent, options, route) {
  const { session } = agent;
  if (!matches(route, options) || options.sessionId !== session.id || !Array.isArray(options.messages)) return false;
  const derived = session.deriveMessages();
  return derived.length === options.messages.length && derived.every((m, i) => m === options.messages[i]);
}

function validate(binding, agent, options, operation, { engine, active, automatic, selection, balancedAfter }) {
  const { session } = agent;
  const { nodes, contentGeneration: generation } = session.surface;
  const seq = session.seq;
  const currentRoute = () => {
    const selected = selection();
    return active() && agent.session === session && binding.session.deref() === session &&
      matches(binding, session.requestHeader()?.config) && matches(binding, session.requestContext()) &&
      matches(binding, selected ?? agent.options) && noContinuation(agent.options);
  };
  if (!currentRoute() || !Number.isSafeInteger(generation) || !Number.isSafeInteger(seq) || !Array.isArray(nodes)) return null;
  if (options && (operation !== "request" || !preparedReplayMatches(agent, options, binding))) return null;
  const { current: prior, epoch } = binding;
  if (!options) {
    if (!prior || prior.engine.deref() !== engine || prior.generation !== generation ||
        seq < prior.revision || nodes.length < prior.checked) return null;
    for (let i = prior.revision; i < seq; i++) {
      const event = session.eventAt(i);
      if (!event || ["turn/start", "request/header", "request/context", "model/selection"].includes(event.type)) return null;
    }
  }
  const scope = Object.freeze({
    sessionId: session.id, provider: binding.provider, model: binding.model, operation,
    generation, revision: seq, requestRevision: options ? seq : prior.requestRevision,
  });
  const answer = binding.confirm(scope);
  if (typeof answer?.then === "function") {
    Promise.resolve(answer).catch(() => {});
    return null;
  }
  if (answer?.scope !== scope || !Number.isSafeInteger(answer.keepThroughSeq) ||
      !automatic() || !currentRoute() || bindings.get(agent) !== binding || binding.current !== prior ||
      binding.epoch !== epoch ||
      session.id !== scope.sessionId || session.seq !== seq || session.surface.contentGeneration !== generation) return null;
  const first = nodes.indexOf(answer.keepThroughSeq) + 1;
  if (!first || !balancedAfter(session, answer.keepThroughSeq)) return null;
  if (!options && (prior.permission.first !== first || prior.keepThroughSeq !== answer.keepThroughSeq)) return null;
  for (let i = options ? first : prior.checked; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]);
    if (!event || event.seq !== nodes[i]) return null;
    if (event.type === "assistant/message") {
      if (!plainReply(event.data.message, binding) || !plainReply(session.deriveEventMessage(event), binding)) return null;
    } else if (event.type !== "tool/result" && !(options && event.type === "user/message")) return null;
  }
  const current = options ? {
    engine: new WeakRef(engine), generation, requestRevision: seq, keepThroughSeq: answer.keepThroughSeq,
    permission: Object.freeze({ first, allowNotice: answer.allowNotice === true }),
  } : prior;
  current.checked = nodes.length;
  current.revision = seq;
  return current;
}

// Returning null denies edits. Object identity makes an outstanding plan
// unusable after a new request, new registration or replacement.
export function replayEditScope(agent, options, operation, hooks) {
  const binding = bindings.get(agent);
  if (!binding) return hooks.routeScope();
  const automatic = hooks.automatic();
  if (options || !automatic) {
    // Observe each prepared route through the normal guard (which retires
    // old fold grants). An in-flight restricted grant has its own checks.
    binding.current = null;
    const fallback = hooks.routeScope();
    if (!automatic) return fallback;
  }
  try {
    binding.current = validate(binding, agent, options, operation, hooks);
  } catch {
    binding.current = null;
  }
  return binding.current?.permission ?? null;
}
