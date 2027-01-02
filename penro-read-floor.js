// Optional experiment. The ordinary command estimator never trains this window.
import { computeReworkCost, POLICY_PRIORS as P } from "./penro-policy.js";

export class ReadFloorTrial {
  pending = new Set();
  outcomes = [];

  track(target) {
    if (this.pending.size < P.READ_TRIAL_PENDING) this.pending.add(target);
  }

  settle(target, recalled) {
    if (!this.pending.delete(target)) return;
    this.outcomes.push(Number(recalled));
    if (this.outcomes.length > P.OFFLOAD_MAX_EFFECTIVE_N) this.outcomes.shift();
  }

  floor(controller, session) {
    const base = P.DEFAULT_READ_HARD_CAP;
    const { latest, policy, rates, cacheWriteMultiplier } = controller;
    if (this.retainedStep === controller.steps) return base;
    if (this.outcomes.length < P.READ_TRIAL_MIN || !Number.isFinite(latest) || latest <= 0) return base;
    const { usableWindow, cliff } = policy.cfg;
    const reserve = policy.est.getBrakingMargin(usableWindow, base);
    let used = latest;
    if (session) {
      // A later result in the same step may already occupy the quoted room.
      try { used = Math.max(latest, controller.measure(session).totalTokens); }
      catch { return base; }
    }
    if (!Number.isSafeInteger(used) || !(rates?.[0] > 0) || !(rates[1] > 0)) return base;
    const spare = Math.min(usableWindow, cliff ?? Infinity) - used - reserve - base;
    if (!(spare > 0)) return base;

    // Price only the probability above the cold-start prior. A low reuse rate
    // can remove an extension, but can never reduce the original read floor.
    const priorN = P.INIT_OFFLOAD_ALPHA + P.INIT_OFFLOAD_BETA;
    const hits = this.outcomes.reduce((sum, n) => sum + n, 0);
    const q = (hits + P.INIT_OFFLOAD_ALPHA) / (this.outcomes.length + priorN);
    const extra = q - P.INIT_OFFLOAD_ALPHA / priorN;
    if (extra <= 0) return base;
    const reread = computeReworkCost(rates, cacheWriteMultiplier, used, P.DEFAULT_RELOAD_SLICE_TOKENS);
    const carry = cacheWriteMultiplier / (rates[1] / rates[0]) + policy.getCarrySteps();
    const bonus = Math.floor(Math.min(P.READ_TRIAL_MAX_BONUS, spare, extra * reread / carry));
    return Number.isFinite(bonus) && bonus > 0 ? base + bonus : base;
  }
}
