import { isDeepStrictEqual } from "node:util";
import { validArchiveId, validId } from "./penro-ids.js";

function unavailable() {
  throw Error("Inherited archive unavailable: could not verify an original result or checkpoint in the fork prefix");
}

function matches(event, kind, id) {
  if (kind === "cut" || kind === "fold") {
    if (event.type !== "user/message") return false;
    const source = event.data.source;
    return kind === "fold" ? source?.kind === "spine-fold" && source.foldId === id
      : source?.kind === "spine-checkpoint" && source.compactionId === id;
  }
  return event.type === "tool/result" && event.data.message.toolCallId === id;
}

async function sameEvent(source, event) {
  if (!source?.readEvents || source.header?.origin === "subagent" || source.seq <= event.seq) return false;
  const [original] = await source.readEvents(event.seq, event.seq + 1);
  return isDeepStrictEqual(original, event);
}

// A source name alone is not authority. Rewind and side sessions name their
// parent. Ordinary forks omit it: only accept a unique, live, original owner
// of the identical durable event. Never search historical session directories.
async function originalOwner(engine, child, event, signal) {
  const sessions = engine.hostService("sessions");
  const visited = new Set([child.id]);
  let current = child;
  while (event.seq < current.inheritedEventCount) {
    signal?.throwIfAborted();
    if (!current.header?.isSeeded || current.header.origin === "subagent") unavailable();
    const parent = current.header.parentSession;
    if (parent === undefined) {
      let owner;
      for (const candidate of sessions?.list?.() ?? []) {
        signal?.throwIfAborted();
        if (visited.has(candidate.id) || candidate.header?.cwd !== child.header.cwd ||
            !Number.isSafeInteger(candidate.inheritedEventCount) || candidate.inheritedEventCount > event.seq) continue;
        if (await sameEvent(candidate, event)) {
          if (owner) unavailable();
          owner = candidate;
        }
      }
      if (!owner) unavailable();
      current = owner;
      break;
    }
    if (!validId(parent) || parent === "." || visited.has(parent)) unavailable();
    visited.add(parent);
    current = sessions?.get?.(parent) ?? await engine.hostService("sessionData")?.open(parent, { mode: "read", signal });
    if (current?.header?.id !== parent || !Number.isSafeInteger(current.inheritedEventCount) ||
        !(await sameEvent(current, event))) unavailable();
  }
  const id = current.header.id;
  if (!validId(id) || id === child.id || id === ".") unavailable();
  return id;
}

export async function inheritedSource(engine, session, target, signal) {
  const limit = session.inheritedEventCount;
  if (!limit || typeof target !== "string" || target.length > 300) return;
  const match = /^(?:(ingress|cut|fold):)?([^:#]+)(:catalog)?(?:#L[0-9]+(?:-L[0-9]+)?)?$/.exec(target);
  if (!match) return;
  const [, kind, id, catalog] = match;
  if (!validArchiveId(kind ?? "ingress", id) || (catalog && kind !== "fold")) return;
  if (kind === "fold" && id === "index") return;
  if (!session.header?.isSeeded || !Number.isSafeInteger(limit) || limit < 1 || limit >= session.seq) unavailable();
  const revision = session.seq;
  const events = await session.readEvents(0, revision);
  const candidates = events.filter((e) => matches(e, kind, id));
  const event = candidates.find((e) => e.seq < limit);
  if (!event) return;
  if (candidates.length !== 1 || events[limit]?.type !== "session/end-seed" || !events[limit].data.inherited) unavailable();
  const message = event.type === "tool/result" ? event.data.message : event.data;
  if (!message.id || events[event.seq] !== event) unavailable();
  if (event.type === "user/message") {
    const price = events[event.seq - 1];
    const refs = event.sourceEventSeqs;
    const seqs = price?.data?.shadowedSeqs;
    if (event.surfaceOp?.op !== "replace" || !Array.isArray(refs) || !Array.isArray(seqs) || !seqs.length ||
        !["compaction/prune", "compaction/summary"].includes(price.type) ||
        refs.at(-seqs.length - 1) !== price.seq ||
        !seqs.every((seq, i) => Number.isSafeInteger(seq) && seq >= 0 && seq < price.seq && seq === refs.at(i - seqs.length)))
      unavailable();
  }
  try {
    const id = await originalOwner(engine, session, event, signal);
    signal?.throwIfAborted();
    if (session.seq !== revision || engine.disposed || engine.standDown()) unavailable();
    return { id, event, target };
  } catch {
    signal?.throwIfAborted();
    unavailable();
  }
}
