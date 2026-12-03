/** Fable 5.2 integration. Upstream search and network evaluator are vendored
 * byte-for-byte; only deterministic work budgeting and TAS state live here.
 */
import { FableBrain } from './vendor/fable-brain.js?v=c580fe1c';

export const FABLE_SOURCE = '01e7d6c2f91f76a37879b5025d518b454b608500';
export const FABLE_BRAIN_SHA256 = 'c580fe1cf93ebaa88e09938a2ac75df6028dd0f53e0d9e46e3db8fa9b76602ae';
export const FABLE_POLICY_SHA256 = '3493a5d9bd34531f3cb51d6aa430c15897c397219916d973e7aae69c390d3217';
// horizon/wide/firstKs/deepShare/doomedMargin are upstream constructor defaults.
// 1024 is a local work budget (not a learned parameter): calibration and the
// reason for replacing the upstream 6ms wall clock are in docs/Fable-5.2.md.
export const FABLE_OPTIONS = Object.freeze({ horizon: 48, budgetMs: Infinity,
  maxSteps: 1024, wide: true, firstKs: Object.freeze([1]), deepShare: 0.5, doomedMargin: 1 });
export const FABLE_IMPLEMENTATION = `${FABLE_SOURCE}/${FABLE_BRAIN_SHA256}/${FABLE_POLICY_SHA256}/tas-v1/48/1024/wide/1/0.5/1`;

export class FableControllers {
  constructor(module, instances = [null, null]) {
    this.module = module;
    this.instances = instances;
    this.brains = [null, null];
  }

  reset() { this.brains.fill(null); }

  brainFor(seat) {
    return this.brains[seat] ??= new FableBrain(this.module, {
      ...FABLE_OPTIONS, seat, instance: this.instances[seat],
    });
  }

  choose(wasm, handle, seat, logits, opponent) {
    const brain = this.brainFor(seat);
    // Exactly the upstream opponent model: only disable expensive native MPC.
    brain.o.freezeOpponent = opponent === 'killfield';
    return brain.choose(wasm, handle, logits);
  }

  capture() {
    return this.brains.map(brain => brain === null ? null : ({
      round: brain.round, plan: brain.plan === null ? null : [...brain.plan],
      winLine: brain.winLine === null ? null : [...brain.winLine], winHold: brain.winHold,
    }));
  }

  restore(saved) {
    this.reset();
    saved.forEach((state, seat) => {
      if (state === null) return;
      const brain = this.brainFor(seat);
      brain.round = state.round;
      brain.plan = state.plan === null ? null : Uint8Array.from(state.plan);
      brain.winLine = state.winLine === null ? null : Uint8Array.from(state.winLine);
      brain.winHold = state.winHold;
    });
  }
}
